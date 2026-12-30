// 동기화를 언제 돌리나(spec §7.6): 켤 때·쓰기 뒤 60초 조용하면·10분마다·창이 다시 보일 때·닫기 직전.
// 한 번에 하나만 돌고(자동 백업과 같은 줄), 오프라인·일시정지·첫 합치기 전에는 돌리지 않는다.
import Dexie from 'dexie'
import type { AppDB } from '../db/schema'
import { registerFlush } from '../ui/flush'
import { APP_VERSION } from '../update/update'
import { runExclusive } from './queue'
import { getSyncState, isDirty, noteSyncError, setSyncState } from './state'
import { SYNC_TABLES } from './tables'
import { syncOnce, type SyncOnceParams, type SyncResult } from './syncOnce'
import type { DriveStore } from './driveStore'

export type SyncRunState = 'idle' | 'running' | 'error'
export interface SyncRunEvent { state: SyncRunState; result?: SyncResult; error?: unknown }

export const QUIET_MS = 60_000
export const INTERVAL_MS = 10 * 60_000
/** 한 번의 동기화가 이보다 오래 걸리면 멈춘 것으로 보고 줄을 놓는다(백업·일시정지가 영영 막히지 않게). */
export const RUN_TIMEOUT_MS = 5 * 60_000
const WATCHED = new Set<string>([...SYNC_TABLES, 'note_blobs'])

// ---- 상태 이벤트 ----
const listeners = new Set<(e: SyncRunEvent) => void>()
let last: SyncRunEvent = { state: 'idle' }
export function onSyncState(cb: (e: SyncRunEvent) => void): () => void {
  listeners.add(cb)
  return () => void listeners.delete(cb)
}
export const getSyncRunState = (): SyncRunEvent => last
function emit(e: SyncRunEvent) {
  last = e
  for (const cb of [...listeners]) { try { cb(e) } catch { /* 듣는 쪽 오류는 무시 */ } }
}

// ---- 일시정지(복원·켜기·열쇠 바꾸기 동안). 이유별로 센다 ----
const pauses = new Map<string, number>()
const resumeHooks = new Set<() => void>()
const isPaused = () => pauses.size > 0

/** 새 동기화를 막고 돌고 있는 것이 끝날 때까지 기다린다. 막은 동안 생긴 일은 기억했다가 resume 뒤 한 번 돈다. */
export async function pauseSync(reason: string): Promise<void> {
  pauses.set(reason, (pauses.get(reason) ?? 0) + 1)
  await runExclusive(async () => {})
}
export function resumeSync(reason: string): void {
  const n = pauses.get(reason)
  if (!n) return
  if (n > 1) pauses.set(reason, n - 1)
  else pauses.delete(reason)
  if (!isPaused()) for (const h of [...resumeHooks]) h()
}

// ---- 켜져 있는 러너들(요청용) ----
const triggers = new Set<() => void>()
/** 지금 돌려 달라고 한다(조건이 안 되면 무시). */
export function requestSync(): void {
  for (const t of [...triggers]) t()
}

export interface SyncRunnerParams {
  db: AppDB
  dek: Uint8Array
  keyId: string
  store: SyncOnceParams['store']
  now: () => Date
  appVersion?: string
  deviceName?: string
  safetyBackup?: () => Promise<void>
  /** 시험용 */
  syncFn?: (p: SyncOnceParams) => Promise<SyncResult>
  quietMs?: number
  intervalMs?: number
  timeoutMs?: number
}

const isOffline = () => globalThis.navigator?.onLine === false

export function startSyncRunner(p: SyncRunnerParams): () => void {
  const fn = p.syncFn ?? syncOnce
  let stopped = false
  let running = false
  let queued: Promise<void> | null = null
  let ctrl: AbortController | undefined
  let remembered = false
  let quiet: ReturnType<typeof setTimeout> | undefined

  const trigger = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (isPaused() || isOffline()) { remembered = true; return Promise.resolve() }
    if (queued) return queued
    const q: Promise<void> = runExclusive(async () => {
      if (stopped || isPaused() || isOffline()) { if (!stopped) remembered = true; return }
      const st = await getSyncState(p.db)
      // S7 carry: 켜져 있어도 첫 합치기 전에는 돌리지 않는다
      if (!st.enabled || !st.firstMergeDone) return
      remembered = false
      running = true
      const ac = (ctrl = new AbortController())
      emit({ state: 'running' })
      try {
        let hung: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_, rej) => { hung = setTimeout(() => { rej(new Error('sync-timeout')); ac.abort() }, p.timeoutMs ?? RUN_TIMEOUT_MS)
          ac.signal.addEventListener('abort', () => rej(new Error('sync-aborted'))) // 멈추면 줄도 놓는다
        })
        const result = await Promise.race([fn({
          db: p.db, dek: p.dek, keyId: p.keyId, store: p.store, now: p.now,
          deviceName: p.deviceName ?? st.deviceName ?? 'PC', appVersion: p.appVersion ?? APP_VERSION,
          ...(p.safetyBackup ? { safetyBackup: p.safetyBackup } : {}), signal: ac.signal,
        }), timeout]).finally(() => clearTimeout(hung))
        emit(result.ok ? { state: 'idle', result } : { state: 'error', result })
      } catch (error) {
        // 시간 초과로 버린 실행은 스스로 lastError를 쓰지 않는다(취소) → 여기서 이유를 적는다. 줄을 붙들지 않게 기다리지 않는다.
        if (!stopped && error instanceof Error && error.message === 'sync-timeout') {
          const at = p.now().toISOString()
          noteSyncError(at, error)
          void setSyncState(p.db, { lastError: { code: 'timeout', at } }).catch(() => {})
        }
        emit(stopped ? { state: 'idle' } : { state: 'error', error })
      } finally {
        running = false
      }
      // 도는 중에 사용자가 쓴 것이 있으면(dirty) 60초 뒤 한 번 더. 합친 행은 base와 맞아 dirty가 아니므로 끝없이 돌지 않는다.
      if (!stopped && (await isDirty(p.db).catch(() => false))) arm()
    }).finally(() => { if (queued === q) queued = null })
    queued = q
    return q
  }
  const fire = () => void trigger()
  triggers.add(fire)

  // 쓰기 뒤 60초 조용하면(다른 탭의 쓰기도).
  const arm = () => {
    clearTimeout(quiet)
    quiet = setTimeout(fire, p.quietMs ?? QUIET_MS)
  }
  // 동기화 표(와 note_blobs)에 대한 쓰기만 센다(meta·sync_rows 등은 동기화 자신의 기록이다). 도는 중의 쓰기는 끝난 뒤 isDirty로 본다.
  const onMutated = (parts?: Record<string, unknown>) => {
    if (running || stopped || !parts) return
    const prefix = `idb://${p.db.name}/`
    if (Object.keys(parts).some((k) => k.startsWith(prefix) && WATCHED.has(k.split('/')[3]))) arm()
  }
  Dexie.on('storagemutated', onMutated as never)

  const onVisible = () => { if (document.visibilityState !== 'hidden') fire() }
  const onOnline = () => fire()
  document.addEventListener('visibilitychange', onVisible)
  globalThis.addEventListener?.('online', onOnline)
  const timer = setInterval(fire, p.intervalMs ?? INTERVAL_MS)
  const onResume = () => { if (remembered) fire() }
  resumeHooks.add(onResume)

  // 닫기 직전: dirty일 때만 올리기를 시작하고 기다리지 않는다(닫기 3초를 잡아먹지 않는다).
  const unFlush = registerFlush(() => {
    void (async () => {
      if (stopped || isPaused() || isOffline()) return
      const st = await getSyncState(p.db)
      if (!st.enabled || !st.firstMergeDone) return
      if (st.pendingUpload || (await isDirty(p.db))) fire()
    })().catch(() => {})
  })

  fire() // 켤 때

  return () => {
    stopped = true
    ctrl?.abort()
    clearTimeout(quiet)
    clearInterval(timer)
    Dexie.on('storagemutated').unsubscribe(onMutated as never)
    document.removeEventListener('visibilitychange', onVisible)
    globalThis.removeEventListener?.('online', onOnline)
    triggers.delete(fire)
    resumeHooks.delete(onResume)
    unFlush()
  }
}

export type { DriveStore }

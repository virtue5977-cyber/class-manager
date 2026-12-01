// 동기화 화면(S8)이 함께 쓰는 것: 드라이브 store 만들기, 기기 이름, 쓰기 없는 상태 읽기, 복구 코드 넘겨주기, 복구 코드 다시 만들기.
import type { AppDB } from '../db/schema'
import type { FsAdapter } from '../fs/adapter'
import type { BackupFolder } from '../fs/adapter'
import type { SafetyTarget } from '../backup/service'
import { toBase64 } from '../backup/crypto'
import { getGoogle, type GoogleBridge } from '../google/google'
import { getDesktop } from '../desktop/bridge'
import { newRecoveryCode, recoveryKeyRaw, wrapDek, RECOVERY_ITER, type VaultPayload } from '../vault/keys'
import type { VaultSession } from '../vault/rewrapContext'
import { createDriveStore, type DriveStore } from './driveStore'
import { markRecoveryPending, markRecoveryShown, recoveryCodePending, type Counts } from './enable'
import type { SyncDevice, SyncErrorCode } from './state'

/** 시험이 바꿔 끼운다(목록 다시 보기 지연 없이). */
export const syncUi = { makeStore: (g: GoogleBridge): DriveStore => createDriveStore(g) }

export function syncStore(): DriveStore | null {
  const g = getGoogle()
  return g ? syncUi.makeStore(g) : null
}

/** 동기화 상태 중 화면이 보는 것. meta 'sync'만 읽는다(liveQuery 안에서도 쓰기 없음). */
export interface SyncView {
  enabled: boolean
  firstMergeDone: boolean
  rootId?: string
  deviceName?: string
  lastOk?: string
  lastError: { code: SyncErrorCode; at: string } | null
  devices: SyncDevice[]
}
export async function readSyncView(db: AppDB): Promise<SyncView> {
  const r = (await db.meta.get('sync')) as Record<string, unknown> | undefined
  const le = r?.lastError as SyncView['lastError'] | undefined
  return {
    enabled: r?.enabled === true,
    firstMergeDone: r?.firstMergeDone === true,
    ...(typeof r?.rootId === 'string' ? { rootId: r.rootId } : {}),
    ...(typeof r?.deviceName === 'string' ? { deviceName: r.deviceName } : {}),
    ...(typeof r?.lastOk === 'string' ? { lastOk: r.lastOk } : {}),
    lastError: le && typeof le.code === 'string' && typeof le.at === 'string' ? le : null,
    devices: Array.isArray(r?.devices) ? (r.devices as SyncDevice[]) : [],
  }
}

/** 이 기기 이름: 동기화에 쓰던 이름 → 컴퓨터 이름(device:info) → 'PC'. */
export async function thisDeviceName(db: AppDB): Promise<string> {
  const v = await readSyncView(db)
  if (v.deviceName) return v.deviceName
  try {
    const n = (await getDesktop()?.device?.info?.())?.computerName
    if (typeof n === 'string' && n.trim()) return n.trim()
  } catch { /* 옛 exe */ }
  return 'PC'
}

/** 안전 백업할 곳: 지정 폴더(필요하면 허용 요청) → 없으면 내려받기(BackupSettings와 같은 규칙). */
export async function safetyTargetFor(fs: FsAdapter): Promise<SafetyTarget> {
  const st = await fs.restoreFolder()
  let target: BackupFolder | null = st.status === 'ready' ? st.folder : null
  if (st.status === 'needs-permission') target = await fs.requestPermission()
  return target ? { folder: target } : { download: (n, b) => fs.downloadFile(n, b) }
}

export const total = (c: Counts) => c.classes + c.students + c.records + c.notes

// ---------- 다시 열기를 건너는 복구 코드 ----------
// VaultGate.reopen()은 같은 페이지에서 DB만 다시 연다: 이 모듈의 값은 남는다.

/** store-uncertain: 다시 연 DB가 이 이름이면 띠가 코드를 보인다. */
let held: { code: string; dbName: string } | null = null
/** second-rekeyed: 화면이 코드를 보였고 사용자가 확인했다. 다시 연 DB(이 이름)에서 markRecoveryShown. */
let seenFor: string | null = null

export function holdRecoveryCode(code: string, dbName: string): void { held = { code, dbName } }
/** 이 DB 이름으로 맡긴 코드. 다른 DB가 열렸으면(저장이 안 됐다) 버린다: 그 코드는 vault에 없다. */
export function heldRecoveryCode(dbName: string): string | null {
  if (!held) return null
  if (held.dbName !== dbName) { held = null; uncertainLost = true; return null }
  return held.code
}
/** store-uncertain 뒤 옛 DB로 다시 열렸다(켜기가 저장되지 않았다): 띠가 한 번 이유를 알린다. */
let uncertainLost = false
export function takeUncertainLost(): boolean {
  const v = uncertainLost
  uncertainLost = false
  return v
}
export const UNCERTAIN_LOST_TEXT = '동기화를 켜지 못했습니다: 열쇠 저장을 확인하지 못해 이 PC는 예전 자료 그대로 열었습니다. 설정에서 동기화를 다시 켜세요'
export function dropHeldRecoveryCode(): void { held = null }
export function noteRecoveryCodeSeen(dbName: string): void { seenFor = dbName }

/** 다시 열기 전에 본 코드면 표시를 지운다. 그다음 아직 못 보였는지 돌려준다. */
export async function recoveryPendingNow(db: AppDB): Promise<boolean> {
  if (seenFor === db.name) {
    await markRecoveryShown(db)
    seenFor = null
  }
  return recoveryCodePending(db)
}

/**
 * 복구 코드 다시 만들기(§7.8): 새 코드로 DEK를 감싸 vault의 recovery를 바꾸고 store한다(pass·DB는 그대로).
 * 저장 전에 '아직 못 보임' 표시를 남긴다: 화면이 코드를 보이고 확인받은 뒤 markRecoveryShown.
 */
export async function makeNewRecoveryCode(db: AppDB, session: VaultSession): Promise<string> {
  const code = newRecoveryCode()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const raw = await recoveryKeyRaw(code, salt, RECOVERY_ITER)
  const cur = session.current()
  const payload: VaultPayload = {
    v: 1, keyId: cur.keyId, dbName: cur.dbName, pass: cur.pass,
    recovery: wrapDek(session.dek, raw, cur.keyId, 'recovery', salt, RECOVERY_ITER),
    dekB64: toBase64(session.dek),
  }
  await markRecoveryPending(db)
  await session.store(payload)
  return code
}

const pad = (n: number) => String(n).padStart(2, '0')
/** 'YYYY-MM-DD HH:mm'(이 PC 시각) */
export function formatLocal(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

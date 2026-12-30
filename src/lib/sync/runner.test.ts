import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createDb } from '../db/schema'
import { newRecord } from '../db/records'
import { flushAll } from '../ui/flush'
import { runExclusive } from './queue'
import { getSyncState, setSyncState } from './state'
import type { SyncResult } from './syncOnce'
import { getSyncRunState, onSyncState, pauseSync, resumeSync, startSyncRunner, type SyncRunState } from './runner'

const OK: SyncResult = { ok: true, pulled: 0, merged: 0, conflicts: 0, uploaded: 0, files: { up: 0, down: 0 }, warnings: [], rootSwitched: false }
const testDb = () => createDb('test-' + crypto.randomUUID())
let online = true
let stops: (() => void)[] = []

async function setup(opts: { enabled?: boolean; firstMergeDone?: boolean; run?: () => Promise<SyncResult> } = {}) {
  const db = testDb()
  await setSyncState(db, { enabled: opts.enabled ?? true, firstMergeDone: opts.firstMergeDone ?? true, deviceName: 'PC1' })
  const run = vi.fn(opts.run ?? (async () => OK))
  const stop = startSyncRunner({ db, dek: new Uint8Array(32), keyId: 'k', store: {} as never, now: () => new Date(), syncFn: run as never })
  stops.push(stop)
  await tick()
  return { db, run, stop }
}
async function tick() { for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(0) }
const write = (db: ReturnType<typeof testDb>) => db.classes.add(newRecord({ school_year: 2026, grade: 1, class_no: Math.floor(Math.random() * 1e6) }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  online = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
})
afterEach(() => {
  stops.forEach((s) => s())
  stops = []
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('sync runner', () => {
  test('켤 때 1번', async () => {
    const { run } = await setup()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('쓰기 뒤 60초에 1번', async () => {
    const { db, run } = await setup()
    run.mockClear()
    await write(db)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(run).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1_500)
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('연달아 쓰면 마지막 쓰기 60초 뒤 1번', async () => {
    const { db, run } = await setup()
    run.mockClear()
    for (let i = 0; i < 4; i++) { await write(db); await vi.advanceTimersByTimeAsync(30_000) }
    expect(run).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(31_000)
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('동시 호출은 1번', async () => {
    let release!: () => void
    const { run, db } = await setup({ run: () => new Promise((r) => { release = () => r(OK) }) })
    expect(run).toHaveBeenCalledTimes(1)
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('online'))
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
    release()
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
    void db
  })

  test('10분마다', async () => {
    const { run } = await setup()
    run.mockClear()
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 10)
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    await tick()
    expect(run).toHaveBeenCalledTimes(2)
  })

  test('창이 다시 보일 때', async () => {
    const { run } = await setup()
    run.mockClear()
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('오프라인이면 0번, online 이벤트 뒤 1번', async () => {
    online = false
    const { run } = await setup()
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(run).toHaveBeenCalledTimes(0)
    online = true
    window.dispatchEvent(new Event('online'))
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('자동 백업이 도는 중이면 기다렸다 돈다', async () => {
    let release!: () => void
    const backup = runExclusive(() => new Promise<void>((r) => { release = r }))
    const { run } = await setup()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(run).toHaveBeenCalledTimes(0)
    release()
    await backup
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('S7 carry: 켜져 있어도 첫 합치기 전에는 돌리지 않는다', async () => {
    const { run, db } = await setup({ firstMergeDone: false })
    await write(db)
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(run).toHaveBeenCalledTimes(0)
  })

  test('켜지 않았으면 돌리지 않는다', async () => {
    const { run } = await setup({ enabled: false })
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(run).toHaveBeenCalledTimes(0)
  })

  test('pause 동안은 기억만 하고 resume 뒤 1번', async () => {
    const { db, run } = await setup()
    run.mockClear()
    await pauseSync('restore')
    await write(db)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(run).toHaveBeenCalledTimes(0)
    resumeSync('restore')
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('이유가 둘이면 둘 다 resume해야 돈다', async () => {
    const { run } = await setup()
    run.mockClear()
    await pauseSync('restore')
    await pauseSync('enable')
    document.dispatchEvent(new Event('visibilitychange'))
    resumeSync('restore')
    await tick()
    expect(run).toHaveBeenCalledTimes(0)
    resumeSync('enable')
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
  })

  test('pause 중 아무 일 없었으면 resume해도 돌지 않는다', async () => {
    const { run } = await setup()
    run.mockClear()
    await pauseSync('x')
    resumeSync('x')
    await tick()
    expect(run).toHaveBeenCalledTimes(0)
  })

  test('pauseSync는 돌고 있는 동기화가 끝나길 기다린다', async () => {
    let release!: () => void
    await setup({ run: () => new Promise((r) => { release = () => r(OK) }) })
    let paused = false
    void pauseSync('enable').then(() => { paused = true })
    await tick()
    expect(paused).toBe(false)
    release()
    await tick()
    expect(paused).toBe(true)
    resumeSync('enable')
  })

  test('정리하면 더는 돌지 않는다', async () => {
    const { run, stop, db } = await setup()
    run.mockClear()
    stop()
    await write(db)
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(run).toHaveBeenCalledTimes(0)
  })

  test('상태 이벤트: running → idle, 실패는 error', async () => {
    const seen: SyncRunState[] = []
    const un = onSyncState((s) => seen.push(s.state))
    let ok = true
    const { run } = await setup({ run: async () => (ok ? OK : { ...OK, ok: false, error: 'offline' }) })
    expect(seen).toEqual(['running', 'idle'])
    ok = false
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
    expect(seen).toEqual(['running', 'idle', 'running', 'error'])
    expect(run).toHaveBeenCalledTimes(2)
    un()
  })

  test('syncOnce가 던져도 error로 알리고 다음에 또 돈다', async () => {
    const seen: SyncRunState[] = []
    const un = onSyncState((s) => seen.push(s.state))
    const { run } = await setup({ run: async () => { throw new Error('boom') } })
    expect(seen).toEqual(['running', 'error'])
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
    expect(run).toHaveBeenCalledTimes(2)
    un()
  })

  test('닫기 직전: dirty면 시작만 하고 기다리지 않는다', async () => {
    let release!: () => void
    const { db, run } = await setup()
    run.mockImplementation(() => new Promise((r) => { release = () => r(OK) }))
    run.mockClear()
    await flushAll()
    await tick()
    expect(run).toHaveBeenCalledTimes(0) // dirty 아님
    await write(db)
    await flushAll() // 업로드가 끝나지 않아도 돌아온다
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
    release()
  })

  test('I2: meta·sync_rows 쓰기는 60초 타이머를 걸지 않는다', async () => {
    const { db, run } = await setup()
    run.mockClear()
    await db.meta.put({ id: 'zz', v: 1 } as never)
    await db.sync_rows.put({ id: 'a\u0000b', hash: 'h' } as never)
    await vi.advanceTimersByTimeAsync(61_000)
    await tick()
    expect(run).toHaveBeenCalledTimes(0)
  })

  test('I2: 도는 중에 학급을 쓰면 끝난 뒤 60초에 1번 더, 끝없이 돌지 않는다', async () => {
    let release!: () => void
    const { db, run } = await setup({ run: async () => OK })
    run.mockClear()
    run.mockImplementationOnce(() => new Promise((r) => { release = () => r(OK) }))
    // 두 번째 실행은 올린 것으로 친다(진짜 syncOnce가 lastUploadedMax를 올리듯)
    run.mockImplementationOnce(async () => { await setSyncState(db, { lastUploadedMax: '9999' }); return OK })
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
    await write(db) // 도는 중의 쓰기
    await vi.advanceTimersByTimeAsync(70_000)
    await tick()
    expect(run).toHaveBeenCalledTimes(1) // 아직 끝나지 않음
    release()
    await tick()
    await vi.advanceTimersByTimeAsync(59_000)
    await tick()
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_500)
    await tick()
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await tick()
    expect(run).toHaveBeenCalledTimes(2)
  })

  test('minor: 멈춘 동기화는 5분 뒤 error로 알리고 줄을 놓는다', async () => {
    const seen: SyncRunState[] = []
    const un = onSyncState((s) => seen.push(s.state))
    const { db, run } = await setup({ run: () => new Promise(() => {}) })
    let backedUp = false
    void runExclusive(async () => { backedUp = true })
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    await tick()
    expect(backedUp).toBe(false)
    await vi.advanceTimersByTimeAsync(61_000)
    await tick()
    expect(seen).toEqual(['running', 'error'])
    expect(getSyncRunState().error).toEqual(new Error('sync-timeout'))
    expect(backedUp).toBe(true)
    expect((await getSyncState(db)).lastError?.code).toBe('timeout')
    expect(run).toHaveBeenCalledTimes(1)
    un()
  })

  test('fix2: 5분 시간 초과 때 그 실행의 signal을 취소한다. 다음 실행은 새 signal', async () => {
    const signals: AbortSignal[] = []
    const db = testDb()
    await setSyncState(db, { enabled: true, firstMergeDone: true })
    const run = vi.fn(async (p: { signal?: AbortSignal }) => { signals.push(p.signal!); return p.signal!.aborted ? OK : new Promise<SyncResult>(() => {}) })
    stops.push(startSyncRunner({ db, dek: new Uint8Array(32), keyId: 'k', store: {} as never, now: () => new Date(), syncFn: run as never }))
    await tick()
    expect(signals[0].aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000)
    await tick()
    expect(signals[0].aborted).toBe(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
    expect(signals).toHaveLength(2)
    expect(signals[1].aborted).toBe(false)
  })

  test('fix2: 러너를 멈추면 도는 실행의 signal을 취소한다', async () => {
    let sig!: AbortSignal
    const db = testDb()
    await setSyncState(db, { enabled: true, firstMergeDone: true })
    const stop = startSyncRunner({ db, dek: new Uint8Array(32), keyId: 'k', store: {} as never, now: () => new Date(), syncFn: (async (p: { signal: AbortSignal }) => { sig = p.signal; return new Promise(() => {}) }) as never })
    await tick()
    expect(sig.aborted).toBe(false)
    const seen: SyncRunState[] = []
    const un = onSyncState((e) => seen.push(e.state))
    let freed = false
    void runExclusive(async () => { freed = true })
    stop()
    expect(sig.aborted).toBe(true)
    await tick()
    expect(freed).toBe(true) // 줄을 놓았다
    expect(seen).toEqual(['idle']) // error가 아니라 idle
    un()
  })
})

// 설정 > 구글 계정 > 여러 PC 동기화(S8). 가짜 desktop(google = fakeDrive)과 실제 암호화 DB로 흐름을 확인한다.
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { AppDB } from '../../lib/db/schema'
import { AppProviders } from '../../app/context'
import { createMemoryFsAdapter } from '../../lib/fs/memory'
import { openVaultDb } from '../../lib/vault/vaultDb'
import { markComplete } from '../../lib/vault/migrate'
import { buildVaultPayload, dbNameFor, newDek, passKeyRaw, recoveryKeyRaw, unwrapDek, type VaultPayload } from '../../lib/vault/keys'
import { fromBase64 } from '../../lib/backup/crypto'
import { storeBackupKey } from '../../lib/backup/service'
import type { PublicVault } from '../../lib/desktop/bridge'
import { VaultSessionContext, type VaultSession } from '../../lib/vault/rewrapContext'
import { createDriveStore } from '../../lib/sync/driveStore'
import { fakeDrive, type FakeDrive } from '../../lib/sync/fakeDrive'
import { getSyncState, setSyncState } from '../../lib/sync/state'
import { noteSyncError, syncErrorText } from '../../lib/sync/state'
import { GoogleApiError } from '../../lib/google/google'
import { createClass, saveStudent, emptyStudent } from '../../lib/roster/roster'
import { syncUi } from '../../lib/sync/syncUi'
import {
  ENABLE_ERROR_TEXT, KEY_CHANGED_TEXT, NO_ROOT_TEXT, OLD_BACKUP_NOTICE, RECOVERY_PENDING_TEXT, RECREATE_KEY_TEXT, WRONG_DRIVE_PASS,
  enableSync, markRecoveryPending, recoveryCodePending, type EnableResult, type ReplaceResult,
} from '../../lib/sync/enable'
import SyncBanners from '../../components/SyncBanners'

type Fn = (p: Record<string, unknown>) => Promise<unknown>
const hooks = vi.hoisted(() => ({
  enable: null as null | Fn, recreate: null as null | Fn, firstMerge: null as null | Fn, replace: null as null | Fn,
  removeDevice: null as null | Fn, disconnect: null as null | Fn, checkKey: null as null | Fn, log: [] as string[],
}))
vi.mock('../../lib/sync/enable', async (orig) => {
  const m = await orig<typeof import('../../lib/sync/enable')>()
  const wrap = <K extends keyof typeof hooks>(k: K, real: Fn) => vi.fn((p: Record<string, unknown>) => {
    hooks.log.push(String(k))
    const h = hooks[k] as Fn | null
    return h ? h(p) : real(p)
  })
  return {
    ...m,
    enableSync: wrap('enable', m.enableSync as unknown as Fn),
    recreateKeyFile: wrap('recreate', m.recreateKeyFile as unknown as Fn),
    firstMerge: wrap('firstMerge', m.firstMerge as unknown as Fn),
    replaceWithDrive: wrap('replace', m.replaceWithDrive as unknown as Fn),
    removeDevice: wrap('removeDevice', m.removeDevice as unknown as Fn),
    disconnect: wrap('disconnect', m.disconnect as unknown as Fn),
    checkKeyChange: wrap('checkKey', m.checkKeyChange as unknown as Fn),
  }
})
vi.mock('../../lib/sync/runner', async (orig) => {
  const m = await orig<typeof import('../../lib/sync/runner')>()
  return {
    ...m,
    pauseSync: vi.fn(async (r: string) => { hooks.log.push('pause:' + r); await m.pauseSync(r) }),
    resumeSync: vi.fn((r: string) => { hooks.log.push('resume:' + r); m.resumeSync(r) }),
    requestSync: vi.fn(() => { hooks.log.push('request') }),
  }
})
import SyncSection from './SyncSection'
import SyncBlockHost from '../../components/SyncBlockHost'
import { clearRekey, getSyncBlock, heldRekey, setSyncBlock } from '../../lib/sync/syncBlock'

const ITER = 100_000
const PASS_A = '가상교사암호구A-2026'
const PASS_B = '가상교사암호구B-2026'

interface PC { name: string; db: AppDB; dek: Uint8Array; keyId: string; stored: VaultPayload[]; session: VaultSession & { reopen: ReturnType<typeof vi.fn> } }

const publicOf = (p: VaultPayload): PublicVault => {
  const { dekB64: _d, ...rest } = p
  void _d
  return rest as PublicVault
}

let drive: FakeDrive
beforeEach(() => {
  let last = 0
  drive = fakeDrive({ now: () => { last = Math.max(Date.now(), last + 1); return new Date(last).toISOString() } })
  ;(globalThis as { desktop?: unknown }).desktop = { google: drive, device: { info: async () => ({ computerName: '가상PC', exePath: '' }) } }
  syncUi.makeStore = (g) => createDriveStore(g, { recheckDelayMs: 0 })
  hooks.log = []
})
afterEach(() => {
  clearRekey()
  setSyncBlock(null)
  delete (globalThis as { desktop?: unknown }).desktop
  for (const k of ['enable', 'recreate', 'firstMerge', 'replace', 'removeDevice', 'disconnect', 'checkKey'] as const) hooks[k] = null
})

async function pc(name: string, pass: string, key = newDek(), dbName = `pc-${name}-${crypto.randomUUID()}`): Promise<PC> {
  const { dek, keyId } = key
  const db = openVaultDb(dbName, dek)
  await db.open()
  await markComplete(db, dek, keyId)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const raw = await passKeyRaw(pass, salt, ITER)
  await storeBackupKey(db, { salt, iter: ITER, raw })
  let cur = publicOf(buildVaultPayload({ keyId, dek, passRaw: raw, passSalt: salt, passIter: ITER }))
  const stored: VaultPayload[] = []
  const session = {
    dek, keyId, dbName,
    current: () => cur,
    store: async (p: VaultPayload) => { stored.push(p); cur = publicOf(p); return true },
    status: async () => ({ state: 'ok' as const, vault: cur }),
    reopen: vi.fn(),
  }
  return { name, db, dek, keyId, stored, session }
}

/** 다시 암호화 뒤 vault가 가리키는 새 DB를 연 PC(같은 vault 기록) */
async function reopened(p: PC, keyId: string, dek: Uint8Array): Promise<PC> {
  const db = openVaultDb(dbNameFor(keyId), dek)
  await db.open()
  const cur = () => publicOf(p.stored[p.stored.length - 1])
  return { ...p, db, dek, keyId, session: { ...p.session, dek, keyId, dbName: db.name, current: cur, reopen: vi.fn() } }
}

function mount(p: PC, opts: { banners?: boolean } = {}) {
  return render(
    <MemoryRouter initialEntries={['/settings?tab=google']}>
      <AppProviders db={p.db} fs={createMemoryFsAdapter()}>
        <VaultSessionContext.Provider value={p.session}>
          <SyncBlockHost />
          {opts.banners && <SyncBanners />}
          <SyncSection />
        </VaultSessionContext.Provider>
      </AppProviders>
    </MemoryRouter>,
  )
}

const seed = async (p: PC, n: number) => {
  const c = await createClass(p.db, { school_year: 2026, grade: 1, class_no: n })
  await saveStudent(p.db, c.id, emptyStudent(1, `가상학생${n}`))
}
const enableDirect = (p: PC, pass: string) =>
  enableSync({ db: p.db, dek: p.dek, keyId: p.keyId, vault: p.session, store: syncUi.makeStore(drive), deviceName: p.name, passphrase: pass, appVersion: '1.0.2' })

async function startEnable(user: ReturnType<typeof userEvent.setup>, pass: string) {
  await user.click(await screen.findByRole('button', { name: '여러 PC 동기화 켜기' }))
  await user.type(screen.getByLabelText('이 PC의 백업 암호구'), pass)
  await user.click(screen.getByRole('button', { name: '켜기' }))
}

const deferred = () => {
  let release!: () => void
  const p = new Promise<void>((r) => { release = r })
  return { p, release }
}

describe('꺼져 있을 때', () => {
  test('설명과 같은 연결 파일 안내(NO_ROOT_TEXT), 여러 PC 동기화 켜기', async () => {
    const a = await pc('A', PASS_A)
    mount(a)
    expect(await screen.findByRole('button', { name: '여러 PC 동기화 켜기' })).toBeInTheDocument()
    expect(screen.getByText(NO_ROOT_TEXT)).toBeInTheDocument()
  })

  test('첫 PC: enableSync 동안 화면을 막고 동기화를 멈췄다가(pause→resume), 켜지면 켜짐 화면', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    await seed(a, 1)
    const gate = deferred()
    const real = (await vi.importActual<typeof import('../../lib/sync/enable')>('../../lib/sync/enable')).enableSync
    hooks.enable = async (p) => { await gate.p; return real(p as unknown as Parameters<typeof enableSync>[0]) }
    mount(a)
    await startEnable(user, PASS_A)
    const dlg = await screen.findByRole('dialog', { name: '동기화 작업 중' })
    expect(dlg).toHaveTextContent('동기화를 켜는 중')
    expect(hooks.log).toContain('pause:enable')
    expect(hooks.log).not.toContain('resume:enable')
    expect(hooks.log.indexOf('pause:enable')).toBeLessThan(hooks.log.indexOf('enable'))
    gate.release()
    expect(await screen.findByText(/첫 PC로 켰습니다/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '동기화 작업 중' })).toBeNull()
    expect(hooks.log).toContain('resume:enable')
    const st = await getSyncState(a.db)
    expect(st).toMatchObject({ enabled: true, firstMergeDone: true, deviceName: '가상PC' })
    expect(await screen.findByRole('button', { name: '지금 동기화' })).toBeInTheDocument()
  }, 30_000)

  test('첫 PC, 틀린 암호구 → 문구, 아무것도 켜지 않음', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    mount(a)
    await startEnable(user, '틀린가상암호구입니다')
    expect(await screen.findByText(ENABLE_ERROR_TEXT['wrong-pass'])).toBeInTheDocument()
    expect((await getSyncState(a.db)).enabled).toBe(false)
  }, 30_000)

  test('두 번째 PC(다른 열쇠): 드라이브 암호구를 묻고, 틀리면 WRONG_DRIVE_PASS, 맞으면 곧바로 다시 열고 새 DB에서 복구 코드를 보인 뒤 처음 합치기', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    await seed(a, 1)
    expect((await enableDirect(a, PASS_A)).kind).toBe('first-done')
    const b = await pc('B', PASS_B)
    await seed(b, 2)
    const first = mount(b)
    await startEnable(user, PASS_B)
    const dp = await screen.findByLabelText('드라이브 암호구(첫 PC의 백업 암호구)')
    await user.type(dp, '틀린드라이브암호구')
    await user.click(screen.getByRole('button', { name: '확인' }))
    expect(await screen.findByText(WRONG_DRIVE_PASS)).toBeInTheDocument()
    await user.clear(screen.getByLabelText('드라이브 암호구(첫 PC의 백업 암호구)'))
    await user.type(screen.getByLabelText('드라이브 암호구(첫 PC의 백업 암호구)'), PASS_A)
    await user.click(screen.getByRole('button', { name: '확인' }))
    // final I1: 다시 암호화가 끝나면 닫힌 옛 DB에 머물지 않고 곧바로 다시 연다(코드는 맡겨 둔다)
    await waitFor(() => expect(b.session.reopen).toHaveBeenCalledTimes(1), { timeout: 20_000 })
    expect(screen.queryByTestId('sync-recovery-code')).toBeNull()
    expect(hooks.log).toContain('pause:enable')
    expect(hooks.log).toContain('resume:enable')

    // VaultGate가 새 DB로 다시 열었다: 새 DB에서 코드를 보인다
    first.unmount()
    const b2 = await reopened(b, a.keyId, a.dek)
    expect(await recoveryCodePending(b2.db)).toBe(true)
    mount(b2)
    const codeBox = await screen.findByTestId('sync-recovery-code', {}, { timeout: 20_000 })
    const code = codeBox.textContent!
    expect(code).toMatch(/^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/)
    expect(screen.getByText(OLD_BACKUP_NOTICE)).toBeInTheDocument()
    // 새 복구 코드로 드라이브 DEK가 풀린다
    const vault = b.stored[b.stored.length - 1]
    expect(vault.keyId).toBe(a.keyId)
    const rraw = await recoveryKeyRaw(code, fromBase64(vault.recovery!.salt), vault.recovery!.iter)
    expect(unwrapDek(vault.recovery!, rraw, vault.keyId, 'recovery')).toEqual(a.dek)
    await user.click(screen.getByRole('button', { name: '적어 두었습니다' }))
    expect(b2.session.reopen).not.toHaveBeenCalled()
    expect(await screen.findByRole('heading', { name: '처음 합치기' })).toBeInTheDocument()
    await waitFor(async () => expect(await recoveryCodePending(b2.db)).toBe(false))
    expect(screen.queryByText(RECOVERY_PENDING_TEXT)).toBeNull()
    const table = await screen.findByRole('table', { name: '양쪽 자료 수' })
    await waitFor(() => expect(within(table).getByRole('row', { name: /학급/ })).toHaveTextContent(/학급\s*1\s*1/))
    await user.click(screen.getByRole('button', { name: '합치기' }))
    expect(await screen.findByText('처음 합치기를 마쳤습니다.', {}, { timeout: 15_000 })).toBeInTheDocument()
    expect((await getSyncState(b2.db)).firstMergeDone).toBe(true)
  }, 60_000)

  test('두 번째 PC(같은 열쇠): 안내(notice)와 양쪽 개수, 이 PC가 적으면 드라이브 자료로 바꾸기 권장', async () => {
    const user = userEvent.setup()
    const key = newDek()
    const a = await pc('A', PASS_A, key)
    await seed(a, 1); await seed(a, 2); await seed(a, 3)
    expect((await enableDirect(a, PASS_A)).kind).toBe('first-done')
    const b = await pc('B', PASS_A, key)
    mount(b)
    await startEnable(user, PASS_A)
    expect(await screen.findByRole('heading', { name: '처음 합치기' }, { timeout: 15_000 })).toBeInTheDocument()
    const table = await screen.findByRole('table', { name: '양쪽 자료 수' }, { timeout: 15_000 })
    expect(screen.getByText(OLD_BACKUP_NOTICE)).toBeInTheDocument()
    expect(within(table).getByRole('row', { name: /학급/ })).toHaveTextContent(/학급\s*0\s*3/)
    expect(screen.getByRole('button', { name: /^드라이브 자료로 바꾸기\(권장: / })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '합치기' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^드라이브 자료로 바꾸기/ }))
    expect(await screen.findByText('처음 합치기를 마쳤습니다.', {}, { timeout: 15_000 })).toBeInTheDocument()
    expect(await b.db.classes.count()).toBe(3)
  }, 60_000)
})

describe('EnableResult·ReplaceResult 갈래', () => {
  const counts = { local: { classes: 1, students: 2, records: 0, notes: 3 }, drive: { classes: 2, students: 30, records: 5, notes: 10 }, skipped: [] }
  const go = async (r: EnableResult) => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    hooks.enable = async () => r
    mount(a)
    await startEnable(user, PASS_A)
    return { user, a }
  }

  test('second-same-key: notice를 보이고 처음 합치기로', async () => {
    await go({ kind: 'second-same-key', counts, passChanged: true, notice: OLD_BACKUP_NOTICE })
    expect(await screen.findByText(OLD_BACKUP_NOTICE)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '처음 합치기' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^드라이브 자료로 바꾸기\(권장: 이 PC 자료가 더 적습니다\)$/ })).toBeInTheDocument()
  })

  test('final I1: second-rekeyed, counts null·경고: 곧바로 다시 열고(닫힌 옛 DB에 머물지 않음), 새 DB에서 코드와 경고를 보인다', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    const target = await pc('T', PASS_A)
    await markRecoveryPending(target.db)
    hooks.enable = async () => ({ kind: 'second-rekeyed', counts: null, recoveryCode: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE', dbName: target.db.name, keyId: target.keyId, oldDeleted: false, notice: OLD_BACKUP_NOTICE, reopen: true, warnings: ['old-db', 'counts'], dropped: { rows: 1, files: 2 } })
    const first = mount(a)
    await startEnable(user, PASS_A)
    await waitFor(() => expect(a.session.reopen).toHaveBeenCalledTimes(1))
    // 닫힌 옛 DB 위에서는 코드를 보이지 않는다(그 DB로는 PIN 잠금을 풀 수 없다)
    expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
    expect(heldRekey()).not.toBeNull()
    first.unmount()
    mount(target, { banners: true })
    const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
    expect(within(dlg).getByTestId('sync-recovery-code')).toHaveTextContent('AAAAA-BBBBB-CCCCC-DDDDD-EEEEE')
    expect(within(dlg).getByText(/예전 자료 정리는 다음에 Watson을 열 때 마칩니다/)).toBeInTheDocument()
    expect(within(dlg).getByText(/풀 수 없던 기록 1개/)).toBeInTheDocument()
    // 코드를 보이는 동안 '복구 코드를 보이지 못했다' 띠는 내지 않는다
    expect(screen.queryByText(RECOVERY_PENDING_TEXT)).toBeNull()
    await user.click(within(dlg).getByRole('button', { name: '적어 두었습니다' }))
    await waitFor(async () => expect(await recoveryCodePending(target.db)).toBe(false))
    expect(target.session.reopen).not.toHaveBeenCalled()
    expect(heldRekey()).toBeNull()
    expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
    await waitFor(() => expect(screen.queryByText(RECOVERY_PENDING_TEXT)).toBeNull())
  })

  test('store-uncertain: 곧바로 다시 열고, 다시 연 DB가 새 DB면 띠가 복구 코드를 보인 뒤 markRecoveryShown', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    const target = await pc('T', PASS_A)
    await markRecoveryPending(target.db)
    hooks.enable = async () => ({ kind: 'error', code: 'store-uncertain', recoveryCode: 'FFFFF-GGGGG-HHHHH-JJJJJ-KKKKK', dbName: target.db.name, reopen: true })
    const first = mount(a)
    await startEnable(user, PASS_A)
    await waitFor(() => expect(a.session.reopen).toHaveBeenCalledTimes(1))
    expect(hooks.log).toContain('resume:enable')
    first.unmount()
    // 다시 열었더니 vault가 새 DB를 가리켰다
    mount(target, { banners: true })
    const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
    expect(within(dlg).getByTestId('sync-recovery-code')).toHaveTextContent('FFFFF-GGGGG-HHHHH-JJJJJ-KKKKK')
    expect(await recoveryCodePending(target.db)).toBe(true)
    await user.click(within(dlg).getByRole('button', { name: '적어 두었습니다' }))
    await waitFor(async () => expect(await recoveryCodePending(target.db)).toBe(false))
    expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
  })

  test('no-root-visible: NO_ROOT_TEXT, 확인하면 confirmNewRoot로 다시', async () => {
    const calls: Record<string, unknown>[] = []
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    hooks.enable = async (p) => { calls.push(p); return calls.length === 1 ? { kind: 'error', code: 'no-root-visible' } : { kind: 'first-done' } }
    mount(a)
    await startEnable(user, PASS_A)
    expect(await screen.findByRole('alert')).toHaveTextContent(NO_ROOT_TEXT)
    await user.click(screen.getByRole('button', { name: '새 드라이브 폴더 만들기' }))
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]).toMatchObject({ confirmNewRoot: true, passphrase: PASS_A })
    expect(calls[0].confirmNewRoot).toBeUndefined()
  })

  test('recreate-key: 문구와 열쇠 파일 다시 만들기 → recreateKeyFile(같은 암호구)', async () => {
    const user = userEvent.setup()
    let got: Record<string, unknown> | undefined
    hooks.recreate = async (p) => { got = p; return { kind: 'second-same-key', counts, passChanged: false } }
    await go({ kind: 'recreate-key' })
    expect(await screen.findByText(RECREATE_KEY_TEXT)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '열쇠 파일 다시 만들기' }))
    expect(await screen.findByRole('heading', { name: '처음 합치기' })).toBeInTheDocument()
    expect(got).toMatchObject({ passphrase: PASS_A })
  })

  test('drive 오류는 syncErrorText', async () => {
    await go({ kind: 'error', code: 'drive', drive: 'offline' })
    expect(await screen.findByText(syncErrorText('offline'))).toBeInTheDocument()
  })

  test('drive 오류에 자세한 이유가 있으면 함께 보인다', async () => {
    await go({ kind: 'error', code: 'drive', drive: 'permission', driveDetail: 'HTTP 403 · insufficientPermissions' })
    expect(await screen.findByText(`${syncErrorText('permission')} (자세히: HTTP 403 · insufficientPermissions)`)).toBeInTheDocument()
  })

  test('peer-unreadable(바꾸기)·no-drive-data·merge 실패 문구', async () => {
    const results: ReplaceResult[] = [
      { kind: 'error', code: 'peer-unreadable', skipped: [{ deviceId: 'd1', reason: 'newer-format' }] },
      { kind: 'error', code: 'no-drive-data', skipped: [] },
    ]
    hooks.firstMerge = async () => results.shift()!
    const { user } = await go({ kind: 'second-same-key', counts, passChanged: false })
    await user.click(await screen.findByRole('button', { name: /^드라이브 자료로 바꾸기/ }))
    expect(await screen.findByText(ENABLE_ERROR_TEXT['peer-unreadable'])).toBeInTheDocument()
    expect(screen.getByText(new RegExp(syncErrorText('newer-format').replace(/[.]/g, '\\.')))).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^드라이브 자료로 바꾸기/ }))
    expect(await screen.findByText(ENABLE_ERROR_TEXT['no-drive-data'])).toBeInTheDocument()
  })

  test('처음 합치기 화면의 열지 못한 기기·드라이브 못 읽음', async () => {
    await go({ kind: 'second-same-key', counts: { ...counts, drive: null, skipped: [{ deviceId: 'd1', reason: 'key-mismatch' }] }, passChanged: false })
    expect(await screen.findByText('드라이브 자료를 읽지 못했습니다.')).toBeInTheDocument()
    expect(screen.getByText(/열지 못한 기기 자료 1개/)).toBeInTheDocument()
  })
})

describe('켜져 있을 때', () => {
  async function on(over: Parameters<typeof setSyncState>[1] = {}) {
    const a = await pc('A', PASS_A)
    const me = (await getSyncState(a.db)).deviceId
    await setSyncState(a.db, {
      enabled: true, firstMergeDone: true, rootId: 'root-xxxxxxxxxx', deviceName: '가상PC',
      lastOk: '2026-11-30T01:02:00.000Z', lastError: null,
      devices: [
        { deviceId: me, deviceName: '가상PC', modifiedTime: '2026-11-30T01:02:00.000Z', stale: false, mine: true },
        { deviceId: 'dev-home', deviceName: '집PC', modifiedTime: '2026-11-29T09:00:00.000Z', stale: false, mine: false },
        { deviceId: 'dev-old', deviceName: '옛PC', modifiedTime: '2026-05-01T09:00:00.000Z', stale: true, mine: false },
      ],
      ...over,
    })
    hooks.checkKey = async () => ({ needPass: false })
    return a
  }

  test('마지막 동기화·지금 동기화(requestSync)·기기 목록(이 PC·오래됨)', async () => {
    const user = userEvent.setup()
    const a = await on()
    mount(a)
    expect(await screen.findByText(/마지막 동기화: 2026/)).toBeInTheDocument()
    const list = screen.getByRole('list', { name: '기기 목록' })
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent('가상PC')
    expect(items[0]).toHaveTextContent('이 PC')
    expect(within(items[0]).queryByRole('button')).toBeNull()
    expect(items[2]).toHaveTextContent('오래됨')
    await user.click(screen.getByRole('button', { name: '지금 동기화' }))
    expect(hooks.log).toContain('request')
  })

  test('이 기기 빼기 → 확인 → removeDevice', async () => {
    const user = userEvent.setup()
    const a = await on()
    let got: Record<string, unknown> | undefined
    hooks.removeDevice = async (p) => { got = p; await setSyncState(a.db, { devices: (await getSyncState(a.db)).devices!.filter((d) => d.deviceId !== 'dev-home') }); return 1 }
    mount(a)
    await user.click(await screen.findByRole('button', { name: '이 기기 빼기: 집PC' }))
    expect(screen.getByText(/타사 액세스/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '빼기' }))
    await waitFor(() => expect(got).toMatchObject({ deviceId: 'dev-home' }))
    await waitFor(() => expect(screen.queryByText('집PC')).toBeNull())
  })

  test('이 PC 연결 끊기 → 확인 → disconnect(동기화 멈춤 안에서) → 꺼짐, 드라이브에서 못 지웠으면 안내', async () => {
    const user = userEvent.setup()
    const a = await on()
    hooks.disconnect = async () => { await a.db.meta.delete('sync'); return { remoteDeleted: false } }
    mount(a)
    await user.click(await screen.findByRole('button', { name: '이 PC 연결 끊기' }))
    await user.click(screen.getByRole('button', { name: '끊기' }))
    expect(await screen.findByText(/다른 PC의 기기 목록에서 이 기기를 빼세요/)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '여러 PC 동기화 켜기' })).toBeInTheDocument()
    expect(hooks.log.indexOf('pause:disconnect')).toBeLessThan(hooks.log.indexOf('disconnect'))
    expect(hooks.log).toContain('resume:disconnect')
  })

  test('최근 오류의 자세한 이유: 이번 실행에서 난 것만 보인다', async () => {
    const at = '2026-11-30T02:00:00.000Z'
    noteSyncError(at, new GoogleApiError(403, 'insufficientPermissions', 'x'))
    const a = await on({ lastError: { code: 'permission', at } })
    mount(a)
    expect(await screen.findByText('HTTP 403 · insufficientPermissions')).toBeInTheDocument()
    expect(screen.getByText('자세히')).toBeInTheDocument()
  })

  test('최근 오류 stale-self → 드라이브 자료로 바꾸기(replaceWithDrive, 동기화 멈춤 안에서)', async () => {
    const user = userEvent.setup()
    const a = await on({ lastError: { code: 'stale-self', at: '2026-11-30T02:00:00.000Z' } })
    hooks.replace = async () => { await setSyncState(a.db, { lastError: null }); return { kind: 'done', sync: { ok: true, pulled: 1, merged: 3, conflicts: 0, uploaded: 1, files: { up: 0, down: 0 }, warnings: [], rootSwitched: false } } }
    mount(a)
    expect(await screen.findByText(new RegExp(`최근 오류.*${syncErrorText('stale-self').slice(0, 20)}`))).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '드라이브 자료로 바꾸기' }))
    await user.click(screen.getByRole('button', { name: '바꾸기' }))
    expect(await screen.findByText('드라이브 자료로 바꿨습니다.')).toBeInTheDocument()
    expect(hooks.log.indexOf('pause:replace')).toBeLessThan(hooks.log.indexOf('replace'))
    expect(hooks.log).toContain('resume:replace')
  })

  test('복구 코드 대기 중이면 RECOVERY_PENDING_TEXT, 다시 만들기 → 새 코드로 vault recovery를 감싸 store, 본 뒤 markRecoveryShown', async () => {
    const user = userEvent.setup()
    const a = await on()
    await markRecoveryPending(a.db)
    const before = a.session.current()
    mount(a)
    expect(await screen.findByText(RECOVERY_PENDING_TEXT)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '복구 코드 다시 만들기' }))
    await user.click(screen.getByRole('button', { name: '만들기' }))
    const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
    const code = within(dlg).getByTestId('sync-recovery-code').textContent!
    const v = a.stored[a.stored.length - 1]
    expect(v.keyId).toBe(a.keyId)
    expect(v.dbName).toBe(before.dbName)
    expect(v.pass).toEqual(before.pass)
    const raw = await recoveryKeyRaw(code, fromBase64(v.recovery!.salt), v.recovery!.iter)
    expect(unwrapDek(v.recovery!, raw, a.keyId, 'recovery')).toEqual(a.dek)
    expect(await recoveryCodePending(a.db)).toBe(true)
    await user.click(within(dlg).getByRole('button', { name: '적어 두었습니다' }))
    await waitFor(async () => expect(await recoveryCodePending(a.db)).toBe(false))
    await waitFor(() => expect(screen.queryByText(RECOVERY_PENDING_TEXT)).toBeNull())
  })

  test('다른 PC가 암호구를 바꿨으면 KEY_CHANGED_TEXT와 입력', async () => {
    const a = await on()
    hooks.checkKey = async () => ({ needPass: true })
    mount(a)
    expect(await screen.findByText(KEY_CHANGED_TEXT)).toBeInTheDocument()
    expect(screen.getByLabelText('새 드라이브 암호구')).toBeInTheDocument()
  })

  test('켜졌지만 처음 합치기 전이면 처음 합치기 화면(개수는 드라이브에서 다시 센다)', async () => {
    const a = await pc('A', PASS_A)
    await seed(a, 1)
    expect((await enableDirect(a, PASS_A)).kind).toBe('first-done')
    await setSyncState(a.db, { firstMergeDone: false })
    mount(a)
    expect(await screen.findByRole('heading', { name: '처음 합치기' })).toBeInTheDocument()
    const table = await screen.findByRole('table', { name: '양쪽 자료 수' })
    await waitFor(() => expect(within(table).getByRole('row', { name: /학급/ })).toHaveTextContent(/학급\s*1\s*0/))
  }, 30_000)
})

describe('fix 1: 막기와 화면 이동', () => {
  function Shell({ p, show }: { p: PC; show: boolean }) {
    return (
      <MemoryRouter initialEntries={['/settings?tab=google']}>
        <AppProviders db={p.db} fs={createMemoryFsAdapter()}>
          <VaultSessionContext.Provider value={p.session}>
            <SyncBlockHost />
            <div className="layout" data-testid="shell">{show && <SyncSection />}</div>
          </VaultSessionContext.Provider>
        </AppProviders>
      </MemoryRouter>
    )
  }

  test('I1(S8)+final I1: 다시 암호화 중에 설정 화면이 사라져도 곧바로 다시 열고, 새 DB에서 코드를 보인 뒤 그 DB에 markRecoveryShown', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    const target = await pc('T', PASS_A)
    await markRecoveryPending(target.db)
    const gate = deferred()
    hooks.enable = async () => {
      await gate.p
      return { kind: 'second-rekeyed', counts: null, recoveryCode: 'LLLLL-MMMMM-NNNNN-PPPPP-QQQQQ', dbName: target.db.name, keyId: target.keyId, oldDeleted: true, notice: OLD_BACKUP_NOTICE, reopen: true, warnings: [], dropped: { rows: 0, files: 0 } }
    }
    const r = render(<Shell p={a} show />)
    await startEnable(user, PASS_A)
    expect(await screen.findByRole('dialog', { name: '동기화 작업 중' })).toBeInTheDocument()
    // 막는 동안 앱 틀은 inert
    expect(screen.getByTestId('shell')).toHaveAttribute('inert')
    // 키보드로 다른 화면에 갔다(설정이 사라짐)
    r.rerender(<Shell p={a} show={false} />)
    gate.release()
    // 설정 화면이 없어도 곧바로 다시 연다(닫힌 옛 DB 위에 머물지 않는다)
    await waitFor(() => expect(a.session.reopen).toHaveBeenCalledTimes(1))
    expect(getSyncBlock()).toBeNull()
    expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
    expect(screen.getByTestId('shell')).toHaveAttribute('inert') // 다시 열릴 때까지 막는다
    expect(hooks.log).toContain('resume:enable')
    r.unmount()
    // 다시 연 새 DB: 코드를 보이는 동안 막고, 확인하면 이 DB에서 표시를 지우고 풀어 준다
    render(<Shell p={target} show={false} />)
    const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
    expect(within(dlg).getByTestId('sync-recovery-code')).toHaveTextContent('LLLLL-MMMMM-NNNNN-PPPPP-QQQQQ')
    expect(within(dlg).getByText(OLD_BACKUP_NOTICE)).toBeInTheDocument()
    expect(screen.getByTestId('shell')).toHaveAttribute('inert')
    await user.click(within(dlg).getByRole('button', { name: '적어 두었습니다' }))
    await waitFor(async () => expect(await recoveryCodePending(target.db)).toBe(false))
    expect(target.session.reopen).not.toHaveBeenCalled()
    expect(heldRekey()).toBeNull()
    expect(screen.getByTestId('shell')).not.toHaveAttribute('inert')
  })

  test('final I1: 다시 연 DB가 새 DB도 옛 DB도 아니면 맡긴 코드를 버리고 앱을 막지 않는다', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    const other = await pc('O', PASS_A)
    hooks.enable = async () => ({ kind: 'second-rekeyed', counts: null, recoveryCode: 'XXXXX-YYYYY-ZZZZZ-22222-33333', dbName: 'watson-elsewhere', keyId: 'k9', oldDeleted: true, notice: OLD_BACKUP_NOTICE, reopen: true, warnings: [], dropped: { rows: 0, files: 0 } })
    const r = render(<Shell p={a} show />)
    await startEnable(user, PASS_A)
    await waitFor(() => expect(a.session.reopen).toHaveBeenCalledTimes(1))
    r.unmount()
    render(<Shell p={other} show={false} />)
    await waitFor(() => expect(heldRekey()).toBeNull())
    expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
    expect(screen.getByTestId('shell')).not.toHaveAttribute('inert')
  })

  test('m1: store-uncertain 뒤 옛 DB로 다시 열렸으면 이유를 띠로 알린다', async () => {
    const user = userEvent.setup()
    const a = await pc('A', PASS_A)
    hooks.enable = async () => ({ kind: 'error', code: 'store-uncertain', recoveryCode: 'RRRRR-SSSSS-TTTTT-UUUUU-VVVVV', dbName: 'watson-other', reopen: true })
    const first = mount(a)
    await startEnable(user, PASS_A)
    await waitFor(() => expect(a.session.reopen).toHaveBeenCalledTimes(1))
    first.unmount()
    mount(a, { banners: true })
    expect(await screen.findByText(/동기화를 켜지 못했습니다/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
  })

  test('m5: 띠와 설정이 함께 있어도 열쇠 바뀜은 한 번만 본다', async () => {
    const a = await pc('A', PASS_A)
    await setSyncState(a.db, { enabled: true, firstMergeDone: true, rootId: 'root-xxxxxxxxxx', deviceName: '가상PC' })
    hooks.checkKey = async () => ({ needPass: true })
    mount(a, { banners: true })
    await waitFor(() => expect(screen.getAllByText(KEY_CHANGED_TEXT)).toHaveLength(2))
    await new Promise((r) => setTimeout(r, 100))
    expect(hooks.log.filter((x) => x === 'checkKey')).toHaveLength(1)
  })
})

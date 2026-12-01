import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createDb, type AppDB } from '../lib/db/schema'
import { createMemoryFsAdapter } from '../lib/fs/memory'
import { AppProviders } from '../app/context'
import { setSyncState } from '../lib/sync/state'
import { newRecord } from '../lib/db/records'
import { createNote } from '../lib/notes/notes'
import { VaultSessionContext, type VaultSession } from '../lib/vault/rewrapContext'
import { KEY_CHANGED_TEXT, OLD_BACKUP_NOTICE, RECOVERY_PENDING_TEXT, REKEY_NEEDED_TEXT, RECREATE_KEY_TEXT, WRONG_DRIVE_PASS, markRecoveryPending } from '../lib/sync/enable'
import { syncWarningText } from '../lib/sync/syncOnce'
import type { SyncRunEvent } from '../lib/sync/runner'

const bus = vi.hoisted(() => ({ cbs: new Set<(e: unknown) => void>(), last: { state: 'idle' } as unknown, log: [] as string[] }))
const hooks = vi.hoisted(() => ({ check: null as null | (() => Promise<unknown>), apply: null as null | ((p: { pass: string }) => Promise<unknown>) }))
vi.mock('../lib/sync/runner', async (orig) => ({
  ...(await orig<object>()),
  onSyncState: (cb: (e: unknown) => void) => { bus.cbs.add(cb); return () => void bus.cbs.delete(cb) },
  getSyncRunState: () => bus.last,
  pauseSync: async (r: string) => { bus.log.push('pause:' + r) },
  resumeSync: (r: string) => { bus.log.push('resume:' + r) },
}))
vi.mock('../lib/sync/enable', async (orig) => {
  const m = await orig<typeof import('../lib/sync/enable')>()
  return {
    ...m,
    checkKeyChange: vi.fn(async () => (hooks.check ? hooks.check() : { needPass: false })),
    applyNewPass: vi.fn(async (p: { pass: string }) => { bus.log.push('apply'); return hooks.apply!(p) }),
  }
})
import SyncBanners from './SyncBanners'

const emit = (e: SyncRunEvent) => act(() => { bus.last = e; for (const cb of bus.cbs) cb(e) })
beforeEach(() => {
  ;(globalThis as { desktop?: unknown }).desktop = { google: { api: vi.fn(), uploadResumable: vi.fn(), download: vi.fn() } }
  bus.log = []
})
afterEach(() => {
  delete (globalThis as { desktop?: unknown }).desktop
  bus.last = { state: 'idle' }
  bus.cbs.clear()
  hooks.check = null
  hooks.apply = null
})

const session = { dek: new Uint8Array(32), keyId: 'k', dbName: 'x', current: () => ({}) } as unknown as VaultSession
const mount = (db: AppDB) =>
  render(
    <MemoryRouter>
      <AppProviders db={db} fs={createMemoryFsAdapter()}>
        <VaultSessionContext.Provider value={session}>
          <SyncBanners />
        </VaultSessionContext.Provider>
      </AppProviders>
    </MemoryRouter>,
  )
async function onDb() {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true, rootId: 'root-xxxxxxxxxx' })
  return db
}
const ok = { ok: true, pulled: 1, merged: 0, conflicts: 0, uploaded: 0, files: { up: 0, down: 0 }, rootSwitched: false }

test('동기화가 꺼져 있으면 띠가 없다(충돌 사본이 있어도)', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await db.notes.put({ ...(await createNote(db)), id: 'conflict:n1:abc', conflict_of: 'n1' } as never)
  mount(db)
  await new Promise((r) => setTimeout(r, 80))
  expect(screen.queryByText(/충돌 사본/)).toBeNull()
})

test('충돌 사본 n개(노트·누가기록, 지운 것 빼고) → 노트함 링크', async () => {
  const db = await onDb()
  const n = await createNote(db)
  await db.notes.bulkPut([
    { ...n, id: 'conflict:n1:aaa', conflict_of: 'n1' },
    { ...n, id: 'conflict:n2:bbb', conflict_of: 'n2' },
    { ...n, id: 'conflict:n3:ccc', conflict_of: 'n3', deleted: true },
  ] as never)
  await db.counseling_logs.put({ ...newRecord({ student_id: 's', date: '2026-11-30', place: '', content: '', nuga_text: '', nuga_status: '미정리', nuga_entered_at: null }), id: 'conflict:c1:ddd', conflict_of: 'c1' } as never)
  mount(db)
  expect(await screen.findByText(/충돌 사본 3개/)).toBeInTheDocument()
  expect(screen.getByRole('link', { name: '노트함에서 보기' })).toHaveAttribute('href', '/notes?group=conflict')
})

test('학급이 둘 생겼습니다(같은 학년도·학년·반)', async () => {
  const db = await onDb()
  await db.classes.bulkPut([
    newRecord({ school_year: 2026, grade: 1, class_no: 3 }),
    newRecord({ school_year: 2026, grade: 1, class_no: 3 }),
  ] as never)
  mount(db)
  expect(await screen.findByText(syncWarningText('class-duplicate'))).toBeInTheDocument()
})

test('시계 경고: 받은 at이 하루 넘게 앞선 기기(동기화 결과의 clock-ahead)', async () => {
  const db = await onDb()
  mount(db)
  await waitFor(() => expect(bus.cbs.size).toBeGreaterThan(0))
  emit({ state: 'idle', result: { ...ok, warnings: ['clock-ahead:집PC'] } })
  expect(await screen.findByText(syncWarningText('clock-ahead:집PC'))).toBeInTheDocument()
  // 아무것도 받지 않은 다음 실행에서는 그대로, 받았는데 경고가 없으면 사라진다
  emit({ state: 'idle', result: { ...ok, pulled: 0, warnings: [] } })
  expect(screen.getByText(syncWarningText('clock-ahead:집PC'))).toBeInTheDocument()
  emit({ state: 'idle', result: { ...ok, pulled: 1, warnings: [] } })
  await waitFor(() => expect(screen.queryByText(/시계가 하루 넘게/)).toBeNull())
})

test('다른 PC에서 백업 암호구를 바꿨습니다 → 입력, 틀리면 WRONG_DRIVE_PASS, 맞으면 notice', async () => {
  const user = userEvent.setup()
  const db = await onDb()
  hooks.check = async () => ({ needPass: true })
  hooks.apply = async ({ pass }) => { if (pass !== '새가상암호구-2026') throw new Error(WRONG_DRIVE_PASS); hooks.check = async () => ({ needPass: false }); return { notice: OLD_BACKUP_NOTICE } }
  mount(db)
  expect(await screen.findByText(KEY_CHANGED_TEXT)).toBeInTheDocument()
  await user.type(screen.getByLabelText('새 드라이브 암호구'), '틀린암호구')
  await user.click(screen.getByRole('button', { name: '확인' }))
  expect(await screen.findByText(WRONG_DRIVE_PASS)).toBeInTheDocument()
  await user.clear(screen.getByLabelText('새 드라이브 암호구'))
  await user.type(screen.getByLabelText('새 드라이브 암호구'), '새가상암호구-2026')
  await user.click(screen.getByRole('button', { name: '확인' }))
  expect(await screen.findByText(OLD_BACKUP_NOTICE)).toBeInTheDocument()
  expect(screen.queryByText(KEY_CHANGED_TEXT)).toBeNull()
  expect(bus.log).toEqual(['pause:rekey', 'apply', 'resume:rekey', 'pause:rekey', 'apply', 'resume:rekey'])
})

test('동기화가 끝날 때마다 열쇠 바뀜을 다시 본다', async () => {
  const db = await onDb()
  mount(db)
  await waitFor(() => expect(bus.cbs.size).toBeGreaterThan(0))
  hooks.check = async () => ({ needPass: true })
  emit({ state: 'idle', result: { ...ok, warnings: [] } })
  expect(await screen.findByText(KEY_CHANGED_TEXT)).toBeInTheDocument()
})

test('열쇠 파일 없음·다른 열쇠는 설정으로 이끈다', async () => {
  const db = await onDb()
  hooks.check = async () => ({ needPass: false, missing: true })
  const r = mount(db)
  expect(await screen.findByText(RECREATE_KEY_TEXT)).toBeInTheDocument()
  r.unmount()
  hooks.check = async () => ({ needPass: false, rekey: true })
  mount(db)
  expect(await screen.findByText(REKEY_NEEDED_TEXT)).toBeInTheDocument()
})

test('복구 코드를 아직 못 보였으면 RECOVERY_PENDING_TEXT → 설정으로', async () => {
  const db = await onDb()
  await markRecoveryPending(db)
  mount(db)
  expect(await screen.findByText(RECOVERY_PENDING_TEXT)).toBeInTheDocument()
  expect(screen.getByRole('link', { name: '설정으로 이동' })).toHaveAttribute('href', '/settings?tab=google&section=sync')
})

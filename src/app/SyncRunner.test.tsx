import { render } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createDb } from '../lib/db/schema'
import { createMemoryFsAdapter } from '../lib/fs/memory'
import { setSyncState } from '../lib/sync/state'
import { AppProviders } from './context'
import { VaultSessionContext, type VaultSession } from '../lib/vault/rewrapContext'

const stop = vi.fn()
const start = vi.fn(() => stop)
vi.mock('../lib/sync/runner', () => ({ startSyncRunner: (...a: unknown[]) => (start as (...x: unknown[]) => unknown)(...a) }))
vi.mock('../lib/google/google', async (orig) => ({ ...(await orig<object>()), getGoogle: () => ({}) }))
vi.mock('../lib/sync/driveStore', () => ({ createDriveStore: () => ({}) }))
import SyncRunner from './SyncRunner'

const session = { dek: new Uint8Array(32), keyId: 'k', dbName: 'x' } as unknown as VaultSession
const mount = (db = createDb('t-' + crypto.randomUUID()), s: VaultSession | null = session) =>
  render(<AppProviders db={db} fs={createMemoryFsAdapter()}><VaultSessionContext.Provider value={s}><SyncRunner /></VaultSessionContext.Provider></AppProviders>)
afterEach(() => { start.mockClear(); stop.mockClear() })

test('켜져 있고 첫 합치기 끝났으면 시작, 언마운트하면 정리', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true })
  const r = mount(db)
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
  r.unmount()
  expect(stop).toHaveBeenCalledTimes(1)
})

test('켜져 있어도 첫 합치기 전이면 시작하지 않는다', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: false })
  mount(db)
  await new Promise((r) => setTimeout(r, 100))
  expect(start).not.toHaveBeenCalled()
})

test('세션이 없으면(웹) 시작하지 않는다', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true })
  mount(db, null)
  await new Promise((r) => setTimeout(r, 100))
  expect(start).not.toHaveBeenCalled()
})

test('나중에 켜지면 시작한다', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  mount(db)
  await new Promise((r) => setTimeout(r, 100))
  expect(start).not.toHaveBeenCalled()
  await setSyncState(db, { enabled: true, firstMergeDone: true })
  await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1), { timeout: 3000 })
})

test('I1: 첫 동기화에 백업 폴더가 준비돼 있으면 합치기 전에 백업 1개, 폴더 없으면 오류 없이 건너뜀', async () => {
  const { createMemoryFolder } = await import('../lib/fs/memory')
  const { setupPassphrase } = await import('../lib/backup/service')
  const mk = async (folder?: ReturnType<typeof createMemoryFolder>) => {
    const db = createDb('t-' + crypto.randomUUID())
    await setupPassphrase(db, '우리반암호구2026', { iterations: 1000 })
    await setSyncState(db, { enabled: true, firstMergeDone: true })
    start.mockClear()
    render(<AppProviders db={db} fs={createMemoryFsAdapter(folder)}><VaultSessionContext.Provider value={session}><SyncRunner /></VaultSessionContext.Provider></AppProviders>)
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    return (start.mock.calls[0] as unknown as [{ safetyBackup: () => Promise<void> }])[0].safetyBackup
  }
  const folder = createMemoryFolder()
  await (await mk(folder))()
  expect(await folder.listFiles()).toHaveLength(1)
  await expect((await mk())()).resolves.toBeUndefined()
})

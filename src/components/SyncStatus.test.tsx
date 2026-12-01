import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, expect, test, vi } from 'vitest'
import { createDb } from '../lib/db/schema'
import { createMemoryFsAdapter } from '../lib/fs/memory'
import { AppProviders } from '../app/context'
import { setSyncState } from '../lib/sync/state'
import { VaultSessionContext, type VaultSession } from '../lib/vault/rewrapContext'
import type { SyncRunEvent } from '../lib/sync/runner'

const bus = vi.hoisted(() => ({ cbs: new Set<(e: unknown) => void>(), last: { state: 'idle' } as unknown }))
vi.mock('../lib/sync/runner', async (orig) => ({
  ...(await orig<object>()),
  onSyncState: (cb: (e: unknown) => void) => { bus.cbs.add(cb); return () => void bus.cbs.delete(cb) },
  getSyncRunState: () => bus.last,
}))
import SyncStatus from './SyncStatus'

const emit = (e: SyncRunEvent) => act(() => { bus.last = e; for (const cb of bus.cbs) cb(e) })
afterEach(() => { bus.last = { state: 'idle' }; bus.cbs.clear() })

const session = { dek: new Uint8Array(32), keyId: 'k', dbName: 'x' } as unknown as VaultSession
function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname + l.search}</div>
}
const mount = (db = createDb('t-' + crypto.randomUUID()), s: VaultSession | null = session) =>
  render(
    <MemoryRouter initialEntries={['/']}>
      <AppProviders db={db} fs={createMemoryFsAdapter()}>
        <VaultSessionContext.Provider value={s}>
          <SyncStatus />
          <Where />
        </VaultSessionContext.Provider>
      </AppProviders>
    </MemoryRouter>,
  )

test('동기화가 꺼져 있으면 아무것도 없다', async () => {
  mount()
  await new Promise((r) => setTimeout(r, 50))
  expect(screen.queryByText(/동기화/)).toBeNull()
})

test('세션이 없으면(웹) 아무것도 없다', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true })
  mount(db, null)
  await new Promise((r) => setTimeout(r, 50))
  expect(screen.queryByText(/동기화/)).toBeNull()
})

test('동기화됨 → 동기화 중… → 동기화 오류(누르면 설정 동기화로)', async () => {
  const user = userEvent.setup()
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true, lastOk: '2026-11-30T01:00:00.000Z' })
  mount(db)
  expect(await screen.findByText('동기화됨')).toBeInTheDocument()
  emit({ state: 'running' })
  expect(await screen.findByText('동기화 중…')).toBeInTheDocument()
  emit({ state: 'error', result: { ok: false, error: 'offline', pulled: 0, merged: 0, conflicts: 0, uploaded: 0, files: { up: 0, down: 0 }, warnings: [], rootSwitched: false } })
  await user.click(await screen.findByRole('button', { name: '동기화 오류' }))
  expect(screen.getByTestId('where')).toHaveTextContent('/settings?tab=google&section=sync')
  emit({ state: 'idle' })
  expect(await screen.findByText('동기화됨')).toBeInTheDocument()
})

test('저장된 최근 오류가 있으면(이번 실행 전) 동기화 오류', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true, lastError: { code: 'stale-self', at: '2026-11-30T01:00:00.000Z' } })
  mount(db)
  expect(await screen.findByRole('button', { name: '동기화 오류' })).toBeInTheDocument()
})

test('켜졌지만 처음 합치기 전이면 설정으로 이끈다', async () => {
  const user = userEvent.setup()
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: false })
  mount(db)
  await user.click(await screen.findByRole('button', { name: '처음 합치기 필요' }))
  expect(screen.getByTestId('where')).toHaveTextContent('/settings?tab=google&section=sync')
})

test('m2: 실패 이벤트 뒤 바꾸기·처음 합치기가 성공해 lastOk가 더 늦고 오류가 없으면 동기화됨', async () => {
  const db = createDb('t-' + crypto.randomUUID())
  await setSyncState(db, { enabled: true, firstMergeDone: true, lastOk: '2026-11-30T01:00:00.000Z' })
  mount(db)
  await screen.findByText('동기화됨')
  emit({ state: 'error', error: new Error('sync-timeout') })
  expect(await screen.findByRole('button', { name: '동기화 오류' })).toBeInTheDocument()
  await new Promise((r) => setTimeout(r, 5))
  await setSyncState(db, { lastOk: new Date().toISOString(), lastError: null })
  expect(await screen.findByText('동기화됨')).toBeInTheDocument()
})

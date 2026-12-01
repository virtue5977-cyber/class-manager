// S8 fix 2 (N1): 동기화 막기 자리는 PIN 잠금 아래에 있어야 한다(복구 코드가 잠금 뒤로 새지 않고, PIN 칸 포커스를 빼앗지 않게).
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { createDb } from '../lib/db/schema'
import { createMemoryFsAdapter } from '../lib/fs/memory'
import { setPin } from '../lib/pin'
import { markRecoveryPending, recoveryCodePending } from '../lib/sync/enable'
import { PIN_READ_FAILED } from './PinGate'
import { VaultSessionContext, type VaultSession } from '../lib/vault/rewrapContext'
import { clearRekey, holdRekey, setSyncBlock, setSyncBlockProgress } from '../lib/sync/syncBlock'
import App from '../App'

afterEach(() => { clearRekey(); setSyncBlock(null) })

const CODE = 'WWWWW-XXXXX-YYYYY-ZZZZZ-22222'
const tick = (done: number) => act(() => setSyncBlockProgress({ table: 'students', done, total: 10, overall: { done, total: 10 } }))

test('N1: PIN 잠금 중에는 막기 창·복구 코드가 잠금 아래(inert·읽히지 않음)에 있고 PIN 칸 포커스를 빼앗지 않는다; 풀면 코드가 돌아오고 확인하면 이 DB에 markRecoveryShown(다시 열지 않음)', async () => {
  const user = userEvent.setup()
  const db = createDb('test-' + crypto.randomUUID())
  await setPin(db, '2468', 10)
  await markRecoveryPending(db)
  const session = { dek: new Uint8Array(32), keyId: 'k', dbName: db.name, current: () => ({}), store: async () => true, status: async () => ({ state: 'ok' }), reopen: vi.fn() }
  render(
    <VaultSessionContext.Provider value={session as unknown as VaultSession}>
      <App db={db} fs={createMemoryFsAdapter()} />
    </VaultSessionContext.Provider>,
  )
  const pin = await screen.findByLabelText('PIN')
  pin.focus()
  expect(document.activeElement).toBe(pin)
  // 잠긴 동안 다시 암호화가 시작된다(막기 시작)
  act(() => setSyncBlock('동기화를 켜는 중…'))
  expect(document.activeElement).toBe(pin)
  // 다시 암호화 진행이 이어져도 PIN 칸에 그대로
  tick(1); tick(2); tick(3)
  expect(document.activeElement).toBe(pin)
  expect(screen.queryByRole('dialog', { name: '동기화 작업 중' })).toBeNull()
  // 작업이 끝나 복구 코드가 기다린다(잠금은 그대로)
  act(() => {
    holdRekey({ recoveryCode: CODE, dbName: db.name, notice: '이전 백업 파일은 이전 암호구로 열립니다', warnings: [], dropped: { rows: 0, files: 0 } })
    setSyncBlock(null)
  })
  expect(document.activeElement).toBe(pin)
  expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
  expect(screen.queryByRole('button', { name: '파일로 저장' })).toBeNull()
  expect(screen.queryByRole('button', { name: '인쇄' })).toBeNull()
  const codeEl = screen.queryByText(CODE)
  if (codeEl) expect(codeEl.closest('[inert]')).not.toBeNull()
  // 잠금을 풀면 코드 창이 돌아오고, 확인하면 이 DB에서 표시를 지운다
  await user.type(pin, '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
  expect(dlg).toHaveTextContent(CODE)
  await user.click(screen.getByRole('button', { name: '적어 두었습니다' }))
  await waitFor(async () => expect(await recoveryCodePending(db)).toBe(false))
  expect(session.reopen).not.toHaveBeenCalled()
}, 30_000)

// final review I1 장면 A: 다시 암호화 중에 PIN으로 잠갔다 → 옛 DB가 닫혔다 → 곧바로 새 DB로 다시 열린다 → 새 DB의 PIN으로 풀리고 코드를 본다.
test('final I1: 잠긴 채 다시 암호화가 끝나도 막다른 잠금이 되지 않는다(닫힌 옛 DB는 안내, 다시 연 새 DB에서 PIN으로 풀고 코드를 확인)', async () => {
  const user = userEvent.setup()
  const oldDb = createDb('test-old-' + crypto.randomUUID())
  const newDb = createDb('test-new-' + crypto.randomUUID())
  await setPin(oldDb, '2468', 10)
  await setPin(newDb, '2468', 10) // 다시 암호화는 device_local(PIN)을 새 DB로 옮긴다
  await markRecoveryPending(newDb)
  const sess = (db: { name: string }) => ({ dek: new Uint8Array(32), keyId: 'k', dbName: db.name, current: () => ({}), store: async () => true, status: async () => ({ state: 'ok' }), reopen: vi.fn() })
  const oldSession = sess(oldDb)
  const first = render(
    <VaultSessionContext.Provider value={oldSession as unknown as VaultSession}>
      <App db={oldDb} fs={createMemoryFsAdapter()} />
    </VaultSessionContext.Provider>,
  )
  const pin = await screen.findByLabelText('PIN')
  // 다시 암호화는 몇 분 걸린다: 앱 시작 때의 읽기가 끝난 뒤에 옛 DB가 닫힌다
  await act(async () => { await new Promise((r) => setTimeout(r, 300)) })
  // 잠긴 동안 다시 암호화가 끝났다: 코드는 맡기고 옛 DB는 닫혔다
  act(() => {
    holdRekey({ recoveryCode: CODE, dbName: newDb.name, from: oldDb, notice: '이전 백업 파일은 이전 암호구로 열립니다', warnings: [], dropped: { rows: 0, files: 0 } })
  })
  oldDb.close()
  // 다시 열기 전에 PIN을 넣어도 조용히 멈추지 않고, 열리지도 않는다
  await user.type(pin, '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(PIN_READ_FAILED)
  expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
  // VaultGate.reopen(): 새 DB로 다시 연다
  first.unmount()
  const newSession = sess(newDb)
  render(
    <VaultSessionContext.Provider value={newSession as unknown as VaultSession}>
      <App db={newDb} fs={createMemoryFsAdapter()} />
    </VaultSessionContext.Provider>,
  )
  const pin2 = await screen.findByLabelText('PIN')
  expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
  await user.type(pin2, '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
  expect(dlg).toHaveTextContent(CODE)
  await user.click(screen.getByRole('button', { name: '적어 두었습니다' }))
  await waitFor(async () => expect(await recoveryCodePending(newDb)).toBe(false))
  expect(newSession.reopen).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
}, 30_000)

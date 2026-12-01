// S8 fix 2 (N1): 동기화 막기 자리는 PIN 잠금 아래에 있어야 한다(복구 코드가 잠금 뒤로 새지 않고, PIN 칸 포커스를 빼앗지 않게).
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { createDb } from '../lib/db/schema'
import { createMemoryFsAdapter } from '../lib/fs/memory'
import { setPin } from '../lib/pin'
import { VaultSessionContext, type VaultSession } from '../lib/vault/rewrapContext'
import { clearRekey, holdRekey, setSyncBlock, setSyncBlockProgress } from '../lib/sync/syncBlock'
import App from '../App'

afterEach(() => { clearRekey(); setSyncBlock(null) })

const CODE = 'WWWWW-XXXXX-YYYYY-ZZZZZ-22222'
const tick = (done: number) => act(() => setSyncBlockProgress({ table: 'students', done, total: 10, overall: { done, total: 10 } }))

test('N1: PIN 잠금 중에는 막기 창·복구 코드가 잠금 아래(inert·읽히지 않음)에 있고 PIN 칸 포커스를 빼앗지 않는다; 풀면 코드가 돌아오고 확인하면 다시 연다', async () => {
  const user = userEvent.setup()
  const db = createDb('test-' + crypto.randomUUID())
  await setPin(db, '2468', 10)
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
    holdRekey({ recoveryCode: CODE, dbName: 'watson-new', notice: '이전 백업 파일은 이전 암호구로 열립니다', warnings: [], dropped: { rows: 0, files: 0 } })
    setSyncBlock(null)
  })
  expect(document.activeElement).toBe(pin)
  expect(screen.queryByRole('dialog', { name: '새 복구 코드' })).toBeNull()
  expect(screen.queryByRole('button', { name: '파일로 저장' })).toBeNull()
  expect(screen.queryByRole('button', { name: '인쇄' })).toBeNull()
  const codeEl = screen.queryByText(CODE)
  if (codeEl) expect(codeEl.closest('[inert]')).not.toBeNull()
  // 잠금을 풀면 코드 창이 돌아오고, 확인하면 다시 연다
  await user.type(pin, '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  const dlg = await screen.findByRole('dialog', { name: '새 복구 코드' })
  expect(dlg).toHaveTextContent(CODE)
  await user.click(screen.getByRole('button', { name: '적어 두었습니다. 다시 열기' }))
  expect(session.reopen).toHaveBeenCalledTimes(1)
}, 30_000)

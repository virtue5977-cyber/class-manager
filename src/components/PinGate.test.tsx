import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createDb } from '../lib/db/schema'
import { createMemoryFsAdapter } from '../lib/fs/memory'
import { AppProviders } from '../app/context'
import { setPin } from '../lib/pin'
import PinGate, { PIN_READ_FAILED, RESUME_LOCK_MS } from './PinGate'

const setVisibility = (v: 'hidden' | 'visible') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
  document.dispatchEvent(new Event('visibilitychange'))
}

test('PIN이 없으면 바로, 있으면 잠금 → 틀리면 안내 → 맞으면 열림, 오래 가려졌다 돌아오면 다시 잠금', async () => {
  const user = userEvent.setup()
  const db = createDb('test-' + crypto.randomUUID())
  await setPin(db, '2468', 10)
  let t = 1_000_000
  render(
    <AppProviders db={db} fs={createMemoryFsAdapter()}>
      <PinGate now={() => t}>
        <p>본문</p>
      </PinGate>
    </AppProviders>,
  )
  const input = await screen.findByLabelText('PIN')
  await user.type(input, '1111')
  await user.click(screen.getByRole('button', { name: '열기' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('PIN이 맞지 않습니다.')
  await user.type(screen.getByLabelText('PIN'), '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  expect(await screen.findByText('본문')).toBeInTheDocument()
  // '본문'은 잠긴 동안에도 가림막 아래 있으므로, 실제로 열렸는지(PIN 칸이 사라졌는지)까지 기다린다.
  await waitFor(() => expect(screen.queryByLabelText('PIN')).not.toBeInTheDocument())
  act(() => setVisibility('hidden'))
  t += 60_000
  act(() => setVisibility('visible'))
  expect(screen.getByText('본문')).toBeInTheDocument()
  act(() => setVisibility('hidden'))
  t += RESUME_LOCK_MS
  act(() => setVisibility('visible'))
  expect(await screen.findByLabelText('PIN')).toBeInTheDocument()
})

test('PIN을 안 쓰면 잠그지 않는다', async () => {
  const db = createDb('test-' + crypto.randomUUID())
  render(
    <AppProviders db={db} fs={createMemoryFsAdapter()}>
      <PinGate>
        <p>본문</p>
      </PinGate>
    </AppProviders>,
  )
  expect(await screen.findByText('본문')).toBeInTheDocument()
})

test('잠가도 쓰던 글은 남고, 틀린 횟수는 새로고침해도 이어진다', async () => {
  const user = userEvent.setup()
  const db = createDb('test-' + crypto.randomUUID())
  await setPin(db, '2468', 10)
  let t = 1_000_000
  const { unmount } = render(
    <AppProviders db={db} fs={createMemoryFsAdapter()}>
      <PinGate now={() => t}>
        <textarea aria-label="메모" />
      </PinGate>
    </AppProviders>,
  )
  await user.type(await screen.findByLabelText('PIN'), '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  await user.type(await screen.findByLabelText('메모'), '쓰던 글')
  act(() => setVisibility('hidden'))
  t += RESUME_LOCK_MS
  act(() => setVisibility('visible'))
  await screen.findByLabelText('PIN')
  for (let i = 0; i < 5; i++) {
    await user.type(screen.getByLabelText('PIN'), '0000')
    await user.click(screen.getByRole('button', { name: '열기' }))
    // 한 번씩 차례로 틀린다: 앞 시도의 처리(틀린 횟수 저장 → 칸 비우기)가 끝난 뒤 다음 시도.
    await waitFor(() => expect(screen.getByLabelText('PIN')).toHaveValue(''))
  }
  expect(await screen.findByRole('alert')).toHaveTextContent('5번 틀렸습니다')
  await user.type(screen.getByLabelText('PIN'), '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('초 뒤에 다시 시도하세요')
  t += 30_000
  await user.clear(screen.getByLabelText('PIN'))
  await user.type(screen.getByLabelText('PIN'), '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  await waitFor(() => expect(screen.queryByLabelText('PIN')).not.toBeInTheDocument())
  expect(screen.getByLabelText('메모')).toHaveValue('쓰던 글')
  unmount()
})

// final review I1: PIN을 읽는 DB가 닫혔으면(다시 암호화가 옛 DB를 닫음) 풀지도, 조용히 멈추지도 않고 잠긴 채 알린다.
test('I1: 잠긴 동안 DB가 닫히면 PIN을 넣어도 열리지 않고 한국어 안내를 보인다(조용히 멈추지 않음)', async () => {
  const user = userEvent.setup()
  const db = createDb('test-' + crypto.randomUUID())
  await setPin(db, '2468', 10)
  render(
    <AppProviders db={db} fs={createMemoryFsAdapter()}>
      <PinGate>
        <p>본문</p>
      </PinGate>
    </AppProviders>,
  )
  const input = await screen.findByLabelText('PIN')
  db.close()
  await user.type(input, '2468')
  await user.click(screen.getByRole('button', { name: '열기' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(PIN_READ_FAILED)
  expect(screen.getByLabelText('PIN')).toBeInTheDocument()
})

test('I1: DB가 닫힌 뒤 잠금 신호가 오면 잠근다(fail closed)', async () => {
  const user = userEvent.setup()
  const db = createDb('test-' + crypto.randomUUID())
  await setPin(db, '2468', 10)
  let onLock: (() => void) | undefined
  window.desktop = { onLock: (cb) => { onLock = cb; return () => { onLock = undefined } } }
  try {
    render(
      <AppProviders db={db} fs={createMemoryFsAdapter()}>
        <PinGate>
          <p>본문</p>
        </PinGate>
      </AppProviders>,
    )
    await user.type(await screen.findByLabelText('PIN'), '2468')
    await user.click(screen.getByRole('button', { name: '열기' }))
    await waitFor(() => expect(screen.queryByLabelText('PIN')).not.toBeInTheDocument())
    db.close()
    await act(async () => { onLock?.() })
    expect(await screen.findByLabelText('PIN')).toBeInTheDocument()
  } finally {
    delete window.desktop
  }
})

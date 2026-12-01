import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { createDb } from '../../lib/db/schema'
import { createMemoryFsAdapter } from '../../lib/fs/memory'
import { AppProviders } from '../../app/context'
import { createNote } from '../../lib/notes/notes'
import NotesPage from './NotesPage'

async function setup(path = '/notes') {
  const db = createDb('test-' + crypto.randomUUID())
  const n = await createNote(db, '가상 회의록')
  await createNote(db, '다른 노트')
  await db.notes.put({ ...n, id: `conflict:${n.id}:abcdef123456`, title: '가상 회의록', conflict_of: n.id } as never)
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppProviders db={db} fs={createMemoryFsAdapter()}>
        <NotesPage today="2026-11-30" />
      </AppProviders>
    </MemoryRouter>,
  )
  return { db, n }
}

test("충돌 사본 묶음: conflict_of가 있는 노트를 모은다(보통 목록에서는 빠진다)", async () => {
  const user = userEvent.setup()
  await setup()
  const list = await screen.findByRole('list', { name: '노트 목록' })
  const group = await within(list).findByRole('button', { name: '충돌 사본 묶음(노트 1개)' })
  expect(group).toHaveAttribute('aria-expanded', 'false')
  await waitFor(() => expect(within(list).getAllByRole('link').map((a) => a.textContent).sort()).toEqual(['가상 회의록', '다른 노트'].sort()))
  await user.click(group)
  expect(group).toHaveAttribute('aria-expanded', 'true')
  const copies = within(list).getByRole('group', { name: '충돌 사본' })
  expect(within(copies).getAllByRole('link').map((a) => a.textContent)).toEqual(['가상 회의록'])
  expect(within(list).getAllByRole('link')).toHaveLength(3)
})

test('?group=conflict 로 열면 묶음이 펼쳐져 있다', async () => {
  await setup('/notes?group=conflict')
  const list = await screen.findByRole('list', { name: '노트 목록' })
  expect(await within(list).findByRole('button', { name: '충돌 사본 묶음(노트 1개)' })).toHaveAttribute('aria-expanded', 'true')
})

test('충돌 사본이 없으면 묶음도 없다', async () => {
  const db = createDb('test-' + crypto.randomUUID())
  await createNote(db, '가상 노트')
  render(
    <MemoryRouter initialEntries={['/notes']}>
      <AppProviders db={db} fs={createMemoryFsAdapter()}>
        <NotesPage today="2026-11-30" />
      </AppProviders>
    </MemoryRouter>,
  )
  await screen.findByText('가상 노트')
  expect(screen.queryByRole('button', { name: /충돌 사본 묶음/ })).toBeNull()
})

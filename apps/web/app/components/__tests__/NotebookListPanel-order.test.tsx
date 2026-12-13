import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { NotebookListPanel } from '../NotebookListPanel'

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: <T,>(selector: (s: object) => T) => selector({}),
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: <T,>(selector: (s: { notes: never[] }) => T) => selector({ notes: [] }),
}))

const book = (id: string, name: string, visible = true, accessLevel = 1) =>
  ({ id, name, color: '#111111', visible, accessLevel })

/** The notebook names in the order the sidebar shows them, read from each row's actions button. */
const rows = () => screen.getAllByRole('button', { name: /^Open .* actions$/ })
  .map((button) => button.getAttribute('aria-label')!.replace(/^Open (.*) actions$/, '$1'))

describe('NotebookListPanel order', () => {
  beforeEach(() => {
    useNotebookStore.setState({
      lists: [book('t10', 'Test10'), book('work', 'Work'), book('t2', 'test2', false), book('read', 'Recipes', true, 0)],
      activeListId: 'work',
    })
  })

  it('lists the default first, then by name, with hidden and read-only notebooks at their places', () => {
    renderWithIntl(<NotebookListPanel />)
    expect(rows()).toEqual(['Work', 'Recipes', 'test2', 'Test10'])
    expect(useNotebookStore.getState().lists.map((list) => list.id)).toEqual(['t10', 'work', 't2', 'read'])
  })

  it('moves a notebook when it is renamed or becomes the default', () => {
    renderWithIntl(<NotebookListPanel />)
    act(() => useNotebookStore.setState((state) => ({
      lists: state.lists.map((list) => (list.id === 't10' ? { ...list, name: 'Archive' } : list)),
    })))
    expect(rows()).toEqual(['Work', 'Archive', 'Recipes', 'test2'])

    fireEvent.click(screen.getByRole('button', { name: 'Open Recipes actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Set as default' }))
    expect(rows()).toEqual(['Recipes', 'Archive', 'test2', 'Work'])
  })
})

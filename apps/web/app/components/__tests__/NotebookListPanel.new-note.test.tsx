import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotebookListPanel } from '../NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import itMessages from '../../../messages/it.json'
import { useNotebookNewNoteStore } from '@/app/stores/use-notebook-new-note-store'

// The "+" on a notebook row. The page tests cover what a click then does.

const mockNotebookState = vi.hoisted(() => ({
  lists: [
    { id: 'notes-1', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 },
    { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: false, accessLevel: 1 },
    { id: 'notes-3', name: 'Shared', color: '#10b981', visible: true, accessLevel: 2 },
    { id: 'notes-4', name: 'Read only', color: '#ef4444', visible: true, accessLevel: 0 },
  ],
  activeListId: 'notes-1',
  // Nothing is selected: the narrowing has its own tests, on the real store.
  narrowedListIds: [] as string[],
  narrowTo: vi.fn(),
  toggleNarrowed: vi.fn(),
  clearNarrowing: vi.fn(),
  toggleVisibility: vi.fn(),
  setActiveList: vi.fn(),
  getNextColor: () => '#10b981',
}))

vi.mock('@/app/stores/use-notebook-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/stores/use-notebook-store')>()),
  useNotebookStore: () => mockNotebookState,
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: object) => unknown) => selector({}),
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: (selector: (state: { notes: [] }) => unknown) => selector({ notes: [] }),
}))

describe('NotebookListPanel "+" on a notebook row', () => {
  beforeEach(() => {
    mockNotebookState.toggleVisibility.mockClear()
    mockNotebookState.setActiveList.mockClear()
    useNotebookNewNoteStore.setState({ createInNotebook: null })
  })

  it('is on each writable notebook, hidden ones too, and not on a read-only one', () => {
    renderWithIntl(<NotebookListPanel />)

    // Work is hidden and still offers one.
    for (const name of ['Personal', 'Work', 'Shared']) {
      expect(screen.getByRole('button', { name: `New note in ${name}` })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Open Read only actions' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New note in Read only' })).not.toBeInTheDocument()
  })

  it('is off until the page offers a create, then starts it in that row\'s notebook', () => {
    const createInNotebook = vi.fn()
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'New note in Shared' })
    expect(add).toBeDisabled()
    fireEvent.click(add)

    act(() => useNotebookNewNoteStore.setState({ createInNotebook }))
    expect(add).toBeEnabled()
    fireEvent.click(add)

    expect(createInNotebook).toHaveBeenCalledTimes(1)
    expect(createInNotebook).toHaveBeenCalledWith('notes-3')
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
    expect(mockNotebookState.toggleVisibility).not.toHaveBeenCalled()
  })

  it('is named in the display language', () => {
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotebookListPanel />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Nuova nota in Personal' })).toBeInTheDocument()
  })
})

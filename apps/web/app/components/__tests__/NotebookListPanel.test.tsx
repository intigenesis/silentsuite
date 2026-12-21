import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, fireEvent, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import itMessages from '../../../messages/it.json'
import { useToastStore } from '@/app/stores/use-toast-store'

const updateCollectionMeta = vi.fn()

const mockNotebookState = {
  lists: [
    { id: 'notes-1', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 },
    { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: false, accessLevel: 1 },
    { id: 'notes-3', name: 'Shared', color: '#10b981', visible: true, accessLevel: 2 },
  ],
  activeListId: 'notes-1',
  // Nothing is selected: the narrowing has its own tests, on the real store.
  narrowedListIds: [] as string[],
  narrowTo: vi.fn(),
  toggleNarrowed: vi.fn(),
  clearNarrowing: vi.fn(),
  toggleVisibility: vi.fn(),
  setActiveList: vi.fn(),
  getNextColor: vi.fn(() => '#10b981'),
}

const mockEtebaseState = {
  createCollection: vi.fn(),
  deleteCollection: vi.fn(),
  updateCollectionMeta,
}

vi.mock('@/app/stores/use-notebook-store', () => ({
  useNotebookStore: () => mockNotebookState,
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: <T,>(selector: (s: typeof mockEtebaseState) => T) => selector(mockEtebaseState),
}))

const mockNoteState = {
  notes: [
    { id: 'n1', notebookId: 'notes-1' },
    { id: 'n2', notebookId: 'notes-1' },
    { id: 'n3', notebookId: 'notes-2' },
  ],
}

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: <T,>(selector: (s: typeof mockNoteState) => T) => selector(mockNoteState),
}))

import { NotebookListPanel } from '../NotebookListPanel'

// The notebook-store mock above stands in for the hook alone. The panel also asks which notebooks can be
// written to, so the real function is added to the mocked module.
const { canWriteNotebook } = await vi.importActual<typeof import('@/app/stores/use-notebook-store')>('@/app/stores/use-notebook-store')
Object.assign(await import('@/app/stores/use-notebook-store'), { canWriteNotebook })

describe('NotebookListPanel', () => {
  beforeEach(() => {
    updateCollectionMeta.mockClear()
    mockEtebaseState.createCollection.mockReset()
    mockEtebaseState.deleteCollection.mockReset()
    mockNotebookState.toggleVisibility.mockClear()
    mockNotebookState.setActiveList.mockReset()
  })

  it('persists notebook color changes through collection metadata', () => {
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.change(screen.getByLabelText('Change Personal color'), { target: { value: '#ff0000' } })

    expect(updateCollectionMeta).toHaveBeenCalledWith('notes', 'notes-1', { color: '#ff0000' })
  })

  it('renames notebooks through collection metadata', () => {
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByText('Rename'))
    const input = screen.getByLabelText('Rename Personal')
    fireEvent.change(input, { target: { value: 'Journal' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(updateCollectionMeta).toHaveBeenCalledWith('notes', 'notes-1', { name: 'Journal' })
  })

  it('sets hidden notebooks as default and makes them visible', () => {
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Work actions'))
    fireEvent.click(screen.getByText('Set as default'))

    expect(mockNotebookState.toggleVisibility).toHaveBeenCalledWith('notes-2')
    expect(mockNotebookState.setActiveList).toHaveBeenCalledWith('notes-2')
  })

  it('confirms notebook deletion in the app dialog, naming the notebook and counting its notes', async () => {
    mockEtebaseState.deleteCollection.mockResolvedValue(undefined)
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))

    expect(screen.getByText('Delete notebook?')).toBeInTheDocument()
    // The dialog promises no erasure: the server keeps the notebook and its notes, encrypted.
    expect(screen.getByText('"Personal" and the 2 notes in it will be deleted. This cannot be undone. The server keeps the notebook and its notes, encrypted.')).toBeInTheDocument()
    expect(mockEtebaseState.deleteCollection).not.toHaveBeenCalled()

    const dialog = screen.getByRole('dialog', { name: 'Delete notebook?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete notebook' }))
    await vi.waitFor(() => expect(mockEtebaseState.deleteCollection).toHaveBeenCalledWith('notes', 'notes-1', expect.objectContaining({ onRefused: expect.any(Function) })))
    expect(screen.queryByText('Delete notebook?')).not.toBeInTheDocument()
  })

  it('cancels notebook deletion without touching the server', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Work actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    expect(screen.getByText('"Work" and the 1 note in it will be deleted. This cannot be undone. The server keeps the notebook and its notes, encrypted.')).toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete notebook?' })).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('Delete notebook?')).not.toBeInTheDocument()
    expect(mockEtebaseState.deleteCollection).not.toHaveBeenCalled()
  })

  it('says the server keeps an empty notebook, encrypted', () => {
    const notes = mockNoteState.notes
    mockNoteState.notes = []
    try {
      renderWithIntl(<NotebookListPanel />)
      fireEvent.click(screen.getByLabelText('Open Personal actions'))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
      expect(screen.getByText('"Personal" shows no notes and will be deleted. This cannot be undone. The server keeps the notebook, encrypted.')).toBeInTheDocument()
    } finally {
      mockNoteState.notes = notes
    }
  })

  it('says why a notebook delete was refused and that nothing was deleted (#1113 D1)', async () => {
    useToastStore.setState({ toasts: [] })
    mockEtebaseState.deleteCollection.mockImplementation(async (_type: string, _id: string, options?: { onRefused?: (reason: string) => void }) => {
      options?.onRefused?.('unsaved')
      return false
    })
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete notebook?' })).getByRole('button', { name: 'Delete notebook' }))

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Notebook not deleted: a note in it has changes that are not on the server yet, such as a note marked Not saved. Nothing was deleted.',
    })]))
  })

  it('says that a notebook holding a note this browser cannot read was not deleted, and why', async () => {
    useToastStore.setState({ toasts: [] })
    mockEtebaseState.deleteCollection.mockImplementation(async (_type: string, _id: string, options?: { onRefused?: (reason: string) => void }) => {
      options?.onRefused?.('unreadable')
      return false
    })
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete notebook?' })).getByRole('button', { name: 'Delete notebook' }))

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Notebook not deleted: it holds a note this browser cannot read. A delete cannot be undone, so the web app does not delete a note it cannot show you. Nothing was deleted.',
    })]))
  })

  it('says in Italian that a notebook this browser could not confirm was not deleted (#1113 D1)', async () => {
    useToastStore.setState({ toasts: [] })
    mockEtebaseState.deleteCollection.mockImplementation(async (_type: string, _id: string, options?: { onRefused?: (reason: string) => void }) => {
      options?.onRefused?.('changed')
      return false
    })
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotebookListPanel />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByLabelText('Apri le azioni per Work'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elimina blocco appunti' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Eliminare il blocco appunti?' })).getByRole('button', { name: 'Elimina blocco appunti' }))

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Blocco appunti non eliminato: questo browser non ha potuto confermare di mostrarne tutto il contenuto. Non è stato eliminato nulla.',
    })]))
  })

  it('shows the notebook deletion dialog in Italian, with the translated Cancel button', () => {
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotebookListPanel />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByLabelText('Apri le azioni per Work'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Elimina blocco appunti' }))

    const dialog = screen.getByRole('dialog', { name: 'Eliminare il blocco appunti?' })
    expect(within(dialog).getByText('"Work" e la nota contenuta al suo interno verranno eliminati. Questa azione non può essere annullata. Il server conserva il blocco appunti e le sue note, crittografati.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Annulla' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('creates a new encrypted notebook collection', async () => {
    mockEtebaseState.createCollection.mockResolvedValue('notes-3')
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(mockEtebaseState.createCollection).toHaveBeenCalledWith('notes', 'Recipes', '#10b981')
    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
  })

  it('sizes the new notebook name field at 16px below md and on touch screens, so iOS Safari does not zoom in', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Add notebook'))
    const classes = screen.getByLabelText('Notebook name').className.split(/\s+/)
    expect(classes).toEqual(expect.arrayContaining(['text-xs', 'max-md:text-base', '[@media(pointer:coarse)]:text-base']))
  })

  it('sizes the rename notebook field at 16px below md and on touch screens, so iOS Safari does not zoom in', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByText('Rename'))
    const classes = screen.getByLabelText('Rename Personal').className.split(/\s+/)
    expect(classes).toEqual(expect.arrayContaining(['text-xs', 'max-md:text-base', '[@media(pointer:coarse)]:text-base']))
  })

  // The note title field's settings (NoteTitleField.tsx).
  const writingAidsOff = { spellcheck: 'false', writingsuggestions: 'false', autocomplete: 'off', 'data-gramm': 'false' }

  it('turns off browser writing aids on the new notebook name field, as on the note title', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Add notebook'))
    const field = screen.getByLabelText('Notebook name')
    for (const [attribute, value] of Object.entries(writingAidsOff)) expect(field).toHaveAttribute(attribute, value)
  })

  it('turns off browser writing aids on the rename notebook field, as on the note title', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    fireEvent.click(screen.getByText('Rename'))
    const field = screen.getByLabelText('Rename Personal')
    for (const [attribute, value] of Object.entries(writingAidsOff)) expect(field).toHaveAttribute(attribute, value)
  })

  it('leaves the default notebook unchanged when it creates one', async () => {
    mockEtebaseState.createCollection.mockResolvedValue('notes-4')
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    // Its own precondition: the create went through and the field closed.
    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
  })

  /** Starts a create that stays pending until finishCreate() and checks, before anything else, that it does. */
  function startPendingCreate() {
    let returned = false
    let finish: (uid: string | null) => void = () => {}
    let fail: (error: Error) => void = () => {}
    mockEtebaseState.createCollection.mockReturnValueOnce(
      new Promise<string | null>((resolve, reject) => { finish = resolve; fail = reject })
        .then((uid) => { returned = true; return uid }, (error: Error) => { returned = true; throw error }),
    )
    const view = renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // Its own precondition: the create has started and has not returned.
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
    expect(returned).toBe(false)
    return {
      view,
      finishCreate: (uid: string | null) => act(async () => { finish(uid) }),
      failCreate: () => act(async () => { fail(new Error('create threw')) }),
      hasReturned: () => returned,
    }
  }

  /** Types a name into the add field of whatever panel is mounted and presses Enter. */
  function submitNotebook(name: string) {
    if (!screen.queryByLabelText('Notebook name')) fireEvent.click(screen.getByLabelText('Add notebook'))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: name } })
    fireEvent.keyDown(input, { key: 'Enter' })
  }

  it('keeps the name and the default when the create returns nothing', async () => {
    const { finishCreate, hasReturned } = startPendingCreate()

    await finishCreate(null)

    expect(hasReturned()).toBe(true)
    expect(screen.getByLabelText('Notebook name')).toHaveValue('Recipes')
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
  })

  it('keeps the name and the default when the create throws, says so and lets the next one run', async () => {
    useToastStore.setState({ toasts: [] })
    const { failCreate, hasReturned } = startPendingCreate()
    expect(useToastStore.getState().toasts).toEqual([])

    await failCreate()

    expect(hasReturned()).toBe(true)
    expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({
      variant: 'error',
      message: 'Notebook not created: the server did not confirm it.',
    })])
    expect(screen.getByLabelText('Notebook name')).toHaveValue('Recipes')

    // The next create is not blocked by the one that failed.
    mockEtebaseState.createCollection.mockResolvedValueOnce('notes-5')
    fireEvent.keyDown(screen.getByLabelText('Notebook name'), { key: 'Enter' })
    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(2)
    expect(mockNotebookState.setActiveList).not.toHaveBeenCalled()
  })

  it('ignores a second Enter while the create in the same panel is running', async () => {
    const { finishCreate } = startPendingCreate()

    // A new name typed while the first create runs, then Enter: it is ignored.
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Again' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
    await finishCreate('notes-4')

    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(1)
  })

  it('does not let a create that never returns block a later one after the panel was reopened', async () => {
    const first = startPendingCreate()
    // The mobile sheet closes while the create runs and is opened again.
    first.view.unmount()
    renderWithIntl(<NotebookListPanel />)
    expect(first.hasReturned()).toBe(false)

    mockEtebaseState.createCollection.mockResolvedValueOnce('notes-5')
    submitNotebook('Work')

    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
    expect(mockEtebaseState.createCollection).toHaveBeenCalledTimes(2)
    expect(first.hasReturned()).toBe(false)
  })

  it('returns focus to "+" after Enter adds a notebook', async () => {
    mockEtebaseState.createCollection.mockResolvedValue('notes-4')
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'Add notebook' })

    fireEvent.click(add)
    const input = screen.getByLabelText('Notebook name')
    // Its own precondition: the field has focus, so a dropped focus would land on the body.
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() => expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument())
    expect(add).toHaveFocus()
  })

  it('returns focus to "+" after Escape, without adding a notebook', () => {
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'Add notebook' })

    fireEvent.click(add)
    const input = screen.getByLabelText('Notebook name')
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.queryByLabelText('Notebook name')).not.toBeInTheDocument()
    expect(add).toHaveFocus()
    expect(mockEtebaseState.createCollection).not.toHaveBeenCalled()
  })

  it('keeps the field and its focus when adding a notebook fails', async () => {
    mockEtebaseState.createCollection.mockResolvedValue(null)
    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const input = screen.getByLabelText('Notebook name')
    fireEvent.change(input, { target: { value: 'Recipes' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await vi.waitFor(() => expect(input).toHaveValue('Recipes'))
    expect(input).toHaveFocus()
  })

  it('draws a token-colored ring on the add field in place of no outline', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const input = screen.getByLabelText('Notebook name')
    expect(input.className).toContain('focus:ring-[rgb(var(--focus-ring))]')
    expect(input.className).not.toMatch(/(^|\s)outline-none(\s|$)/)
  })

  it('gives the add button a mobile-only 44px hit area', () => {
    renderWithIntl(<NotebookListPanel />)
    const add = screen.getByRole('button', { name: 'Add notebook' })
    expect(add.className).toContain('max-md:min-h-[44px]')
    expect(add.className).toContain('max-md:min-w-[44px]')
    expect(add.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
  })

  it('offers Delete only on a notebook this user administers', () => {

    renderWithIntl(<NotebookListPanel />)

    fireEvent.click(screen.getByLabelText('Open Personal actions'))
    expect(screen.getByRole('menuitem', { name: 'Delete notebook' })).toBeEnabled()
    fireEvent.click(screen.getByLabelText('Open Personal actions'))

    fireEvent.click(screen.getByLabelText('Open Shared actions'))
    expect(screen.getByRole('menuitem', { name: 'Delete notebook' })).toBeDisabled()
    expect(screen.getByText('Only an admin of this shared notebook can delete it.')).toBeInTheDocument()
  })
})

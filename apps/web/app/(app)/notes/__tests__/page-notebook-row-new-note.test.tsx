import { act, fireEvent, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import NotesPage from '../page'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { useNotebookNewNoteStore } from '@/app/stores/use-notebook-new-note-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import { OkWorker } from './probe-test-workers'

// The "+" on a notebook row, wired as in the app: the real page, notebook store, notebook list
// (beside the page, as in the sidebar) and phone sheet. Only the data stores are stand-ins.

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    domainLoadState: { notes: 'loaded' } as Record<string, string>,
    createCollection: undefined as undefined | (() => Promise<string>),
  },
  noteState: {
    notes: [] as unknown[],
    isLoading: false,
    createNote: vi.fn(),
    updateNote: vi.fn(),
    deleteNote: vi.fn(),
    moveNote: vi.fn(),
    saveNoteCopy: vi.fn(),
    editingPaused: false,
    closingNoteIds: [] as string[],
    canWriteNote: () => true,
  },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true) },
  initializing: false,
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
}))

vi.mock('@/app/hooks/use-domain-initializing', () => ({
  useDomainInitializing: () => storeMock.initializing,
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: (selector: (state: typeof storeMock.noteState) => unknown) => selector(storeMock.noteState),
  getNoteObligation: () => undefined,
  observeNoteCustody: async () => {},
  proveNoteBase: async () => false,
  registerNoteEditor: () => () => {},
  noteEditorStateChanged: () => {},
  releaseNoteObligation: () => {},
  getHeldNoteDraft: () => undefined,
  // No save here was queued offline.
  isQueuedNoteRecord: () => false,
  watchQueuedNoteEdit: () => () => {},
  holdNoteDraft: () => {},
  releaseHeldNoteDraft: () => {},
  beginClosingNoteSave: () => {},
  endClosingNoteSave: () => {},
  getNoteCopyInFlight: () => undefined,
  readNewerNoteVersion: async () => ({ kind: 'unknown' }),
  reopenHeldNoteText: async () => {},
}))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof storeMock.syncState) => unknown) => selector(storeMock.syncState),
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: typeof storeMock.authState) => unknown) => selector(storeMock.authState),
}))

vi.mock('@/app/stores/use-preferences-store', () => ({
  usePreferencesStore: (selector: (state: { dateFormat: string; timeFormat: string }) => unknown) => (
    selector({ dateFormat: 'system', timeFormat: '12h' })
  ),
}))

vi.mock('@/app/components/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, ariaLabel }: { value: string; ariaLabel: string }) => (
    <textarea aria-label={ariaLabel} value={value} onChange={() => {}} />
  ),
}))

const PERSONAL: Notebook = { id: 'personal', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }
const SHARED: Notebook = { id: 'shared', name: 'Read me', color: '#10b981', visible: true, accessLevel: 0 }

function note(id: string, notebookId = 'personal'): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId, created_at: date, updated_at: date, revision: null }
}

/** Like the real store: the note is listed by the time the create resolves. */
function added(notebookId: string): StoredNote {
  const created = { ...note('new-note', notebookId), title: 'Untitled' }
  storeMock.noteState.notes = [...storeMock.noteState.notes, created]
  return created
}

/** A create that stays running until the test ends it. */
function pendingCreate() {
  let finish: () => void = () => {}
  storeMock.noteState.createNote.mockImplementation(({ notebookId }: { notebookId: string }) => (
    new Promise<StoredNote>((resolve) => { finish = () => resolve(added(notebookId)) })
  ))
  return () => act(async () => { finish() })
}

function renderApp(notebooks: Notebook[] = [PERSONAL, WORK, SHARED], activeListId = 'personal') {
  useNotebookStore.setState({ lists: notebooks, activeListId })
  return renderWithIntl(
    <>
      <NotesPage />
      <div data-testid="sidebar"><NotebookListPanel /></div>
    </>,
  )
}

const sidebar = () => within(screen.getByTestId('sidebar'))
const rowButton = (name: string) => sidebar().getByRole<HTMLButtonElement>('button', { name: `New note in ${name}` })
const newNoteButton = () => screen.getAllByRole<HTMLButtonElement>('button', { name: 'New note' })[0]!
const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
const notebook = (id: string) => useNotebookStore.getState().lists.find((list) => list.id === id)!

beforeEach(() => {
  vi.stubGlobal('Worker', OkWorker)
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
  useSidebarStore.setState({ isExpanded: true })
  storeMock.initializing = false
  storeMock.syncState.isOnline = true
  storeMock.authState.canWrite.mockReturnValue(true)
  storeMock.noteState.notes = [note('existing')]
  storeMock.noteState.createNote.mockReset().mockImplementation(
    async ({ notebookId }: { notebookId: string }) => added(notebookId),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a notebook row "+" on the Notes page', () => {
  it.each([
    ['personal', 'row'], ['work', 'row'], ['personal', 'picker'], ['work', 'picker'],
  ] as const)('checks the Free limit with %s selected via the %s', async (activeId, entry) => {
    Object.assign(storeMock.authState, { hostedPlan: 'free' })
    storeMock.noteState.notes = Array.from({ length: 10 }, (_, index) => note('owned-' + index))
    useFreeSelection.setState({
      epoch: getAccountEpoch(), usage: {
        revision: 1, storagePercent: 32, ownedCollections: [PERSONAL.id],
        incomingCollections: [WORK.id], editableCollections: [PERSONAL.id, WORK.id],
      },
    })
    const view = renderApp([PERSONAL, WORK], activeId)
    try {
      expect(newNoteButton().disabled).toBe(activeId === PERSONAL.id)
      expect(rowButton('Personal')).toBeDisabled()
      expect(rowButton('Work')).toBeEnabled()
      if (entry === 'picker') {
        fireEvent.click(screen.getByRole('button', { name: /^Choose the notebook for a new note/ }))
        const owned = screen.getByRole('option', { name: /Personal/ })
        expect(owned).toHaveAttribute('aria-disabled', 'true')
        expect(owned).toHaveTextContent('10-note limit reached')
        fireEvent.click(owned)
        fireEvent.keyDown(owned, { key: 'Enter' })
        expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
        await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Work/ })) })
      } else {
        await act(async () => { fireEvent.click(rowButton('Work')) })
      }
      expect(storeMock.noteState.createNote).toHaveBeenCalledExactlyOnceWith({ notebookId: WORK.id })
    } finally {
      view.unmount()
      Object.assign(storeMock.authState, { hostedPlan: null })
      useFreeSelection.setState(useFreeSelection.getInitialState())
    }
  })

  it('creates the note in that row\'s notebook and opens it, ready to type a title', async () => {
    renderApp()

    await act(async () => { fireEvent.click(rowButton('Work')) })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'work' })
    expect(title()).toHaveValue('Untitled')
    expect(title()).toHaveFocus()
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toHaveValue('work')
  })

  it.each(['toolbar', 'row'])('dismisses the delete dialog when a pending %s create opens another note', async (source) => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: /existing/ }))
    fireEvent.click(source === 'toolbar' ? newNoteButton() : rowButton('Work'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }))
    expect(screen.getByRole('dialog', { name: 'Delete note?' })).toHaveTextContent('existing')
    await finish()
    expect(title()).toHaveValue('Untitled')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
  })

  it('leaves the default notebook and the narrowed list as they were', async () => {
    renderApp()
    const chips = () => within(screen.getByRole('group', { name: 'Show notes from' }))
    fireEvent.click(chips().getByRole('button', { name: 'Personal' }))
    expect(chips().getByRole('button', { name: 'Personal' })).toHaveAttribute('aria-pressed', 'true')

    await act(async () => { fireEvent.click(rowButton('Work')) })

    expect(title()).toHaveValue('Untitled')
    expect(chips().getByRole('button', { name: 'Personal' })).toHaveAttribute('aria-pressed', 'true')
    expect(useNotebookStore.getState().activeListId).toBe('personal')
    // New note still goes to the narrowed notebook, not to the one the "+" wrote into.
    expect(newNoteButton()).toHaveAccessibleDescription('in Personal')
  })

  it('shows a hidden notebook again, so the new note stays open', async () => {
    renderApp([PERSONAL, { ...WORK, visible: false }])
    expect(notebook('work').visible).toBe(false)

    await act(async () => { fireEvent.click(rowButton('Work')) })

    expect(notebook('work').visible).toBe(true)
    expect(title()).toHaveValue('Untitled')
    expect(useNotebookStore.getState().activeListId).toBe('personal')
  })

  it('works when every writable notebook is hidden, where New note has nowhere to go', async () => {
    storeMock.noteState.notes = []
    renderApp([{ ...PERSONAL, visible: false }])
    expect(newNoteButton()).toBeDisabled()
    expect(rowButton('Personal')).toBeEnabled()

    await act(async () => { fireEvent.click(rowButton('Personal')) })

    expect(notebook('personal').visible).toBe(true)
    expect(title()).toHaveValue('Untitled')
  })

  it('leaves a hidden notebook hidden when no note was made', async () => {
    storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('failed'))
    renderApp([PERSONAL, { ...WORK, visible: false }])

    await act(async () => { fireEvent.click(rowButton('Work')) })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(notebook('work').visible).toBe(false)
    expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
    expect(rowButton('Work')).toBeEnabled()
  })

  it('shows a hidden notebook again when the create is queued, so the note is listed once added', async () => {
    storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('queued'))
    renderApp([PERSONAL, { ...WORK, visible: false }])
    expect(notebook('work').visible).toBe(false)

    await act(async () => { fireEvent.click(rowButton('Work')) })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(notebook('work').visible).toBe(true)
  })

  it('creates one note for a double click, and none from New note or another "+" meanwhile', async () => {
    const finish = pendingCreate()
    renderApp()
    const personal = rowButton('Personal')
    const work = rowButton('Work')

    // Same tick: nothing has rendered yet, so only the in-flight guard can stop these.
    act(() => {
      work.click()
      work.click()
      personal.click()
      newNoteButton().click()
    })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'work' })
    expect(rowButton('Work')).toBeDisabled()
    expect(rowButton('Personal')).toBeDisabled()
    expect(newNoteButton()).toBeDisabled()

    await finish()
    expect(rowButton('Work')).toBeEnabled()
    expect(newNoteButton()).toBeEnabled()
  })

  it('creates one note for a "+" while New note is running', async () => {
    const finish = pendingCreate()
    renderApp()
    const work = rowButton('Work')

    act(() => {
      newNoteButton().click()
      work.click()
    })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'personal' })
    await finish()
  })

  it.each([
    ['offline', () => { storeMock.syncState.isOnline = false }],
    ['without an active subscription', () => { storeMock.authState.canWrite.mockReturnValue(false) }],
    ['while notes are still loading', () => { storeMock.initializing = true; storeMock.noteState.notes = [] }],
  ])('is turned off, like New note, %s', async (_name, arrange) => {
    arrange()
    renderApp()

    expect(newNoteButton()).toBeDisabled()
    expect(rowButton('Personal')).toBeDisabled()
    fireEvent.click(rowButton('Personal'))
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
  })

  it('is turned off once the page is gone', () => {
    useNotebookStore.setState({ lists: [PERSONAL], activeListId: 'personal' })
    const view = renderWithIntl(<NotesPage />)
    expect(useNotebookNewNoteStore.getState().createInNotebook).not.toBeNull()

    view.unmount()

    expect(useNotebookNewNoteStore.getState().createInNotebook).toBeNull()
  })

  // The field saves on blur, so taking the focus would save half a name.
  it('leaves the focus in a notebook name being typed in the sidebar', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(rowButton('Work'))
    fireEvent.click(sidebar().getByRole('button', { name: 'Add notebook' }))
    const name = sidebar().getByRole('textbox', { name: 'Notebook name' })
    fireEvent.change(name, { target: { value: 'Groc' } })
    expect(name).toHaveFocus()

    await finish()

    expect(name).toHaveFocus()
    expect(name).toHaveValue('Groc')
    // The note is open all the same.
    expect(title()).toHaveValue('Untitled')
  })

  // Only a name or a confirmation in the notebook list keeps the focus, not any field.
  it('moves the focus to the title from a field outside the notebook list', async () => {
    const finish = pendingCreate()
    renderApp()
    // A note is open, so there is a title field outside the list while the create runs.
    fireEvent.click(screen.getByRole('button', { name: /existing/ }))
    expect(title()).toHaveValue('existing')
    fireEvent.click(rowButton('Work'))
    title().focus()
    expect(title()).toHaveFocus()

    await finish()

    expect(title()).toHaveValue('Untitled')
    expect(title()).toHaveFocus()
  })

  describe('in the phone notebooks sheet', () => {
    const openSheet = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Manage notebooks' }))
      return within(screen.getByRole('dialog', { name: 'Notebooks' }))
    }

    it('closes the sheet once the note is made, and leaves focus in its title', async () => {
      renderApp()
      const sheet = openSheet()

      await act(async () => { fireEvent.click(sheet.getByRole('button', { name: 'New note in Work' })) })

      expect(screen.queryByRole('dialog', { name: 'Notebooks' })).not.toBeInTheDocument()
      expect(title()).toHaveValue('Untitled')
      expect(title()).toHaveFocus()
    })

    // The sheet's fields save on blur, and closing it under one fires none.
    it('stays open, and keeps focus, while a name is being typed in it', async () => {
      const finish = pendingCreate()
      renderApp()
      const sheet = openSheet()
      fireEvent.click(sheet.getByRole('button', { name: 'New note in Work' }))
      fireEvent.click(sheet.getByRole('button', { name: 'Add notebook' }))
      const name = sheet.getByRole('textbox', { name: 'Notebook name' })
      fireEvent.change(name, { target: { value: 'Groceries' } })
      expect(name).toHaveFocus()

      await finish()

      expect(screen.getByRole('dialog', { name: 'Notebooks' })).toBeInTheDocument()
      expect(name).toHaveFocus()
      expect(name).toHaveValue('Groceries')
      // The note is open behind the sheet.
      expect(title()).toHaveValue('Untitled')
    })

    // The add field stays, emptied, while its notebook is created: no name is being typed.
    it('closes although a notebook is still being created', async () => {
      storeMock.etebaseState.createCollection = vi.fn(() => new Promise<string>(() => {}))
      const finish = pendingCreate()
      renderApp()
      const sheet = openSheet()
      fireEvent.click(sheet.getByRole('button', { name: 'Add notebook' }))
      const name = sheet.getByRole<HTMLInputElement>('textbox', { name: 'Notebook name' })
      fireEvent.change(name, { target: { value: 'Trips' } })
      act(() => name.blur())
      expect(storeMock.etebaseState.createCollection).toHaveBeenCalledTimes(1)
      expect(name).toHaveValue('')
      fireEvent.click(sheet.getByRole('button', { name: 'New note in Work' }))
      expect(name).toBeInTheDocument()

      await finish()

      expect(screen.queryByRole('dialog', { name: 'Notebooks' })).not.toBeInTheDocument()
      expect(title()).toHaveFocus()
    })

    it('stays open while a notebook delete is waiting to be confirmed', async () => {
      const finish = pendingCreate()
      renderApp()
      const sheet = openSheet()
      fireEvent.click(sheet.getByRole('button', { name: 'New note in Work' }))
      fireEvent.click(sheet.getByRole('button', { name: 'Open Personal actions' }))
      fireEvent.click(sheet.getByRole('menuitem', { name: 'Delete notebook' }))
      const confirmation = sheet.getByRole('dialog')

      await finish()

      expect(screen.getByRole('dialog', { name: 'Notebooks' })).toContainElement(confirmation)
      expect(title()).toHaveValue('Untitled')
      expect(title()).not.toHaveFocus()
    })

    it('stays open when no note was made', async () => {
      storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('failed'))
      renderApp()
      const sheet = openSheet()

      await act(async () => { fireEvent.click(sheet.getByRole('button', { name: 'New note in Work' })) })

      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('dialog', { name: 'Notebooks' })).toBeInTheDocument()
    })
  })
})

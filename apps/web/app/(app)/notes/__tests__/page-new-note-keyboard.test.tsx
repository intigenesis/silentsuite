import { act, fireEvent, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useToastStore } from '@/app/stores/use-toast-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import { OkWorker } from './probe-test-workers'

// iOS opens the on-screen keyboard only for a focus made during the tap. jsdom has no keyboard, so
// these hold the create open and check where focus is while it runs. The real page, notebook store
// and notebook list; only the data stores are stand-ins.

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    domainLoadState: { notes: 'loaded' } as Record<string, string>,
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
    heldTextReopen: 'idle' as 'idle' | 'running',
    canWriteNote: () => true,
  },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true) },
  holdNoteDraft: vi.fn(),
  beginClosingNoteSave: vi.fn(),
  endClosingNoteSave: vi.fn(),
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
}))

vi.mock('@/app/hooks/use-domain-initializing', () => ({
  useDomainInitializing: () => false,
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: Object.assign(
    (selector: (state: typeof storeMock.noteState) => unknown) => selector(storeMock.noteState),
    { getState: () => storeMock.noteState },
  ),
  getNoteObligation: () => undefined,
  observeNoteCustody: async () => {},
  proveNoteBase: async () => false,
  registerNoteEditor: () => () => {},
  noteEditorStateChanged: () => {},
  releaseNoteObligation: () => {},
  getHeldNoteDraft: () => undefined,
  isQueuedNoteRecord: () => false,
  watchQueuedNoteEdit: () => () => {},
  holdNoteDraft: storeMock.holdNoteDraft,
  releaseHeldNoteDraft: () => {},
  beginClosingNoteSave: storeMock.beginClosingNoteSave,
  endClosingNoteSave: storeMock.endClosingNoteSave,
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
  MarkdownEditor: ({ value, ariaLabel, focusRequest }: { value: string; ariaLabel: string; focusRequest?: number }) => (
    <textarea aria-label={ariaLabel} data-focus-request={focusRequest ?? 0} value={value} onChange={() => {}} />
  ),
}))

const PERSONAL: Notebook = { id: 'personal', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/19.0 Safari/605.1.15'
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 Chrome/141.0 Mobile Safari/537.36'

function device(userAgent: string, maxTouchPoints: number) {
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true })
  Object.defineProperty(navigator, 'maxTouchPoints', { value: maxTouchPoints, configurable: true })
}

function note(id: string, title = id): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title, content: '', notebookId: 'personal', created_at: date, updated_at: date, revision: null }
}

/**
 * A create that stays running until the test ends it, one way or the other. The first note made is
 * 'new-note', the next 'new-note-2'. `listed` is the row the list has once the create ends, if any.
 */
function pendingCreate(listed: (created: StoredNote) => StoredNote | null = (created) => created) {
  let finish: (error?: Error) => void = () => {}
  let made = 0
  storeMock.noteState.createNote.mockImplementation(({ notebookId }: { notebookId: string }) => {
    made += 1
    const created = { ...note(made === 1 ? 'new-note' : `new-note-${made}`, 'Untitled'), notebookId }
    return new Promise<StoredNote>((resolve, reject) => {
      finish = (error) => {
        if (error) return reject(error)
        const row = listed(created)
        if (row) storeMock.noteState.notes = [...storeMock.noteState.notes, row]
        resolve(created)
      }
    })
  })
  return (error?: Error) => act(async () => { finish(error) })
}

function renderApp() {
  useNotebookStore.setState({ lists: [PERSONAL, WORK], activeListId: 'personal' })
  return renderWithIntl(
    <>
      <NotesPage />
      <div data-testid="sidebar"><NotebookListPanel /></div>
    </>,
  )
}

const sidebar = () => within(screen.getByTestId('sidebar'))
const held = () => document.querySelector<HTMLTextAreaElement>('[data-note-title-hold]')
const title = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note title' })
const newNote = () => screen.getByRole<HTMLButtonElement>('button', { name: 'New note' })
const toasts = () => useToastStore.getState().toasts.map((toast) => toast.message)

/** The ways in: each starts one create from a tap. */
const WAYS_IN = {
  'the New note button': () => fireEvent.click(newNote()),
  'the notebook list of New note': () => {
    fireEvent.click(screen.getByRole('button', { name: /^Choose the notebook for a new note/ }))
    fireEvent.click(screen.getByRole('option', { name: /Work/ }))
  },
  'a notebook row "+"': () => fireEvent.click(sidebar().getByRole('button', { name: 'New note in Work' })),
}

beforeEach(() => {
  vi.stubGlobal('Worker', OkWorker)
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
  useSidebarStore.setState({ isExpanded: true })
  useToastStore.setState({ toasts: [] })
  storeMock.noteState.notes = [note('existing', 'Existing')]
  storeMock.noteState.heldTextReopen = 'idle'
  storeMock.noteState.createNote.mockReset()
  storeMock.noteState.updateNote.mockReset().mockResolvedValue(true)
  storeMock.holdNoteDraft.mockReset()
  storeMock.beginClosingNoteSave.mockReset()
  storeMock.endClosingNoteSave.mockReset()
  device(IPHONE, 5)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  Reflect.deleteProperty(navigator, 'userAgent')
  Reflect.deleteProperty(navigator, 'maxTouchPoints')
  document.querySelectorAll('[data-note-title-hold]').forEach((field) => field.remove())
})

describe('New note on iOS', () => {
  it.each(Object.keys(WAYS_IN) as (keyof typeof WAYS_IN)[])('focuses a text field in the tap on %s, then hands it to the title', async (way) => {
    const finish = pendingCreate()
    renderApp()

    WAYS_IN[way]()

    // Before the create has resolved: this is all that happens inside the tap.
    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(held()).not.toBeNull()
    expect(held()).toHaveFocus()
    expect(held()).toHaveAccessibleName('Note title')

    await finish()

    expect(held()).toBeNull()
    expect(title()).toHaveValue('Untitled')
    expect(title()).toHaveFocus()
    expect([title().selectionStart, title().selectionEnd]).toEqual([0, 'Untitled'.length])
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
  })

  it('focuses a text field in the tap on the New note of an empty list', async () => {
    storeMock.noteState.notes = []
    const finish = pendingCreate()
    useNotebookStore.setState({ lists: [PERSONAL], activeListId: 'personal' })
    renderWithIntl(<NotesPage />)

    // The header's button first, then the empty list's own.
    fireEvent.click(screen.getAllByRole('button', { name: 'New note' })[1]!)

    expect(held()).toHaveFocus()
    await finish()
    expect(title()).toHaveFocus()
  })

  it('makes what was typed before the note opened its title, and saves it', async () => {
    vi.useFakeTimers()
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(newNote())
    fireEvent.change(held()!, { target: { value: 'Groceries' } })

    await finish()

    expect(title()).toHaveValue('Groceries')
    expect(title()).toHaveFocus()
    expect(title().selectionStart).toBe('Groceries'.length)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith(
      'new-note',
      expect.objectContaining({ title: 'Groceries' }),
      expect.objectContaining({ base: { title: 'Untitled', content: '', revision: null } }),
    )
  })

  // An input method keeps a word open until its field loses focus, and only then puts it in the field.
  it('takes a word that an input method commits as the field loses focus', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(newNote())
    fireEvent.change(held()!, { target: { value: 'Einkauf' } })
    const field = held()!
    field.addEventListener('blur', () => { field.value = 'Einkaufsliste' })

    await finish()

    expect(title()).toHaveValue('Einkaufsliste')
    expect(title()).toHaveFocus()
  })

  it.each([
    // Typed, the title shown, whether the caret moves on to the text.
    ['Groceries\n', 'Groceries', '1'],
    ['\n', 'Untitled', '1'],
    ['Groceries\nmilk', 'Groceries milk', '0'],
    ['   ', 'Untitled', '0'],
  ])('takes %j typed before the note opened as the title %j', async (typed, shown, focusRequest) => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(newNote())
    fireEvent.change(held()!, { target: { value: typed } })

    await finish()

    expect(title()).toHaveValue(shown)
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute('data-focus-request', focusRequest)
  })

  it.each([
    ['failed', 'No note was created because saving it to your account failed.'],
    ['queued', 'The note is not in your list yet. It is saved on this device and is added to your account when you reconnect, without a name.'],
  ] as const)('drops the field and returns focus to New note after a %s create', async (reason, message) => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(newNote())
    fireEvent.change(held()!, { target: { value: 'Groceries' } })

    await finish(new NoteNotCreatedError(reason))

    expect(held()).toBeNull()
    expect(newNote()).toHaveFocus()
    expect(toasts()).toEqual([message])
    expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
  })

  it('returns focus to the control that had it when the create fails', async () => {
    const finish = pendingCreate()
    renderApp()
    // The notebook list hands focus back to its button before the create starts.
    WAYS_IN['the notebook list of New note']()

    await finish(new NoteNotCreatedError('failed'))

    expect(screen.getByRole('button', { name: /^Choose the notebook for a new note/ })).toHaveFocus()
  })

  it('leaves focus where the user moved it while a failing create ran', async () => {
    const finish = pendingCreate()
    renderApp()
    // New note had the focus at the tap, so there is a control to give it back to.
    act(() => newNote().focus())
    fireEvent.click(newNote())
    const elsewhere = screen.getByRole('searchbox', { name: 'Search notes' })
    act(() => elsewhere.focus())

    await finish(new NoteNotCreatedError('failed'))

    expect(held()).toBeNull()
    expect(elsewhere).toHaveFocus()
  })

  it('keeps focus in a notebook name being typed, and holds nothing', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(sidebar().getByRole('button', { name: 'Add notebook' }))
    const name = sidebar().getByRole('textbox', { name: 'Notebook name' })
    fireEvent.change(name, { target: { value: 'Half a na' } })
    expect(name).toHaveFocus()

    fireEvent.click(sidebar().getByRole('button', { name: 'New note in Work' }))

    expect(held()).toBeNull()
    expect(name).toHaveFocus()
    await finish()
    expect(name).toHaveFocus()
  })

  it('still puts the typed text in the title when a notebook name takes the focus meanwhile', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(newNote())
    fireEvent.change(held()!, { target: { value: 'Groceries' } })
    fireEvent.click(sidebar().getByRole('button', { name: 'Add notebook' }))
    const name = sidebar().getByRole('textbox', { name: 'Notebook name' })

    await finish()

    expect(held()).toBeNull()
    expect(name).toHaveFocus()
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Groceries')
  })

  // Held text is reopened when Notes opens, for up to five seconds, and no note has an editor meanwhile.
  describe('when a second note is made before the first could open', () => {
    const firstNoteWaiting = async () => {
      storeMock.noteState.heldTextReopen = 'running'
      const finish = pendingCreate()
      const view = renderApp()
      fireEvent.click(newNote())
      fireEvent.change(held()!, { target: { value: 'First' } })
      await finish()
      expect(screen.queryByRole('textbox', { name: 'Note title' })).toBe(held())
      fireEvent.click(newNote())
      const second = document.activeElement as HTMLTextAreaElement
      expect(second).toHaveAttribute('data-note-title-hold')
      expect(second).not.toBe(held())
      fireEvent.change(second, { target: { value: 'Second' } })
      return { finish, view, second }
    }
    const reopeningEnds = () => {
      storeMock.noteState.heldTextReopen = 'idle'
      // Any render of the page, as the store's own change causes.
      act(() => useSidebarStore.setState({ isExpanded: false }))
    }

    it('saves the title of each to its own note, and leaves no field behind', async () => {
      const { finish, view } = await firstNoteWaiting()

      await finish()

      expect(storeMock.noteState.updateNote).toHaveBeenCalledExactlyOnceWith(
        'new-note', { title: 'First', content: '' }, expect.objectContaining({ base: { title: 'Untitled', content: '', revision: null } }),
      )
      expect(document.querySelectorAll('[data-note-title-hold]')).toHaveLength(1)

      await act(async () => { view.unmount() })
      expect(document.querySelectorAll('[data-note-title-hold]')).toHaveLength(0)
      expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
      expect(storeMock.noteState.updateNote.mock.calls[1]!.slice(0, 2)).toEqual(['new-note-2', { title: 'Second', content: '' }])
    })

    it('sends and holds nothing for a note still waiting when the account changes', async () => {
      storeMock.noteState.heldTextReopen = 'running'
      const finish = pendingCreate()
      const view = renderApp()
      fireEvent.click(newNote())
      fireEvent.change(held()!, { target: { value: 'First' } })
      await finish()
      expect(held()).toHaveValue('First')

      bumpAccountEpoch()
      await act(async () => { view.unmount() })

      expect(held()).toBeNull()
      expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
      expect(storeMock.beginClosingNoteSave).not.toHaveBeenCalled()
      expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    })

    it('saves the title over the note as it was made, not over a version made since', async () => {
      vi.useFakeTimers()
      storeMock.noteState.heldTextReopen = 'running'
      const finish = pendingCreate()
      renderApp()
      fireEvent.click(newNote())
      fireEvent.change(held()!, { target: { value: 'Groceries' } })
      await finish()
      const made = storeMock.noteState.notes as StoredNote[]
      storeMock.noteState.notes = made.map((row) => (row.id === 'new-note' ? { ...row, title: 'Renamed elsewhere', revision: 'later' } : row))

      reopeningEnds()
      expect(title()).toHaveValue('Groceries')
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })

      expect(storeMock.noteState.updateNote).toHaveBeenCalledExactlyOnceWith(
        'new-note', { title: 'Groceries', content: '' }, expect.objectContaining({ base: { title: 'Untitled', content: '', revision: null } }),
      )
    })

    it('goes on from the newer version when that has the typed title already', async () => {
      vi.useFakeTimers()
      storeMock.noteState.heldTextReopen = 'running'
      const finish = pendingCreate()
      renderApp()
      fireEvent.click(newNote())
      fireEvent.change(held()!, { target: { value: 'Groceries' } })
      await finish()
      const made = storeMock.noteState.notes as StoredNote[]
      storeMock.noteState.notes = made.map((row) => (row.id === 'new-note' ? { ...row, title: 'Groceries', revision: 'later' } : row))
      reopeningEnds()

      fireEvent.change(title(), { target: { value: 'Groceries for Friday' } })
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })

      expect(storeMock.noteState.updateNote).toHaveBeenCalledExactlyOnceWith(
        'new-note', { title: 'Groceries for Friday', content: '' }, expect.objectContaining({ base: { title: 'Groceries', content: '', revision: 'later' } }),
      )
    })

    it('keeps the focus on the second when the first opens meanwhile', async () => {
      const { finish, second } = await firstNoteWaiting()

      reopeningEnds()
      expect(document.querySelector('[data-note-title]')).toHaveValue('First')
      expect(second).toHaveFocus()

      await finish()
      expect(title()).toHaveValue('Second')
      expect(title()).toHaveFocus()
    })

    it('still gives the first the focus when the second is not made', async () => {
      const { finish } = await firstNoteWaiting()
      await finish(new NoteNotCreatedError('failed'))

      reopeningEnds()

      expect(held()).toBeNull()
      expect(title()).toHaveValue('First')
      expect(title()).toHaveFocus()
    })
  })

  describe('when no editor opens the note', () => {
    const typeAndCreate = (typed: string, listed?: (created: StoredNote) => StoredNote | null) => {
      const finish = pendingCreate(listed)
      const view = renderApp()
      fireEvent.click(newNote())
      expect(held()).not.toBeNull()
      if (typed) fireEvent.change(held()!, { target: { value: typed } })
      return { finish, view }
    }
    const BASE = { title: 'Untitled', content: '', revision: null }
    const expectSaved = () => {
      expect(storeMock.noteState.updateNote).toHaveBeenCalledExactlyOnceWith(
        'new-note', { title: 'Groceries', content: '' }, expect.objectContaining({ base: BASE }),
      )
      expect(storeMock.beginClosingNoteSave).toHaveBeenCalledExactlyOnceWith('new-note')
      expect(storeMock.endClosingNoteSave).toHaveBeenCalledExactlyOnceWith('new-note')
    }
    /** The save of the title stays running until the test ends it. */
    const pendingSave = () => {
      let end: (saved: boolean) => void = () => {}
      storeMock.noteState.updateNote.mockImplementation(() => new Promise<boolean>((resolve) => { end = resolve }))
      return (saved: boolean) => act(async () => { end(saved) })
    }

    it('saves the typed title to the note when the page is left while the create runs', async () => {
      const { finish, view } = typeAndCreate('Groceries\n')

      view.unmount()
      expect(held()).toBeNull()
      expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()

      await finish()
      expectSaved()
      expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    })

    it('saves it when the page is left after the create, before the note is drawn', async () => {
      const { finish, view } = typeAndCreate('Groceries')

      await act(async () => {
        await finish()
        // Still in one act, so the page has not drawn the note: the field is not taken over yet.
        expect(held()).not.toBeNull()
        view.unmount()
      })

      expect(held()).toBeNull()
      expectSaved()
    })

    it('saves it when the note is not shown because its notebook was hidden meanwhile', async () => {
      const { finish } = typeAndCreate('Groceries')
      act(() => useNotebookStore.getState().toggleVisibility('personal'))

      await finish()

      expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
      expect(held()).toBeNull()
      expectSaved()
    })

    it.each([
      ['failed', undefined, 'error'],
      ['was refused', 'read-only', 'read-only'],
    ])('holds the typed title for the next editor when its save %s', async (_name, reason, failed) => {
      storeMock.noteState.updateNote.mockImplementation(async (_id, _patch, capture) => {
        if (reason) capture.onRefused(reason)
        return false
      })
      const { finish, view } = typeAndCreate('Groceries')
      view.unmount()

      await finish()

      expectSaved()
      expect(storeMock.holdNoteDraft).toHaveBeenCalledExactlyOnceWith('new-note', {
        draft: { title: 'Groceries', content: '' }, base: BASE, failed, notebookId: 'personal',
      })
    })

    // As after an editor that closed: the note is read-only from before the save starts until it has ended.
    it('keeps the note read-only while the save runs', async () => {
      const endSave = pendingSave()
      const { finish, view } = typeAndCreate('Groceries')
      view.unmount()
      await finish()

      expect(storeMock.beginClosingNoteSave).toHaveBeenCalledExactlyOnceWith('new-note')
      expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
      expect(storeMock.beginClosingNoteSave.mock.invocationCallOrder[0]).toBeLessThan(storeMock.noteState.updateNote.mock.invocationCallOrder[0]!)
      expect(storeMock.endClosingNoteSave).not.toHaveBeenCalled()

      await endSave(true)
      expectSaved()
    })

    it('holds the typed title when the list no longer has the note', async () => {
      // The store refuses an edit of a note it does not list, and names no reason.
      storeMock.noteState.updateNote.mockResolvedValue(false)
      const { finish, view } = typeAndCreate('Groceries', () => null)
      view.unmount()

      await finish()

      expect(storeMock.holdNoteDraft).toHaveBeenCalledExactlyOnceWith('new-note', {
        draft: { title: 'Groceries', content: '' }, base: BASE, failed: 'error', notebookId: 'personal',
      })
    })

    // The save goes through only over the version it was typed on, so another device's text is not lost.
    it('saves it over the note as it was made, not over a version made since', async () => {
      const { finish, view } = typeAndCreate('Groceries', (created) => ({
        ...created, title: 'Renamed elsewhere', content: 'Written elsewhere', revision: 'later',
      }))
      view.unmount()

      await finish()

      expectSaved()
    })

    it('sends and holds nothing once the account has changed since the tap', async () => {
      const { finish, view } = typeAndCreate('Groceries')
      view.unmount()
      bumpAccountEpoch()

      await finish()

      expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
      expect(storeMock.beginClosingNoteSave).not.toHaveBeenCalled()
      expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    })

    it('sends and holds nothing when the account changes before the page sees that the note is not shown', async () => {
      const { finish } = typeAndCreate('Groceries')
      act(() => useNotebookStore.getState().toggleVisibility('personal'))

      await act(async () => {
        await finish()
        // Still in one act, so the page has not drawn since the create ended.
        expect(held()).not.toBeNull()
        bumpAccountEpoch()
      })

      expect(held()).toBeNull()
      expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
      expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    })

    it('holds nothing when the account changes while the save runs', async () => {
      const endSave = pendingSave()
      const { finish, view } = typeAndCreate('Groceries')
      view.unmount()
      await finish()
      expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)

      bumpAccountEpoch()
      await endSave(false)

      expect(storeMock.endClosingNoteSave).toHaveBeenCalledExactlyOnceWith('new-note')
      expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    })

    it.each([
      ['nothing was typed', '', undefined],
      ['no note was made', 'Groceries', new NoteNotCreatedError('failed')],
    ])('saves nothing after the page is left when %s', async (_name, typed, error) => {
      const { finish, view } = typeAndCreate(typed)
      view.unmount()
      expect(held()).toBeNull()

      await finish(error)

      expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
      expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    })

    it('does not save the title twice once the note has opened and is closed again', async () => {
      const { finish, view } = typeAndCreate('Groceries')
      await finish()
      expect(title()).toHaveValue('Groceries')

      await act(async () => { view.unmount() })

      // The editor's own last save.
      expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    })
  })

  // Below the breakpoint the notebook lists are sheets over the page, and an open note has a
  // New note of its own. jsdom has no layout: the header's New note stays in the page there.
  describe('on a phone', () => {
    beforeEach(() => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('max-width'), media: query, addEventListener: () => {}, removeEventListener: () => {},
      }))
      useNotebookStore.setState({ lists: [PERSONAL, WORK], activeListId: 'personal' })
    })

    const expectHandedOver = async (finish: (error?: Error) => Promise<void>) => {
      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
      expect(held()).toHaveFocus()
      fireEvent.change(held()!, { target: { value: 'Groceries' } })
      await finish()
      expect(held()).toBeNull()
      expect(title()).toHaveValue('Groceries')
      expect(title()).toHaveFocus()
    }

    it('hands the focus to the title from the notebook list of New note, a sheet here', async () => {
      const finish = pendingCreate()
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /^Choose the notebook for a new note/ }))
      expect(screen.getByRole('dialog', { name: 'New note in' })).toHaveAttribute('aria-modal', 'true')

      fireEvent.click(screen.getByRole('option', { name: /Work/ }))

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'work' })
      await expectHandedOver(finish)
    })

    it('hands the focus to the title from a "+" in the notebooks sheet, whose close gives it to its button first', async () => {
      const finish = pendingCreate()
      renderWithIntl(<NotesPage />)
      const opener = screen.getByRole('button', { name: 'Manage notebooks' })
      act(() => opener.focus())
      fireEvent.click(opener)
      const sheet = screen.getByRole('dialog', { name: 'Notebooks' })
      const returned = vi.fn()

      fireEvent.click(within(sheet).getByRole('button', { name: 'New note in Work' }))
      expect(sheet).toBeInTheDocument()
      opener.addEventListener('focus', returned)

      await expectHandedOver(finish)
      expect(sheet).not.toBeInTheDocument()
      expect(returned).toHaveBeenCalledTimes(1)
    })

    describe('with a note open', () => {
      const openNote = () => {
        renderWithIntl(<NotesPage />)
        fireEvent.click(screen.getByRole('button', { name: /Existing/ }), { detail: 1 })
        expect(title()).toHaveValue('Existing')
        // The header's, hidden behind the note on a phone, then the note's own.
        const buttons = screen.getAllByRole<HTMLButtonElement>('button', { name: 'New note' })
        expect(buttons).toHaveLength(2)
        return buttons[1]!
      }

      it('hands the focus to the new note, and leaves the open one as it was', async () => {
        vi.useFakeTimers()
        const finish = pendingCreate()
        fireEvent.click(openNote())
        // The open note stays on the screen while the create runs, and none of the typing is its.
        expect(document.querySelector('[data-note-title]')).toHaveValue('Existing')

        await expectHandedOver(finish)

        await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
        expect(storeMock.noteState.updateNote.mock.calls.map(([id, patch]) => [id, patch.title])).toEqual([['new-note', 'Groceries']])
      })

      it('returns the focus to the New note of the open note when the create fails', async () => {
        const finish = pendingCreate()
        const button = openNote()
        fireEvent.click(button)

        await finish(new NoteNotCreatedError('failed'))

        expect(held()).toBeNull()
        expect(title()).toHaveValue('Existing')
        expect(button).toHaveFocus()
      })
    })
  })

  it('works on an iPad that says it is a Mac', () => {
    device(MAC, 5)
    pendingCreate()
    renderApp()

    fireEvent.click(newNote())

    expect(held()).toHaveFocus()
  })

  it.each([
    ['a Mac', MAC, 0],
    ['Android', ANDROID, 5],
  ])('holds no field on %s', (_name, userAgent, touchPoints) => {
    device(userAgent, touchPoints)
    pendingCreate()
    renderApp()

    fireEvent.click(newNote())

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(held()).toBeNull()
  })
})

import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import enMessages from '../../../../messages/en.json'
import type { Note } from '@silentsuite/core'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'
import { markDisplayOnlyNotebook, recordNotebookListSource } from '@/app/lib/display-only-notebooks'

// The harness is page.test.tsx's: the stores are mocked, so a save is refused only where a test
// says so. The owner of a shared notebook made it read-only for this account: the editor says so,
// keeps the text, and offers Save as a copy into a notebook the account can still edit.

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
}))

type DomainStatus = 'unknown' | 'loaded' | 'failed'
type Held = {
  draft: { title: string; content: string }
  base: { title: string; content: string; revision: string | null; digestOnly?: string }
  failed?: 'error' | 'read-only' | 'unproved'
  copy?: 'unconfirmed' | 'offline'
}

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    isInitialized: false,
    restoreBlocked: false,
    domainLoadState: {} as Record<'calendar' | 'tasks' | 'contacts' | 'notes' | 'preferences', DomainStatus>,
  },
  noteState: {
    notes: [] as Note[],
    isLoading: true,
    createNote: vi.fn(),
    updateNote: vi.fn(),
    deleteNote: vi.fn(),
    moveNote: vi.fn(),
    saveNoteCopy: vi.fn(),
    editingPaused: false,
    heldTextReopenedNotes: {} as Record<string, number>,
    canWriteNote: (note: Note) => {
      const notebook = storeMock.notebookState.lists.find((list) => list.id === note.notebookId)
      return notebook?.accessLevel === 1 || notebook?.accessLevel === 2
    },
  },
  notebookState: {
    lists: [] as Notebook[],
    activeListId: 'all',
    // The notebooks the list is narrowed to (#1545): none here, so it shows every notebook.
    narrowedListIds: [] as string[],
    toggleNarrowed: () => {},
    addToNarrowing: (() => {}) as (id: string) => void,
    clearNarrowing: () => {},
  },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true) },
  /** Text an earlier editor of the open note could not save, as the store holds it; none unless a test sets it. */
  held: undefined as undefined | Held,
  /** The notebook of an earlier copy attempt of that text, when one was sent. */
  copyNotebook: undefined as undefined | string,
  /** Whether the store says a copy of that text may already be on the server. */
  copyMayHaveLanded: false,
  /** The note's obligation (#744 T2) as the store holds it now; none unless a test sets it. */
  obligation: undefined as undefined | object,
  /** The editors the page registered with the store, by note id. */
  editors: new Map<string, any>(),
  /** Text the page asked the store to hold after a save that was not accepted. */
  holdNoteDraft: vi.fn(),
}))

vi.mock('@/app/stores/use-note-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/stores/use-note-store')>()
  return {
    useNoteStore: (selector: (state: typeof storeMock.noteState) => unknown) => selector(storeMock.noteState),
    getNoteObligation: () => storeMock.obligation,
    observeNoteCustody: async () => {},
    proveNoteBase: async () => false,
    registerNoteEditor: (id: string, editor: unknown) => {
      storeMock.editors.set(id, editor)
      return () => { storeMock.editors.delete(id) }
    },
    noteEditorStateChanged: () => {},
    releaseNoteObligation: () => {},
    // The store's own rule, so a read-only refusal waits for an edit or a copy as it does there.
    isNoteRefusal: actual.isNoteRefusal,
    getHeldNoteDraft: () => storeMock.held,
    // No save here was queued offline.
    isQueuedNoteRecord: () => false,
    watchQueuedNoteEdit: () => () => {},
    holdNoteDraft: (...args: unknown[]) => storeMock.holdNoteDraft(...args),
    releaseHeldNoteDraft: () => {},
    beginClosingNoteSave: () => {},
    endClosingNoteSave: () => {},
    getNoteCopyInFlight: () => undefined,
    getNoteCopyNotebook: () => storeMock.copyNotebook,
    noteCopyMayHaveLanded: () => storeMock.copyMayHaveLanded,
    readNewerNoteVersion: async () => ({ kind: 'unknown' }),
    reopenHeldNoteText: async () => {},
  }
})

vi.mock('@/app/stores/use-notebook-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/stores/use-notebook-store')>()),
  useNotebookStore: (selector: (state: typeof storeMock.notebookState) => unknown) => selector(storeMock.notebookState),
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

vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="collection-sheet" /> : null),
}))

vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-preview">{children}</div>,
}))

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, readOnly }: {
    value: string
    onChange: (value: string) => void
    ariaLabel: string
    readOnly?: boolean
  }) => (
    <textarea aria-label={ariaLabel} readOnly={readOnly} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}))

const SHARED: Notebook = { id: 'shared', name: 'Shared with me', color: '#f59e0b', visible: true, accessLevel: 2 }
const OWN: Notebook = { id: 'own', name: 'My notebook', color: '#3b82f6', visible: true, accessLevel: 1 }
const HIDDEN: Notebook = { id: 'hidden', name: 'Hidden notebook', color: '#10b981', visible: false, accessLevel: 2 }
const OTHER_READ_ONLY: Notebook = { id: 'other-read-only', name: 'Also read-only', color: '#ef4444', visible: true, accessLevel: 0 }
const readOnly = (notebook: Notebook): Notebook => ({ ...notebook, accessLevel: 0 })

const READ_ONLY_TEXT = enMessages.Notes.notebookReadOnly
const READ_ONLY_NO_TARGET_TEXT = enMessages.Notes.notebookReadOnlyNoTarget
const WARNING = enMessages.Notes.storageWarningNotSaved
const LET_GO_TEXT = (enMessages.Notes as Record<string, string>).textLetGo
const COPY_TARGET = enMessages.Notes.copyTargetLabel

function note(id: string, overrides: Partial<StoredNote> = {}): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId: SHARED.id, created_at: date, updated_at: date, revision: null, ...overrides }
}

function loaded(lists: Notebook[]) {
  storeMock.noteState.isLoading = false
  storeMock.etebaseState.domainLoadState = { calendar: 'unknown', tasks: 'unknown', contacts: 'unknown', notes: 'loaded', preferences: 'unknown' }
  storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'server body' })]
  storeMock.notebookState.lists = lists
}

const page = () => (
  <NextIntlClientProvider locale="en" messages={enMessages}>
    <NotesPage />
  </NextIntlClientProvider>
)

/** Opens note-1, whose editor loads with next/dynamic. */
async function openNote() {
  const view = render(page())
  fireEvent.click(screen.getByRole('button', { name: /Original/ }))
  await act(async () => {
    await import('../MarkdownEditor')
  })
  return view
}

/** Opens note-1, types, and lets the autosave run. */
async function openTypeAndSave() {
  const view = await openNote()
  fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'typed by the member' } })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500)
  })
  return view
}

/** Text held after a save that failed or was refused here, reopened by the store. */
function holdText(failed: Held['failed']) {
  storeMock.held = {
    draft: { title: 'Original', content: 'typed before the reload' },
    base: { title: '', content: '', revision: 'r0', digestOnly: 'a'.repeat(64) },
    failed,
  }
}

const saveState = () => screen.getByTestId('note-save-state')
const notice = () => screen.getByTestId('note-notice')
const copyChoices = () => within(within(notice()).getByRole('combobox', { name: COPY_TARGET }))
  .getAllByRole('option').map((option) => option.textContent)

function inWebKitTab() {
  vi.stubGlobal('GestureEvent', class {})
  Object.defineProperty(navigator, 'standalone', { value: false, configurable: true })
}

describe('a note whose notebook this account can no longer edit', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', OkWorker)
    recordNotebookListSource([])
    storeMock.notebookState.narrowedListIds = []
    storeMock.notebookState.addToNarrowing = () => {}
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.noteState.updateNote.mockReset().mockResolvedValue(false)
    storeMock.noteState.saveNoteCopy.mockReset().mockResolvedValue({ kind: 'failed', reason: 'offline' })
    storeMock.syncState.isOnline = true
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.held = undefined
    storeMock.copyNotebook = undefined
    storeMock.copyMayHaveLanded = false
    storeMock.obligation = undefined
    storeMock.editors.clear()
    storeMock.holdNoteDraft.mockReset()
    storeMock.noteState.heldTextReopenedNotes = {}
    useSidebarStore.setState({ isExpanded: true })
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete (navigator as { standalone?: boolean }).standalone
  })

  it('U1: says why a save refused as read-only was not saved, keeps the text, and offers only notebooks the account can edit', async () => {
    // Before any sync: the list still shows the notebook writable.
    loaded([SHARED, OWN, HIDDEN, OTHER_READ_ONLY])
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: string) => void }) => {
      capture?.onRefused?.('read-only')
      return false
    })
    await openTypeAndSave()

    expect(saveState()).toHaveTextContent('Not saved')
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' }).value).toBe('typed by the member')
    // The note's own notebook, hidden ones and other read-only ones are never offered.
    expect(copyChoices()).toEqual([enMessages.Notes.copyTargetPlaceholder, OWN.name])
    expect(within(notice()).queryByRole('button', { name: 'Show newer version' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /report/i })).not.toBeInTheDocument()
  })

  it('U2: Save as a copy goes only to the notebook chosen for it', async () => {
    loaded([SHARED, OWN])
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: string) => void }) => {
      capture?.onRefused?.('read-only')
      return false
    })
    await openTypeAndSave()
    const copyButton = within(notice()).getByRole('button', { name: 'Save as a copy' })
    expect(copyButton).toBeDisabled()

    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })

    expect(storeMock.noteState.saveNoteCopy).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.saveNoteCopy).toHaveBeenCalledWith(
      'note-1',
      expect.objectContaining({ draft: { title: 'Original', content: 'typed by the member' }, failed: 'read-only' }),
      OWN.id,
    )
  })

  it('U2: a copy saved while the list shows only the read-only notebook joins the selection, so it is listed', async () => {
    loaded([readOnly(SHARED), OWN])
    // The list is narrowed to the read-only notebook (#1545); its notebook was chosen in the sidebar.
    storeMock.notebookState.narrowedListIds = [SHARED.id]
    const addToNarrowing = vi.fn()
    storeMock.notebookState.addToNarrowing = addToNarrowing
    storeMock.noteState.saveNoteCopy.mockResolvedValue({ kind: 'copied', id: 'note-copy', notebookId: OWN.id })
    holdText('error')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })

    expect(storeMock.noteState.saveNoteCopy).toHaveBeenCalledTimes(1)
    expect(addToNarrowing).toHaveBeenCalledWith(OWN.id)
  })

  it('U2: a copy whose editor closed while it ran still joins the selection', async () => {
    loaded([readOnly(SHARED), OWN])
    storeMock.noteState.notes = [...storeMock.noteState.notes, note('note-2', { title: 'Other', content: 'other body' })]
    storeMock.notebookState.narrowedListIds = [SHARED.id]
    const addToNarrowing = vi.fn()
    storeMock.notebookState.addToNarrowing = addToNarrowing
    let land: (result: unknown) => void = () => {}
    storeMock.noteState.saveNoteCopy.mockReturnValue(new Promise((resolve) => { land = resolve }))
    holdText('error')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })
    // Another note is opened before the copy lands, so the source's editor closes.
    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    await act(async () => {
      land({ kind: 'copied', id: 'note-copy', notebookId: OWN.id })
      await Promise.resolve()
    })

    expect(addToNarrowing).toHaveBeenCalledWith(OWN.id)
  })

  it('U3: text reopened in a notebook the list shows read-only says so once and offers the copy', async () => {
    loaded([readOnly(SHARED), OWN])
    holdText('error')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    // Precondition: the editor is read-only, as the list shows the notebook.
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute('readonly')
    expect(saveState()).toHaveTextContent('Not saved')
    expect(within(notice()).getAllByText(READ_ONLY_TEXT)).toHaveLength(1)
    expect(notice()).toHaveAttribute('aria-live', 'polite')
    expect(copyChoices()).toEqual([enMessages.Notes.copyTargetPlaceholder, OWN.name])
    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeEnabled()
    expect(screen.queryByRole('link', { name: /report/i })).not.toBeInTheDocument()
  })

  it('U3: a list restored from the offline copy, before the server answered, does not read a notebook as read-only', async () => {
    // The offline copy lists every notebook at access level 0 until discovery answers.
    const restored = { uid: SHARED.id, accessLevel: 0 }
    markDisplayOnlyNotebook(restored)
    recordNotebookListSource([restored])
    loaded([readOnly(SHARED), OWN])
    holdText('error')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(screen.queryByText(READ_ONLY_TEXT)).not.toBeInTheDocument()
  })

  it('U3: says how to get a notebook for the copy when no other one can take it', async () => {
    loaded([readOnly(SHARED), { ...OWN, visible: false }])
    holdText('error')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(within(notice()).getByText(READ_ONLY_NO_TARGET_TEXT)).toBeInTheDocument()
    expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeDisabled()
  })

  /** Saves refused as read-only while the server still refuses them, accepted once `accepted` says so. */
  function serverReadOnlyUntil(accepted: () => boolean) {
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: string) => void }) => {
      if (accepted()) return true
      capture?.onRefused?.('read-only')
      return false
    })
  }

  it('U4: text the replay held as read-only shows the reason at once, tries once on open, and saves once write access is back', async () => {
    let writable = false
    serverReadOnlyUntil(() => writable)
    // The list is behind the server: it still shows the notebook writable.
    loaded([SHARED, OWN])
    holdText('read-only')
    const view = await openNote()
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    // One save on open, refused again: the reason stays, and nothing loops.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(saveState()).toHaveTextContent('Not saved')
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)

    // The list catches up: read-only. Still nothing more is saved.
    storeMock.notebookState.lists = [readOnly(SHARED), OWN]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)

    // The owner gives write access back: the text saves once more, through its base.
    writable = true
    storeMock.notebookState.lists = [SHARED, OWN]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
    expect(storeMock.noteState.updateNote).toHaveBeenLastCalledWith(
      'note-1',
      { title: 'Original', content: 'typed before the reload' },
      expect.objectContaining({ base: storeMock.held!.base }),
    )
    expect(screen.queryByText(READ_ONLY_TEXT)).not.toBeInTheDocument()
  })

  it('U4: text refused as read-only is not saved on open while offline', async () => {
    storeMock.syncState.isOnline = false
    loaded([SHARED, OWN])
    holdText('read-only')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
  })

  it('U4: keeps Show newer version for a conflict whose copy into the note\'s own notebook was refused as read-only', async () => {
    loaded([SHARED, OWN])
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: string) => void }) => {
      capture?.onRefused?.('changed')
      return false
    })
    storeMock.noteState.saveNoteCopy.mockResolvedValue({ kind: 'failed', reason: 'read-only' })
    await openTypeAndSave()
    expect(within(notice()).getByRole('button', { name: 'Show newer version' })).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })

    expect(within(notice()).getByText(enMessages.Notes.copyFailedReadOnly)).toBeInTheDocument()
    expect(within(notice()).getByRole('button', { name: 'Show newer version' })).toBeInTheDocument()
    // The note's own notebook no longer takes the copy: the user chooses another one.
    expect(copyChoices()).toEqual([enMessages.Notes.copyTargetPlaceholder, OWN.name])
  })

  it('U4: text with a copy that may be on the server is not saved on open', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    storeMock.held!.copy = 'unconfirmed'
    storeMock.copyMayHaveLanded = true
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
  })

  it('U4: text whose Save as a copy was tried offline, sending nothing, saves on open', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    storeMock.held!.copy = 'offline'
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.updateNote).toHaveBeenLastCalledWith(
      'note-1',
      { title: 'Original', content: 'typed before the reload' },
      expect.objectContaining({ base: storeMock.held!.base }),
    )
    expect(storeMock.noteState.saveNoteCopy).not.toHaveBeenCalled()
  })

  it('U4: text whose Save as a copy was tried offline is not saved on open while an earlier copy may be on the server', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    storeMock.held!.copy = 'offline'
    // An earlier copy attempt of this text was sent to the account's own notebook.
    storeMock.copyNotebook = OWN.id
    storeMock.copyMayHaveLanded = true
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
  })

  it('U9: failed text whose earlier Save as a copy may be on the server keeps the copy notice on open and sends nothing', async () => {
    loaded([SHARED, OWN])
    holdText('error')
    storeMock.held!.copy = 'offline'
    // The copy step dropped an attempt that may have landed: none names a notebook now, but the store
    // still counts the copy as possibly there.
    storeMock.copyNotebook = undefined
    storeMock.copyMayHaveLanded = true
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
    expect(notice()).toHaveTextContent(enMessages.Notes.copyFailedOffline)
  })

  it.each(['offline', 'note-limit'] as const)('U9: failed text whose copy (%s) cannot have been sent saves on open, as a hide would', async (failure) => {
    loaded([SHARED, OWN])
    holdText('error')
    storeMock.held!.copy = failure
    // An earlier attempt names a notebook, but nothing of it left this page.
    storeMock.copyNotebook = OWN.id
    storeMock.copyMayHaveLanded = false
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.saveNoteCopy).not.toHaveBeenCalled()
  })

  it('U4: typing whose lineage a take-in moved onto the held record\'s base moves on when its running save is accepted', async () => {
    loaded([SHARED, OWN])
    let resolveSave!: (saved: boolean) => void
    let capture: { onSaved?: (etag: string) => void } = {}
    storeMock.noteState.updateNote.mockImplementation((_id: string, _patch: unknown, given: typeof capture) => {
      capture = given
      return new Promise<boolean>((resolve) => { resolveSave = resolve })
    })
    await openNote()
    const body = screen.getByRole('textbox', { name: 'Note body' })
    fireEvent.change(body, { target: { value: 'typed on the queued text' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    // Precondition: that save is on its way.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)

    // Replay held the queued text the typing was typed on, and the store took it in for this editor.
    const editor = storeMock.editors.get('note-1')
    expect(editor.rebase(editor.base(), { title: '', content: '', revision: 'r0', digestOnly: 'a'.repeat(64) })).toBe(true)
    await act(async () => {
      capture.onSaved?.('r1')
      resolveSave(true)
    })

    expect(saveState().textContent).toBe('Saved')
    // The next edit saves from the revision that save produced.
    storeMock.noteState.updateNote.mockReset().mockResolvedValue(true)
    fireEvent.change(body, { target: { value: 'typed on the queued text, then more' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenLastCalledWith(
      'note-1',
      { title: 'Original', content: 'typed on the queued text, then more' },
      expect.objectContaining({ base: { title: 'Original', content: 'typed on the queued text', revision: 'r1' } }),
    )
  })

  it('U4: text taken in for one note reopens only that note\'s editor', async () => {
    loaded([SHARED, OWN])
    const view = await openNote()
    const body = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
    fireEvent.change(body(), { target: { value: 'typing not saved yet' } })

    // Another note's held text is taken in: this editor keeps its typing.
    storeMock.noteState.heldTextReopenedNotes = { 'note-2': 1 }
    view.rerender(page())
    expect(body().value).toBe('typing not saved yet')

    // This note's: its editor reopens (here from the note, as the mock holds no text).
    storeMock.noteState.heldTextReopenedNotes = { 'note-2': 1, 'note-1': 1 }
    view.rerender(page())
    await act(async () => {
      await import('../MarkdownEditor')
    })
    expect(body().value).toBe('server body')
  })

  /**
   * The store sends nothing for exactly the text this page let go of (a Discard here or in another
   * tab, or newer text another tab kept for the note), unless the server already holds it.
   */
  function storeSendsNothingFor(content: string, checked = true) {
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, patch: { content?: string }, capture?: { onNotSent?: (checked: boolean) => void }) => {
      if (patch.content !== content) return true
      capture?.onNotSent?.(checked)
      return false
    })
  }

  it('U6: text the store sends nothing for says why, is not held again, offers the copy and the newer version, and saves once edited', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    storeSendsNothingFor('typed before the reload')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    // The editor's resend on open sent nothing, and the text went into no new record.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    // The notebook is writable: the reason given is the text's, not the notebook's.
    expect(within(notice()).queryByText(READ_ONLY_TEXT)).not.toBeInTheDocument()
    expect(within(notice()).getByText(LET_GO_TEXT)).toBeInTheDocument()
    expect(saveState()).toHaveTextContent('Not saved')
    const body = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
    expect(body().value).toBe('typed before the reload')
    expect(body()).not.toHaveAttribute('readonly')
    expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeEnabled()
    expect(within(notice()).getByRole('button', { name: 'Show newer version' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /report/i })).not.toBeInTheDocument()

    // An edit is sent, and saved.
    fireEvent.change(body(), { target: { value: 'typed before the reload, then edited' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
    expect(storeMock.noteState.updateNote).toHaveBeenLastCalledWith('note-1', { title: 'Original', content: 'typed before the reload, then edited' }, expect.anything())
    expect(saveState()).toHaveTextContent('Saved')
    expect(within(notice()).queryByText(LET_GO_TEXT)).not.toBeInTheDocument()
  })

  it('U6: closing the editor on text the store sends nothing for holds nothing again', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    storeSendsNothingFor('typed before the reload')
    const view = await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    // Precondition: the resend on open sent nothing.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)

    view.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    // The store already found nothing to send for this text: the closing editor asks nothing more,
    // and the text went into no new record.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
  })

  it('U6: once the note moves on, text the store sent nothing for is checked again, and ends saved when the server has it', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    storeSendsNothingFor('typed before the reload')
    const view = await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(within(notice()).getByText(LET_GO_TEXT)).toBeInTheDocument()

    // Another tab saved that same text: the store now finds it on the server.
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onSaved?: (etag: string) => void }) => {
      capture?.onSaved?.('r1')
      return true
    })
    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'typed before the reload', revision: 'r1' })]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
    expect(saveState()).toHaveTextContent('Saved')
    expect(within(notice()).queryByText(LET_GO_TEXT)).not.toBeInTheDocument()
  })

  it('U6: an edit after a not-sent result is sent once, also when its own record comes in as the note\'s row', async () => {
    loaded([SHARED, OWN])
    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'server body', revision: 'r0' })]
    holdText('read-only')
    let landed: () => void = () => {}
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, patch: { content?: string }, capture?: { onNotSent?: (checked: boolean) => void; onSaved?: (etag: string) => void }) => {
      if (patch.content === 'typed before the reload') {
        capture?.onNotSent?.(true)
        return false
      }
      // The edit's save runs until the test lets it land.
      await new Promise<void>((resolve) => { landed = resolve })
      capture?.onSaved?.('r1')
      return true
    })
    const view = await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(within(notice()).getByText(LET_GO_TEXT)).toBeInTheDocument()

    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'typed before the reload, edited' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    // The running save's own record, with no revision yet, comes in as the note's row.
    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'typed before the reload, edited', revision: null })]
    view.rerender(page())
    await act(async () => {
      landed()
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
    expect(saveState()).toHaveTextContent('Saved')
  })

  it('U6: a not-sent result for text the user has since typed on says nothing about the newer text', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    let answer: () => void = () => {}
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, patch: { content?: string }, capture?: { onNotSent?: (checked: boolean) => void }) => {
      if (patch.content === 'typed before the reload') {
        await new Promise<void>((resolve) => { answer = resolve })
        capture?.onNotSent?.(true)
      }
      // Any other text fails to save, with no reason.
      return false
    })
    await openNote()
    // Precondition: the resend on open is waiting for the store's check.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)

    // The user types on before the check ends.
    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'typed before the reload, and more' } })
    await act(async () => {
      answer()
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
    expect(within(notice()).queryByText(LET_GO_TEXT)).not.toBeInTheDocument()
    expect(storeMock.holdNoteDraft).toHaveBeenLastCalledWith('note-1', expect.objectContaining({ draft: { title: 'Original', content: 'typed before the reload, and more' } }))
  })

  it('U6: text the store could not check keeps its read-only reason, and is checked again once write access is back', async () => {
    loaded([SHARED, OWN])
    holdText('read-only')
    // The store read nothing: the notebook took no writes, or the read failed.
    storeSendsNothingFor('typed before the reload', false)
    const view = await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
    expect(within(notice()).queryByText(LET_GO_TEXT)).not.toBeInTheDocument()

    // The list shows the notebook read-only, then writable: the editor saves, and the store checks, again.
    storeSendsNothingFor('typed before the reload', true)
    storeMock.notebookState.lists = [readOnly(SHARED), OWN]
    view.rerender(page())
    storeMock.notebookState.lists = [SHARED, OWN]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(2)
    expect(within(notice()).getByText(LET_GO_TEXT)).toBeInTheDocument()
    expect(within(notice()).queryByText(READ_ONLY_TEXT)).not.toBeInTheDocument()
  })

  it('U6: text whose save failed, reopened, that the store sends nothing for says why and is not held again', async () => {
    loaded([SHARED, OWN])
    holdText('error')
    storeSendsNothingFor('typed before the reload')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.holdNoteDraft).not.toHaveBeenCalled()
    expect(within(notice()).getByText(LET_GO_TEXT)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /report/i })).not.toBeInTheDocument()
  })

  it('U5: the WebKit storage warning in a read-only notebook offers the copy menu, and its button works once a notebook is chosen', async () => {
    inWebKitTab()
    loaded([readOnly(SHARED), OWN])
    holdText('error')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(within(notice()).getByText(WARNING)).toBeInTheDocument()
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
    expect(within(notice()).getByRole('button', { name: 'Save as a copy' })).toBeDisabled()
    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })
    expect(storeMock.noteState.saveNoteCopy).toHaveBeenCalledWith('note-1', expect.anything(), OWN.id)
  })

  /** Hides the tab, which saves at once, and lets any save run. */
  async function hideTab() {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
  }

  /** Opens another note, which closes this note's editor, then this note again. */
  async function switchAwayAndBack() {
    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
  }

  const savesOfNote1 = () => storeMock.noteState.updateNote.mock.calls.filter(([id]) => id === 'note-1')

  /** Types in note-1's open editor and lets the autosave run. */
  async function typeAndSave(content: string) {
    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: content } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
  }

  it('U7: refused text reopened with a notebook it can write to is not sent on a hide, a note switch or a close, and an edit sends it', async () => {
    loaded([SHARED, OWN])
    storeMock.noteState.notes = [...storeMock.noteState.notes, note('note-2', { title: 'Other', content: 'other body' })]
    // Text refused as unproved, as discarded text a failed copy stored again reopens.
    holdText('unproved')
    await openNote()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(savesOfNote1()).toHaveLength(0)

    await hideTab()
    expect(savesOfNote1()).toHaveLength(0)
    await switchAwayAndBack()
    expect(savesOfNote1()).toHaveLength(0)

    await typeAndSave('typed again after the reopen')
    expect(savesOfNote1()).toHaveLength(1)
    expect(storeMock.noteState.updateNote).toHaveBeenLastCalledWith(
      'note-1',
      { title: 'Original', content: 'typed again after the reopen' },
      expect.objectContaining({ base: storeMock.held!.base }),
    )
  })

  it('U7: text refused as read-only, reopened with a copy that may be on the server, is not sent once write access is back, on a hide or a note switch, and an edit sends it', async () => {
    loaded([readOnly(SHARED), OWN])
    storeMock.noteState.notes = [...storeMock.noteState.notes, note('note-2', { title: 'Other', content: 'other body' })]
    holdText('read-only')
    storeMock.held!.copy = 'unconfirmed'
    storeMock.copyMayHaveLanded = true
    const view = await openNote()
    // The owner gives write access back.
    storeMock.notebookState.lists = [SHARED, OWN]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(savesOfNote1()).toHaveLength(0)

    await hideTab()
    expect(savesOfNote1()).toHaveLength(0)
    await switchAwayAndBack()
    expect(savesOfNote1()).toHaveLength(0)

    await typeAndSave('typed after the copy')
    expect(savesOfNote1()).toHaveLength(1)
  })

  it('U7: text whose Save as a copy here may have reached the server is not sent once write access is back, on a hide, and an edit sends it', async () => {
    let writable = false
    serverReadOnlyUntil(() => writable)
    loaded([SHARED, OWN])
    const view = await openTypeAndSave()
    expect(within(notice()).getByText(READ_ONLY_TEXT)).toBeInTheDocument()
    // The copy was sent and its answer lost.
    storeMock.noteState.saveNoteCopy.mockImplementation(async () => {
      storeMock.copyMayHaveLanded = true
      return { kind: 'failed', reason: 'unconfirmed' }
    })
    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })
    expect(within(notice()).getByText(enMessages.Notes.copyFailedUnconfirmed)).toBeInTheDocument()

    // The list shows the notebook read-only, then writable again: the owner gave write access back.
    writable = true
    storeMock.notebookState.lists = [readOnly(SHARED), OWN]
    view.rerender(page())
    storeMock.notebookState.lists = [SHARED, OWN]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(savesOfNote1()).toHaveLength(1)

    await hideTab()
    expect(savesOfNote1()).toHaveLength(1)

    await typeAndSave('typed after the copy')
    expect(savesOfNote1()).toHaveLength(2)
  })

  it('U7: text refused as read-only whose Save as a copy was refused before anything was sent saves once write access is back', async () => {
    let writable = false
    serverReadOnlyUntil(() => writable)
    loaded([SHARED, OWN])
    const view = await openTypeAndSave()
    // A free account at its note limit: the copy is refused before it is prepared.
    storeMock.noteState.saveNoteCopy.mockResolvedValue({ kind: 'failed', reason: 'note-limit' })
    fireEvent.change(within(notice()).getByRole('combobox', { name: COPY_TARGET }), { target: { value: OWN.id } })
    await act(async () => {
      fireEvent.click(within(notice()).getByRole('button', { name: 'Save as a copy' }))
    })
    expect(within(notice()).getByText(enMessages.Notes.copyFailedNoteLimit)).toBeInTheDocument()
    expect(savesOfNote1()).toHaveLength(1)

    writable = true
    storeMock.notebookState.lists = [readOnly(SHARED), OWN]
    view.rerender(page())
    storeMock.notebookState.lists = [SHARED, OWN]
    view.rerender(page())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(savesOfNote1()).toHaveLength(2)
    expect(saveState()).toHaveTextContent('Saved')
    expect(screen.queryByText(READ_ONLY_TEXT)).not.toBeInTheDocument()
  })

  /** Each save of note-1 says what the store answers it, after `whileSaving` runs as if during the save. */
  function saveAnswers(answers: { refuse?: true; whileSaving?: () => void }[]) {
    storeMock.noteState.updateNote.mockImplementation(async (id: string, _patch: unknown, capture?: { onRefused?: (reason?: string) => void; onSaved?: (etag: string) => void }) => {
      if (id !== 'note-1') return false
      const answer = answers.shift() ?? {}
      answer.whileSaving?.()
      if (answer.refuse) {
        capture?.onRefused?.()
        return false
      }
      capture?.onSaved?.('r-saved')
      return true
    })
  }

  it('U8: a save refused as unproved for an obligation the take-in released while it ran is sent once more, without it', async () => {
    loaded([SHARED, OWN])
    const owed = {}
    storeMock.obligation = owed
    // The take-in (adoptReopenedHeldNotes) releases the obligation while the first save runs.
    saveAnswers([{ refuse: true, whileSaving: () => { storeMock.obligation = undefined } }, {}])

    await openTypeAndSave()

    expect(savesOfNote1()).toHaveLength(2)
    expect(savesOfNote1()[0]![2]).toMatchObject({ obligation: owed })
    expect(savesOfNote1()[1]![1]).toEqual({ title: 'Original', content: 'typed by the member' })
    expect(savesOfNote1()[1]![2]).toMatchObject({ obligation: undefined })
    expect(saveState()).toHaveTextContent('Saved')
    expect(screen.queryByText(enMessages.Notes.conflictUnproved)).not.toBeInTheDocument()
    // Held between the two saves as text that failed, never as refused.
    expect(storeMock.holdNoteDraft.mock.calls.map(([, held]) => held.failed)).toEqual(['error'])
  })

  it('U8: control: a save refused as unproved while its obligation is still owed waits for an edit', async () => {
    loaded([SHARED, OWN])
    const owed = {}
    storeMock.obligation = owed
    saveAnswers([{ refuse: true }])

    await openTypeAndSave()

    expect(savesOfNote1()).toHaveLength(1)
    expect(within(notice()).getByText(enMessages.Notes.conflictUnproved)).toBeInTheDocument()
    expect(storeMock.holdNoteDraft.mock.calls.map(([, held]) => held.failed)).toEqual(['unproved'])
  })
})

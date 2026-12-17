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
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import { OkWorker } from './probe-test-workers'

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel }: { value: string; onChange: (value: string) => void; ariaLabel: string }) => (
    <textarea aria-label={ariaLabel} value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}))

// What the Notes list shows while notebooks are selected: the real page, notebook store and
// notebook rows (beside the page, as in the sidebar). Only the data stores are stand-ins.

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null as object | null,
    domainLoadState: { notes: 'loaded' } as Record<string, string>,
    createCollection: vi.fn(),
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
const CAFE: Notebook = { id: 'cafe', name: 'Café', color: '#8b5cf6', visible: true, accessLevel: 2 }
const HIDDEN: Notebook = { id: 'hidden', name: 'Archive', color: '#06b6d4', visible: false, accessLevel: 1 }
const READ_ONLY: Notebook = { id: 'readonly', name: 'Read me', color: '#10b981', visible: true, accessLevel: 0 }
const ALL = [WORK, HIDDEN, PERSONAL, READ_ONLY, CAFE]
const LONG = 'Quarterly planning for the regional offices and the north team'

function note(id: string, notebookId = 'personal', title = id): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title, content: '', notebookId, created_at: date, updated_at: date, revision: null }
}

function added(notebookId: string): StoredNote {
  const created = note('new-note', notebookId, 'Untitled')
  storeMock.noteState.notes = [...storeMock.noteState.notes, created]
  return created
}

function app() {
  return (
    <>
      <NotesPage />
      <div data-testid="sidebar"><NotebookListPanel /></div>
    </>
  )
}

function renderApp(notebooks: Notebook[] = ALL) {
  useNotebookStore.setState({ lists: notebooks, activeListId: 'personal', narrowedListIds: [] })
  return renderWithIntl(app())
}

const sidebar = () => within(screen.getByTestId('sidebar'))
const row = (name: string) => sidebar().getByRole('button', { name })
const select = (name: string) => act(async () => { fireEvent.click(row(name)) })
const add = (name: string) => act(async () => { fireEvent.click(row(name), { ctrlKey: true }) })
const narrowed = () => useNotebookStore.getState().narrowedListIds
const listedTitles = () => Array.from(document.querySelectorAll('[data-note-id]'), (el) => el.getAttribute('data-note-id')).sort()
const label = () => screen.getByRole('group', { name: 'Show notes from' })
const noLabel = () => expect(screen.queryByRole('group', { name: 'Show notes from' })).not.toBeInTheDocument()
const picker = () => screen.getByRole('button', { name: /^Show notes from: / })
const noPicker = () => expect(screen.queryByRole('button', { name: /^Show notes from: / })).not.toBeInTheDocument()
const clearButton = () => within(label()).getByRole('button', { name: 'Show all notebooks' })
const announcement = () => screen.getByTestId('notebook-filter-status')
// With a note open on a phone the page draws a second New note beside Link contacts, after the heading row's; this is the heading row's.
const main = () => within(screen.getAllByRole('group', { name: 'New note' })[0]!).getByRole<HTMLButtonElement>('button', { name: 'New note' })
const heading = () => screen.getByRole('heading', { name: /Notes/ })

beforeEach(() => {
  vi.stubGlobal('Worker', OkWorker)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
  useSidebarStore.setState({ isExpanded: true })
  storeMock.initializing = false
  storeMock.syncState.isOnline = true
  storeMock.authState.canWrite.mockReturnValue(true)
  storeMock.noteState.notes = [note('p1'), note('w1', 'work'), note('w2', 'work'), note('c1', 'cafe')]
  storeMock.noteState.createNote.mockReset().mockImplementation(
    async ({ notebookId }: { notebookId: string }) => added(notebookId),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the list narrowed to the selection', () => {
  it('lists only one selected notebook\'s notes, without naming it on the rows', async () => {
    renderApp()
    expect(listedTitles()).toEqual(['c1', 'p1', 'w1', 'w2'])
    await select('Work')
    expect(listedTitles()).toEqual(['w1', 'w2'])
    expect(document.querySelector('[data-note-id="w1"]')).not.toHaveTextContent('Work')
  })

  it('lists several, and names each row\'s notebook', async () => {
    renderApp()
    await select('Work')
    await add('Café')
    expect(listedTitles()).toEqual(['c1', 'w1', 'w2'])
    expect(document.querySelector('[data-note-id="w1"]')).toHaveTextContent('Work')
    expect(document.querySelector('[data-note-id="c1"]')).toHaveTextContent('Café')
  })

  it('takes New note\'s target from the selection', async () => {
    renderApp()
    await select('Work')
    await add('Café')
    // The default is not selected: the first of them by name.
    expect(main()).toHaveAccessibleDescription('in Café')
    await add('Personal')
    expect(main()).toHaveAccessibleDescription('in Personal')
  })
})

describe('the label above the list', () => {
  it('names one selected notebook, and its X shows all again and leaves focus on the heading', async () => {
    renderApp()
    noLabel()
    await select('Work')
    expect(label()).toHaveTextContent('Work')
    expect(label()).toHaveAttribute('title', 'Work')
    clearButton().focus()

    await act(async () => { fireEvent.click(clearButton()) })

    expect(narrowed()).toEqual([])
    noLabel()
    expect(listedTitles()).toEqual(['c1', 'p1', 'w1', 'w2'])
    expect(heading()).toHaveFocus()
  })

  it('counts several after the first in the sidebar\'s order, with every name for screen readers and in the title', async () => {
    renderApp()
    await select('Work')
    await add('Café')
    await add('Personal')
    // Default first, then by name.
    const visibleText = label().querySelector('[aria-hidden="true"].truncate')!
    expect(visibleText).toHaveTextContent('Personal and 2 more')
    expect(label()).toHaveAttribute('title', 'Personal, Café, Work')
    expect(within(label()).getByText('Personal, Café, Work')).toHaveClass('sr-only')
  })

  it('keeps a long name from a translation service, cut to the column with the whole name in the title', async () => {
    renderApp([{ ...WORK, name: LONG }, PERSONAL])
    await select(LONG)
    const visibleText = label().querySelector('[aria-hidden="true"].truncate')!
    expect(visibleText).toHaveTextContent(LONG)
    expect(label()).toHaveAttribute('title', LONG)
    expect(label()).toHaveAttribute('translate', 'no')
    // The phone button cuts it too, and its name keeps all of it.
    expect(within(picker()).getByText(LONG)).toHaveClass('truncate')
    expect(picker()).toHaveAccessibleName(`Show notes from: ${LONG}`)
  })

  it('is there with no note in the selection, and the empty state names one or says several', async () => {
    renderApp()
    await select('Read me')
    expect(screen.getByText('No notes in Read me')).toBeInTheDocument()
    expect(label()).toBeInTheDocument()
    expect(picker()).toBeInTheDocument()

    // It cannot take a note, so the text does not say new notes go here.
    expect(screen.getByText('New notes go to the notebook named on New note.')).toBeInTheDocument()

    await select('Archive')
    expect(screen.getByText('New notes go here while this notebook is selected.')).toBeInTheDocument()
    await select('Read me')
    await add('Archive')
    expect(screen.getByText('No notes in the selected notebooks')).toBeInTheDocument()
    expect(screen.getByText('New notes go to the notebook named on New note.')).toBeInTheDocument()
    expect(label()).toBeInTheDocument()
  })

  it('names no notebook in the empty state while New note names none', async () => {
    const named = 'New notes go to the notebook named on New note.'
    const here = 'New notes go here while this notebook is selected.'
    const emptyState = (title: string) => screen.getByText(title).parentElement!
    // One note outside the selections, so it is the selection that is empty.
    storeMock.noteState.notes = [note('p1')]

    // Without a subscription New note is off and names no notebook.
    storeMock.authState.canWrite.mockReturnValue(false)
    const view = renderApp()
    await select('Work')
    expect(emptyState('No notes in Work')).not.toHaveTextContent(here)
    await add('Café')
    expect(emptyState('No notes in the selected notebooks')).not.toHaveTextContent(named)
    view.unmount()

    // No shown notebook can take a note.
    storeMock.authState.canWrite.mockReturnValue(true)
    renderApp([READ_ONLY])
    await select('Read me')
    expect(emptyState('No notes in Read me')).not.toHaveTextContent(named)
    expect(emptyState('No notes in Read me')).toHaveTextContent('No writable notebook is shown')
  })

  it('is there with no visible note at all, and with a search that matches nothing', async () => {
    storeMock.noteState.notes = [note('p1')]
    const view = renderApp()
    await select('Work')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No matching notes')).toBeInTheDocument()
    expect(label()).toBeInTheDocument()

    storeMock.noteState.notes = []
    view.rerender(app())
    expect(screen.getByText('No notes yet')).toBeInTheDocument()
    expect(label()).toBeInTheDocument()
    expect(picker()).toBeInTheDocument()
  })

  it('shows no filter row with one shown notebook and nothing selected', () => {
    renderApp([PERSONAL, HIDDEN])
    noLabel()
    noPicker()
  })

  it('offers the picker button while more than one notebook is shown', () => {
    renderApp()
    noLabel()
    expect(picker()).toHaveAccessibleName('Show notes from: All notebooks')
    expect(screen.queryByRole('button', { name: 'All' })).not.toBeInTheDocument()
  })
})

describe('a way back to all notebooks', () => {
  it('drops a notebook hidden here, and shows all once the last one goes', async () => {
    renderApp()
    await select('Work')
    await add('Café')
    fireEvent.click(screen.getByRole('button', { name: 'Hide Work' }))
    expect(narrowed()).toEqual(['cafe'])
    expect(listedTitles()).toEqual(['c1'])
    fireEvent.click(screen.getByRole('button', { name: 'Hide Café' }))
    expect(narrowed()).toEqual([])
    expect(listedTitles()).toEqual(['p1'])
    noLabel()
  })

  it('drops a notebook the account no longer has', async () => {
    renderApp()
    await select('Work')
    act(() => useNotebookStore.getState().replaceListsFromRemote(ALL.filter((list) => list.id !== 'work')))
    expect(narrowed()).toEqual([])
    expect(listedTitles()).toContain('p1')
    noLabel()
  })

  it('keeps the open note, its editor and what was typed, when the selection changes', async () => {
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: /p1/ }))
    await act(async () => {
      await import('../MarkdownEditor')
    })
    const body = screen.getByRole('textbox', { name: 'Note body' })
    const title = screen.getByRole('textbox', { name: 'Note title' })
    fireEvent.change(title, { target: { value: 'typed' } })

    await select('Work')

    expect(listedTitles()).toEqual(['w1', 'w2'])
    expect(screen.getByRole('textbox', { name: 'Note title' })).toBe(title)
    expect(screen.getByRole('textbox', { name: 'Note body' })).toBe(body)
    expect(title).toHaveValue('typed')
  })

  it('starts at all notebooks again after leaving Notes', async () => {
    const view = renderApp()
    await select('Work')
    view.unmount()
    expect(narrowed()).toEqual([])
    renderWithIntl(app())
    expect(listedTitles()).toEqual(['c1', 'p1', 'w1', 'w2'])
    noLabel()
  })
})

describe('announcements', () => {
  it('says what the list shows on each change, not on first render', async () => {
    renderApp()
    expect(announcement()).toHaveAttribute('aria-live', 'polite')
    expect(announcement()).toHaveTextContent('')
    await select('Work')
    expect(announcement()).toHaveTextContent('Showing notes in Work')
    await add('Café')
    expect(announcement()).toHaveTextContent('Showing notes in Café and 1 more')
    fireEvent.click(sidebar().getByRole('button', { name: 'All notebooks' }))
    expect(announcement()).toHaveTextContent('Showing notes from all notebooks')
  })

  it('says nothing when only the order of the selection changes', async () => {
    renderApp()
    await select('Work')
    await add('Café')
    const said = announcement().textContent
    // Work becomes the default, which lists it first. The list shows the same notes.
    act(() => useNotebookStore.setState({ activeListId: 'work' }))
    expect(label()).toHaveTextContent('Work and 1 more')
    expect(announcement().textContent).toBe(said)
  })

  it('is said from outside the list column, which a narrow screen hides beside an open note', async () => {
    renderApp()
    fireEvent.click(screen.getByRole('button', { name: /p1/ }))
    for (let element = announcement().parentElement; element; element = element.parentElement) {
      expect(element.className).not.toMatch(/(^|\s)hidden(\s|$)/)
    }
  })

  it('keeps the announced words from a translation service', () => {
    renderApp()
    expect(announcement()).toHaveAttribute('translate', 'no')
  })
})

describe('a new note is listed', () => {
  const listCreate = async (name: RegExp) => {
    fireEvent.click(screen.getByRole('button', { name: /^Choose the notebook for a new note/ }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog', { name: 'New note in' })).getByRole('option', { name }))
    })
  }

  it('adds the list pick\'s notebook to the selection, and keeps the default', async () => {
    renderApp()
    await select('Work')
    await listCreate(/Café/)
    expect(narrowed()).toEqual(['work', 'cafe'])
    expect(listedTitles()).toEqual(['new-note', 'c1', 'w1', 'w2'].sort())
    expect(useNotebookStore.getState().activeListId).toBe('personal')
  })

  it('adds the notebook of a row "+", showing a hidden one', async () => {
    renderApp()
    await select('Work')
    await act(async () => { fireEvent.click(sidebar().getByRole('button', { name: 'New note in Archive' })) })
    expect(narrowed()).toEqual(['work', 'hidden'])
    expect(listedTitles()).toContain('new-note')
  })

  it('adds the fallback of New note when no selected notebook can take one', async () => {
    renderApp()
    await select('Read me')
    await act(async () => { fireEvent.click(main()) })
    expect(narrowed()).toEqual(['readonly', 'personal'])
  })

  it('adds the notebook of a create that waits for the connection', async () => {
    storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('queued'))
    renderApp()
    await select('Work')
    await listCreate(/Café/)
    expect(narrowed()).toEqual(['work', 'cafe'])
  })

  it('leaves the selection alone when no note was made', async () => {
    storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('failed'))
    renderApp()
    await select('Work')
    await listCreate(/Café/)
    expect(narrowed()).toEqual(['work'])
  })

  it('does not narrow again after the selection was cleared, or Notes left, while creating', async () => {
    let finish: () => void = () => {}
    storeMock.noteState.createNote.mockImplementation(({ notebookId }: { notebookId: string }) => (
      new Promise<StoredNote>((resolve) => { finish = () => resolve(added(notebookId)) })
    ))
    const view = renderApp()
    await select('Work')
    await act(async () => { fireEvent.click(main()) })
    fireEvent.click(sidebar().getByRole('button', { name: 'All notebooks' }))
    await act(async () => { finish() })
    expect(narrowed()).toEqual([])

    await select('Café')
    await act(async () => { fireEvent.click(main()) })
    view.unmount()
    await act(async () => { finish() })
    expect(narrowed()).toEqual([])
  })

  // The selection outlives the page, so a create from the last visit must not reach into this one.
  it.each([
    ['is made', (notebookId: string) => Promise.resolve(added(notebookId))],
    ['waits for the connection', () => Promise.reject(new NoteNotCreatedError('queued'))],
  ])('leaves the next visit\'s selection alone when a note from the last one %s', async (_, outcome) => {
    let finish: () => void = () => {}
    storeMock.noteState.createNote.mockImplementation(({ notebookId }: { notebookId: string }) => (
      new Promise<StoredNote>((resolve) => { finish = () => resolve(outcome(notebookId)) })
    ))
    const view = renderApp()
    await select('Café')
    await act(async () => { fireEvent.click(main()) })
    expect(storeMock.noteState.createNote).toHaveBeenLastCalledWith(expect.objectContaining({ notebookId: 'cafe' }))
    view.unmount()
    renderWithIntl(app())
    await select('Work')
    await act(async () => { finish() })
    expect(narrowed()).toEqual(['work'])
  })

  it('does not take back a notebook hidden or deleted while its note was being created', async () => {
    let finish: () => void = () => {}
    storeMock.noteState.createNote.mockImplementation(({ notebookId }: { notebookId: string }) => (
      new Promise<StoredNote>((resolve) => { finish = () => resolve(added(notebookId)) })
    ))
    renderApp()
    await select('Work')
    await add('Café')
    await act(async () => { fireEvent.click(main()) })
    fireEvent.click(screen.getByRole('button', { name: 'Hide Café' }))
    await act(async () => { finish() })
    expect(narrowed()).toEqual(['work'])

    // Deleted: the selection keeps another notebook, so only the list of notebooks can refuse it.
    fireEvent.click(screen.getByRole('button', { name: 'Show Café' }))
    await add('Café')
    await act(async () => { fireEvent.click(main()) })
    expect(storeMock.noteState.createNote).toHaveBeenLastCalledWith(expect.objectContaining({ notebookId: 'cafe' }))
    act(() => useNotebookStore.getState().replaceListsFromRemote(ALL.filter((list) => list.id !== 'cafe')))
    await act(async () => { finish() })
    expect(narrowed()).toEqual(['work'])
  })

  it('gives the heading focus when loading takes the open phone picker away', async () => {
    storeMock.noteState.notes = []
    const view = renderApp()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Show notes from: / })) })
    storeMock.initializing = true
    await act(async () => { view.rerender(app()) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement?.tagName).toBe('H2')
  })

  it('gives the heading focus when the phone picker closes and its button is gone', async () => {
    renderApp()
    const button = picker()
    // At md and up the button is hidden, as after a phone was turned on its side, and a hidden
    // element takes no focus.
    vi.spyOn(button, 'focus').mockImplementation(() => {})
    fireEvent.click(button)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Done' })) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(heading()).toHaveFocus()
  })

  it('selects nothing when nothing was selected', async () => {
    renderApp()
    await listCreate(/Café/)
    expect(narrowed()).toEqual([])
  })
})

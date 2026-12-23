import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useFreeSelection } from '@/app/lib/hosted-plan'
import NotesPage from '../page'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import itMessages from '../../../../messages/it.json'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import { OkWorker } from './probe-test-workers'

// The split New note button, wired as in the app: the real page, notebook store and notebook
// list (beside the page, as in the sidebar). Only the data stores are stand-ins.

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
// Server order differs from the order the sidebar shows: default first, then by name.
const ALL = [WORK, HIDDEN, PERSONAL, READ_ONLY, CAFE]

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

/** Below md the list opens as a bottom sheet, at md and up as a popover. */
let wide = true

function app() {
  return (
    <>
      <NotesPage />
      <div data-testid="sidebar"><NotebookListPanel /></div>
    </>
  )
}

function renderApp(notebooks: Notebook[] = ALL, activeListId = 'personal') {
  useNotebookStore.setState({ lists: notebooks, activeListId })
  return renderWithIntl(app())
}

const group = () => screen.getByRole('group', { name: 'New note' })
const main = () => within(group()).getByRole<HTMLButtonElement>('button', { name: 'New note' })
const opener = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Choose the notebook for a new note/ })
const noOpener = () => screen.queryByRole('button', { name: /^Choose the notebook for a new note/ })
const dialog = () => screen.getByRole('dialog', { name: 'New note in' })
const noDialog = () => expect(screen.queryByRole('dialog', { name: 'New note in' })).not.toBeInTheDocument()
const options = () => within(dialog()).getAllByRole('option')
const option = (name: RegExp) => within(dialog()).getByRole('option', { name })
const field = () => within(dialog()).getByRole<HTMLInputElement>('searchbox', { name: 'Find a notebook' })
const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
const heading = () => screen.getByRole('heading', { name: /Notes/ })
const optionNames = () => options().map((item) => item.textContent)
const key = (element: Element, name: string, init: Record<string, unknown> = {}) => fireEvent.keyDown(element, { key: name, ...init })
const focused = () => document.activeElement as HTMLElement

beforeEach(() => {
  wide = true
  vi.stubGlobal('Worker', OkWorker)
  vi.stubGlobal('matchMedia', (query: string) => ({
    // A max-width query is the one-pane layout: it matches on a phone, not on a wide screen.
    matches: query.includes('max-width') ? !wide : wide,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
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

describe('Free with ten owned notes', () => {
  beforeEach(() => {
    Object.assign(storeMock.authState, { hostedPlan: 'free' })
    storeMock.noteState.notes = Array.from({ length: 10 }, (_, index) => note('owned-' + index))
    useFreeSelection.setState({
      epoch: getAccountEpoch(),
      usage: {
        revision: 1, storagePercent: 32, ownedCollections: [PERSONAL.id],
        incomingCollections: [WORK.id], editableCollections: [PERSONAL.id, WORK.id],
      },
    })
  })

  afterEach(() => {
    Object.assign(storeMock.authState, { hostedPlan: null })
    useFreeSelection.setState(useFreeSelection.getInitialState())
  })

  it('keeps a blocked search open and lets the keyboard choose a shared notebook', async () => {
    renderApp([PERSONAL, WORK])
    expect(main()).toBeDisabled()
    fireEvent.click(opener())
    fireEvent.change(field(), { target: { value: 'Personal' } })
    key(field(), 'Enter')
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    expect(option(/Personal/)).toHaveAttribute('aria-disabled', 'true')
    expect(option(/Personal/)).toHaveTextContent('10-note limit reached')
    expect(main()).toHaveAttribute('title', '10-note limit reached')

    fireEvent.change(field(), { target: { value: '' } })
    key(field(), 'ArrowDown')
    expect(option(/Personal/)).toHaveFocus()
    key(focused(), 'ArrowDown')
    expect(option(/Work/)).toHaveFocus()
    await act(async () => { key(focused(), 'Enter') })
    expect(storeMock.noteState.createNote).toHaveBeenCalledExactlyOnceWith({ notebookId: WORK.id })
    expect(useNotebookStore.getState().activeListId).toBe(PERSONAL.id)
    noDialog()
  })

  it('creates in a shared default from the main button', async () => {
    renderApp([PERSONAL, WORK], WORK.id)
    expect(main()).toBeEnabled()
    await act(async () => { fireEvent.click(main()) })
    expect(storeMock.noteState.createNote).toHaveBeenCalledExactlyOnceWith({ notebookId: WORK.id })
  })
})

describe('the two parts of New note', () => {
  it('keeps the main part named "New note", described by the notebook it creates in', async () => {
    renderApp()

    expect(main()).toHaveAccessibleName('New note')
    expect(main()).toHaveAccessibleDescription('in Personal')
    // No caption under the button: only the description says it, and only to a screen reader.
    const said = screen.getAllByText('in Personal')
    expect(said).toHaveLength(1)
    expect(said[0]).toHaveClass('sr-only')

    await act(async () => { fireEvent.click(main()) })
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'personal' })
  })

  it('names the target on the notebook part, cut at md and up with the whole name kept', () => {
    const long = 'Quarterly planning for the regional offices, shared with finance'
    renderApp([{ ...PERSONAL, name: long }])

    expect(opener()).toHaveAccessibleName(`Choose the notebook for a new note: ${long}`)
    expect(opener()).toHaveAttribute('title', long)
    expect(opener()).toHaveAttribute('aria-haspopup', 'dialog')
    expect(opener()).toHaveAttribute('aria-expanded', 'false')
    expect(opener()).toHaveAttribute('translate', 'no')
    const name = within(opener()).getByText(long)
    expect(name).toHaveClass('truncate', 'max-w-[10rem]', 'max-md:hidden')
  })

  it('keeps both parts 44px tall on phones and on touch, 40px with a mouse, and both in one group', () => {
    renderApp()

    expect(main()).toHaveClass('min-h-10', 'max-md:min-h-[44px]', '[@media(pointer:coarse)]:min-h-[44px]')
    expect(opener()).toHaveClass('min-h-10', 'max-md:min-h-[44px]', '[@media(pointer:coarse)]:min-h-[44px]', 'max-md:min-w-[44px]')
    expect(group()).toContainElement(opener())
    // Below 360px only the "+" shows; the name stays.
    expect(within(main()).getByText('New note')).toHaveClass('max-[359px]:sr-only')
  })

  it('follows the target as New note does', () => {
    renderApp([PERSONAL, WORK], 'work')
    expect(opener()).toHaveAccessibleName('Choose the notebook for a new note: Work')

    act(() => useNotebookStore.setState({ activeListId: 'personal' }))
    expect(opener()).toHaveAccessibleName('Choose the notebook for a new note: Personal')
    expect(main()).toHaveAccessibleDescription('in Personal')
  })

  it('writes the new words in Italian', () => {
    useNotebookStore.setState({ lists: [PERSONAL, WORK], activeListId: 'personal' })
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )

    const part = screen.getByRole('button', { name: 'Scegli il blocco appunti per una nuova nota: Personal' })
    fireEvent.click(part)
    const list = screen.getByRole('dialog', { name: 'Nuova nota in' })
    const find = within(list).getByRole('searchbox', { name: 'Cerca un blocco appunti' })
    fireEvent.change(find, { target: { value: 'zzz' } })
    expect(within(list).getByText('Nessun blocco appunti corrispondente')).toBeInTheDocument()
  })
})

describe('the notebook list of the split button', () => {
  it('lists the shown writable notebooks in the sidebar order, the target selected', () => {
    renderApp()
    fireEvent.click(opener())

    expect(opener()).toHaveAttribute('aria-expanded', 'true')
    expect(opener()).toHaveAttribute('aria-controls', dialog().id)
    expect(within(dialog()).getByRole('listbox', { name: 'Notebooks' })).toBeInTheDocument()
    expect(optionNames()).toEqual(['PersonalDefault notebook', 'Café', 'Work'])
    expect(options().map((item) => item.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
    for (const item of options()) expect(item).toHaveAttribute('translate', 'no')
    expect(focused()).toBe(option(/Personal/))
    // A popover, not modal.
    expect(dialog()).not.toHaveAttribute('aria-modal')
  })

  it('draws the default notebook star in the app amber pair, as the sidebar row does', () => {
    renderApp()
    fireEvent.click(opener())

    const star = option(/Personal/).querySelector('svg.fill-current')
    expect(star).toHaveClass('text-amber-800', 'dark:text-amber-400')
    expect(star).not.toHaveClass('text-amber-700')
    expect(option(/Work/).querySelector('svg.fill-current')).toBeNull()
  })

  it('creates one note in the chosen notebook, changes no default, and leaves the title focused', async () => {
    renderApp()
    fireEvent.click(opener())

    await act(async () => { fireEvent.click(option(/Work/)) })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'work' })
    noDialog()
    expect(useNotebookStore.getState().activeListId).toBe('personal')
    expect(title()).toHaveValue('Untitled')
    expect(title()).toHaveFocus()
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toHaveValue('work')
  })

  // The sidebar keeps the name after a refused create. That is the sidebar's business: a note
  // picked from the header list takes the title, as the main part does.
  it('focuses the title while a refused notebook name still sits in the sidebar', async () => {
    storeMock.etebaseState.createCollection.mockReset().mockRejectedValue(new Error('refused'))
    renderApp()
    const sidebar = within(screen.getByTestId('sidebar'))
    fireEvent.click(sidebar.getByRole('button', { name: 'Add notebook' }))
    const name = sidebar.getByRole('textbox', { name: 'Notebook name' })
    fireEvent.change(name, { target: { value: 'Plans' } })
    // Focus leaving the field saves it, once; the refusal puts the name back.
    await act(async () => { opener().focus() })
    expect(storeMock.etebaseState.createCollection).toHaveBeenCalledTimes(1)
    expect(sidebar.getByRole('textbox', { name: 'Notebook name' })).toHaveValue('Plans')
    fireEvent.click(opener())

    await act(async () => { fireEvent.click(option(/Work/)) })

    expect(title()).toHaveValue('Untitled')
    expect(title()).toHaveFocus()
  })

  it('adds the picked notebook to a narrowed list', async () => {
    renderApp()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Personal' })) })
    fireEvent.click(opener())

    await act(async () => { fireEvent.click(option(/Work/)) })

    expect(useNotebookStore.getState().narrowedListIds).toEqual(['personal', 'work'])
    expect(main()).toHaveAccessibleDescription('in Personal')
  })

  it('returns focus to the notebook part when no note was made', async () => {
    storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('failed'))
    renderApp()
    fireEvent.click(opener())

    await act(async () => { fireEvent.click(option(/Work/)) })

    noDialog()
    expect(opener()).toHaveFocus()
  })

  // A browser takes focus off the part when the create turns it off; jsdom does not.
  it('gets focus back when the create fails after the browser dropped it', async () => {
    let fail: () => void = () => {}
    storeMock.noteState.createNote.mockImplementation(() => new Promise((_resolve, reject) => {
      fail = () => reject(new NoteNotCreatedError('failed'))
    }))
    renderApp()
    fireEvent.click(opener())
    act(() => option(/Work/).click())
    expect(opener()).toBeDisabled()
    // jsdom will not blur a disabled button, so focus leaves by way of the heading.
    act(() => {
      heading().focus()
      heading().blur()
    })
    expect(document.body).toHaveFocus()

    await act(async () => { fail() })

    expect(opener()).toBeEnabled()
    expect(opener()).toHaveFocus()
  })

  it('creates nothing from a held Enter or Space, which carries on from the press that opened the list', async () => {
    renderApp()
    fireEvent.click(opener())

    await act(async () => { key(focused(), 'Enter', { repeat: true }) })
    await act(async () => { key(focused(), ' ', { repeat: true }) })
    fireEvent.change(field(), { target: { value: 'wor' } })
    await act(async () => { key(field(), 'Enter', { repeat: true }) })

    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    expect(dialog()).toBeInTheDocument()
  })

  it('stays open on an Escape that only cancels a composition', () => {
    renderApp()
    fireEvent.click(opener())
    field().focus()

    key(field(), 'Escape', { isComposing: true })

    expect(dialog()).toBeInTheDocument()
  })

  it.each([['Enter'], [' ']])('creates on %j at the focused option', async (pressed) => {
    renderApp()
    fireEvent.click(opener())
    key(focused(), 'ArrowDown')

    await act(async () => { key(focused(), pressed) })

    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'cafe' })
    noDialog()
  })

  it('opens on the target with Down and on the last notebook with Up', () => {
    renderApp()
    opener().focus()

    key(opener(), 'ArrowDown')
    expect(focused()).toBe(option(/Personal/))
    key(focused(), 'Escape')
    expect(opener()).toHaveFocus()

    key(opener(), 'ArrowUp')
    expect(focused()).toBe(option(/Work/))
  })

  it('moves with Down, Up, Home and End, with one Tab stop in the list', () => {
    renderApp()
    fireEvent.click(opener())
    const stops = () => options().filter((item) => item.tabIndex === 0)

    key(focused(), 'ArrowDown')
    expect(focused()).toBe(option(/Café/))
    expect(stops()).toEqual([option(/Café/)])
    key(focused(), 'End')
    expect(focused()).toBe(option(/Work/))
    key(focused(), 'ArrowDown')
    expect(focused()).toBe(option(/Work/))
    key(focused(), 'Home')
    expect(focused()).toBe(option(/Personal/))
    key(focused(), 'ArrowUp')
    expect(focused()).toBe(option(/Personal/))
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
  })

  it('scrolls the focused notebook into view, which Firefox leaves partly hidden', () => {
    const scrolled: [string, unknown][] = []
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled.push([this.textContent ?? '', options])
    }
    try {
      renderApp()
      fireEvent.click(opener())
      key(focused(), 'End')
      expect(scrolled.at(-1)).toEqual([expect.stringContaining('Work'), { block: 'nearest' }])
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it('sends a typed letter to the find field, which matches whatever the accents and case', () => {
    renderApp()
    fireEvent.click(opener())
    expect(field()).not.toHaveFocus()

    key(focused(), 'c')
    expect(field()).toHaveFocus()
    expect(field()).toHaveValue('c')

    fireEvent.change(field(), { target: { value: 'CAFE' } })
    expect(optionNames()).toEqual(['Café'])
    expect(options()[0]).toHaveAttribute('tabindex', '0')

    fireEvent.change(field(), { target: { value: 'zzz' } })
    expect(within(dialog()).queryAllByRole('option')).toHaveLength(0)
    expect(within(dialog()).getByRole('status')).toHaveTextContent('No matching notebooks')
  })

  it('leaves a shortcut with Ctrl or Meta alone', () => {
    renderApp()
    fireEvent.click(opener())
    const start = focused()

    expect(key(start, 'f', { ctrlKey: true })).toBe(true)
    expect(key(start, 'f', { metaKey: true })).toBe(true)
    expect(field()).toHaveValue('')
    expect(start).toHaveFocus()
  })

  it('keeps names out of spelling services from the find field', () => {
    renderApp()
    fireEvent.click(opener())

    expect(field()).toHaveAttribute('spellcheck', 'false')
    expect(field()).toHaveAttribute('autocomplete', 'off')
    expect(field()).toHaveAttribute('autocorrect', 'off')
    expect(field()).toHaveAttribute('autocapitalize', 'off')
  })

  it('asks Grammarly and browser writing suggestions to stay out of the find field', () => {
    renderApp()
    fireEvent.click(opener())

    expect(field()).toHaveAttribute('writingsuggestions', 'false')
    expect(field()).toHaveAttribute('data-gramm', 'false')
  })

  it('moves from the field to the first notebook with Down', () => {
    renderApp()
    fireEvent.click(opener())
    field().focus()

    key(field(), 'ArrowDown')

    expect(focused()).toBe(option(/Personal/))
  })

  it('creates in the first match on Enter in the field, and nothing on Enter in an empty one', async () => {
    renderApp()
    fireEvent.click(opener())
    field().focus()

    await act(async () => { key(field(), 'Enter') })
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    expect(dialog()).toBeInTheDocument()

    fireEvent.change(field(), { target: { value: 'wor' } })
    await act(async () => { key(field(), 'Enter') })
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'work' })
  })

  it('closes on Escape, from an option or the field, and returns focus to the notebook part', () => {
    renderApp()
    fireEvent.click(opener())
    key(focused(), 'Escape')
    noDialog()
    expect(opener()).toHaveFocus()
    expect(opener()).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(opener())
    field().focus()
    key(field(), 'Escape')
    noDialog()
    expect(opener()).toHaveFocus()
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
  })

  // A screen reader reads the state as focus arrives, so the close has to be on the page by then.
  it.each([['popover', true], ['sheet', false]])('says collapsed when focus returns from the %s', (_, isWide) => {
    wide = isWide
    renderApp()
    fireEvent.click(opener())
    const seen: (string | null)[] = []
    opener().addEventListener('focus', () => seen.push(opener().getAttribute('aria-expanded')))

    key(focused(), 'Escape')

    expect(seen).toEqual(['false'])
  })

  it('closes on a second press of the notebook part, which gets focus', () => {
    renderApp()
    fireEvent.click(opener())
    fireEvent.pointerDown(opener())
    expect(dialog()).toBeInTheDocument()

    // As in Safari, where a press on a button moves no focus: it is still on the option.
    fireEvent.click(opener())

    noDialog()
    expect(opener()).toHaveFocus()
  })

  it('closes on a press outside, not on one inside', () => {
    renderApp()
    fireEvent.click(opener())

    fireEvent.pointerDown(field())
    expect(dialog()).toBeInTheDocument()
    fireEvent.pointerDown(heading())
    noDialog()
  })

  it('closes when focus leaves it, not when focus goes back to the notebook part', () => {
    renderApp()
    fireEvent.click(opener())

    act(() => opener().focus())
    expect(dialog()).toBeInTheDocument()
    act(() => main().focus())

    noDialog()
    expect(main()).toHaveFocus()
  })
})

describe('the list as a sheet on phones', () => {
  beforeEach(() => { wide = false })

  it('is a modal dialog in the body with a 44px Close button', () => {
    renderApp()
    fireEvent.click(opener())

    expect(dialog()).toHaveAttribute('aria-modal', 'true')
    expect(dialog().parentElement).toBe(document.body)
    expect(focused()).toBe(option(/Personal/))

    const close = within(dialog()).getByRole('button', { name: 'Close' })
    expect(close).toHaveClass('touch-target')
    fireEvent.click(close)
    noDialog()
    expect(opener()).toHaveFocus()
  })

  it('closes on a tap on the backdrop and returns focus', () => {
    renderApp()
    fireEvent.click(opener())
    const backdrop = document.querySelector('[data-picker-backdrop]')!
    fireEvent.pointerDown(backdrop)
    expect(dialog()).toBeInTheDocument()

    fireEvent.click(backdrop)

    noDialog()
    expect(opener()).toHaveFocus()
  })

  // The release notes can open over the sheet; keys are theirs then, as with the notebooks sheet.
  it('leaves Escape and Tab to another modal dialog opened over it', () => {
    renderApp()
    fireEvent.click(opener())
    const start = focused()
    const other = document.createElement('div')
    other.setAttribute('role', 'dialog')
    other.setAttribute('aria-modal', 'true')
    document.body.appendChild(other)

    expect(key(start, 'Tab')).toBe(true)
    expect(key(start, 'Escape')).toBe(true)

    expect(dialog()).toBeInTheDocument()
    other.remove()
    key(start, 'Escape')
    noDialog()
  })

  it('keeps Tab inside the sheet', () => {
    renderApp()
    fireEvent.click(opener())
    const close = within(dialog()).getByRole('button', { name: 'Close' })

    // From the last stop (the list's one Tab stop) to the first, and back.
    key(focused(), 'Tab')
    expect(close).toHaveFocus()
    key(close, 'Tab', { shiftKey: true })
    expect(focused()).toBe(option(/Personal/))

    // From outside, such as after a tap on nothing, Tab comes back in.
    act(() => focused().blur())
    key(document.body, 'Tab')
    expect(close).toHaveFocus()
  })
})

// An on-screen keyboard covers the page without resizing it: only the visual viewport gets smaller.
describe('the sheet with an on-screen keyboard up', () => {
  const PAGE = 439
  let viewport: EventTarget & { height: number; offsetTop: number; scale: number }

  function showViewport(height: number, offsetTop = 0, scale = 1) {
    act(() => {
      Object.assign(viewport, { height, offsetTop, scale })
      viewport.dispatchEvent(new Event('resize'))
    })
  }

  beforeEach(() => {
    wide = false
    viewport = Object.assign(new EventTarget(), { height: PAGE, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', PAGE)
  })

  it('sits on top of the keyboard, no taller than what is left to see', () => {
    renderApp()
    fireEvent.click(opener())
    expect(dialog().style.bottom).toBe('')

    showViewport(181, 80)

    expect(dialog().style.bottom).toBe('178px')
    expect(dialog().style.maxHeight).toBe('181px')

    showViewport(PAGE)

    expect(dialog().style.bottom).toBe('')
    expect(dialog().style.maxHeight).toBe('')
  })

  it('opens above a keyboard that is already up', () => {
    viewport.height = 181
    renderApp()
    fireEvent.click(opener())

    expect(dialog().style.bottom).toBe('258px')
    expect(dialog().style.maxHeight).toBe('181px')
  })

  it('follows the page as it is panned, keeping its height at the bottom of the page', () => {
    renderApp()
    fireEvent.click(opener())
    showViewport(181)

    act(() => {
      viewport.offsetTop = 258
      viewport.dispatchEvent(new Event('scroll'))
    })

    expect(dialog().style.bottom).toBe('0px')
    expect(dialog().style.maxHeight).toBe('181px')
  })

  it('stays where it is under a pinch zoom', () => {
    renderApp()
    fireEvent.click(opener())

    showViewport(220, 100, 2)

    expect(dialog().style.bottom).toBe('')
    expect(dialog().style.maxHeight).toBe('')
  })

  it('can be scrolled as a whole, and keeps room for one option', () => {
    renderApp()
    fireEvent.click(opener())

    expect(dialog()).toHaveClass('overflow-y-auto')
    expect(within(dialog()).getByRole('listbox')).toHaveClass('min-h-[3.25rem]')
  })

  it('scrolls the first match into the little that is left to see', () => {
    const scrolled: (string | null)[] = []
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      expect(options).toEqual({ block: 'nearest' })
      scrolled.push(this.textContent)
    }
    try {
      renderApp()
      fireEvent.click(opener())
      const field = within(dialog()).getByRole('searchbox', { name: 'Find a notebook' })
      // A tap in the field, which is what raises the keyboard.
      act(() => field.focus())
      scrolled.length = 0

      // Without a keyboard the list stays where the user left it.
      fireEvent.change(field, { target: { value: 'wor' } })
      expect(scrolled).toEqual([])

      showViewport(181, 80)
      expect(scrolled).toEqual(['Work'])

      fireEvent.change(field, { target: { value: 'caf' } })
      expect(scrolled).toEqual(['Work', 'Café'])
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })

  function watchScrolls() {
    const scrolled: (string | null)[] = []
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this.textContent) }
    return scrolled
  }
  const stopWatchingScrolls = () => { delete (Element.prototype as Partial<Element>).scrollIntoView }

  // A keyboard raised elsewhere, such as by the note editor, goes once an option takes focus.
  it('opens on the selected notebook over a keyboard that is already up', async () => {
    const scrolled = watchScrolls()
    try {
      viewport.height = 181
      renderApp()
      // Narrowed to Work, which is not the first in the list: the default is.
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Work' })) })
      fireEvent.click(opener())

      expect(focused()).toBe(option(/Work/))
      expect(scrolled.at(-1)).toBe('Work')
      showViewport(PAGE)
      expect(scrolled.at(-1)).toBe('Work')
    } finally {
      stopWatchingScrolls()
    }
  })

  it('leaves a list the user has dragged where it is, until the next search or keyboard', () => {
    const scrolled = watchScrolls()
    try {
      renderApp()
      fireEvent.click(opener())
      const field = within(dialog()).getByRole('searchbox', { name: 'Find a notebook' })
      act(() => field.focus())
      showViewport(181, 80)
      scrolled.length = 0

      fireEvent.touchMove(within(dialog()).getByRole('listbox'))
      showViewport(150, 80)
      expect(scrolled).toEqual([])

      fireEvent.change(field, { target: { value: 'wor' } })
      expect(scrolled).toEqual(['Work'])

      fireEvent.touchMove(within(dialog()).getByRole('listbox'))
      showViewport(PAGE)
      showViewport(181, 80)
      expect(scrolled).toEqual(['Work', 'Work'])
    } finally {
      stopWatchingScrolls()
    }
  })

  it('leaves the popover on a wide page where it is', () => {
    wide = true
    renderApp()
    fireEvent.click(opener())

    showViewport(181, 80)

    expect(dialog().style.bottom).toBe('')
    expect(dialog().style.maxHeight).toBe('')
  })

  it('stops watching once it is closed', () => {
    const added = vi.spyOn(viewport, 'addEventListener')
    const removed = vi.spyOn(viewport, 'removeEventListener')
    renderApp()
    fireEvent.click(opener())
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }))

    expect(added.mock.calls.map(([type]) => type)).toEqual(['resize', 'scroll'])
    expect(removed.mock.calls).toEqual(added.mock.calls)
  })
})

describe('states of the two parts', () => {
  it('turns both off while notes load, with only the chevron on the notebook part', () => {
    storeMock.initializing = true
    storeMock.noteState.notes = []
    renderApp()

    expect(main()).toBeDisabled()
    const part = within(group()).getByRole('button', { name: 'Notebooks' })
    expect(part).toBeDisabled()
    expect(part).not.toHaveTextContent('Personal')
    expect(noOpener()).not.toBeInTheDocument()
  })

  it('turns both off while offline, still naming the target and saying why', () => {
    storeMock.syncState.isOnline = false
    renderApp()
    const why = 'New note is turned off while you are offline. A new note needs a connection.'

    expect(main()).toBeDisabled()
    expect(main()).toHaveAttribute('title', why)
    expect(opener()).toBeDisabled()
    expect(opener()).toHaveAttribute('title', why)
    expect(opener()).toHaveAccessibleName('Choose the notebook for a new note: Personal')
  })

  it('shows no notebook part without a subscription', () => {
    storeMock.authState.canWrite.mockReturnValue(false)
    renderApp()

    expect(main()).toBeDisabled()
    expect(main()).toHaveAttribute('title', 'Subscription required')
    expect(noOpener()).not.toBeInTheDocument()
    expect(within(group()).getAllByRole('button')).toHaveLength(1)
  })

  it('shows no notebook part while no shown notebook can take a note', () => {
    renderApp([HIDDEN, READ_ONLY])

    expect(main()).toBeDisabled()
    expect(main()).toHaveAttribute('title', 'No writable notebook is shown')
    expect(noOpener()).not.toBeInTheDocument()
  })

  it('offers a list of one, so the part always looks the same', () => {
    renderApp([PERSONAL])
    fireEvent.click(opener())
    expect(options()).toHaveLength(1)
  })

  it('turns both off, and closes an open list, while a create runs', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(opener())

    act(() => main().click())

    noDialog()
    expect(main()).toBeDisabled()
    expect(opener()).toBeDisabled()
    await finish()
    expect(opener()).toBeEnabled()
    // Closed for good, not only hidden while the create ran.
    noDialog()
    expect(title()).toHaveFocus()
  })

  it('turns the options off and says why when the connection drops while the list is open', async () => {
    const view = renderApp()
    fireEvent.click(opener())

    storeMock.syncState.isOnline = false
    view.rerender(app())

    expect(dialog()).toBeInTheDocument()
    for (const item of options()) expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog()).getByRole('status')).toHaveTextContent('A new note needs a connection.')
    await act(async () => { fireEvent.click(option(/Work/)) })
    await act(async () => { key(option(/Work/), 'Enter') })
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()

    storeMock.syncState.isOnline = true
    view.rerender(app())
    expect(option(/Work/)).not.toHaveAttribute('aria-disabled')
    expect(within(dialog()).getByRole('status')).toHaveTextContent('')
  })

  it('moves focus to the page heading when closed while offline, where the part cannot take it', () => {
    const view = renderApp()
    fireEvent.click(opener())
    storeMock.syncState.isOnline = false
    view.rerender(app())

    key(focused(), 'Escape')

    noDialog()
    expect(heading()).toHaveFocus()
  })

  it('follows the notebooks while open, moving focus off one that is gone', () => {
    renderApp()
    fireEvent.click(opener())
    key(focused(), 'End')
    expect(focused()).toBe(option(/Work/))

    act(() => useNotebookStore.setState({ lists: [PERSONAL, CAFE, { ...WORK, visible: false }] }))

    expect(optionNames()).toEqual(['PersonalDefault notebook', 'Café'])
    expect(focused()).toBe(option(/Personal/))
  })

  it('closes if notes are loading again, rather than offering a choice that would do nothing', () => {
    const view = renderApp()
    fireEvent.click(opener())

    storeMock.initializing = true
    storeMock.noteState.notes = []
    view.rerender(app())

    noDialog()
    expect(heading()).toHaveFocus()
  })

  it('closes and moves focus to the heading when the last notebook goes', () => {
    renderApp()
    fireEvent.click(opener())

    act(() => useNotebookStore.setState({ lists: [READ_ONLY] }))

    noDialog()
    expect(noOpener()).not.toBeInTheDocument()
    expect(heading()).toHaveFocus()
  })
})

describe('one create at a time', () => {
  it('creates one note for a double press on an option', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(opener())
    const work = option(/Work/)

    act(() => {
      work.click()
      work.click()
    })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    await finish()
  })

  it('creates one note from the list, the main part and a row "+" together', async () => {
    const finish = pendingCreate()
    renderApp()
    fireEvent.click(opener())
    const work = option(/Work/)
    const row = within(screen.getByTestId('sidebar')).getByRole<HTMLButtonElement>('button', { name: 'New note in Café' })
    const plain = main()

    // Same tick: nothing has rendered yet, so only the in-flight guard can stop these.
    act(() => {
      work.click()
      plain.click()
      row.click()
    })

    expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'work' })
    await finish()
  })
})

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { useEffect, useRef, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import itMessages from '../../../../messages/it.json'
import deMessages from '../../../../messages/de.json'
import { useFreeSelection, type FreeUsage } from '@/app/lib/hosted-plan'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import type { Note } from '@silentsuite/core'
import type { Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { NoteNotCreatedError } from '@/app/lib/note-not-created'
import { useToastStore } from '@/app/stores/use-toast-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'
import { NOTE_CONTROL, NOTE_CONTROL_HEIGHT } from '../note-control'
import { chooseNoteAction, noteActionNames } from './note-actions'
import { resetNotePreviewWarmupForTests } from '../note-preview-warmup'

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
}))

type DomainStatus = 'unknown' | 'loaded' | 'failed'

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
    heldTextReopen: 'idle' as 'idle' | 'running',
    closingNoteIds: [] as string[],
    canWriteNote: (note: Note) => {
      const notebook = storeMock.notebookState.lists.find((list) => list.id === note.notebookId)
      return notebook?.accessLevel === 1 || notebook?.accessLevel === 2
    },
  },
  notebookState: {
    lists: [] as Notebook[],
    activeListId: 'all',
    narrowedListIds: [] as string[],
    toggleNarrowed: () => {},
    addToNarrowing: () => {},
    clearNarrowing: () => {},
  },
  syncState: { isOnline: true },
  authState: { canWrite: vi.fn(() => true), hostedPlan: null as 'free' | 'premium' | null },
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: (selector: (state: typeof storeMock.noteState) => unknown) => selector(storeMock.noteState),
  // No obligations or custody here; the #744 editor lifecycle has its own rendered test.
  getNoteObligation: () => undefined,
  observeNoteCustody: async () => {},
  proveNoteBase: async () => false,
  registerNoteEditor: () => () => {},
  noteEditorStateChanged: () => {},
  releaseNoteObligation: () => {},
  // Held text and closing saves are covered by the rendered #744 editor test.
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
}))

vi.mock('@/app/stores/use-notebook-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/stores/use-notebook-store')>()),
  // The notebook panel reads the whole state, the page one field at a time.
  useNotebookStore: (selector: (state: typeof storeMock.notebookState) => unknown = (state) => state) => selector(storeMock.notebookState),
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
  MobileCollectionSheet: ({ open, onClose }: { open: boolean; onClose: () => void }) => (
    open ? <div data-testid="collection-sheet"><button type="button" data-testid="collection-sheet-close" onClick={onClose}>Close sheet</button></div> : null
  ),
}))

// The real renderer and editor are covered by their own test files.
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-preview">{children}</div>,
}))

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, ariaDescribedBy, readOnly, placeholder, className, onRefusedInput, focusRequest }: {
    value: string
    onChange: (value: string) => void
    ariaLabel: string
    ariaDescribedBy?: string
    readOnly?: boolean
    placeholder?: string
    className?: string
    onRefusedInput?: (refused: 'file' | 'noText') => void
    focusRequest?: number
  }) => {
    // Stands in for the editor's own focusRequest (MarkdownEditor.test.tsx): focus at mount and whenever it grows.
    const field = useRef<HTMLTextAreaElement>(null)
    const seen = useRef(0)
    useEffect(() => {
      if ((focusRequest ?? 0) > seen.current) field.current?.focus()
      seen.current = focusRequest ?? 0
    }, [focusRequest])
    return (
    <textarea
      ref={field}
      data-focus-request={focusRequest ?? 0}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      placeholder={placeholder}
      readOnly={readOnly}
      className={className}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      // Stands in for the editor's own guard (MarkdownEditor.test.tsx): a paste with no plain text is refused.
      onPaste={(event) => {
        if (event.clipboardData.getData('text/plain')) return
        event.preventDefault()
        onRefusedInput?.(event.clipboardData.files.length > 0 ? 'file' : 'noText')
      }}
    />
    )
  },
}))

const NOTEBOOK: Notebook = { id: 'notes-1', name: 'Personal Notes', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'notes-2', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }

function note(id: string, overrides: Partial<StoredNote> = {}): StoredNote {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId: 'notes-1', created_at: date, updated_at: date, revision: null, ...overrides }
}

/** The capture an editor save carries: the text it was typed on, at an unknown revision here. */
function typedOn(title: string, content: string) {
  return expect.objectContaining({ base: { title, content, revision: null } })
}

/** A cold restore: no session yet, every domain unknown, initialization still running. */
function coldRestore() {
  storeMock.etebaseState.account = null
  storeMock.etebaseState.isInitialized = false
  storeMock.etebaseState.restoreBlocked = false
  storeMock.etebaseState.domainLoadState = { calendar: 'unknown', tasks: 'unknown', contacts: 'unknown', notes: 'unknown', preferences: 'unknown' }
}

function loaded(notes: Note[], lists: Notebook[] = [NOTEBOOK]) {
  storeMock.noteState.isLoading = false
  storeMock.etebaseState.domainLoadState = { ...storeMock.etebaseState.domainLoadState, notes: 'loaded' }
  storeMock.noteState.notes = notes
  storeMock.notebookState.lists = lists
}

/** What a selection in the sidebar or the phone picker leaves in the store; the stand-in does not notify. */
function select(view: ReturnType<typeof renderWithIntl>, ids: string[], ui = <NotesPage />) {
  storeMock.notebookState.narrowedListIds = ids
  view.rerender(ui)
}

/** The label above the list, which names the selection. */
const filterLabel = () => screen.getByRole('group', { name: 'Show notes from' })
const noFilterLabel = () => expect(screen.queryByRole('group', { name: 'Show notes from' })).not.toBeInTheDocument()

const hasSkeleton = () => document.querySelector('.skeleton-shimmer') !== null

/** The part of the split New note button that names the notebook New note writes to. */
const notebookPart = () => screen.getByRole('button', { name: /^Choose the notebook for a new note/ })
const noNotebookPart = () => screen.queryByRole('button', { name: /^Choose the notebook for a new note/ })
const namesTarget = (name: string) => expect(notebookPart()).toHaveAccessibleName(`Choose the notebook for a new note: ${name}`)

/** The open note's visible save state; only failures and recoveries are announced. */
const saveState = () => screen.getByTestId('note-save-state')

/** Chooses a notebook in the open note's picker and presses Move: choosing alone moves nothing. */
function moveTo(notebookId: string) {
  fireEvent.change(screen.getByRole('combobox', { name: 'Notebook' }), { target: { value: notebookId } })
  fireEvent.click(screen.getByRole('button', { name: 'Move' }))
}

/** The body field of the open note. The page loads its editor with next/dynamic, so wait for that import. */
async function noteBody() {
  await act(async () => {
    await import('../MarkdownEditor')
  })
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
}

describe('NotesPage loading skeleton (#747)', () => {
  beforeEach(() => {
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    coldRestore()
    storeMock.noteState.notes = []
    storeMock.notebookState.lists = [NOTEBOOK]
    storeMock.authState.canWrite.mockReturnValue(true)
  })

  it('renders the disabled branch on direct entry with the Notes flag off', () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    renderWithIntl(<NotesPage />)
    expect(screen.getByRole('heading', { name: 'Notes is experimental' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open Experimental settings' }))
      .toHaveAttribute('href', '/settings/experimental')
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Note body' })).not.toBeInTheDocument()
  })

  // The legacy note-store flag is set opposite to the expected outcome each
  // time, so only the domain initialization state can produce the result.
  it('shows the skeleton during a cold session restore before any account is restored', () => {
    storeMock.noteState.isLoading = false
    renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(true)
    expect(screen.queryByText('No notes yet')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
  })

  it.each([
    ['the notes domain loaded', () => { storeMock.etebaseState.domainLoadState.notes = 'loaded' }],
    ['the notes domain failed', () => { storeMock.etebaseState.domainLoadState.notes = 'failed' }],
    ['initialization ended with every domain still unknown', () => { storeMock.etebaseState.isInitialized = true }],
    ['the session restore is blocked', () => { storeMock.etebaseState.restoreBlocked = true }],
  ])('hides the skeleton once %s', (_label, settle) => {
    storeMock.noteState.isLoading = true
    settle()
    renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByText(storeMock.etebaseState.domainLoadState.notes === 'failed' ? "Couldn't load your notes" : 'No notes yet')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'New note' })[0]).toBeEnabled()
  })

  it('keeps cached notes painted while the notes domain is still unknown', () => {
    storeMock.noteState.isLoading = true
    storeMock.noteState.notes = [note('cached', { title: 'Cached note' })]
    renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByRole('button', { name: /Cached note/ })).toBeInTheDocument()
    // Painted cached notes enable creation in a writable notebook, as the old
    // cache paint did by clearing the store flag.
    expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'New note' })).toHaveAccessibleDescription('in Personal Notes')
  })

  it('drops the skeleton when initialization ends after the first render', () => {
    storeMock.noteState.isLoading = false
    const view = renderWithIntl(<NotesPage />)
    expect(hasSkeleton()).toBe(true)
    storeMock.etebaseState.isInitialized = true
    view.rerender(<NotesPage />)
    expect(hasSkeleton()).toBe(false)
    expect(screen.getByText('No notes yet')).toBeInTheDocument()
  })
})

describe('NotesPage', () => {
  beforeEach(() => {
    // jsdom has no Worker: the preview's time-budget worker answers ok at once.
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.noteState.isLoading = true
    coldRestore()
    storeMock.noteState.notes = []
    storeMock.noteState.closingNoteIds = []
    storeMock.notebookState.lists = []
    storeMock.noteState.createNote.mockReset().mockResolvedValue(note('new-note', { title: 'Untitled' }))
    storeMock.noteState.updateNote.mockReset().mockResolvedValue(true)
    storeMock.noteState.deleteNote.mockReset().mockResolvedValue(true)
    storeMock.noteState.moveNote.mockReset().mockResolvedValue(null)
    storeMock.notebookState.activeListId = 'all'
    storeMock.notebookState.narrowedListIds = []
    storeMock.authState.canWrite.mockReturnValue(true)
    useSidebarStore.setState({ isExpanded: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    for (const key of ['setActiveList', 'toggleVisibility', 'getNextColor']) Reflect.deleteProperty(storeMock.notebookState, key)
    for (const key of ['createCollection', 'deleteCollection', 'updateCollectionMeta']) Reflect.deleteProperty(storeMock.etebaseState, key)
  })

  it('shows a loading skeleton and disables creation until notebooks are loaded', () => {
    renderWithIntl(<NotesPage />)
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
    expect(screen.queryByText('No notes yet')).not.toBeInTheDocument()
  })

  it('blocks direct URLs until opted in without mounting the editor or mutating notes', () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    loaded([note('existing')])
    renderWithIntl(<NotesPage />)
    expect(screen.getByRole('heading', { name: 'Notes is experimental' })).toBeInTheDocument()
    expect(screen.getByText(/Enable Notes in Settings to use encrypted Markdown notes/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Experimental settings' })).toHaveAttribute('href', '/settings/experimental')
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument()
    expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
    act(() => useExperimentalStore.getState().setNotesEnabled('notes-test-account', true))
    expect(screen.getByRole('button', { name: /existing/ })).toBeInTheDocument()
  })

  it('shows the not-enabled panel in Italian when that catalog is chosen', () => {
    useExperimentalStore.setState({ notesAccounts: [] })
    loaded([note('existing')])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('heading', { name: 'Le note sono una funzione sperimentale' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Apri le impostazioni sperimentali' })).toHaveAttribute('href', '/settings/experimental')
    expect(screen.queryByText('Open Experimental settings')).not.toBeInTheDocument()
  })

  it('explains a refused save and offers the copy and the newer version in Italian', async () => {
    vi.useFakeTimers()
    storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'changed') => void }) => {
      capture?.onRefused?.('changed')
      return false
    })
    loaded([note('note-1', { title: 'Originale', content: 'testo' })])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Originale/ }))
    await act(async () => {
      await import('../MarkdownEditor')
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Corpo della nota' }), { target: { value: 'bozza' } })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    expect(screen.getByText(/^Questa nota è stata modificata altrove/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Salva come copia' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mostra la versione più recente' })).toBeInTheDocument()
    expect(screen.queryByText('Save as a copy')).not.toBeInTheDocument()
  })

  describe('text size in fields on phones and touch screens', () => {
    // iOS Safari zooms the page in when a focused field's text is under 16px. jsdom applies no
    // stylesheet, so this reads the classes: a field is fine when it has a size of text-base or
    // larger at every width, or both touch classes that make it text-base below md and on a
    // coarse pointer. The editor's own size is tested in MarkdownEditor.test.tsx; the textarea here
    // is its stand-in, and a stand-in has no size of its own.
    const AT_LEAST_BASE = ['text-base', 'text-lg', 'text-xl', 'text-2xl', 'text-3xl']
    const TOUCH_CLASSES = ['max-md:text-base', '[@media(pointer:coarse)]:text-base']

    function smallFields(): string[] {
      const fields = [...document.querySelectorAll('select, textarea, input')].filter((field) => {
        if (field.matches('textarea[aria-label="Note body"]')) return false
        const type = field.getAttribute('type')
        return !(field instanceof HTMLInputElement && ['checkbox', 'radio', 'color', 'hidden'].includes(type ?? ''))
      })
      return fields
        .filter((field) => {
          const classes = field.className.split(/\s+/)
          return !AT_LEAST_BASE.some((name) => classes.includes(name)) && !TOUCH_CLASSES.every((name) => classes.includes(name))
        })
        .map((field) => field.getAttribute('aria-label') ?? (field as HTMLSelectElement).labels?.[0]?.textContent?.trim() ?? field.tagName)
    }

    it('gives every field of an open note 16px on a phone, the notebook pickers and search included', async () => {
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      await noteBody()

      expect(screen.getByRole('combobox', { name: 'Notebook' })).toBeInTheDocument()
      expect(screen.getByRole('searchbox', { name: 'Search notes' })).toBeInTheDocument()
      expect(smallFields()).toEqual([])
    })

    it('also covers the notebook picker for the copy while a save is refused', async () => {
      vi.useFakeTimers()
      storeMock.noteState.updateNote.mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'notebook-deleted') => void }) => {
        capture?.onRefused?.('notebook-deleted')
        return false
      })
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      fireEvent.change(await noteBody(), { target: { value: 'tent and stove' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })

      expect(screen.getByRole('combobox', { name: 'Notebook for the copy' })).toBeInTheDocument()
      expect(smallFields()).toEqual([])
    })

    it('notices a small field: one without the touch classes is listed', async () => {
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      await noteBody()
      const picker = screen.getByRole('combobox', { name: 'Notebook' })
      picker.classList.remove('max-md:text-base')
      expect(smallFields()).toEqual([expect.stringMatching(/^Notebook/)])
    })

    it('lets a word longer than the preview column break at its edge', async () => {
      loaded([note('note-1', { title: 'Long word', content: 'a'.repeat(120) })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Long word/ }))
      await noteBody()
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))

      // overflow-wrap is inherited, so one class on the column covers every block that may wrap:
      // headings, paragraphs, lists, quotes, links and the text of a raw HTML block, as the editor's
      // lines do. A code block has white-space: pre, which has no break points, and a table scrolls
      // in its own box, so both keep their lines. jsdom lays nothing out, so this pins only the
      // column's class; the wrapping itself was measured in a browser (Chromium, Firefox, WebKit).
      const preview = await screen.findByTestId('note-preview')
      const column = preview.firstElementChild as HTMLElement
      expect(column).toHaveClass('md:max-w-[36em]', 'break-words')
      expect(column).toContainElement(await screen.findByTestId('markdown-preview'))
    })

    it('shows the same body size in the preview and in the closing view on a phone', async () => {
      loaded([note('note-1', { title: 'Packing list', content: 'tent' })], [NOTEBOOK, WORK])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      await noteBody()
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))

      const bodyClasses = (element: HTMLElement) => element.className.split(/\s+/)
      const preview = await screen.findByTestId('note-preview')
      expect(bodyClasses(preview)).toEqual(expect.arrayContaining(['text-[0.9375rem]', 'max-md:text-[1rem]', '[@media(pointer:coarse)]:text-[1rem]']))

      expect(preview).toHaveClass('[&_h3]:text-[calc(1em+0.0625rem)]')

      // h2 to h6 each look different from body text, and h2 from h3 (a rule under it).
      expect(preview).toHaveClass('[&_h2]:border-b')
      expect(preview).toHaveClass('[&_h4]:font-semibold')
      expect(preview).toHaveClass('[&_h5]:font-semibold')
      expect(preview).toHaveClass('[&_h5]:text-[0.875em]')
      expect(preview).toHaveClass('[&_h6]:font-semibold')
      expect(preview).toHaveClass('[&_h6]:text-[rgb(var(--muted))]')

      // From md up the text is a column of about 73 characters inside the full-width scrolling box,
      // so the scrollbar stays at the pane edge; phones keep the full width.
      expect(preview).toHaveClass('overflow-y-auto')
      expect(preview).not.toHaveClass('md:max-w-[36em]')
      const column = preview.firstElementChild as HTMLElement
      expect(column).toHaveClass('md:max-w-[36em]')
      expect(column.className).not.toMatch(/(^|\s)max-w-/)

      // The closing view takes the editor's place while a closing save runs.
      storeMock.noteState.closingNoteIds = ['note-1']
      cleanup()
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
      const closingText = screen.getByText('tent', { selector: 'div' })
      // break-spaces, as CodeMirror's lines: a trailing space does not hang past the edge, so the lines break where the editor's do.
      const closingBody = closingText.closest('div.whitespace-break-spaces') as HTMLElement
      expect(bodyClasses(closingBody)).toEqual(expect.arrayContaining(['text-[0.9375rem]', 'max-md:text-[1rem]', '[@media(pointer:coarse)]:text-[1rem]']))

      // The closing view keeps the editor's column, so the text does not jump when the editor returns:
      // the box stays full width and the text sits in a column of the same 36em.
      expect(closingText).not.toBe(closingBody)
      expect(closingText).toHaveClass('md:max-w-[36em]')
      expect(closingText.className).not.toMatch(/(^|\s)max-w-/)
      expect(closingBody).not.toHaveClass('md:max-w-[36em]')
      // The editor sets a 1.6 line height; the closing view matches it, so the lines do not move vertically either.
      expect(closingBody).toHaveClass('leading-[1.6]')
    })
  })

  it('shows the translated Cancel button in the note deletion dialog', () => {
    loaded([note('note-1', { title: 'Doomed' })])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Doomed/ }))
    chooseNoteAction('Elimina nota…', screen, 'Azioni della nota')

    const dialog = screen.getByRole('dialog', { name: 'Eliminare la nota?' })
    expect(within(dialog).getByRole('button', { name: 'Annulla' })).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('flushes pending edits when hidden and preserves existing notes for re-enabling', async () => {
    loaded([note('existing')])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /existing/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Pending title' } })
    await act(async () => useExperimentalStore.getState().setNotesEnabled('notes-test-account', false))
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('existing', expect.objectContaining({ title: 'Pending title' }), typedOn('existing', ''))
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
    expect(storeMock.noteState.notes).toHaveLength(1)
    act(() => useExperimentalStore.getState().setNotesEnabled('notes-test-account', true))
    expect(screen.getByRole('button', { name: /existing/ })).toBeInTheDocument()
  })

  it('creates a note and opens it in the editor', async () => {
    loaded([])
    renderWithIntl(<NotesPage />)
    expect(screen.getByText('No notes yet')).toBeInTheDocument()

    // Header action and empty-state action both create.
    fireEvent.click(screen.getAllByRole('button', { name: 'New note' })[0]!)
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))

    storeMock.noteState.notes = [note('new-note', { title: 'Untitled' })]
    await act(async () => {})
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    expect(title).toHaveValue('Untitled')
    expect(title).toHaveFocus()
    // The default title is selected so typing replaces it.
    expect(title.selectionStart).toBe(0)
    expect(title.selectionEnd).toBe('Untitled'.length)
  })

  describe('while a new note is being created', () => {
    function pendingCreate() {
      let finish: (created: StoredNote) => void = () => {}
      storeMock.noteState.createNote.mockImplementation(() => new Promise<StoredNote>((resolve) => { finish = resolve }))
      return (created: StoredNote) => finish(created)
    }

    it('creates one note for rapid clicks, and turns New note off, in the header and the empty list, until it ends', async () => {
      const finish = pendingCreate()
      loaded([])
      renderWithIntl(<NotesPage />)
      // Its own precondition: the empty list shows the header button and the empty-state action, both on.
      const buttons = () => screen.getAllByRole('button', { name: 'New note' })
      expect(buttons()).toHaveLength(2)
      expect(buttons().map((button) => (button as HTMLButtonElement).disabled)).toEqual([false, false])

      fireEvent.click(buttons()[1]!)
      fireEvent.click(buttons()[0]!)
      fireEvent.click(buttons()[0]!)

      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
      // The empty-state action is gone while it runs; the header button is off.
      expect(buttons()).toHaveLength(1)
      expect(buttons()[0]).toBeDisabled()

      storeMock.noteState.notes = [note('new-note', { title: 'Untitled' })]
      await act(async () => { finish(note('new-note', { title: 'Untitled' })) })
      expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Untitled')
      expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled()
      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
    })

    it('creates one note for two clicks in the same tick, before anything has rendered', async () => {
      const finish = pendingCreate()
      loaded([note('existing', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      const button = screen.getByRole<HTMLButtonElement>('button', { name: 'New note' })
      expect(button.disabled).toBe(false)

      act(() => {
        button.click()
        button.click()
      })

      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)
      await act(async () => { finish(note('new-note', { title: 'Untitled' })) })
    })

    it('lets the next create run after one was refused', async () => {
      storeMock.noteState.createNote
        .mockRejectedValueOnce(new NoteNotCreatedError('failed'))
        .mockResolvedValueOnce(note('new-note', { title: 'Untitled' }))
      loaded([note('existing', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)

      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
      await vi.waitFor(() => expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled())
      expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
      await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(2))
    })
  })

  describe('when no note was created', () => {
    const toastMessages = () => useToastStore.getState().toasts.map((toast) => toast.message)

    beforeEach(() => {
      useToastStore.setState({ toasts: [] })
    })

    async function clickNewNote() {
      loaded([note('existing', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      // Its own precondition: online, the button on, nothing shown yet.
      expect(screen.getByRole('button', { name: 'New note' })).toBeEnabled()
      expect(toastMessages()).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: 'New note' }))
      await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))
    }

    it.each([
      ['queue-refused', 'error', 'No note was created. The server could not be reached, and a new note needs a connection.'],
      ['failed', 'error', 'No note was created because saving it to your account failed.'],
      ['unavailable', 'error', 'No note was created. Your account or this notebook is not loaded on this page. Reloading the page loads them again.'],
      ['no-session', 'error', 'No note was created. Your account is not unlocked on this page yet. If an Unlock now button is shown at the top, use it. Otherwise reload the page.'],
      ['queued', 'warning', 'The note is not in your list yet. It is saved on this device and is added to your account when you reconnect, without a name.'],
    ] as const)('says why for %s, once, with no "try again"', async (reason, variant, message) => {
      storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError(reason))
      await clickNewNote()

      await vi.waitFor(() => expect(toastMessages()).toEqual([message]))
      expect(useToastStore.getState().toasts[0]!.variant).toBe(variant)
      expect(toastMessages()[0]).not.toMatch(/try again/i)
      // Nothing was added to the list, so no editor opened.
      expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
    })

    it('says it in Italian when that catalog is chosen', async () => {
      storeMock.noteState.createNote.mockRejectedValue(new NoteNotCreatedError('queue-refused'))
      loaded([note('existing', { title: 'Existing' })])
      render(
        <NextIntlClientProvider locale="it" messages={itMessages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Nuova nota' }))

      await vi.waitFor(() => expect(toastMessages()).toEqual(['Nessuna nota è stata creata. Il server non è raggiungibile e una nuova nota richiede una connessione.']))
    })

    it('shows nothing for a rejection the store did not name, as before', async () => {
      storeMock.noteState.createNote.mockRejectedValue(new Error('Your subscription has ended. Upgrade to make changes.'))
      await clickNewNote()
      await act(async () => {})

      expect(toastMessages()).toEqual([])
    })
  })

  it('does not flush an old account draft into the next account on gate unmount', async () => {
    loaded([note('existing')])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /existing/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Old account draft' } })
    await act(async () => {
      bumpAccountEpoch()
      useExperimentalStore.setState({ notesAccounts: [] })
    })
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()
  })

  it('focuses the title only for a note created here, not for one opened from the list', async () => {
    loaded([note('existing', { title: 'Existing' })])
    renderWithIntl(<NotesPage />)

    // Pointer opens (detail 1): a keyboard open on a hidden list moves focus to the title instead.
    fireEvent.click(screen.getByRole('button', { name: /Existing/ }), { detail: 1 })
    expect(screen.getByRole('textbox', { name: 'Note title' })).not.toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: 'New note' }))
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))
    storeMock.noteState.notes = [note('new-note', { title: 'Untitled' }), note('existing', { title: 'Existing' })]
    await act(async () => {})
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Untitled')
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveFocus()

    // Reopening the same note from the list later does not grab focus again.
    fireEvent.click(screen.getByRole('button', { name: /Existing/ }), { detail: 1 })
    fireEvent.click(screen.getByRole('button', { name: /Untitled/ }), { detail: 1 })
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Untitled')
    expect(screen.getByRole('textbox', { name: 'Note title' })).not.toHaveFocus()
  })

  // jsdom has no layout, so the classes stand for what a browser draws: padding spaces the focus
  // ring around the title, and equal offsets keep the text and the bar's underline in place.
  it('pads the title inside its focus ring without moving the text or the underline', () => {
    loaded([note('existing', { title: 'Existing' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Existing/ }), { detail: 1 })

    const title = screen.getByRole('textbox', { name: 'Note title' })
    expect(title).toHaveClass('block', 'p-1.5', '-left-1.5', '-top-1.5', 'w-[calc(100%+0.75rem)]')
    expect(title).not.toHaveClass('border-b')
    expect(screen.getByTestId('note-bar')).toHaveClass('border-b', 'pb-2')
    // The row keeps one line of height, whatever the field does.
    expect(title.parentElement).toHaveClass('relative', 'h-7')
  })

  it('labels each note with the time when edited today, otherwise the date', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 2, 5, 12, 0, 0))
    loaded([
      note('today', { title: 'Today', updated_at: new Date(2026, 2, 5, 9, 30) }),
      note('this-year', { title: 'This year', updated_at: new Date(2026, 0, 20, 8, 0) }),
      note('last-year', { title: 'Last year', updated_at: new Date(2025, 11, 31, 8, 0) }),
    ])
    renderWithIntl(<NotesPage />)

    expect(screen.getByRole('button', { name: /Today/ })).toHaveTextContent(/9:30\sAM/)
    expect(screen.getByRole('button', { name: /This year/ })).toHaveTextContent('Jan 20')
    expect(screen.getByRole('button', { name: /Last year/ })).toHaveTextContent('Dec 31, 2025')
    expect(screen.getByRole('button', { name: /Last year/ }).querySelector('time'))
      .toHaveAttribute('datetime', new Date(2025, 11, 31, 8, 0).toISOString())
  })

  it('still lists notes when one carries an unusable date', () => {
    loaded([
      note('broken', { title: 'Broken date', updated_at: new Date(Number.NaN) }),
      note('fine', { title: 'Fine', updated_at: new Date('2026-01-02T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)

    expect(screen.getByRole('button', { name: /Broken date/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Fine/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Broken date/ }).querySelector('time'))
      .not.toHaveAttribute('datetime')
    expect(screen.getByRole('button', { name: /Broken date/ })).not.toHaveTextContent('Invalid Date')
  })

  it('lists visible notes newest first, hides notes from hidden notebooks, and previews Markdown', async () => {
    loaded(
      [
        note('older', { title: 'Older', updated_at: new Date('2026-01-01T00:00:00Z') }),
        note('newer', { title: 'Newer', content: '# Hello', updated_at: new Date('2026-02-01T00:00:00Z') }),
        note('hidden-note', { title: 'Hidden note', notebookId: 'notes-2' }),
      ],
      [NOTEBOOK, { id: 'notes-2', name: 'Hidden', color: '#111', visible: false, accessLevel: 1 }],
    )

    renderWithIntl(<NotesPage />)

    const titles = screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((text) => /Newer|Older|Hidden note/.test(text))
    expect(titles[0]).toContain('Newer')
    expect(titles[1]).toContain('Older')
    expect(screen.queryByText('Hidden note')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Newer/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('# Hello')
    // The editor stays mounted (hidden) during preview so its undo history survives.
    expect(await noteBody()).toHaveClass('hidden')
    // The toggle keeps its label; only the pressed state changes.
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('textbox', { name: 'Note body' })).not.toHaveClass('hidden')
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('# Hello')
  })

  it('keeps note text out of browser page translation: the list row and the preview', async () => {
    loaded([note('secret', { title: 'Secret title', content: 'Secret body' })])

    renderWithIntl(<NotesPage />)

    // A translating browser sends the text it finds on the page to its service.
    expect(screen.getByRole('button', { name: /Secret title/ })).toHaveAttribute('translate', 'no')

    fireEvent.click(screen.getByRole('button', { name: /Secret title/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByTestId('note-preview')).toHaveAttribute('translate', 'no')
  })

  it('autosaves the latest draft after a pause and keeps it when the same note refreshes from the server', async () => {
    vi.useFakeTimers()
    loaded([note('note-1', { title: 'Original', content: 'server body' })])

    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Renamed' } })
    fireEvent.change(await noteBody(), { target: { value: 'local draft' } })

    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'stale server body', updated_at: new Date('2026-03-01T00:00:00Z') })]
    view.rerender(<NotesPage />)
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('local draft')
    expect(storeMock.noteState.updateNote).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(storeMock.noteState.updateNote).toHaveBeenCalledTimes(1)
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('note-1', { title: 'Renamed', content: 'local draft' }, typedOn('Original', 'server body'))
  })

  it('says under the editor that a paste with no text changed nothing, again on a repeat, until the next edit', async () => {
    // The stand-in editor refuses the paste itself; MarkdownEditor's own tests show the note and the selection stay.
    vi.useFakeTimers()
    loaded([note('note-1', { title: 'Plan', content: 'Weekend plan' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Plan/ }))
    const body = await noteBody()
    const notice = screen.getByTestId('note-input-notice')
    // Rendered empty before any refusal, so a screen reader announces the text when it appears.
    expect(notice).toHaveAttribute('aria-live', 'polite')
    expect(notice).toBeEmptyDOMElement()

    const image = { getData: () => '', files: [new File(['x'], 'photo.png', { type: 'image/png' })] }
    fireEvent.paste(body, { clipboardData: image })
    expect(notice).toHaveTextContent('Images and other files cannot be added to notes yet. Your note was not changed.')
    const first = notice.firstElementChild
    fireEvent.paste(body, { clipboardData: image })
    // A new line, so the same words are read out again.
    expect(notice.firstElementChild).not.toBe(first)
    expect(notice).toHaveTextContent('Images and other files cannot be added to notes yet. Your note was not changed.')

    fireEvent.paste(body, { clipboardData: { getData: () => '', files: [] } })
    expect(notice).toHaveTextContent('There was no plain text to add. Your note was not changed.')

    fireEvent.change(body, { target: { value: 'Weekend plan, Saturday' } })
    expect(notice).toBeEmptyDOMElement()
  })

  it('adopts a server refresh once the draft is saved', async () => {
    vi.useFakeTimers()
    loaded([note('note-1', { title: 'Original', content: 'server body' })])

    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    fireEvent.change(await noteBody(), { target: { value: 'saved draft' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    storeMock.noteState.notes = [note('note-1', { title: 'Original', content: 'edited elsewhere' })]
    view.rerender(<NotesPage />)
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('edited elsewhere')
  })

  it('flushes an unsaved draft when switching notes', async () => {
    loaded([
      note('a', { title: 'Note A', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('b', { title: 'Note B', updated_at: new Date('2026-01-01T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)

    fireEvent.click(screen.getByRole('button', { name: /Note A/ }))
    fireEvent.change(await noteBody(), { target: { value: 'typed in A' } })
    fireEvent.click(screen.getByRole('button', { name: /Note B/ }))

    await vi.waitFor(() => expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('a', { title: 'Note A', content: 'typed in A' }, typedOn('Note A', '')))
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveValue('')
  })

  it('deletes the selected note after confirmation', async () => {
    loaded([note('note-1', { title: 'Doomed' })])
    renderWithIntl(<NotesPage />)

    fireEvent.click(screen.getByRole('button', { name: /Doomed/ }))
    // Preview and the "..." menu sit in the editor toolbar with full-size touch targets; Delete is in the menu.
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveClass(...NOTE_CONTROL.split(' '))
    expect(screen.getByRole('button', { name: 'Note actions' })).toHaveClass(...NOTE_CONTROL.split(' '))
    // The notebook select beside them is the same height, with the same corners.
    const notebookSelect = screen.getByRole('combobox', { name: 'Notebook' })
    expect(notebookSelect).toHaveClass(...NOTE_CONTROL_HEIGHT.split(' '), 'rounded-lg')
    expect(screen.queryByRole('button', { name: 'Delete note' })).not.toBeInTheDocument()
    chooseNoteAction('Delete note…')
    // The confirm dialog is exposed to assistive technology: query it by role.
    const dialog = screen.getByRole('dialog', { name: 'Delete note?' })
    // The dialog promises no erasure: the server keeps the note and its earlier versions, encrypted.
    expect(within(dialog).getByText('"Doomed" will be deleted. This cannot be undone. The server keeps the note and its earlier versions, encrypted.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete note' }))

    await vi.waitFor(() => expect(storeMock.noteState.deleteNote).toHaveBeenCalledWith('note-1'))
  })

  it('explains when every notebook is hidden and blocks creation', () => {
    loaded([note('note-1', { title: 'Hidden note' })], [{ ...NOTEBOOK, visible: false }])

    renderWithIntl(<NotesPage />)

    expect(screen.getByText('No visible notes')).toBeInTheDocument()
    expect(screen.getByText('Show a notebook to see its notes here.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
  })

  it('disables editing, deletion, and creation for a read-only shared notebook', async () => {
    loaded([note('note-1', { title: 'Shared note', content: 'Read only', notebookId: 'shared' })], [
      { id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 },
    ])

    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Shared note/ }))

    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveAttribute('readonly')
    expect(await noteBody()).toHaveAttribute('readonly')
    expect(noteActionNames()).toEqual(['Link contacts…'])
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
  })

  it('exposes the mobile notebook switcher and back button with touch targets', () => {
    loaded([note('note-1', { title: 'Mobile' })])
    renderWithIntl(<NotesPage />)

    const folderButton = screen.getByRole('button', { name: 'Manage notebooks' })
    expect(folderButton.className).toContain('md:hidden')
    expect(folderButton.className).toContain('touch-target')
    fireEvent.click(folderButton)
    expect(screen.getByTestId('collection-sheet')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Mobile/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to notes' }))
    expect(screen.queryByRole('textbox', { name: 'Note title' })).not.toBeInTheDocument()
  })

  it('searches titles and bodies locally without disturbing the open note', () => {
    loaded([
      note('a', { title: 'Alpha', content: 'plain body', updated_at: new Date('2026-03-01T00:00:00Z') }),
      note('b', { title: 'Beta', content: 'contains the needle here', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('c', { title: 'Needle in title', content: '', updated_at: new Date('2026-01-01T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)
    // One notebook: nothing to choose from.
    expect(screen.queryByRole('group', { name: 'Show notes from' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Alpha')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'NEEDLE' } })

    expect(screen.queryByRole('button', { name: /Alpha/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Beta/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Needle in title/ })).toBeInTheDocument()
    // The open note stays open even though it is filtered out of the list.
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Alpha')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No matching notes')).toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: '' } })
    expect(screen.getByRole('button', { name: /Alpha/ })).toBeInTheDocument()
  })

  it('asks Grammarly and browser writing suggestions to stay out of Search notes', () => {
    loaded([note('a', { title: 'Alpha' })])
    renderWithIntl(<NotesPage />)
    const search = screen.getByRole('searchbox', { name: 'Search notes' })
    expect(search).toHaveAttribute('writingsuggestions', 'false')
    expect(search).toHaveAttribute('data-gramm', 'false')
  })

  it('finds notes whatever accents or Unicode form the note and the query use', () => {
    const cityComposed = 'citt' + String.fromCharCode(0xe0)
    const cityDecomposed = 'citta' + String.fromCharCode(0x300)
    loaded([
      note('a', { title: 'Trip', content: `Coffee in the ${cityComposed} center`, updated_at: new Date('2026-03-01T00:00:00Z') }),
      note('b', { title: 'Plain', content: 'nothing to see', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('c', { title: `Map of the ${cityDecomposed}`, content: '', updated_at: new Date('2026-01-01T00:00:00Z') }),
    ])
    renderWithIntl(<NotesPage />)
    const search = screen.getByRole('searchbox', { name: 'Search notes' })

    fireEvent.change(search, { target: { value: 'CITTA' } })
    expect(screen.getByRole('button', { name: /Trip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Map of the/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Plain/ })).not.toBeInTheDocument()

    // A composed query finds the note typed with a decomposed accent, and the other way round.
    fireEvent.change(search, { target: { value: cityComposed } })
    expect(screen.getByRole('button', { name: /Trip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Map of the/ })).toBeInTheDocument()
    fireEvent.change(search, { target: { value: cityDecomposed } })
    expect(screen.getByRole('button', { name: /Trip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Map of the/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Plain/ })).not.toBeInTheDocument()
  })

  it('shows autosave progress: unsaved, saving, saved, and not saved', async () => {
    vi.useFakeTimers()
    let resolveSave: (saved: boolean) => void = () => {}
    storeMock.noteState.updateNote.mockImplementation(() => new Promise<boolean>((resolve) => { resolveSave = resolve }))
    loaded([note('note-1', { title: 'Original', content: 'server body' })])
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Original/ }))
    expect(saveState()).toHaveTextContent('')

    fireEvent.change(await noteBody(), { target: { value: 'draft one' } })
    expect(saveState()).toHaveTextContent('Unsaved changes')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(saveState()).toHaveTextContent('Saving')

    await act(async () => {
      resolveSave(true)
    })
    expect(saveState().textContent).toBe('Saved')

    fireEvent.change(screen.getByRole('textbox', { name: 'Note body' }), { target: { value: 'draft two' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    await act(async () => {
      resolveSave(false)
    })
    expect(saveState()).toHaveTextContent('Not saved')
  })

  it('filters by notebook, names each note\'s notebook in the combined view, and has a per-notebook empty state', () => {
    const EMPTY: Notebook = { id: 'notes-3', name: 'Empty', color: '#10b981', visible: true, accessLevel: 2 }
    loaded([
      note('a', { title: 'Alpha', notebookId: 'notes-1', updated_at: new Date('2026-02-01T00:00:00Z') }),
      note('b', { title: 'Beta', notebookId: 'notes-2', content: 'work body' }),
    ], [NOTEBOOK, WORK, EMPTY])
    const view = renderWithIntl(<NotesPage />)

    noFilterLabel()
    expect(screen.getByRole('button', { name: /Alpha/ })).toHaveTextContent('Personal Notes')
    expect(screen.getByRole('button', { name: /Beta/ })).toHaveTextContent('Work')

    select(view, ['notes-2'])
    expect(filterLabel()).toHaveTextContent('Work')
    expect(screen.queryByRole('button', { name: /Alpha/ })).not.toBeInTheDocument()
    // Inside one notebook the rows no longer repeat its name.
    expect(screen.getByRole('button', { name: /Beta/ })).not.toHaveTextContent('Work')

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: 'alpha' } })
    expect(screen.getByText('No matching notes')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search notes' }), { target: { value: '' } })

    select(view, ['notes-3'])
    expect(screen.getByText('No notes in Empty')).toBeInTheDocument()
  })

  it('creates the note where the reader expects and says so next to New note', async () => {
    const ZULU: Notebook = { id: 'z', name: 'Zulu', color: '#111', visible: true, accessLevel: 2 }
    const ALPHA: Notebook = { id: 'a', name: 'Alpha', color: '#222', visible: true, accessLevel: 2 }
    loaded([note('n', { title: 'In Zulu', notebookId: 'z' })], [ZULU, ALPHA])
    const view = renderWithIntl(<NotesPage />)
    const newNote = () => screen.getByRole('button', { name: 'New note' })

    // Nothing starred and nothing open: the first notebook by name, not server order.
    namesTarget('Alpha')
    expect(newNote()).toHaveAccessibleDescription('in Alpha')
    // The words are not also a tooltip on the button.
    expect(newNote()).not.toHaveAttribute('title')

    // The open note's notebook beats the alphabetical fallback.
    fireEvent.click(screen.getByRole('button', { name: /In Zulu/ }))
    namesTarget('Zulu')

    // A starred default beats the open note.
    storeMock.notebookState.activeListId = 'a'
    view.rerender(<NotesPage />)
    namesTarget('Alpha')

    // The notebook the list is narrowed to beats everything.
    select(view, ['z'])
    namesTarget('Zulu')
    expect(newNote()).toHaveAccessibleDescription('in Zulu')
    fireEvent.click(newNote())
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: 'z' }))
  })

  // The real notebook panel beside the page, on the same store state: creating a notebook must not
  // move where New note goes.
  async function createNotebookBesidePage(view: ReturnType<typeof renderWithIntl>) {
    const setActiveList = (id: string) => { storeMock.notebookState.activeListId = id }
    Object.assign(storeMock.notebookState, { setActiveList, toggleVisibility: vi.fn(), getNextColor: () => '#10b981' })
    Object.assign(storeMock.etebaseState, {
      createCollection: vi.fn(async (_type: string, name: string) => {
        storeMock.notebookState.lists = [...storeMock.notebookState.lists, { id: 'new', name, color: '#10b981', visible: true, accessLevel: 1 }]
        return 'new'
      }),
      deleteCollection: vi.fn(),
      updateCollectionMeta: vi.fn(),
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const input = screen.getByRole('textbox', { name: 'Notebook name' })
    fireEvent.change(input, { target: { value: 'Travel' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await vi.waitFor(() => expect(screen.queryByRole('textbox', { name: 'Notebook name' })).not.toBeInTheDocument())
    // The mocked store does not notify, so render again with what the create left behind.
    view.rerender(<><NotebookListPanel /><NotesPage /></>)
    expect(screen.getByRole('button', { name: 'Open Travel actions' })).toBeInTheDocument()
  }

  const RECIPES: Notebook = { id: 'r', name: 'Recipes', color: '#333', visible: true, accessLevel: 1 }

  it.each([
    ['another notebook is the default', 'notes-1', 'Personal Notes', 'notes-1'],
    ['there is no default', 'all', 'Recipes', 'r'],
  ])('keeps New note where it was when a notebook is created while a note is open and %s', async (_case, starred, name, id) => {
    loaded([note('n', { title: 'Soup', notebookId: 'r' })], [NOTEBOOK, RECIPES])
    storeMock.notebookState.activeListId = starred
    const view = renderWithIntl(<><NotebookListPanel /><NotesPage /></>)
    fireEvent.click(screen.getByRole('button', { name: /Soup/ }))
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Soup')
    expect(screen.getByRole('button', { name: 'All notebooks' })).toHaveAttribute('aria-pressed', 'true')
    namesTarget(name)

    await createNotebookBesidePage(view)

    namesTarget(name)
    fireEvent.click(screen.getByRole('button', { name: 'New note' }))
    await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledWith({ notebookId: id }))
  })

  it('keeps the default when a notebook is created while the list is narrowed to another', async () => {
    loaded([note('n', { title: 'Soup', notebookId: 'r' })], [NOTEBOOK, RECIPES])
    storeMock.notebookState.activeListId = 'notes-1'
    const view = renderWithIntl(<><NotebookListPanel /><NotesPage /></>)
    const both = <><NotebookListPanel /><NotesPage /></>
    select(view, ['r'], both)
    namesTarget('Recipes')

    await createNotebookBesidePage(view)

    namesTarget('Recipes')
    select(view, [], both)
    namesTarget('Personal Notes')
  })

  it('names a notebook created just now once it is the starred default', () => {
    const OLD: Notebook = { id: 'a', name: 'Archive Team', color: '#222', visible: true, accessLevel: 2 }
    const FRESH: Notebook = { id: 'f', name: 'Ideas', color: '#333', visible: true, accessLevel: 1 }
    loaded([], [OLD])
    const view = renderWithIntl(<NotesPage />)
    namesTarget('Archive Team')

    // What the notebook panel leaves behind after a create: the list has it and it is starred.
    storeMock.notebookState.lists = [OLD, FRESH]
    storeMock.notebookState.activeListId = 'f'
    view.rerender(<NotesPage />)
    namesTarget('Ideas')
  })

  it('keeps the whole notebook name for a screen reader and a tooltip when the visible text is cut short', () => {
    const LONG = 'Quarterly planning for the regional offices, shared with the finance and legal teams'
    loaded([], [{ id: 'l', name: LONG, color: '#222', visible: true, accessLevel: 2 }])
    renderWithIntl(<NotesPage />)
    expect(within(notebookPart()).getByText(LONG)).toHaveClass('truncate')
    expect(notebookPart()).toHaveAttribute('title', LONG)
    namesTarget(LONG)
    expect(screen.getAllByRole('button', { name: 'New note' })[0]).toHaveAccessibleDescription(`in ${LONG}`)
  })

  it('shows no target while no notebook can take a note, or while a subscription is needed', () => {
    loaded([], [{ id: 'r', name: 'Read only', color: '#222', visible: true, accessLevel: 0 }])
    const view = renderWithIntl(<NotesPage />)
    expect(noNotebookPart()).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toHaveAttribute('title', 'No writable notebook is shown')

    // Its own precondition: a writable notebook with a subscription does show the target.
    loaded([])
    view.rerender(<NotesPage />)
    namesTarget('Personal Notes')
    storeMock.authState.canWrite.mockReturnValue(false)
    view.rerender(<NotesPage />)
    expect(noNotebookPart()).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New note' })).toHaveAttribute('title', 'Subscription required')
  })

  it('writes the target in Italian', () => {
    loaded([])
    render(
      <NextIntlClientProvider locale="it" messages={itMessages}>
        <NotesPage />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Scegli il blocco appunti per una nuova nota: Personal Notes' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Nuova nota' })[0]).toHaveAccessibleDescription('in Personal Notes')
  })

  it('moves the open note to another notebook after saving its draft, and keeps it open under its new id', async () => {
    loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    storeMock.noteState.moveNote.mockImplementation(async (id: string, notebookId: string) => {
      storeMock.noteState.notes = storeMock.noteState.notes.map((n) => (n.id === id ? { ...n, id: 'n1-moved', uid: 'n1-moved', notebookId } : n))
      return 'n1-moved'
    })
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    fireEvent.change(await noteBody(), { target: { value: 'draft' } })

    const picker = screen.getByRole('combobox', { name: 'Notebook' })
    expect(picker).toHaveValue('notes-1')
    moveTo('notes-2')

    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    // The draft was saved under the old item before the move.
    expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('n1', { title: 'Mover', content: 'draft' }, typedOn('Mover', 'body'))
    expect(storeMock.noteState.updateNote.mock.invocationCallOrder[0]!).toBeLessThan(storeMock.noteState.moveNote.mock.invocationCallOrder[0]!)
    await vi.waitFor(() => expect(screen.getByRole('combobox', { name: 'Notebook' })).toHaveValue('notes-2'))
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Mover')
  })

  it('reports a move that did not happen and leaves the note where it was', async () => {
    loaded([note('n1', { title: 'Stay', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    storeMock.noteState.moveNote.mockResolvedValue(null)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Stay/ }))
    moveTo('notes-2')

    await vi.waitFor(() => expect(saveState()).toHaveTextContent('Could not move note'))
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toHaveValue('notes-1')
    expect(screen.getByRole('combobox', { name: 'Notebook' })).toBeEnabled()
  })

  it('keeps the title and body read-only while the note moves, and editable again when the move fails (#849)', async () => {
    loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    const body = await noteBody()
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
    expect([title.readOnly, body.readOnly]).toEqual([false, false])

    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    expect([title.readOnly, body.readOnly, picker.disabled]).toEqual([true, true, true])

    await act(async () => { finishMove(null) })
    await vi.waitFor(() => expect(saveState()).toHaveTextContent('Could not move note'))
    expect([title.readOnly, body.readOnly]).toEqual([false, false])
  })

  it('keeps the open note read-only while a session end keeps this account\'s changes, and editable after (#1267)', async () => {
    loaded([note('n1', { title: 'Kept', content: 'body', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Kept/ }))
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    const body = await noteBody()
    expect([title.readOnly, body.readOnly]).toEqual([false, false])
    expect(noteActionNames()).toContain('Delete note…')
    try {
      storeMock.noteState.editingPaused = true
      view.rerender(<NotesPage />)
      expect([title.readOnly, body.readOnly]).toEqual([true, true])
      expect(noteActionNames()).not.toContain('Delete note…')
    } finally {
      storeMock.noteState.editingPaused = false
    }
    view.rerender(<NotesPage />)
    expect([title.readOnly, body.readOnly]).toEqual([false, false])
  })

  it('keeps a note opened again during its own move read-only until the move ends (#849)', async () => {
    loaded([
      note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' }),
      note('n2', { title: 'Other', notebookId: 'notes-1' }),
    ], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))

    // Another note, then this one again: a new editor while the move still runs.
    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
    const body = await noteBody()
    const picker = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
    expect(title).toHaveValue('Mover')
    expect([title.readOnly, body.readOnly, picker.disabled]).toEqual([true, true, true])
    // The note's "..." button is turned off with them, so Delete and Link contacts cannot start mid-move.
    expect(screen.getByRole('button', { name: 'Note actions' })).toBeDisabled()

    await act(async () => { finishMove(null) })
    expect([title.readOnly, body.readOnly, picker.disabled]).toEqual([false, false, false])
    expect(screen.getByRole('button', { name: 'Note actions' })).toBeEnabled()
  })

  it('stays on a note opened while another note moves, with its draft (#849)', async () => {
    loaded([
      note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1' }),
      note('n2', { title: 'Other', notebookId: 'notes-1' }),
    ], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))

    fireEvent.click(screen.getByRole('button', { name: /Other/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Draft while moving' } })
    // The store swaps in the copy, then the move resolves with the copy's id.
    await act(async () => {
      storeMock.noteState.notes = storeMock.noteState.notes.map((n) => (n.id === 'n1' ? { ...n, id: 'n1-moved', uid: 'n1-moved', notebookId: 'notes-2' } : n))
      finishMove('n1-moved')
    })
    expect([
      screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' }).value,
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' }).value,
    ]).toEqual(['Draft while moving', 'notes-1'])
  })

  it('offers notebook management on desktop while the sidebar is collapsed', () => {
    loaded([note('n1', { title: 'Any' })])
    useSidebarStore.setState({ isExpanded: false })
    renderWithIntl(<NotesPage />)

    const desktopButton = screen.getAllByRole('button', { name: 'Manage notebooks' }).find((button) => button.className.includes('max-md:hidden'))
    expect(desktopButton).toBeDefined()
    // A responsive variant, not a plain `hidden`: the size class sets display too and would win.
    expect(desktopButton!.className).not.toMatch(/(^|\s)hidden(\s|$)/)
    // Beside New note in the header: the same size, 40px with a mouse.
    expect(desktopButton).toHaveClass(...NOTE_CONTROL.split(' '))
    fireEvent.click(desktopButton!)
    expect(useSidebarStore.getState().isExpanded).toBe(true)
    expect(screen.getAllByRole('button', { name: 'Manage notebooks' })).toHaveLength(1)
  })

  describe('the one bar at the top of an open note', () => {
    // jsdom has no layout, so these pin the structure and the classes a browser draws from.
    const onePane = (matches: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width') ? matches : !matches,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    const open = () => {
      loaded([note('n1', { title: 'Weekend plan' })])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
    }
    const heading = () => screen.getByRole('heading', { name: /Notes/ })

    it('puts Back and the title in one bar that stays at the top', () => {
      onePane(true)
      open()
      const bar = screen.getByTestId('note-bar')
      expect(within(bar).getByRole('button', { name: 'Back to notes' })).toBeInTheDocument()
      expect(within(bar).getByRole('textbox', { name: 'Note title' })).toHaveValue('Weekend plan')
      expect(bar).toHaveClass('max-md:sticky', 'max-md:pl-[3.25rem]')
      // The scroll area's 12px of padding above a stuck bar would show the note scrolling through it: the bar sticks that far up and pads itself by as much.
      expect(bar).toHaveClass('max-md:-top-3', 'max-md:-mt-3', 'max-md:pt-3')
      expect(bar).toHaveClass('border-b', 'pb-2')
      // Back is centered on the title's line: its slot starts below the bar's top padding (the strip it reaches up into) and ends above its 8px of bottom padding.
      const slot = within(bar).getByRole('button', { name: 'Back to notes' }).parentElement!
      expect(slot).toHaveClass('max-md:top-3', 'bottom-2', 'items-center')
      expect(slot).not.toHaveClass('inset-y-0', 'bottom-0')
      // The title's row is as tall as the 44px buttons that are centered on it, so none hangs onto the underline.
      expect(within(bar).getByTestId('note-title-row')).toHaveClass('max-md:min-h-[44px]')
    })

    it('draws Preview in the bar below the breakpoint, as one icon button that toggles the mode', () => {
      onePane(true)
      open()
      const bar = screen.getByTestId('note-bar')
      // One control, not a hidden copy: the row below has none.
      const all = screen.getAllByRole('button', { name: 'Preview' })
      expect(all).toHaveLength(1)
      const preview = within(bar).getByRole('button', { name: 'Preview' })
      expect(all[0]).toBe(preview)
      expect(preview).toHaveAttribute('aria-pressed', 'false')
      // An icon at least 44 by 44, with no visible text, and the focus ring.
      expect(preview).toHaveClass(...NOTE_CONTROL.split(' '), 'focus-visible:ring-2')
      expect(preview.textContent).toBe('')
      expect(preview.querySelector('svg')).not.toBeNull()
      expect(screen.queryByTestId('note-preview')).toBeNull()
      fireEvent.click(preview)
      expect(preview).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByTestId('note-preview')).toBeInTheDocument()
      expect(within(bar).getByRole('button', { name: 'Preview' })).toBe(preview)
      fireEvent.click(preview)
      expect(preview).toHaveAttribute('aria-pressed', 'false')
      expect(screen.queryByTestId('note-preview')).toBeNull()
      // Room for it at the right of the title, and a slot that wide screens hide.
      expect(bar).toHaveClass('max-md:pr-[6.25rem]')
      expect(preview.parentElement!.parentElement).toHaveClass('absolute', 'right-0', 'max-md:top-3', 'bottom-2', 'md:hidden')
    })

    it('keeps Preview where it was from the breakpoint up: in the editor row, with its label, once', () => {
      onePane(false)
      open()
      const all = screen.getAllByRole('button', { name: 'Preview' })
      expect(all).toHaveLength(1)
      expect(within(screen.getByTestId('note-bar')).queryByRole('button', { name: 'Preview' })).toBeNull()
      expect(all[0]).toHaveClass('gap-1.5', 'px-3')
      expect(all[0]).toHaveTextContent('Preview')
      expect(all[0]!.querySelector('.sm\\:inline, [class*="sm:inline"]')).not.toBeNull()
      fireEvent.click(all[0]!)
      expect(all[0]).toHaveAttribute('aria-pressed', 'true')
    })

    /** A screen that starts below the breakpoint; the returned function crosses it. */
    const resizable = () => {
      let phone = true
      const listeners = new Set<() => void>()
      vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() { return query.includes('max-width') ? phone : !phone },
        media: query,
        addEventListener: (_name: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_name: string, listener: () => void) => listeners.delete(listener),
      }))
      const resize = (next: boolean) => {
        phone = next
        act(() => listeners.forEach((listener) => listener()))
      }
      return resize
    }
    const actionsButton = () => screen.getByRole('button', { name: 'Note actions' })
    const inTheBar = (element: HTMLElement) => screen.getByTestId('note-bar').contains(element)

    it('keeps focus on Preview when the screen crosses the breakpoint and the button moves', () => {
      const resize = resizable()
      open()
      const bar = screen.getByTestId('note-bar')
      const inBar = within(bar).getByRole('button', { name: 'Preview' })
      act(() => inBar.focus())
      expect(inBar).toHaveFocus()
      resize(false)
      const inRow = screen.getByRole('button', { name: 'Preview' })
      expect(inRow).not.toBe(inBar)
      expect(within(bar).queryByRole('button', { name: 'Preview' })).toBeNull()
      expect(inRow).toHaveFocus()
      resize(true)
      const again = within(screen.getByTestId('note-bar')).getByRole('button', { name: 'Preview' })
      expect(again).toHaveFocus()
      // A button that did not have focus is not given it.
      act(() => again.blur())
      resize(false)
      expect(screen.getByRole('button', { name: 'Preview' })).not.toHaveFocus()
    })

    it('keeps focus on the notebook menu when the screen crosses the breakpoint and the row moves', () => {
      const resize = resizable()
      // The menu is turned off with a single notebook, and a turned-off menu cannot hold focus.
      loaded([note('n1', { title: 'Weekend plan' })], [NOTEBOOK, WORK])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const menu = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
      const before = menu()
      act(() => before.focus())
      expect(before).toHaveFocus()
      // The row is drawn into another parent above the bar: a new menu takes focus from the old one.
      resize(false)
      expect(menu()).not.toBe(before)
      expect(menu()).toHaveFocus()
      resize(true)
      expect(menu()).toHaveFocus()
      // A menu that did not have focus is not given it.
      act(() => menu().blur())
      resize(false)
      expect(menu()).not.toHaveFocus()
    })

    it('keeps focus on the "..." button when the screen crosses the breakpoint and the button moves', () => {
      const resize = resizable()
      open()
      const inBar = actionsButton()
      expect(inTheBar(inBar)).toBe(true)
      act(() => inBar.focus())
      resize(false)
      const inRow = actionsButton()
      expect(inRow).not.toBe(inBar)
      expect(inTheBar(inRow)).toBe(false)
      expect(inRow).toHaveFocus()
      resize(true)
      expect(inTheBar(actionsButton())).toBe(true)
      expect(actionsButton()).toHaveFocus()
      // A button that did not have focus is not given it.
      act(() => actionsButton().blur())
      resize(false)
      expect(actionsButton()).not.toHaveFocus()
    })

    it('puts focus on the "..." button when an open menu moves with the screen', () => {
      const resize = resizable()
      open()
      fireEvent.click(actionsButton())
      const menu = screen.getByRole('menu', { name: 'Note actions' })
      const last = within(menu).getByRole('menuitem', { name: 'Delete note…' })
      act(() => last.focus())
      // Another render of the note leaves focus on the item.
      fireEvent.change(screen.getByRole('textbox', { name: 'Note title' }), { target: { value: 'Weekend' } })
      expect(last).toHaveFocus()
      resize(false)
      expect(screen.queryByRole('menu')).toBeNull()
      expect(actionsButton()).toHaveFocus()
    })

    // The header's New note and the one in the note's row; only the row's is drawn one pane at a time.
    const headerNewNote = () => screen.getAllByRole('button', { name: 'New note' }).find((button) => !button.closest('.md\\:hidden'))!
    const phoneNewNote = () => screen.getAllByRole('button', { name: 'New note' }).find((button) => button.closest('.md\\:hidden'))!

    it('moves focus to the header New note when the screen leaves one pane while the row\'s New note holds it', () => {
      const resize = resizable()
      open()
      const inRow = phoneNewNote()
      act(() => inRow.focus())
      expect(inRow).toHaveFocus()
      resize(false)
      expect(inRow.isConnected).toBe(false)
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
      expect(headerNewNote()).toHaveFocus()
    })

    it('moves focus to the header New note when the screen leaves one pane while the row\'s notebook list holds it', () => {
      const resize = resizable()
      open()
      const slot = phoneNewNote().closest('.md\\:hidden') as HTMLElement
      fireEvent.click(within(slot).getByRole('button', { name: /Choose the notebook for a new note/ }))
      const search = screen.getByRole('searchbox', { name: 'Find a notebook' })
      act(() => search.focus())
      expect(search).toHaveFocus()
      resize(false)
      expect(search.isConnected).toBe(false)
      expect(headerNewNote()).toHaveFocus()
    })

    it('leaves focus alone when the row\'s New note loses it to another place, or the screen leaves one pane with focus elsewhere', () => {
      const resize = resizable()
      open()
      const title = screen.getByRole('textbox', { name: 'Note title' })
      act(() => phoneNewNote().focus())
      act(() => title.focus())
      resize(false)
      expect(title).toHaveFocus()
      resize(true)
      // Focus that was never in the row's New note, and fell to the page for another reason, is not taken either.
      act(() => title.blur())
      resize(false)
      expect(headerNewNote()).not.toHaveFocus()
    })

    it('does not take focus when the note closes with the row\'s New note focused', () => {
      resizable()
      open()
      act(() => phoneNewNote().focus())
      fireEvent.click(screen.getByRole('button', { name: 'Back to notes' }))
      expect(headerNewNote()).not.toHaveFocus()
    })

    // jsdom applies no CSS, so a browser's refusal to focus a hidden button is simulated: the header's notebook part takes no focus.
    const headerListOpener = () => screen.getAllByRole('button', { name: /Choose the notebook for a new note/ }).find((button) => !button.closest('.md\\:hidden'))!
    const closeHeaderListThatCannotTakeFocus = () => {
      const opener = headerListOpener()
      fireEvent.click(opener)
      const search = screen.getByRole('searchbox', { name: 'Find a notebook' })
      act(() => search.focus())
      vi.spyOn(opener, 'focus').mockImplementation(() => {})
      fireEvent.keyDown(search, { key: 'Escape' })
      expect(screen.queryByRole('searchbox', { name: 'Find a notebook' })).toBeNull()
      expect(opener).not.toHaveFocus()
    }

    it('moves focus to Back when the header\'s New note list closes after its button hid behind an open note on one pane', () => {
      resizable()
      open()
      closeHeaderListThatCannotTakeFocus()
      expect(screen.getByRole('button', { name: 'Back to notes' })).toHaveFocus()
    })

    it('moves focus to the heading when the header\'s New note list closes without its button taking focus on two panes', () => {
      const resize = resizable()
      open()
      resize(false)
      closeHeaderListThatCannotTakeFocus()
      expect(heading()).toHaveFocus()
    })

    it.each([
      ['Cancel', (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))],
      ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ])('returns focus to the "..." button on screen after %s when the screen crossed the breakpoint under the delete dialog', (_way, dismiss) => {
      const resize = resizable()
      open()
      for (const phone of [false, true]) {
        chooseNoteAction('Delete note…')
        const dialog = screen.getByRole('dialog', { name: 'Delete note?' })
        const before = actionsButton()
        resize(phone)
        expect(actionsButton()).not.toBe(before)
        expect(inTheBar(actionsButton())).toBe(phone)
        dismiss(dialog)
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(actionsButton()).toHaveFocus()
      }
    })

    it('keeps browser writing suggestions off the title', () => {
      onePane(true)
      open()
      expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveAttribute('writingsuggestions', 'false')
    })

    it('lets a read-only note switch to its preview from the bar too', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan', notebookId: 'shared' })], [{ id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const preview = within(screen.getByTestId('note-bar')).getByRole('button', { name: 'Preview' })
      fireEvent.click(preview)
      expect(preview).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByTestId('note-preview')).toBeInTheDocument()
    })

    it('hides the heading row below the breakpoint but keeps the heading for screen readers', () => {
      onePane(true)
      open()
      const row = heading().parentElement!.parentElement!
      expect(row).toHaveClass('max-md:sr-only')
      expect(heading()).toBeInTheDocument()
      // Everything with a button in the row goes: the folder button and the header's New note.
      const buttons = row.lastElementChild!
      expect(buttons).toHaveClass('max-md:hidden')
      expect(within(buttons as HTMLElement).getByRole('button', { name: 'New note' })).toBeInTheDocument()
    })

    it('keeps the heading row, with its New note, while the closing save replaces the editor', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      storeMock.noteState.closingNoteIds = ['n1']
      useSidebarStore.setState({ isExpanded: false })
      const view = renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      expect(screen.getByRole('status')).toHaveTextContent('Saving your last changes to this note')
      const row = heading().parentElement!.parentElement!
      expect(row).not.toHaveClass('max-md:sr-only')
      expect(row.lastElementChild).not.toHaveClass('max-md:hidden')
      // The bar is still the page's, so Back stays where it was.
      expect(screen.getByRole('button', { name: 'Back to notes' })).toBeInTheDocument()
      storeMock.noteState.closingNoteIds = []
      view.rerender(<NotesPage />)
      expect(heading().parentElement!.parentElement!).toHaveClass('max-md:sr-only')
    })

    it('hands focus from a heading button to Back when the closing save ends and the row hides', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      storeMock.noteState.closingNoteIds = ['n1']
      useSidebarStore.setState({ isExpanded: false })
      const view = renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const buttons = heading().parentElement!.parentElement!.lastElementChild as HTMLElement
      const newNote = within(buttons).getByRole('button', { name: 'New note' })
      act(() => newNote.focus())
      expect(newNote).toHaveFocus()
      storeMock.noteState.closingNoteIds = []
      view.rerender(<NotesPage />)
      expect(screen.getByRole('textbox', { name: 'Note title' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Back to notes' })).toHaveFocus()
    })

    it('still moves a focus request that waited on the heading to the title when the save ends', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      storeMock.noteState.closingNoteIds = ['n1']
      useSidebarStore.setState({ isExpanded: false })
      const view = renderWithIntl(<NotesPage />)
      const row = screen.getByRole('button', { name: /Weekend plan/ })
      act(() => row.focus())
      fireEvent.keyDown(row, { key: 'Enter' })
      fireEvent.click(row, { detail: 0 })
      // The request waits on the heading while the save runs.
      expect(screen.getByRole('status')).toHaveTextContent('Saving your last changes to this note')
      expect(screen.queryByRole('textbox', { name: 'Note title' })).toBeNull()
      expect(heading()).toHaveFocus()
      storeMock.noteState.closingNoteIds = []
      view.rerender(<NotesPage />)
      expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveFocus()
    })

    it('puts focus on Back when the notebook sheet closes and its opener has hidden meanwhile', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      storeMock.noteState.closingNoteIds = ['n1']
      useSidebarStore.setState({ isExpanded: false })
      const view = renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const folder = screen.getAllByRole('button', { name: 'Manage notebooks' })[0]!
      act(() => folder.focus())
      fireEvent.click(folder)
      expect(screen.getByTestId('collection-sheet')).toBeInTheDocument()
      storeMock.noteState.closingNoteIds = []
      view.rerender(<NotesPage />)
      // The real sheet then tries to focus its opener, which is hidden now, and focus stays on the page.
      act(() => (document.activeElement as HTMLElement | null)?.blur())
      expect(document.body).toHaveFocus()
      fireEvent.click(screen.getByTestId('collection-sheet-close'))
      expect(screen.queryByTestId('collection-sheet')).toBeNull()
      expect(screen.getByRole('button', { name: 'Back to notes' })).toHaveFocus()
    })

    it('shows the list with its full heading row while no note is open', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      expect(heading().parentElement!.parentElement!).not.toHaveClass('max-md:sr-only')
      expect(screen.queryByTestId('note-bar')).not.toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
    })

    it('moves New note into the notebook row, beside the notebook menu, while a note is open on a phone', () => {
      onePane(true)
      open()
      const bar = screen.getByTestId('note-bar')
      const buttons = screen.getAllByRole('button', { name: 'New note' })
      expect(buttons).toHaveLength(2)
      const slot = buttons[1]!.closest('.md\\:hidden')!
      expect(slot).not.toBeNull()
      // The one row that holds the notebook menu, and nothing for Link contacts or Delete beside it.
      expect(slot.closest('.flex-wrap')).toContainElement(screen.getByRole('combobox', { name: 'Notebook' }))
      expect(screen.queryByRole('button', { name: 'Link contacts' })).toBeNull()
      expect(bar.contains(buttons[1]!)).toBe(false)
      // In the row the words give way to the "+" below 768px, so the save state keeps the room Preview and Delete had; the header's keep theirs.
      expect(buttons[1]!.querySelector('span.whitespace-nowrap')).toHaveClass('max-md:sr-only')
      expect(buttons[0]!.querySelector('span.whitespace-nowrap')).toHaveClass('max-[359px]:sr-only')
      expect(buttons[0]!.querySelector('span.whitespace-nowrap')).not.toHaveClass('max-md:sr-only')
    })

    it('draws the "..." menu in the bar beside Preview below the breakpoint, once, and opens it from there', () => {
      onePane(true)
      open()
      const bar = screen.getByTestId('note-bar')
      const all = screen.getAllByRole('button', { name: 'Note actions' })
      expect(all).toHaveLength(1)
      expect(all[0]).toBe(within(bar).getByRole('button', { name: 'Note actions' }))
      expect(all[0]).toHaveClass(...NOTE_CONTROL.split(' '))
      expect(all[0]!.textContent).toBe('')
      // Preview first, then the menu, in the same slot at the right of the bar.
      const preview = within(bar).getByRole('button', { name: 'Preview' })
      expect(preview.parentElement).toBe(all[0]!.parentElement!.parentElement)
      expect(preview.compareDocumentPosition(all[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(bar).toHaveClass('max-md:pr-[6.25rem]')
      expect(noteActionNames()).toEqual(['Link contacts…', 'Delete note…'])
      fireEvent.click(all[0]!)
      expect(within(bar).getByRole('menu', { name: 'Note actions' })).toBeInTheDocument()
    })

    it('draws the "..." menu in the editor row after Preview from the breakpoint up, with no Delete or Link contacts button', () => {
      onePane(false)
      open()
      const bar = screen.getByTestId('note-bar')
      expect(within(bar).queryByRole('button', { name: 'Note actions' })).toBeNull()
      const all = screen.getAllByRole('button', { name: 'Note actions' })
      expect(all).toHaveLength(1)
      const preview = screen.getByRole('button', { name: 'Preview' })
      expect(preview.compareDocumentPosition(all[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(preview.parentElement).toBe(all[0]!.parentElement!.parentElement)
      expect(screen.queryByRole('button', { name: 'Delete note' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Link contacts' })).toBeNull()
      // New note stays in the page header: one only.
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
    })

    it('hands focus to Back, not the hidden heading, when the New note beside Link contacts loses it', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })], [
        { id: 'a', name: 'Home', color: '#111', visible: true, accessLevel: 2 },
        { id: 'b', name: 'Work', color: '#222', visible: true, accessLevel: 2 },
      ])
      useSidebarStore.setState({ isExpanded: false })
      const view = renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const openers = screen.getAllByRole('button', { name: /^Choose the notebook for a new note/ })
      fireEvent.click(openers[1]!)
      storeMock.syncState.isOnline = false
      view.rerender(<NotesPage />)
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
      expect(screen.getByRole('button', { name: 'Back to notes' })).toHaveFocus()
      storeMock.syncState.isOnline = true
    })

    it('has one New note on a wide screen, in the header', () => {
      onePane(false)
      open()
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
      expect(screen.queryByTestId('note-bar')).toBeInTheDocument()
    })

    it('follows the sidebar: the bar and the slot use the lg breakpoint while it is open', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      useSidebarStore.setState({ isExpanded: true })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      expect(screen.getByTestId('note-bar')).toHaveClass('max-lg:sticky', 'max-lg:pl-[3.25rem]', 'max-lg:pr-[6.25rem]')
      expect(within(screen.getByTestId('note-bar')).getByRole('button', { name: 'Preview' }).parentElement!.parentElement).toHaveClass('lg:hidden')
      expect(screen.getByTestId('note-bar')).toHaveClass('max-md:-top-3', 'max-md:-mt-3', 'max-md:pt-3', 'md:max-lg:-top-4', 'md:max-lg:-mt-3', 'md:max-lg:pt-4')
      // Back's slot starts below the bar's top padding at each width (12px below 768px, 16px from there) and ends above its bottom padding.
      const slot = within(screen.getByTestId('note-bar')).getByRole('button', { name: 'Back to notes' }).parentElement!
      expect(slot).toHaveClass('max-md:top-3', 'md:max-lg:top-4', 'bottom-2')
      expect(slot).not.toHaveClass('inset-y-0', 'bottom-0')
      // The title's row matches the buttons' height at each width (44px below 768px or with a coarse pointer, 40px between) and is untouched from lg up.
      expect(within(screen.getByTestId('note-bar')).getByTestId('note-title-row')).toHaveClass(
        'max-md:min-h-[44px]', 'md:max-lg:min-h-10', '[@media(pointer:coarse)]:max-lg:min-h-[44px]',
      )
      expect(heading().parentElement!.parentElement!).toHaveClass('max-lg:sr-only')
    })

    it('stops the picker row from wrapping and caps the notebook menu below the breakpoint', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })], [NOTEBOOK, { ...NOTEBOOK, id: 'nb-2', name: 'Second' }])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const picker = screen.getByRole('combobox', { name: 'Notebook' })
      expect(picker).toHaveClass('max-md:max-w-[8.5rem]')
      expect(picker.closest('.flex-wrap')).toHaveClass('max-md:flex-nowrap')
      // The save state is as wide as its longest word at least: the notebook menu gives way before a word is cut.
      expect(screen.getByTestId('note-save-state')).toHaveClass('min-w-min')
    })

    it('lets the phone picker row wrap while Move or the report link is shown', async () => {
      // jsdom lays nothing out: the classes are what a browser draws from, and the browser probe measures
      // that Move (or the link) does not cover the picker at 320 px in German.
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })], [NOTEBOOK, { ...NOTEBOOK, id: 'nb-2', name: 'Second' }])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      // The row is the parent of the picker group (.basis-56); the group also gets flex-wrap, so closest('.flex-wrap') is not the row.
      const rowOf = () => screen.getByRole('combobox', { name: 'Notebook' }).closest('.basis-56')!.parentElement!
      expect(screen.queryByRole('button', { name: 'Move' })).toBeNull()
      expect(rowOf()).toHaveClass('max-md:flex-nowrap')
      // Move is shown once another notebook is chosen.
      fireEvent.change(screen.getByRole('combobox', { name: 'Notebook' }), { target: { value: 'nb-2' } })
      expect(screen.getByRole('button', { name: 'Move' })).toHaveClass(...NOTE_CONTROL.split(' '))
      expect(rowOf()).not.toHaveClass('max-md:flex-nowrap')
      // The group that holds the picker and Move wraps too, so Move drops under the picker and cannot cover it.
      const groupOf = () => screen.getByRole('combobox', { name: 'Notebook' }).closest('.basis-56')!
      expect(groupOf()).toHaveClass('flex-wrap')
      // Choosing the current notebook again hides Move and the row is as before.
      fireEvent.change(screen.getByRole('combobox', { name: 'Notebook' }), { target: { value: NOTEBOOK.id } })
      expect(screen.queryByRole('button', { name: 'Move' })).toBeNull()
      expect(rowOf()).toHaveClass('max-md:flex-nowrap')
      expect(groupOf()).not.toHaveClass('flex-wrap')
      // A failed save shows the report link in the row.
      vi.useFakeTimers()
      storeMock.noteState.updateNote.mockResolvedValue(false)
      fireEvent.change(await noteBody(), { target: { value: 'draft' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(saveState()).toHaveTextContent('Not saved')
      expect(saveState().parentElement!.querySelector('a')).not.toBeNull()
      expect(rowOf()).not.toHaveClass('max-md:flex-nowrap')
      expect(groupOf()).toHaveClass('flex-wrap')
    })

    it('keeps Back focused when the closing view gives way to the editor', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan' })])
      storeMock.noteState.closingNoteIds = ['n1']
      useSidebarStore.setState({ isExpanded: false })
      const view = renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      expect(screen.getByRole('status')).toHaveTextContent('Saving your last changes to this note')
      expect(screen.queryByRole('textbox', { name: 'Note title' })).toBeNull()
      const back = screen.getByRole('button', { name: 'Back to notes' })
      back.focus()
      storeMock.noteState.closingNoteIds = []
      view.rerender(<NotesPage />)
      expect(screen.getByRole('textbox', { name: 'Note title' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Back to notes' })).toBe(back)
      expect(back).toHaveFocus()
    })

    it('dims a read-only note\'s title and not Back', () => {
      onePane(true)
      loaded([note('n1', { title: 'Weekend plan', notebookId: 'shared' })], [{ id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }])
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
      const back = screen.getByRole('button', { name: 'Back to notes' })
      expect(back.closest('.opacity-60')).toBeNull()
      // At rest the title is dimmed; the open field is drawn in full, so what is under it cannot show through.
      const field = screen.getByRole('textbox', { name: 'Note title' })
      expect(field).toHaveClass('opacity-60')
      expect(field.parentElement!.querySelector('span[aria-hidden]')).toHaveClass('opacity-60')
      act(() => field.focus())
      expect(field).not.toHaveClass('opacity-60')
      expect(field.closest('.opacity-60')).toBeNull()
    })

    it('keeps the title out of browser page translation, at rest and in the closing view', () => {
      onePane(true)
      loaded([note('n1', { title: 'Secret title' })])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Secret title/ }), { detail: 1 })
      // The portals draw the title in the bar, outside the wrappers that carry translate="no".
      const field = screen.getByRole('textbox', { name: 'Note title' })
      expect(field.closest('[translate="no"]')).not.toBeNull()
      expect(field.closest('[data-testid="note-bar"]')).not.toBeNull()
    })

    it('keeps the closing view\'s title out of page translation too', () => {
      onePane(true)
      loaded([note('n1', { title: 'Secret title' })])
      storeMock.noteState.closingNoteIds = ['n1']
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Secret title/ }), { detail: 1 })
      // The closing view is what is on screen: its status line is there and the editable field is not.
      expect(screen.getByRole('status')).toHaveTextContent('Saving your last changes to this note')
      expect(screen.queryByRole('textbox', { name: 'Note title' })).toBeNull()
      const shown = screen.getAllByText('Secret title').find((element) => element.closest('[data-testid="note-bar"]'))!
      expect(shown.closest('[translate="no"]')).not.toBeNull()
    })
  })

  describe('from the title to the text: where the notebook row sits', () => {
    // A phone-width window matches the max-width queries; a computer-width one matches none.
    const widths = { phone: true }
    const listeners = new Set<() => void>()
    const stubWidth = (phone: boolean) => {
      widths.phone = phone
      listeners.clear()
      vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() { return query.includes('max-width') ? widths.phone : !widths.phone },
        media: query,
        addEventListener: (_: string, listener: () => void) => { listeners.add(listener) },
        removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener) },
      }))
    }
    const resizeTo = (phone: boolean) => act(() => { widths.phone = phone; listeners.forEach((listener) => listener()) })
    /** Opens the first note and waits for its editor: the page loads it with next/dynamic, so the field is not there at once. A closing note has none. */
    const open = async (notes: Note[] = [note('n1', { title: 'Weekend plan', content: 'Milk' })], lists: Notebook[] = [NOTEBOOK, WORK], { editor = true } = {}) => {
      loaded(notes, lists)
      useSidebarStore.setState({ isExpanded: false })
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: new RegExp(notes[0]!.title.slice(0, 8)) }), { detail: 1 })
      if (editor) await screen.findByRole('textbox', { name: 'Note body' })
    }
    const title = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note title' })
    const body = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
    const picker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })
    const actions = () => screen.getByRole('button', { name: 'Note actions' })
    /** The visible and Tab order of the stops that matter here, by the page's own document order. */
    const orderOf = (...stops: HTMLElement[]) => [...stops]
      .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    afterEach(() => { listeners.clear() })

    it('puts the notebook row above the title on a computer: notebook, Preview, menu, title, text', async () => {
      stubWidth(false)
      await open()
      const preview = screen.getByRole('button', { name: 'Preview' })
      // Tab from the title goes to the text: Link contacts is in the note's menu, which is in the row above.
      expect(orderOf(body(), title(), actions(), preview, picker())).toEqual([picker(), preview, actions(), title(), body()])
      // The row sits outside the bar, above it, so the underline stays under the title only.
      expect(screen.getByTestId('note-bar')).not.toContainElement(picker())
    })

    it('keeps the phone order: title, Preview, menu, notebook, text', async () => {
      stubWidth(true)
      await open()
      const preview = screen.getByRole('button', { name: 'Preview' })
      expect(orderOf(body(), picker(), actions(), preview, title())).toEqual([title(), preview, actions(), picker(), body()])
      // Nothing is drawn above the bar: the row's host stays empty and takes no space.
      expect(screen.getByTestId('note-row-slot').firstElementChild).toBeEmptyDOMElement()
    })

    it('shows the save state in the row above the title on a computer', async () => {
      stubWidth(false)
      await open()
      fireEvent.change(title(), { target: { value: 'Weekend plans' } })
      expect(orderOf(title(), screen.getByTestId('note-save-state'))[0]).toBe(screen.getByTestId('note-save-state'))
    })

    it('keeps the title, the text and the unsaved state when the window crosses the breakpoint', async () => {
      stubWidth(false)
      await open()
      fireEvent.change(title(), { target: { value: 'Weekend plans' } })
      fireEvent.change(body(), { target: { value: 'Milk and eggs' } })
      const state = screen.getByTestId('note-save-state').textContent
      expect(state).not.toBe('')
      resizeTo(true)
      expect(orderOf(picker(), title())[0]).toBe(title())
      expect(title()).toHaveValue('Weekend plans')
      expect(body()).toHaveValue('Milk and eggs')
      expect(screen.getByTestId('note-save-state').textContent).toBe(state)
      resizeTo(false)
      expect(orderOf(picker(), title())[0]).toBe(picker())
      expect(title()).toHaveValue('Weekend plans')
      expect(body()).toHaveValue('Milk and eggs')
    })

    it('keeps focus on Move when the window crosses the breakpoint and the row moves', async () => {
      stubWidth(false)
      await open()
      fireEvent.change(picker(), { target: { value: WORK.id } })
      const before = screen.getByRole('button', { name: 'Move' })
      act(() => before.focus())
      expect(before).toHaveFocus()
      resizeTo(true)
      const after = screen.getByRole('button', { name: 'Move' })
      expect(after).not.toBe(before)
      expect(after).toHaveFocus()
      // A Move that did not have focus is not given it, and one pressed and gone leaves nothing for the next.
      act(() => after.blur())
      resizeTo(false)
      expect(screen.getByRole('button', { name: 'Move' })).not.toHaveFocus()
      fireEvent.change(picker(), { target: { value: NOTEBOOK.id } })
      expect(screen.queryByRole('button', { name: 'Move' })).toBeNull()
    })

    it('does not give a later Move the focus an earlier one had when it went away', async () => {
      stubWidth(false)
      await open()
      fireEvent.change(picker(), { target: { value: WORK.id } })
      act(() => screen.getByRole('button', { name: 'Move' }).focus())
      // Choosing the current notebook again removes Move while it has focus.
      fireEvent.change(picker(), { target: { value: NOTEBOOK.id } })
      expect(screen.queryByRole('button', { name: 'Move' })).toBeNull()
      act(() => picker().focus())
      fireEvent.change(picker(), { target: { value: WORK.id } })
      expect(screen.getByRole('button', { name: 'Move' })).not.toHaveFocus()
      expect(picker()).toHaveFocus()
    })

    it('keeps focus on the report link when the window crosses the breakpoint and the row moves', async () => {
      stubWidth(false)
      await open()
      vi.useFakeTimers()
      storeMock.noteState.updateNote.mockResolvedValue(false)
      fireEvent.change(await noteBody(), { target: { value: 'draft' } })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(screen.getByTestId('note-save-state')).toHaveTextContent('Not saved')
      const before = screen.getByRole('link', { name: 'Report this problem' })
      act(() => before.focus())
      expect(before).toHaveFocus()
      resizeTo(true)
      const after = screen.getByRole('link', { name: 'Report this problem' })
      expect(after).not.toBe(before)
      expect(after).toHaveFocus()
    })

    it('leaves no row above the title while the note closes', async () => {
      stubWidth(false)
      storeMock.noteState.closingNoteIds = ['n1']
      await open(undefined, undefined, { editor: false })
      expect(screen.queryByRole('combobox', { name: 'Notebook' })).not.toBeInTheDocument()
      const above = screen.getByTestId('note-row-slot').firstElementChild as HTMLElement
      expect(above.parentElement!.nextElementSibling).toBe(screen.getByTestId('note-bar'))
      // The host is empty, and an empty host is hidden by its class, so it adds no gap.
      expect(above.children).toHaveLength(0)
      expect(above).toHaveClass('empty:hidden')
    })

    // jsdom has no layout: the row's host reports a height while it holds the row, and the page is told when it changes.
    const withRowHeight = (run: (resized: Array<() => void>) => void) => {
      const resized: Array<() => void> = []
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback: () => void) { resized.push(callback) }
        observe() {}
        unobserve() {}
        disconnect() {}
      })
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return { height: this.getAttribute('data-test-row-host') !== null && this.childElementCount > 0 ? 43.2 : 0 } as DOMRect
      })
      try { run(resized) } finally { rect.mockRestore() }
    }

    it('keeps the row\'s height above the bar while the note closes, so the bar does not jump', () => {
      stubWidth(false)
      withRowHeight((resized) => {
        loaded([note('n1', { title: 'Weekend plan', content: 'Milk' })], [NOTEBOOK, WORK])
        useSidebarStore.setState({ isExpanded: false })
        const view = renderWithIntl(<NotesPage />)
        fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
        const host = screen.getByTestId('note-row-slot').firstElementChild as HTMLElement
        host.setAttribute('data-test-row-host', '')
        expect(picker()).toBeInTheDocument()
        act(() => resized.forEach((callback) => callback()))
        storeMock.noteState.closingNoteIds = ['n1']
        view.rerender(<NotesPage />)
        // The closing view has no row, but the host keeps the row's height, rounded up (an empty child, hidden from assistive technology).
        expect(screen.queryByRole('combobox', { name: 'Notebook' })).not.toBeInTheDocument()
        expect(host.children).toHaveLength(1)
        expect(host.firstElementChild).toHaveAttribute('aria-hidden', 'true')
        expect(host.firstElementChild).toHaveStyle({ height: '44px' })
        // When the editor returns, the real row replaces it.
        storeMock.noteState.closingNoteIds = []
        view.rerender(<NotesPage />)
        expect(picker()).toBeInTheDocument()
        expect(within(host).queryByTestId('note-row-spacer')).toBeNull()
      })
    })

    it('adds no space above the bar when the window becomes a phone while the note closes', () => {
      stubWidth(false)
      withRowHeight((resized) => {
        loaded([note('n1', { title: 'Weekend plan', content: 'Milk' })], [NOTEBOOK, WORK])
        useSidebarStore.setState({ isExpanded: false })
        const view = renderWithIntl(<NotesPage />)
        fireEvent.click(screen.getByRole('button', { name: /Weekend plan/ }), { detail: 1 })
        const host = screen.getByTestId('note-row-slot').firstElementChild as HTMLElement
        host.setAttribute('data-test-row-host', '')
        act(() => resized.forEach((callback) => callback()))
        // A height was measured on the computer layout; the phone layout draws no row above the bar, so no spacer either.
        resizeTo(true)
        storeMock.noteState.closingNoteIds = ['n1']
        view.rerender(<NotesPage />)
        expect(screen.getByRole('status')).toHaveTextContent('Saving your last changes to this note')
        expect(host.children).toHaveLength(0)
      })
    })
  })

  describe('the note title', () => {
    const titleBox = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note title' })
    const openNote = (title: string) => {
      loaded([note('n1', { title })])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: new RegExp(title.slice(0, 8)) }), { detail: 1 })
    }
    const bodyBox = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Note body' })
    const LONG = 'A long title that wraps over several lines on a phone because it keeps going and going'

    it('is one textarea at rest and open, named Note title', () => {
      openNote(LONG)
      const field = titleBox()
      expect(field.tagName).toBe('TEXTAREA')
      expect(field).toHaveAttribute('rows', '1')
      // At rest the mirror draws the title, cut by an ellipsis, over the transparent field.
      const mirror = field.parentElement!.querySelector('span[aria-hidden="true"]')!
      expect(mirror).toHaveClass('overflow-hidden', 'text-ellipsis', 'whitespace-pre')
      expect(mirror).toHaveTextContent(LONG)
      expect(field).toHaveClass('h-10', 'text-transparent')
      fireEvent.focus(field)
      expect(titleBox()).toBe(field)
      expect(field.parentElement!.querySelector('span[aria-hidden="true"]')).toBeNull()
      expect(field).toHaveClass('z-30', 'shadow-lg', 'bg-[rgb(var(--surface))]')
      // Open, it hides what is under it: one background class, since two would leave the later rule in the sheet to win.
      expect(field).not.toHaveClass('bg-transparent')
      expect(field).not.toHaveClass('text-transparent')
      // The row keeps its height: the open field floats over what is below it.
      expect(field).toHaveClass('absolute')
      expect(field.parentElement).toHaveClass('h-7')
    })

    it('closes on blur, on Escape and on a press anywhere else', () => {
      openNote(LONG)
      const field = titleBox()
      act(() => field.focus())
      expect(field).toHaveClass('z-30')
      act(() => field.blur())
      expect(field).not.toHaveClass('z-30')

      act(() => field.focus())
      expect(field).toHaveClass('z-30')
      fireEvent.keyDown(field, { key: 'Escape' })
      expect(field).not.toHaveClass('z-30')
      // Escape folds it and leaves the person where they were; typing or a tap opens it again.
      expect(field).toHaveFocus()
      // With a ring to show where focus is and no caret to sit on a line that is not shown.
      expect(field).toHaveClass('ring-2', 'caret-transparent')
      fireEvent.click(field)
      expect(field).toHaveClass('z-30')
      fireEvent.keyDown(field, { key: 'Escape' })
      fireEvent.change(field, { target: { value: LONG + '!' } })
      expect(field).toHaveClass('z-30')
      act(() => field.blur())

      act(() => field.focus())
      fireEvent.pointerDown(document.body)
      expect(field).not.toHaveClass('z-30')
      expect(field).not.toHaveFocus()
    })

    it('stays open for a press inside the field', () => {
      openNote(LONG)
      const field = titleBox()
      act(() => field.focus())
      fireEvent.pointerDown(field)
      expect(field).toHaveClass('z-30')
      expect(field).toHaveFocus()
    })

    it('opens for a read-only note too', () => {
      loaded([note('n1', { title: LONG, notebookId: 'shared' })], [{ id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /A long ti/ }), { detail: 1 })
      const field = titleBox()
      expect(field).toHaveAttribute('readonly')
      act(() => field.focus())
      expect(field).toHaveClass('z-30')
    })

    it('closes an open title on Enter, the keyboard\'s Done key, and keeps focus on it, where there is no text to move to', () => {
      // A read-only note has no text to hand over to: Enter only closes the title, as it did before it moved to the text.
      loaded([note('n1', { title: LONG, notebookId: 'shared' })], [{ id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /A long ti/ }), { detail: 1 })
      const field = titleBox()
      expect(field).toHaveAttribute('readonly')
      act(() => field.focus())
      expect(field).toHaveClass('z-30')
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => { field.dispatchEvent(enter) })
      expect(enter.defaultPrevented).toBe(true)
      expect(field).not.toHaveClass('z-30')
      expect(field).toHaveFocus()
      expect(titleBox()).toHaveValue(LONG)
    })

    it('leaves Enter and Escape to an input method that is composing', () => {
      openNote(LONG)
      const field = titleBox()
      act(() => field.focus())
      expect(field).toHaveClass('z-30')
      for (const key of ['Enter', 'Escape']) {
        const composing = new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true })
        act(() => { field.dispatchEvent(composing) })
        expect(field).toHaveClass('z-30')
        expect(composing.defaultPrevented).toBe(false)
        // Some browsers report a composition key only as keyCode 229.
        const legacy = new KeyboardEvent('keydown', { key, keyCode: 229, bubbles: true, cancelable: true })
        act(() => { field.dispatchEvent(legacy) })
        expect(field).toHaveClass('z-30')
      }
    })

    describe('open, with the visual viewport stubbed', () => {
      let viewport: { offsetTop: number; height: number }
      let listeners: Map<string, Set<() => void>>
      beforeEach(() => {
        viewport = { offsetTop: 100, height: 180 }
        listeners = new Map()
        Object.defineProperty(window, 'visualViewport', {
          configurable: true,
          value: {
            get offsetTop() { return viewport.offsetTop },
            get pageTop() { return viewport.offsetTop },
            get height() { return viewport.height },
            addEventListener: (name: string, listener: () => void) => {
              if (!listeners.has(name)) listeners.set(name, new Set())
              listeners.get(name)!.add(listener)
            },
            removeEventListener: (name: string, listener: () => void) => { listeners.get(name)?.delete(listener) },
          },
        })
      })
      afterEach(() => Reflect.deleteProperty(window, 'visualViewport'))
      const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0)

      it.each([[true, 'on', '391px'], [false, undefined, '']])('fits the open note above an iPhone keyboard where it is alone on the screen: %s', (alone, fit, height) => {
        vi.stubGlobal('GestureEvent', class {})
        vi.stubGlobal('scrollTo', vi.fn())
        vi.stubGlobal('matchMedia', (query: string) => ({ matches: alone, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
        viewport.height = 391
        const root = document.documentElement
        try {
          openNote(LONG)
          expect(root.dataset.noteFit).toBe(fit)
          expect(root.style.getPropertyValue('--note-fit-height')).toBe(height)
          const hint = screen.getByText(/^Tab indents/)
          expect(hint).toHaveClass('[[data-note-fit=on]_&]:!hidden')
          expect(hint.parentElement).toHaveClass('min-h-[16rem]', '[[data-note-fit=on]_&]:min-h-[6rem]')
          cleanup()
          expect(root.dataset.noteFit).toBeUndefined()
        } finally {
          vi.unstubAllGlobals()
        }
      })

      it('stops at the bottom of what can be seen, follows the viewport and lets go on close', () => {
        openNote(LONG)
        const field = titleBox()
        field.getBoundingClientRect = () => ({ top: 150, bottom: 190, left: 0, right: 0, width: 0, height: 40, x: 0, y: 150, toJSON: () => ({}) } as DOMRect)
        // The page's own listeners are there before the title opens.
        const before = count()
        act(() => field.focus())
        // Bottom of the viewport is 100 + 180 = 280; the field starts at 150; 12 px stay free.
        expect(field.style.maxHeight).toBe('118px')
        expect(count()).toBeGreaterThan(before)

        // The keyboard closes a little: the limit follows.
        viewport.height = 120
        act(() => listeners.get('resize')?.forEach((listener) => listener()))
        expect(field.style.maxHeight).toBe('88px')

        viewport.offsetTop = 160
        viewport.height = 300
        act(() => listeners.get('scroll')?.forEach((listener) => listener()))
        expect(field.style.maxHeight).toBe('298px')

        field.scrollTop = 40
        act(() => field.blur())
        expect(field.style.maxHeight).toBe('')
        expect(field.style.height).toBe('')
        expect(field.scrollTop).toBe(0)
        expect(count()).toBe(before)
      })
    })

    it('never takes a line break: Enter moves to the text, and typed or pasted breaks become spaces', () => {
      openNote('Plan')
      const field = titleBox()
      act(() => field.focus())
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => { field.dispatchEvent(enter) })
      expect(enter.defaultPrevented).toBe(true)
      expect(titleBox()).toHaveValue('Plan')
      expect(document.activeElement).toBe(bodyBox())

      fireEvent.change(field, { target: { value: 'Line one\nLine two\r\nThree' } })
      expect(titleBox()).toHaveValue('Line one Line two Three')
      expect(titleBox().value).not.toMatch(/[\r\n]/)
    })

    it('keeps the caret after a pasted line break in the middle of the title', () => {
      openNote('Weekend plan')
      const field = titleBox()
      act(() => field.focus())
      // "Week" then a pasted "a\nb" then "end plan": the caret follows what was pasted. A textarea reports its value with plain \n breaks.
      const typed = 'Weeka\nbend plan'
      const caret = typed.indexOf('end')
      fireEvent.change(field, { target: { value: typed, selectionStart: caret, selectionEnd: caret } })
      expect(titleBox()).toHaveValue('Weeka bend plan')
      expect(field.selectionStart).toBe('Weeka b'.length)
      expect(field.selectionEnd).toBe('Weeka b'.length)
    })

    it('keeps a pasted break that cleans to the same title from moving the next keystroke', async () => {
      openNote('Call Anna')
      const field = titleBox()
      act(() => field.focus())
      // All of "Call Anna" replaced by "Call", a line break and "Anna": the cleaned title is the one already shown.
      fireEvent.change(field, { target: { value: 'Call\nAnna', selectionStart: 9, selectionEnd: 9 } })
      await act(async () => { await Promise.resolve() })
      expect(titleBox()).toHaveValue('Call Anna')
      // Then two characters at the end.
      fireEvent.change(field, { target: { value: 'Call Annaxy', selectionStart: 11, selectionEnd: 11 } })
      expect(titleBox()).toHaveValue('Call Annaxy')
      expect(field.selectionStart).toBe(11)
      expect(field.selectionEnd).toBe(11)
    })

    it('does not apply the caret of an unrendered paste to a later render', async () => {
      openNote('Call Anna')
      const field = titleBox()
      act(() => field.focus())
      fireEvent.change(field, { target: { value: 'Call\nAnna', selectionStart: 9, selectionEnd: 9 } })
      await act(async () => { await Promise.resolve() })
      // The caret moves elsewhere, then Escape folds the title, which renders it again.
      field.setSelectionRange(2, 2)
      fireEvent.keyDown(field, { key: 'Escape' })
      expect(field.selectionStart).toBe(2)
      expect(field.selectionEnd).toBe(2)
    })

    it('puts the caret after pasted text whose cleaned title is the one already shown', async () => {
      openNote('a b c')
      const field = titleBox()
      act(() => field.focus())
      // " b " replaced by " b" and a line break: "a b" + "\n" + "c" cleans to "a b c".
      fireEvent.change(field, { target: { value: 'a b\nc', selectionStart: 4, selectionEnd: 4 } })
      await act(async () => { await Promise.resolve() })
      expect(titleBox()).toHaveValue('a b c')
      expect(field.selectionStart).toBe(4)
      expect(field.selectionEnd).toBe(4)
    })

    it('refuses a line break a keyboard reports only through beforeinput', () => {
      openNote('Plan')
      const field = titleBox()
      // Some Android keyboards send Enter with no key name, so keydown cannot stop it.
      for (const inputType of ['insertLineBreak', 'insertParagraph']) {
        const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
        field.dispatchEvent(event)
        expect(event.defaultPrevented).toBe(true)
      }
      const typing = new InputEvent('beforeinput', { inputType: 'insertText', data: 'a', bubbles: true, cancelable: true })
      field.dispatchEvent(typing)
      expect(typing.defaultPrevented).toBe(false)
    })

    it('moves to the text once when Enter comes only as beforeinput, as some Android keyboards send it', () => {
      openNote('Plan')
      const field = titleBox()
      act(() => field.focus())
      const event = new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true })
      act(() => { field.dispatchEvent(event) })
      expect(event.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(bodyBox())
      expect(bodyBox()).toHaveAttribute('data-focus-request', '1')
    })

    it('moves to the text for Shift+Enter too, and not for Ctrl, Alt or Meta with Enter', () => {
      openNote('Plan')
      const press = (init: KeyboardEventInit) => {
        act(() => titleBox().focus())
        act(() => { titleBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })) })
      }
      for (const init of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
        press(init)
        expect(document.activeElement).toBe(titleBox())
      }
      press({ shiftKey: true })
      expect(document.activeElement).toBe(bodyBox())
    })

    it('does not move on the Enter that ends an input method composition, and does not stop it', () => {
      openNote('Plan')
      const field = titleBox()
      act(() => field.focus())
      for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
        const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
        act(() => { field.dispatchEvent(enter) })
        expect(enter.defaultPrevented).toBe(false)
        expect(document.activeElement).toBe(field)
      }
      // A line break reported while composing is still refused, but it moves nothing: it belongs to the input method.
      const composing = new InputEvent('beforeinput', { inputType: 'insertParagraph', isComposing: true, bubbles: true, cancelable: true })
      act(() => { field.dispatchEvent(composing) })
      expect(composing.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(field)
      expect(bodyBox()).toHaveAttribute('data-focus-request', '0')
    })

    it('keeps the Enter key labeled Done, since Chrome for Android moves focus by itself on Next, and only closes the title of a read-only note', () => {
      openNote('Plan')
      expect(titleBox()).toHaveAttribute('enterkeyhint', 'done')
      cleanup()
      loaded([note('n1', { title: 'Shared plan', notebookId: 'shared' })], [{ id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /Shared p/ }), { detail: 1 })
      const field = titleBox()
      expect(field).toHaveAttribute('readonly')
      expect(field).toHaveAttribute('enterkeyhint', 'done')
      act(() => field.focus())
      expect(field).toHaveClass('z-30')
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => { field.dispatchEvent(enter) })
      expect(enter.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(field)
      expect(field).not.toHaveClass('z-30')
      const text = bodyBox()
      expect(text).toHaveAttribute('data-focus-request', '0')
    })

    it('only closes the title on Enter while the preview is shown, so the hidden text keeps its caret', () => {
      openNote('Plan')
      fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
      act(() => titleBox().focus())
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      act(() => { titleBox().dispatchEvent(enter) })
      expect(enter.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(titleBox())
      expect(titleBox()).not.toHaveClass('z-30')
      expect(bodyBox()).toHaveAttribute('data-focus-request', '0')
    })

    it('drops an Enter the editor has not acted on once the title is typed in again', () => {
      openNote('Plan')
      act(() => titleBox().focus())
      act(() => { titleBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
      expect(bodyBox()).toHaveAttribute('data-focus-request', '1')
      fireEvent.change(titleBox(), { target: { value: 'Plan B' } })
      expect(bodyBox()).toHaveAttribute('data-focus-request', '0')
    })

    it('drops an Enter the editor has not acted on once the title is focused again', () => {
      openNote('Plan')
      act(() => titleBox().focus())
      act(() => { titleBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
      expect(bodyBox()).toHaveAttribute('data-focus-request', '1')
      // The person went elsewhere and came back to the title before the editor took the request: the text must not take focus later.
      act(() => screen.getByRole('button', { name: 'Preview' }).focus())
      act(() => titleBox().focus())
      expect(bodyBox()).toHaveAttribute('data-focus-request', '0')
    })

    it('drops an Enter the editor has not acted on once the folded title is tapped to place the caret', () => {
      openNote('Plan')
      act(() => titleBox().focus())
      act(() => { titleBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
      expect(bodyBox()).toHaveAttribute('data-focus-request', '1')
      // Focus never left the title, so a tap on it raises no focus event: the tap itself is the sign.
      fireEvent.click(titleBox())
      expect(bodyBox()).toHaveAttribute('data-focus-request', '0')
    })

    it('asks for focus on the text of this note only: another note opens with no request', () => {
      loaded([note('n1', { title: 'First' }), note('n2', { title: 'Second' })])
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /First/ }), { detail: 1 })
      act(() => titleBox().focus())
      act(() => { titleBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
      expect(bodyBox()).toHaveAttribute('data-focus-request', '1')
      fireEvent.click(screen.getByRole('button', { name: /Second/ }), { detail: 1 })
      expect(titleBox()).toHaveValue('Second')
      expect(bodyBox()).toHaveAttribute('data-focus-request', '0')
      expect(document.activeElement).not.toBe(bodyBox())
    })

    it('saves the typed title', async () => {
      vi.useFakeTimers()
      openNote('Plan')
      fireEvent.change(titleBox(), { target: { value: 'Plan B' } })
      expect(titleBox()).toHaveValue('Plan B')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500)
      })
      expect(storeMock.noteState.updateNote).toHaveBeenCalledWith('n1', { title: 'Plan B', content: '' }, expect.anything())
    })
  })

  it('keeps a single pane on tablet widths while the sidebar is open, so the editor is not squeezed', () => {
    loaded([note('n1', { title: 'Wide' })])
    useSidebarStore.setState({ isExpanded: true })
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Wide/ }))
    const listColumn = () => screen.getByRole('searchbox', { name: 'Search notes' }).closest('.flex-col')!

    const backSlot = () => screen.getByRole('button', { name: 'Back to notes' }).parentElement!
    expect(backSlot().className).toContain('lg:hidden')
    // Back is drawn from md to lg here, beside Preview and the "..." menu: the same size as them.
    expect(screen.getByRole('button', { name: 'Back to notes' })).toHaveClass(...NOTE_CONTROL.split(' '))
    expect(listColumn().className).toContain('hidden lg:flex')

    act(() => {
      useSidebarStore.setState({ isExpanded: false })
    })
    expect(backSlot().className).toContain('md:hidden')
    expect(listColumn().className).toContain('hidden md:flex')
  })

  it('shows the offline notice', () => {
    storeMock.syncState.isOnline = false
    loaded([])
    renderWithIntl(<NotesPage />)
    expect(screen.getByText(/You are offline/)).toBeInTheDocument()
    storeMock.syncState.isOnline = true
  })

  describe('while offline, a new note needs a connection', () => {
    const NOTICE = /You are offline\. Edits to an open note are saved encrypted on this device and sync when you reconnect, unless the note changed elsewhere or the editor shows Not saved\. New notes and moves need a connection, so New note and the notebook picker are turned off\./

    const OFFLINE_EMPTY = 'New notes need a connection, so New note is turned off while you are offline.'

    beforeEach(() => {
      storeMock.syncState.isOnline = false
    })
    afterEach(() => {
      storeMock.syncState.isOnline = true
    })

    it('turns the header button off and explains why in its title and its description', () => {
      loaded([note('n1', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      // Its own precondition: the notice is up and the notes loaded.
      const notice = screen.getByText(NOTICE)
      expect(screen.getByRole('button', { name: /Existing/ })).toBeInTheDocument()

      const button = screen.getByRole('button', { name: 'New note' })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('title', 'New note is turned off while you are offline. A new note needs a connection.')
      // The target is read first, then the reason the button is off.
      expect(button).toHaveAccessibleDescription(`in Personal Notes ${notice.textContent!}`)

      fireEvent.click(button)
      expect(storeMock.noteState.createNote).not.toHaveBeenCalled()
    })

    it('offers no New note action in the empty list', () => {
      loaded([])
      renderWithIntl(<NotesPage />)
      expect(screen.getByText('No notes yet')).toBeInTheDocument()
      // Only the disabled header button remains; the empty state adds none.
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
      // The empty state does not invite a note it cannot create.
      expect(screen.getByText(OFFLINE_EMPTY)).toBeInTheDocument()
      expect(screen.queryByText(/Add a note to get started/)).not.toBeInTheDocument()
    })

    it('keeps the usual empty text online, and for a read-only account offline', () => {
      storeMock.syncState.isOnline = true
      loaded([])
      const view = renderWithIntl(<NotesPage />)
      expect(screen.getByText('Write privately in Markdown. Add a note to get started.')).toBeInTheDocument()
      expect(screen.queryByText(OFFLINE_EMPTY)).not.toBeInTheDocument()

      // Offline but without write access, New note was never available: nothing about connections.
      storeMock.syncState.isOnline = false
      storeMock.authState.canWrite.mockReturnValue(false)
      view.rerender(<NotesPage />)
      expect(screen.getByText(NOTICE)).toBeInTheDocument()
      expect(screen.getByText('Write privately in Markdown. Add a note to get started.')).toBeInTheDocument()
      expect(screen.queryByText(OFFLINE_EMPTY)).not.toBeInTheDocument()
    })

    it('says the same in Italian', () => {
      loaded([])
      render(
        <NextIntlClientProvider locale="it" messages={itMessages}>
          <NotesPage />
        </NextIntlClientProvider>,
      )
      expect(screen.getByText('Le nuove note richiedono una connessione, quindi il pulsante Nuova nota è disattivato mentre sei offline.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Nuova nota' })).toBeDisabled()
    })

    it('offers no New note action in an empty notebook either', () => {
      const EMPTY: Notebook = { id: 'notes-3', name: 'Empty', color: '#10b981', visible: true, accessLevel: 1 }
      loaded([note('a', { title: 'Alpha', notebookId: 'notes-1' })], [NOTEBOOK, EMPTY])
      select(renderWithIntl(<NotesPage />), ['notes-3'])
      expect(screen.getByText('No notes in Empty')).toBeInTheDocument()
      expect(screen.getAllByRole('button', { name: 'New note' })).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()
      expect(screen.getByText(OFFLINE_EMPTY)).toBeInTheDocument()
      expect(screen.queryByText('New notes go here while this notebook is selected.')).not.toBeInTheDocument()
    })

    it('turns New note back on, with its usual title, once the connection returns', async () => {
      loaded([])
      const view = renderWithIntl(<NotesPage />)
      expect(screen.getByRole('button', { name: 'New note' })).toBeDisabled()

      storeMock.syncState.isOnline = true
      view.rerender(<NotesPage />)

      expect(screen.queryByText(/You are offline/)).not.toBeInTheDocument()
      const button = screen.getAllByRole('button', { name: 'New note' })[0]!
      expect(button).toBeEnabled()
      expect(button).not.toHaveAttribute('title')
      expect(button).toHaveAccessibleDescription('in Personal Notes')
      fireEvent.click(button)
      await vi.waitFor(() => expect(storeMock.noteState.createNote).toHaveBeenCalledTimes(1))
    })

    describe('notebook picker', () => {
      const MOVE_TITLE = 'Moving a note is turned off while you are offline. A move needs a connection.'
      const openMover = (lists: Notebook[] = [NOTEBOOK, WORK], overrides: Partial<StoredNote> = {}) => {
        loaded([note('n1', { title: 'Mover', content: 'body', notebookId: 'notes-1', ...overrides })], lists)
        const view = renderWithIntl(<NotesPage />)
        fireEvent.click(screen.getByRole('button', { name: /Mover/ }))
        return view
      }
      const picker = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Notebook' })

      it('is turned off with its reason, while the title and body stay editable', async () => {
        openMover()
        // Its own precondition: offline, with the banner up and a note open on two notebooks.
        const notice = screen.getByText(NOTICE)
        expect(screen.getByRole('textbox', { name: 'Note title' })).toBeInTheDocument()

        expect(picker()).toBeDisabled()
        expect(picker()).toHaveAttribute('title', MOVE_TITLE)
        expect(picker()).toHaveAccessibleDescription(notice.textContent!)
        // Edits queue offline, so only the move is turned off.
        expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' }).readOnly).toBe(false)
        expect((await noteBody()).readOnly).toBe(false)
      })

      it('is unchanged online, and turns back on when the connection returns', () => {
        storeMock.syncState.isOnline = true
        const view = openMover()
        expect(screen.queryByText(/You are offline/)).not.toBeInTheDocument()
        expect(picker()).toBeEnabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')

        storeMock.syncState.isOnline = false
        view.rerender(<NotesPage />)
        expect(picker()).toBeDisabled()

        storeMock.syncState.isOnline = true
        view.rerender(<NotesPage />)
        expect(picker()).toBeEnabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')
      })

      it('keeps the read-only state without an offline reason for a shared notebook', () => {
        const SHARED: Notebook = { id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }
        openMover([SHARED, WORK], { notebookId: 'shared' })
        expect(screen.getByText(NOTICE)).toBeInTheDocument()
        expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' }).readOnly).toBe(true)
        expect(picker()).toBeDisabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')
      })

      it('keeps the one-notebook state without an offline reason', () => {
        openMover([NOTEBOOK])
        expect(screen.getByText(NOTICE)).toBeInTheDocument()
        expect(picker()).toBeDisabled()
        expect(picker()).not.toHaveAttribute('title')
        expect(picker()).not.toHaveAttribute('aria-describedby')
      })

      it('lets a running move keep its own state, then gives the offline reason when it ends', async () => {
        storeMock.syncState.isOnline = true
        let finishMove: (movedId: string | null) => void = () => {}
        storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
        const view = openMover()
        moveTo('notes-2')
        await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
        // Its own precondition: the move is running.
        expect(picker().disabled).toBe(true)

        storeMock.syncState.isOnline = false
        view.rerender(<NotesPage />)
        expect(screen.getByText(NOTICE)).toBeInTheDocument()
        expect(picker()).toBeDisabled()
        expect(picker()).not.toHaveAttribute('title')

        await act(async () => { finishMove(null) })
        expect(picker()).toBeDisabled()
        expect(picker()).toHaveAttribute('title', MOVE_TITLE)
      })
    })

    it('keeps the subscription reason first when both apply', () => {
      storeMock.authState.canWrite.mockReturnValue(false)
      loaded([note('n1', { title: 'Existing' })])
      renderWithIntl(<NotesPage />)
      expect(screen.getByText(NOTICE)).toBeInTheDocument()
      const button = screen.getByRole('button', { name: 'New note' })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('title', 'Subscription required')
      expect(button).not.toHaveAttribute('aria-describedby')
    })
  })

  it('shows the compact Experimental label next to the heading on every layout', () => {
    loaded([note('note-1', { title: 'Any' })])
    renderWithIntl(<NotesPage />)

    // One label, attached to the Notes heading, with no responsive hiding:
    // the same DOM serves desktop and mobile (only the panes below switch).
    // Notes also runs in the Android app, so the label no longer says "Web app only".
    const label = screen.getByTestId('notes-experimental-label')
    expect(screen.getAllByTestId('notes-experimental-label')).toHaveLength(1)
    expect(label).toHaveTextContent(/^Experimental$/)
    expect(label.className).not.toMatch(/(^|\s)(hidden|md:hidden|lg:hidden|max-md:hidden)(\s|$)/)
    // Inside the heading, so screen readers announce it as part of the name.
    const heading = screen.getByRole('heading', { level: 2, name: 'Notes Experimental' })
    expect(label.parentElement).toBe(heading)

    // Still present with a note open (mobile single-pane view).
    fireEvent.click(screen.getByRole('button', { name: /Any/ }))
    expect(screen.getByTestId('notes-experimental-label')).toHaveTextContent(/^Experimental$/)
  })

  // #295: the mobile bottom nav sits outside the page's `main`, which is its own stacking context, so a
  // confirmation rendered inside the page paints under the nav and the nav stays tappable while it is open.
  it('portals the note delete confirmation to <body> at its call site; cancel keeps the note and confirm deletes once', async () => {
    loaded([note('note-1', { title: 'Doomed' })])
    const { container } = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Doomed/ }))

    chooseNoteAction('Delete note…')
    const dialog = screen.getByRole('dialog', { name: 'Delete note?' })
    expect(within(dialog).getByRole('button', { name: 'Delete note' })).toBeInTheDocument()
    // The message names the note, so a translating browser would send its title away.
    expect(within(dialog).getByText(/Doomed/)).toHaveAttribute('translate', 'no')

    expect(container.contains(dialog), 'confirmation is rendered inside the page container').toBe(false)
    let outer: HTMLElement | null = null
    for (let node: HTMLElement | null = dialog; node && node !== document.body; node = node.parentElement) {
      if (node.classList.contains('fixed')) outer = node
    }
    expect(outer, 'fixed overlay wrapper').not.toBeNull()
    expect(outer!.parentElement, 'overlay wrapper is a direct child of <body>').toBe(document.body)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Delete note?' })).not.toBeInTheDocument()
    expect(storeMock.noteState.deleteNote).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveValue('Doomed')
    // The menu item that opened the dialog has gone: focus returns to the "..." button.
    expect(screen.getByRole('button', { name: 'Note actions' })).toHaveFocus()

    chooseNoteAction('Delete note…')
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete note?' })).getByRole('button', { name: 'Delete note' }))
    expect(screen.queryByRole('dialog', { name: 'Delete note?' })).not.toBeInTheDocument()
    await vi.waitFor(() => expect(storeMock.noteState.deleteNote).toHaveBeenCalledTimes(1))
    expect(storeMock.noteState.deleteNote).toHaveBeenCalledWith('note-1')
  })
})

describe('NotesPage notebook order: the default first, then by name', () => {
  const book = (id: string, name: string, over: Partial<Notebook> = {}): Notebook =>
    ({ id, name, color: '#111111', visible: true, accessLevel: 1, ...over })
  // As the server lists them. The default, "Work", is neither first here nor first by name.
  const SERVER_ORDER = [
    book('t10', 'Test10'),
    book('t2', 'test2'),
    book('hidden', 'Hidden', { visible: false }),
    book('read', 'Recipes', { accessLevel: 0 }),
    book('work', 'Work'),
  ]
  const optionNames = (name: string) =>
    within(screen.getByRole('combobox', { name })).getAllByRole('option').map((option) => option.textContent)

  beforeEach(() => {
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    coldRestore()
    storeMock.noteState.closingNoteIds = []
    storeMock.notebookState.activeListId = 'work'
    storeMock.authState.canWrite.mockReturnValue(true)
    useSidebarStore.setState({ isExpanded: true })
  })

  it('lists the phone picker in that order', () => {
    loaded([note('n', { title: 'Packing list', notebookId: 'work' })], SERVER_ORDER)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /^Show notes from: / }))
    const names = within(screen.getByRole('listbox', { name: 'Notebooks' })).getAllByRole('option')
      .map((option) => option.textContent?.replace('Default notebook', ''))
    expect(names).toEqual(['Work', 'Recipes', 'test2', 'Test10'])
  })

  it('lists the move picker in that order', () => {
    loaded([note('n', { title: 'Packing list', notebookId: 't10' })], SERVER_ORDER)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
    expect(optionNames('Notebook')).toEqual(['Work', 'test2', 'Test10'])
  })

  it('keeps the open note\'s read-only notebook at its place by name in the move picker', () => {
    loaded([note('n', { title: 'Soup', notebookId: 'read' })], SERVER_ORDER)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Soup/ }))
    expect(optionNames('Notebook')).toEqual(['Work', 'Recipes', 'test2', 'Test10'])
  })

  it('lists the notebooks for a copy in that order', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('Worker', OkWorker)
    storeMock.noteState.updateNote.mockReset().mockImplementation(async (_id: string, _patch: unknown, capture?: { onRefused?: (reason?: 'notebook-deleted') => void }) => {
      capture?.onRefused?.('notebook-deleted')
      return false
    })
    loaded([note('n', { title: 'Packing list', content: 'tent', notebookId: 't10' })], SERVER_ORDER)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Packing list/ }))
    fireEvent.change(await noteBody(), { target: { value: 'tent and stove' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    // The first option is the prompt to choose one.
    expect(optionNames('Notebook for the copy').slice(1)).toEqual(['Work', 'test2'])
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    storeMock.notebookState.activeListId = 'all'
  })
})

// The first Preview after a page load should not wait for the preview code and its worker.
describe('NotesPage preview warm-up', () => {
  /** Every worker the page made, with what was posted to it. */
  const workers: Array<{ posted: unknown[]; terminated: boolean }> = []
  class WarmWorker extends OkWorker {
    posted: unknown[] = []
    constructor() {
      super()
      workers.push(this)
    }

    postMessage(request: Parameters<OkWorker['postMessage']>[0]) {
      this.posted.push(request)
      super.postMessage(request)
    }
  }
  const idleCallbacks: Array<() => void> = []
  const cancelled: number[] = []

  const second = note('note-2', { title: 'Second note', content: 'two' })
  const first = note('note-1', { title: 'First note', content: 'one' })

  /** Gives the page a requestIdleCallback it can use; the test runs the callbacks itself. */
  function withIdleCallback() {
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => idleCallbacks.push(callback))
    vi.stubGlobal('cancelIdleCallback', (id: number) => cancelled.push(id))
  }

  async function runIdle() {
    await act(async () => {
      for (const callback of idleCallbacks.splice(0)) callback()
      await import('../NoteMarkdownPreview')
    })
  }

  beforeEach(() => {
    workers.length = 0
    idleCallbacks.length = 0
    cancelled.length = 0
    vi.stubGlobal('Worker', WarmWorker)
    resetNotePreviewWarmupForTests()
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    coldRestore()
    storeMock.noteState.closingNoteIds = []
    storeMock.notebookState.activeListId = 'all'
    storeMock.notebookState.narrowedListIds = []
    storeMock.authState.canWrite.mockReturnValue(true)
    loaded([first, second])
  })

  afterEach(() => {
    // Unmount first: the page's cleanup still calls cancelIdleCallback.
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('starts nothing while only the list is shown', async () => {
    withIdleCallback()
    vi.useFakeTimers()
    renderWithIntl(<NotesPage />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(screen.getByRole('button', { name: /First note/ })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Note body' })).not.toBeInTheDocument()
    expect(idleCallbacks).toHaveLength(0)
    expect(workers).toHaveLength(0)
  })

  it('makes one throwaway worker when the browser is idle after a note opens, and sends it nothing', async () => {
    withIdleCallback()
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /First note/ }))
    await noteBody()
    // Waiting for idle: nothing yet, so a Preview pressed now is never delayed by it.
    expect(idleCallbacks).toHaveLength(1)
    expect(workers).toHaveLength(0)

    await runIdle()
    expect(workers).toHaveLength(1)
    // It said ready at once (the stand-in does when listened to), so it was ended; no text went to it.
    expect(workers[0].posted).toEqual([])
    expect(workers[0]).toMatchObject({ terminated: true })
  })

  it('starts no second warm-up for another note, or for a note opened after the first was closed', async () => {
    withIdleCallback()
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /First note/ }))
    await noteBody()
    await runIdle()
    expect(workers).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /Second note/ }))
    await noteBody()
    await runIdle()
    expect(idleCallbacks).toHaveLength(0)
    expect(workers).toHaveLength(1)
  })

  it('without requestIdleCallback waits a short while, and a note closed before then starts nothing', async () => {
    vi.useFakeTimers()
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /First note/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await import('../MarkdownEditor')
    })
    expect(workers).toHaveLength(0)
    view.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(workers).toHaveLength(0)

    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /First note/ }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
      await import('../NoteMarkdownPreview')
    })
    expect(workers).toHaveLength(1)
  })

  it('cancels the wait for idle when the editor closes first', async () => {
    withIdleCallback()
    const view = renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /First note/ }))
    await noteBody()
    expect(idleCallbacks).toHaveLength(1)
    view.unmount()
    expect(cancelled).toHaveLength(1)
  })

  it('still previews at once when Preview is pressed before the idle callback runs', async () => {
    withIdleCallback()
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /First note/ }))
    await noteBody()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('one')
    // The preview made its own worker, which asked the body; the warm-up, run later, sends none.
    const asked = workers.filter((worker) => worker.posted.length > 0)
    expect(asked).toHaveLength(1)
    await runIdle()
    expect(workers.filter((worker) => worker.posted.length === 0)).toHaveLength(1)
  })
})

describe('NotesPage: a read-only note says why', () => {
  const REASON_ID = 'note-read-only-reason'
  const SHARED_READ_ONLY: Notebook = { id: 'shared', name: 'Shared', color: '#111', visible: true, accessLevel: 0 }
  const reasonLine = () => screen.queryByTestId(REASON_ID)
  const open = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  const title = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Note title' })
  const originalCanWriteNote = storeMock.noteState.canWriteNote

  const de = () => (
    <NextIntlClientProvider locale="de" messages={deMessages}>
      <NotesPage />
    </NextIntlClientProvider>
  )
  const it_ = () => (
    <NextIntlClientProvider locale="it" messages={itMessages}>
      <NotesPage />
    </NextIntlClientProvider>
  )

  /** The account is on Free with this usage; the store would read the open note as not editable. */
  function onFree(usage: Partial<FreeUsage> = {}, loadedUsage = true) {
    storeMock.authState.hostedPlan = 'free'
    useFreeSelection.setState({
      epoch: getAccountEpoch(),
      usage: loadedUsage
        ? { revision: 1, storagePercent: 10, editableCollections: [], ownedCollections: [], incomingCollections: [], ...usage }
        : null,
      notes: null,
    })
  }

  const elevenNotes = (notebookId: string) => Array.from({ length: 11 }, (_, index) => (
    note(`n${index + 1}`, { title: `Idea ${index + 1}`, notebookId })
  ))

  beforeEach(() => {
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    localStorage.clear()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    storeMock.noteState.isLoading = true
    coldRestore()
    storeMock.noteState.notes = []
    storeMock.noteState.closingNoteIds = []
    storeMock.noteState.editingPaused = false
    storeMock.notebookState.lists = []
    storeMock.notebookState.activeListId = 'all'
    storeMock.authState.canWrite.mockReturnValue(true)
    storeMock.authState.hostedPlan = null
    storeMock.noteState.canWriteNote = originalCanWriteNote
    storeMock.noteState.moveNote.mockReset().mockResolvedValue(null)
    useFreeSelection.setState({ epoch: -1, usage: null, notes: null })
    usePreferencesSyncStore.setState({ isInitialized: false })
    storeMock.noteState.heldTextReopen = 'idle'
    useSidebarStore.setState({ isExpanded: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    usePreferencesSyncStore.setState({ isInitialized: false })
    storeMock.noteState.heldTextReopen = 'idle'
    storeMock.authState.hostedPlan = null
    storeMock.noteState.canWriteNote = originalCanWriteNote
    storeMock.noteState.editingPaused = false
    useFreeSelection.setState({ epoch: -1, usage: null, notes: null })
  })

  it('says "Shared with you · Read-only" above the text of a note in a notebook shared read-only', async () => {
    loaded([note('note-1', { title: 'Shared note', content: 'Read only', notebookId: 'shared' })], [SHARED_READ_ONLY])
    renderWithIntl(<NotesPage />)
    open(/Shared note/)
    // Its own precondition: the title and text are read-only.
    expect(title()).toHaveAttribute('readonly')
    expect(await noteBody()).toHaveAttribute('readonly')
    expect(reasonLine()).toHaveTextContent('Shared with you · Read-only')
    // One line, directly above the text and before the notice region (the contact links, when there are any, come first).
    expect(screen.getAllByTestId('note-read-only-reason')).toHaveLength(1)
    expect(reasonLine()!.compareDocumentPosition(screen.getByTestId('note-notice')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect((await noteBody()).compareDocumentPosition(reasonLine()!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(within(reasonLine()!).queryByRole('link')).toBeNull()
    expect(within(reasonLine()!).queryByRole('button')).toBeNull()
  })

  it('says it in German and in Italian', async () => {
    loaded([note('note-1', { title: 'Geteilt', notebookId: 'shared' })], [SHARED_READ_ONLY])
    const view = render(de())
    open(/Geteilt/)
    expect(reasonLine()).toHaveTextContent('Mit dir geteilt · Nur lesen')
    view.unmount()
    cleanup()
    loaded([note('note-1', { title: 'Condivisa', notebookId: 'shared' })], [SHARED_READ_ONLY])
    render(it_())
    open(/Condivisa/)
    expect(reasonLine()).toHaveTextContent('Condiviso con te · Sola lettura')
  })

  it('shows no line for a note that can be edited, with the keyboard hint kept', async () => {
    loaded([
      note('a', { title: 'Admin note', notebookId: 'notes-1' }),
      note('b', { title: 'Member note', notebookId: 'notes-2' }),
    ], [NOTEBOOK, WORK])
    renderWithIntl(<NotesPage />)
    open(/Admin note/)
    expect(title()).not.toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
    const body = await noteBody()
    expect(body).toHaveAccessibleDescription(/^Tab indents\./)
    open(/Member note/)
    expect(reasonLine()).toBeNull()
  })

  it('points the title and the text at the line, and drops that when the note is writable', async () => {
    loaded([note('note-1', { title: 'Shared note', notebookId: 'shared' })], [SHARED_READ_ONLY])
    renderWithIntl(<NotesPage />)
    open(/Shared note/)
    const body = await noteBody()
    expect(reasonLine()).not.toBeNull()
    expect(title()).toHaveAttribute('aria-describedby', reasonLine()!.id)
    expect(body).toHaveAttribute('aria-describedby', reasonLine()!.id)
    expect(title()).toHaveAccessibleDescription('Shared with you · Read-only')
    expect(body).toHaveAccessibleDescription('Shared with you · Read-only')
  })

  it('keeps the icon out of the reading order', () => {
    loaded([note('note-1', { title: 'Shared note', notebookId: 'shared' })], [SHARED_READ_ONLY])
    renderWithIntl(<NotesPage />)
    open(/Shared note/)
    expect(reasonLine()!.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(reasonLine()).not.toHaveAttribute('translate')
  })

  it('names a read-only account, and lets a read-only share win over it', async () => {
    storeMock.authState.canWrite.mockReturnValue(false)
    storeMock.noteState.canWriteNote = () => false
    loaded([
      note('own', { title: 'Own note', notebookId: 'notes-1' }),
      note('shared', { title: 'Shared note', notebookId: 'shared' }),
    ], [NOTEBOOK, SHARED_READ_ONLY])
    renderWithIntl(<NotesPage />)
    open(/Own note/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toHaveTextContent('Your account is currently read-only.')
    open(/Shared note/)
    expect(reasonLine()).toHaveTextContent('Shared with you · Read-only')
  })

  it('names a paused notebook on Free, with a link to the Settings page that has the choices', () => {
    onFree({ ownedCollections: ['notes-1'], editableCollections: [] })
    storeMock.noteState.canWriteNote = () => false
    loaded([note('a', { title: 'Paused note', notebookId: 'notes-1' })], [NOTEBOOK])
    renderWithIntl(<NotesPage />)
    open(/Paused note/)
    expect(reasonLine()).toHaveTextContent('Free · Read-only. This notebook is paused on Free. Choose the ones you use in Settings.')
    expect(within(reasonLine()!).getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/subscription')
  })

  it('names a note outside the 10 Free edits, in a notebook that is not paused', () => {
    onFree({ ownedCollections: ['notes-1'], editableCollections: ['notes-1'] })
    usePreferencesSyncStore.setState({ isInitialized: true })
    storeMock.noteState.canWriteNote = () => false
    loaded(elevenNotes('notes-1'), [NOTEBOOK])
    renderWithIntl(<NotesPage />)
    open(/Idea 11/)
    expect(reasonLine()).toHaveTextContent('Free · Read-only. Free edits up to 10 of your notes. Choose them in Settings.')
    expect(within(reasonLine()!).getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/subscription')
  })

  it('names no Free note before the choice of notes is known, and names it once it is', () => {
    onFree({ ownedCollections: ['notes-1'], editableCollections: ['notes-1'] })
    storeMock.noteState.canWriteNote = () => false
    loaded(elevenNotes('notes-1'), [NOTEBOOK])
    const view = renderWithIntl(<NotesPage />)
    open(/Idea 11/)
    // Its own precondition: nothing is editable yet, as the store reads it.
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()

    // The saved choice arrives with the preferences.
    act(() => { useFreeSelection.setState({ notes: ['n1', 'n2'] }) })
    view.rerender(<NotesPage />)
    expect(reasonLine()).toHaveTextContent('Free · Read-only. Free edits up to 10')
  })

  it('says the Free lines in German and in Italian', () => {
    onFree({ ownedCollections: ['notes-1'], editableCollections: [] })
    storeMock.noteState.canWriteNote = () => false
    loaded([note('a', { title: 'Pausiert', notebookId: 'notes-1' })], [NOTEBOOK])
    const view = render(de())
    open(/Pausiert/)
    expect(reasonLine()).toHaveTextContent('Free · Nur lesen. Dieses Notizbuch ist mit Free pausiert. Wähle in den Einstellungen, welche du nutzt.')
    expect(within(reasonLine()!).getByRole('link', { name: 'Einstellungen' })).toBeInTheDocument()
    view.unmount()
    cleanup()
    loaded([note('a', { title: 'In pausa', notebookId: 'notes-1' })], [NOTEBOOK])
    render(it_())
    open(/In pausa/)
    expect(reasonLine()).toHaveTextContent('Free · Sola lettura. Questo blocco appunti è in pausa con Free. Scegli nelle Impostazioni quelli che usi.')
    expect(within(reasonLine()!).getByRole('link', { name: 'Impostazioni' })).toBeInTheDocument()
  })

  it('shows no Free line for a note in a notebook shared with this account that is still editable', () => {
    onFree({ incomingCollections: ['notes-2'], editableCollections: ['notes-2'] })
    loaded(elevenNotes('notes-2'), [WORK])
    renderWithIntl(<NotesPage />)
    open(/Idea 11/)
    expect(title()).not.toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no guessed reason while the Free usage is not loaded', () => {
    onFree({}, false)
    storeMock.noteState.canWriteNote = () => false
    loaded(elevenNotes('notes-1'), [NOTEBOOK])
    renderWithIntl(<NotesPage />)
    open(/Idea 11/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no guessed reason from the usage of an earlier account', () => {
    onFree({ ownedCollections: ['notes-1'], editableCollections: [] })
    useFreeSelection.setState({ epoch: getAccountEpoch() - 1 })
    storeMock.noteState.canWriteNote = () => false
    loaded([note('a', { title: 'Old usage', notebookId: 'notes-1' })], [NOTEBOOK])
    renderWithIntl(<NotesPage />)
    open(/Old usage/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no line while the note\'s notebook is not listed', () => {
    loaded([note('a', { title: 'Lost', notebookId: 'elsewhere' })], [NOTEBOOK])
    renderWithIntl(<NotesPage />)
    open(/Lost/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no line for a notebook whose access is not known', () => {
    storeMock.authState.canWrite.mockReturnValue(false)
    loaded([note('a', { title: 'Unknown', notebookId: 'notes-1' })], [{ ...NOTEBOOK, accessLevel: undefined }])
    renderWithIntl(<NotesPage />)
    open(/Unknown/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no line while a session end keeps this account\'s changes', async () => {
    loaded([note('a', { title: 'Kept', notebookId: 'shared' })], [SHARED_READ_ONLY])
    storeMock.noteState.editingPaused = true
    renderWithIntl(<NotesPage />)
    open(/Kept/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no line while the note moves, and the line once the move ends', async () => {
    loaded([note('n1', { title: 'Mover', notebookId: 'notes-1' })], [NOTEBOOK, WORK])
    let finishMove: (movedId: string | null) => void = () => {}
    storeMock.noteState.moveNote.mockImplementation(() => new Promise<string | null>((resolve) => { finishMove = resolve }))
    const view = renderWithIntl(<NotesPage />)
    open(/Mover/)
    await noteBody()
    moveTo('notes-2')
    await vi.waitFor(() => expect(storeMock.noteState.moveNote).toHaveBeenCalledWith('n1', 'notes-2'))
    // The account loses write access during the move.
    storeMock.authState.canWrite.mockReturnValue(false)
    storeMock.noteState.canWriteNote = () => false
    view.rerender(<NotesPage />)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
    await act(async () => { finishMove(null) })
    await vi.waitFor(() => expect(reasonLine()).toHaveTextContent('Your account is currently read-only.'))
  })

  it('shows no line while the notes are still loading and the notebook is not listed yet', () => {
    // A cold restore: the cached note paints, its notebook is not listed, the account may not write yet.
    storeMock.noteState.isLoading = false
    storeMock.noteState.notes = [note('a', { title: 'Cached', notebookId: 'notes-1' })]
    storeMock.notebookState.lists = []
    storeMock.authState.canWrite.mockReturnValue(false)
    expect(storeMock.etebaseState.domainLoadState.notes).toBe('unknown')
    renderWithIntl(<NotesPage />)
    open(/Cached/)
    expect(title()).toHaveAttribute('readonly')
    expect(reasonLine()).toBeNull()
  })

  it('shows no line while held text is reopened', () => {
    loaded([note('n1', { title: 'Reopening', notebookId: 'shared' })], [SHARED_READ_ONLY])
    storeMock.noteState.heldTextReopen = 'running'
    renderWithIntl(<NotesPage />)
    open(/Reopening/)
    expect(screen.queryByRole('textbox', { name: 'Note title' })).toBeNull()
    expect(reasonLine()).toBeNull()
  })

  it('shows no line in the closing view', () => {
    loaded([note('n1', { title: 'Closing', notebookId: 'shared' })], [SHARED_READ_ONLY])
    storeMock.noteState.closingNoteIds = ['n1']
    renderWithIntl(<NotesPage />)
    open(/Closing/)
    expect(reasonLine()).toBeNull()
  })

  it('follows the owner changing the share while the note is open, without a reload', async () => {
    loaded([note('n1', { title: 'Shared note', notebookId: 'shared' })], [SHARED_READ_ONLY])
    const view = renderWithIntl(<NotesPage />)
    open(/Shared note/)
    const body = await noteBody()
    expect(reasonLine()).not.toBeNull()
    expect(title()).toHaveAttribute('readonly')

    storeMock.notebookState.lists = [{ ...SHARED_READ_ONLY, accessLevel: 2 }]
    view.rerender(<NotesPage />)
    expect(reasonLine()).toBeNull()
    expect(title()).not.toHaveAttribute('readonly')
    expect(body).not.toHaveAttribute('readonly')
    expect(title()).not.toHaveAttribute('aria-describedby')

    storeMock.notebookState.lists = [SHARED_READ_ONLY]
    view.rerender(<NotesPage />)
    expect(reasonLine()).toHaveTextContent('Shared with you · Read-only')
    expect(title()).toHaveAttribute('readonly')
  })
})

describe('the Settings page the Free lines link to', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each([
    ['web', {}, '/settings/subscription'],
    ['Android bundle', { NEXT_PUBLIC_ANDROID_BUNDLE: 'true' }, '/settings/account/'],
    ['iOS bundle', { NEXT_PUBLIC_IOS_STORE: 'true' }, '/settings/account'],
    ['desktop bundle', { NEXT_PUBLIC_DESKTOP_BUNDLE: 'true' }, '/settings/account'],
  ])('links to the right Settings page in the %s', async (_name, env, href) => {
    vi.resetModules()
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    const { freePlanSettingsHref } = await import('../note-read-only-reason')
    expect(freePlanSettingsHref()).toBe(href)
  })
})

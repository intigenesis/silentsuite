import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { OkWorker } from './probe-test-workers'
import enMessages from '@/messages/en.json'
import deMessages from '@/messages/de.json'
import itMessages from '@/messages/it.json'

// The phone picker above the note list: the real page and notebook store. Only the data stores
// are stand-ins.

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

const note = (id: string, notebookId: string): StoredNote => {
  const date = new Date('2026-01-01T00:00:00Z')
  return { id, uid: id, title: id, content: '', notebookId, created_at: date, updated_at: date, revision: null }
}

const PERSONAL: Notebook = { id: 'personal', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }
const CAFE: Notebook = { id: 'cafe', name: 'Café', color: '#8b5cf6', visible: true, accessLevel: 2 }
const HIDDEN: Notebook = { id: 'hidden', name: 'Archive', color: '#06b6d4', visible: false, accessLevel: 1 }
const ALL = [WORK, HIDDEN, PERSONAL, CAFE]

function renderApp(notebooks: Notebook[] = ALL) {
  useNotebookStore.setState({ lists: notebooks, activeListId: 'personal', narrowedListIds: [] })
  return renderWithIntl(<NotesPage />)
}

const opener = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Show notes from: / })
const dialog = () => screen.getByRole('dialog', { name: 'Show notes from' })
const noDialog = () => expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
const list = () => within(dialog()).getByRole('listbox', { name: 'Notebooks' })
const options = () => within(list()).getAllByRole('option')
const option = (name: RegExp) => within(list()).getByRole('option', { name })
const field = () => within(dialog()).getByRole<HTMLInputElement>('searchbox', { name: 'Find a notebook' })
const done = () => within(dialog()).getByRole('button', { name: 'Done' })
const showAll = () => within(dialog()).queryByRole('button', { name: 'Show all notebooks' })
const heading = () => screen.getByRole('heading', { name: /Notes/ })
const optionNames = () => options().map((item) => item.querySelector('.break-words')?.textContent)
const checked = () => options().map((item) => item.getAttribute('aria-selected'))
const narrowed = () => useNotebookStore.getState().narrowedListIds
const listedTitles = () => Array.from(document.querySelectorAll('[data-note-id]'), (el) => el.getAttribute('data-note-id')).sort()
const announcement = () => screen.getByTestId('notebook-filter-status')
const key = (element: Element, name: string, init: Record<string, unknown> = {}) => fireEvent.keyDown(element, { key: name, ...init })
const focused = () => document.activeElement as HTMLElement
const open = () => fireEvent.click(opener())

beforeEach(() => {
  vi.stubGlobal('Worker', OkWorker)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
  useSidebarStore.setState({ isExpanded: true })
  storeMock.initializing = false
  storeMock.syncState.isOnline = true
  storeMock.authState.canWrite.mockReturnValue(true)
  storeMock.noteState.notes = [note('p1', 'personal'), note('w1', 'work'), note('c1', 'cafe')]
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the phone picker button', () => {
  it('names what the list shows, opens a dialog, and is a phone-only 44px target', () => {
    renderApp()
    expect(opener()).toHaveAccessibleName('Show notes from: All notebooks')
    expect(opener()).toHaveTextContent('All notebooks')
    expect(opener()).toHaveAttribute('aria-haspopup', 'dialog')
    expect(opener()).toHaveAttribute('aria-expanded', 'false')
    expect(opener()).toHaveAttribute('translate', 'no')
    expect(opener().className).toContain('touch-target')
    expect(opener().className).toContain('md:hidden')
    open()
    expect(opener()).toHaveAttribute('aria-expanded', 'true')
    expect(opener()).toHaveAttribute('aria-controls', dialog().id)
  })

  it('names the selection, the first in the sidebar\'s order and how many more, cut to the width', () => {
    const long = 'Quarterly planning for the regional offices and the north team'
    renderApp([{ ...WORK, name: long }, PERSONAL, CAFE])
    act(() => { useNotebookStore.getState().narrowTo('work') })
    expect(opener()).toHaveAccessibleName(`Show notes from: ${long}`)
    expect(within(opener()).getByText(long)).toHaveClass('truncate')
    act(() => { useNotebookStore.getState().addToNarrowing('cafe') })
    expect(opener()).toHaveAccessibleName('Show notes from: Café and 1 more')
  })
})

describe('the sheet', () => {
  it('has the classes that keep its heading and Done at the top while the rest scrolls', () => {
    renderApp()
    act(() => { useNotebookStore.getState().narrowTo('work') })
    open()
    const top = within(dialog()).getByRole('heading', { name: 'Show notes from' }).parentElement!
    expect(top).toHaveClass('sticky', 'top-0')
    expect(top).toContainElement(within(dialog()).getByRole('button', { name: 'Done' }))
  })

  it('puts Show all in the heading row beside Done, so the list below it has no button to hide', () => {
    renderApp()
    open()
    const top = within(dialog()).getByRole('heading', { name: 'Show notes from' }).parentElement!
    expect(top).toContainElement(showAll()!)
    expect(top).toContainElement(done())
    // Short on the screen, the whole name for a screen reader (the visible words are part of it).
    expect(showAll()).toHaveTextContent(/^Show all$/)
    expect(showAll()).toHaveAccessibleName('Show all notebooks')
    expect(within(dialog()).getAllByRole('button', { name: 'Show all notebooks' })).toHaveLength(1)
    expect(showAll()).not.toHaveClass('w-full')
    // The row below the heading starts with the find field.
    expect(top.nextElementSibling).toContainElement(field())
  })

  it('lets the heading row grow and wrap, with both buttons kept on the row', () => {
    renderApp()
    open()
    const title = within(dialog()).getByRole('heading', { name: 'Show notes from' })
    const top = title.parentElement!
    // A minimum, not a fixed height: large text or a long translation makes the row taller.
    expect(top).toHaveClass('min-h-[3.25rem]')
    expect(top).not.toHaveClass('h-[3.25rem]')
    expect(title).toHaveClass('break-words')
    expect(title).not.toHaveClass('truncate')
    expect(showAll()).toHaveClass('shrink-0')
    expect(done()).toHaveClass('shrink-0')
    // Both buttons travel together: when they do not fit beside the heading they move below it, never off the screen.
    expect(top).toHaveClass('flex-wrap')
    expect(showAll()!.parentElement).toBe(done().parentElement)
    expect(showAll()!.parentElement).toHaveClass('ml-auto', 'flex-wrap')
    expect(title).toHaveClass('min-w-[8rem]')
  })

  describe('scroll padding that follows the heading row', () => {
    let rowHeight = 52.4
    let observed: (() => void) | undefined
    let disconnected = 0
    let watched: Element[] = []

    beforeEach(() => {
      rowHeight = 52.4
      observed = undefined
      disconnected = 0
      watched = []
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return { height: this.firstElementChild?.tagName === 'H3' ? rowHeight : 0 } as DOMRect
      })
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback: () => void) { observed = callback }
        observe(target: Element) { watched.push(target) }
        unobserve() {}
        disconnect() { disconnected += 1 }
      })
    })
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

    const padding = () => dialog().style.getPropertyValue('--sheet-heading')

    it('is the row\'s real height rounded up, read on open and again whenever the row resizes', () => {
      renderApp()
      open()
      // Rounded up, so a row never starts under a fraction of a pixel of the heading.
      expect(padding()).toBe('53px')
      // It watches the heading row itself. The page watches its own notebook-row host too (it keeps that row's height while a note closes): not this sheet's.
      expect(watched.filter((element) => !element.classList.contains('empty:hidden'))).toEqual([within(dialog()).getByRole('heading', { name: 'Show notes from' }).parentElement])
      // The heading wrapped to two lines under large text.
      rowHeight = 96
      act(() => { observed!() })
      expect(padding()).toBe('96px')
      // The class reads the variable, and says 3.25rem where nothing has measured yet.
      expect(dialog()).toHaveClass('scroll-pt-[var(--sheet-heading,3.25rem)]')
    })

    it('stops pinning a row that would fill most of the sheet, and pins it again when it shrinks', () => {
      renderApp()
      open()
      const top = () => within(dialog()).getByRole('heading', { name: 'Show notes from' }).parentElement!
      expect(top()).toHaveClass('sticky')
      // Huge text on a small screen: a heading row over 60% of the sheet's height would leave no room for the list.
      rowHeight = Math.ceil(window.innerHeight * 0.8 * 0.6) + 40
      act(() => { observed!() })
      expect(top()).not.toHaveClass('sticky')
      expect(padding()).toBe('0px')
      rowHeight = 60
      act(() => { observed!() })
      expect(top()).toHaveClass('sticky')
      expect(padding()).toBe('60px')
    })

    it('measures a row against the height the keyboard leaves, not the window', () => {
      // A 180 px visible area above the keyboard in a 768 px window: 144 px is 80% of it, but under 60% of the window's sheet.
      const viewport = Object.assign(new EventTarget(), { height: 180, offsetTop: 0, scale: 1 })
      vi.stubGlobal('visualViewport', viewport)
      rowHeight = 144
      renderApp()
      open()
      const top = within(dialog()).getByRole('heading', { name: 'Show notes from' }).parentElement!
      expect(dialog().style.maxHeight).toBe('180px')
      expect(top).not.toHaveClass('sticky')
      expect(padding()).toBe('0px')
      // The keyboard goes away: the same row is small beside the whole sheet, so it is pinned again.
      act(() => {
        Object.assign(viewport, { height: window.innerHeight })
        viewport.dispatchEvent(new Event('resize'))
      })
      expect(top).toHaveClass('sticky')
      expect(padding()).toBe('144px')
    })

    it('stops watching when the sheet closes', () => {
      renderApp()
      open()
      key(focused(), 'Escape')
      expect(disconnected).toBeGreaterThan(0)
    })
  })

  it('gives the Show all button its translated name, which the Italian messages start with the button\'s word', () => {
    useNotebookStore.setState({ lists: ALL, activeListId: 'personal', narrowedListIds: [] })
    render(<NextIntlClientProvider locale="it" messages={itMessages}><NotesPage /></NextIntlClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: /^Mostra le note da: / }))
    const dialogIt = screen.getByRole('dialog')
    const button = within(dialogIt).getByRole('button', { name: itMessages.Notes.showAllNotebooksName })
    expect(button).toHaveTextContent(itMessages.Notes.showAllNotebooksShort)
    expect(itMessages.Notes.showAllNotebooksName.startsWith(itMessages.Notes.showAllNotebooksShort)).toBe(true)
  })

  it('names Show all so that each language\'s name starts with the words on the button', () => {
    for (const [locale, messages] of Object.entries({ en: enMessages, de: deMessages, it: itMessages })) {
      const { showAllNotebooksShort: visible, showAllNotebooksName: name } = messages.Notes
      expect(name.toLowerCase().startsWith(visible.toLowerCase()), `${locale}: "${name}" starts with "${visible}"`).toBe(true)
    }
  })

  it('is a modal dialog listing the shown notebooks in the sidebar\'s order as checkable options', () => {
    renderApp()
    act(() => { useNotebookStore.getState().narrowTo('work') })
    open()
    expect(dialog()).toHaveAttribute('aria-modal', 'true')
    expect(within(dialog()).getByRole('heading', { name: 'Show notes from' })).toBeInTheDocument()
    expect(list()).toHaveAttribute('aria-multiselectable', 'true')
    // Default first, then by name; the hidden one is left out.
    expect(optionNames()).toEqual(['Personal', 'Café', 'Work'])
    expect(checked()).toEqual(['false', 'false', 'true'])
    for (const item of options()) expect(item).toHaveAttribute('translate', 'no')
    expect(option(/Personal/)).toHaveTextContent('Default notebook')
    expect(option(/Work/).querySelector('.break-words')).not.toHaveClass('truncate')
  })

  it('opens on the first selected notebook, else the first, never on the field', () => {
    renderApp()
    open()
    expect(focused()).toBe(option(/Personal/))
    fireEvent.click(done())
    act(() => {
      useNotebookStore.getState().narrowTo('work')
      useNotebookStore.getState().addToNarrowing('cafe')
    })
    open()
    expect(focused()).toBe(option(/Café/))
  })

  it('adds or removes on a tap, Space or Enter, updating the list behind and staying open', () => {
    renderApp()
    open()
    fireEvent.click(option(/Work/))
    expect(narrowed()).toEqual(['work'])
    expect(listedTitles()).toEqual(['w1'])
    key(option(/Café/), 'Enter')
    key(option(/Personal/), ' ')
    expect(narrowed()).toEqual(['work', 'cafe', 'personal'])
    expect(checked()).toEqual(['true', 'true', 'true'])
    fireEvent.click(option(/Work/))
    expect(narrowed()).toEqual(['cafe', 'personal'])
    expect(listedTitles()).toEqual(['c1', 'p1'])
    expect(dialog()).toBeInTheDocument()
  })

  it('moves with Up, Down, Home and End', () => {
    renderApp()
    open()
    key(option(/Personal/), 'ArrowDown')
    expect(focused()).toBe(option(/Café/))
    key(option(/Café/), 'End')
    expect(focused()).toBe(option(/Work/))
    key(option(/Work/), 'ArrowUp')
    expect(focused()).toBe(option(/Café/))
    key(option(/Café/), 'Home')
    expect(focused()).toBe(option(/Personal/))
    expect(options().filter((item) => item.tabIndex === 0)).toEqual([focused()])
  })

  it('filters past accents and case, takes Down to the matches and Enter on the first', () => {
    renderApp()
    open()
    expect(field()).toHaveAttribute('spellcheck', 'false')
    expect(field()).toHaveAttribute('autocorrect', 'off')
    expect(field()).toHaveAttribute('autocapitalize', 'off')
    expect(field().className).toContain('max-md:text-base')
    fireEvent.change(field(), { target: { value: 'CAFE' } })
    expect(optionNames()).toEqual(['Café'])
    key(field(), 'ArrowDown')
    expect(focused()).toBe(option(/Café/))
    key(field(), 'Enter')
    expect(narrowed()).toEqual(['cafe'])
    fireEvent.change(field(), { target: { value: 'zzz' } })
    expect(within(dialog()).getByText('No matching notebooks')).toBeInTheDocument()
    expect(within(dialog()).queryByRole('listbox')).not.toBeInTheDocument()
  })

  it.each([
    ['Done', () => fireEvent.click(done())],
    ['Escape on an option', () => key(focused(), 'Escape')],
    ['Escape in the field', () => { field().focus(); key(field(), 'Escape') }],
    ['the backdrop', () => fireEvent.click(document.querySelector('[data-picker-backdrop]')!)],
  ])('closes with %s, keeping the choices, and returns focus to the button', (_way, close) => {
    renderApp()
    open()
    fireEvent.click(option(/Work/))
    close()
    noDialog()
    expect(narrowed()).toEqual(['work'])
    expect(opener()).toHaveFocus()
    expect(opener()).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps Tab inside', () => {
    renderApp()
    open()
    // The first stop is Show all, then Done, then the find field.
    showAll()!.focus()
    key(showAll()!, 'Tab', { shiftKey: true })
    expect(focused()).toBe(option(/Personal/))
    key(focused(), 'Tab')
    expect(showAll()).toHaveFocus()
  })

  // A screen reader reads the state as focus arrives, so the close has to be on the page by then.
  it.each([
    ['Escape', () => key(focused(), 'Escape')],
    ['Done', () => fireEvent.click(done())],
    ['Show all notebooks', () => fireEvent.click(showAll()!)],
  ])('says collapsed when focus returns after %s', (_, close) => {
    renderApp()
    act(() => { useNotebookStore.getState().narrowTo('work') })
    open()
    const seen: (string | null)[] = []
    opener().addEventListener('focus', () => seen.push(opener().getAttribute('aria-expanded')))

    close()

    expect(seen).toEqual(['false'])
  })

  it('turns Show all notebooks on while anything is selected, which clears and closes', () => {
    renderApp()
    open()
    // Always in its place: putting it in on the first tick moved every row under the next tap.
    // Off with aria-disabled, which leaves it focusable: a notebook deleted elsewhere can turn it
    // off under the focus, and `disabled` would drop that focus to the page behind the sheet.
    const button = showAll()
    const isOff = () => expect(button).toHaveAttribute('aria-disabled', 'true')
    isOff()
    expect(button).not.toBeDisabled()
    fireEvent.click(button!)
    expect(dialog()).toBeInTheDocument()
    fireEvent.click(option(/Work/))
    expect(showAll()).toBe(button)
    expect(button).not.toHaveAttribute('aria-disabled')
    fireEvent.click(option(/Work/))
    expect(showAll()).toBe(button)
    isOff()
    fireEvent.click(option(/Work/))
    expect(showAll()!.className).toContain('touch-target')
    fireEvent.click(showAll()!)
    noDialog()
    expect(narrowed()).toEqual([])
    expect(opener()).toHaveFocus()
  })

  it('leaves focus on the heading when Show all notebooks takes the button away', () => {
    renderApp([PERSONAL, HIDDEN])
    act(() => { useNotebookStore.getState().narrowTo('personal') })
    open()
    fireEvent.click(showAll()!)
    noDialog()
    expect(screen.queryByRole('button', { name: /^Show notes from: / })).not.toBeInTheDocument()
    expect(heading()).toHaveFocus()
  })

  it('follows the store: a focused notebook that goes hands focus to the first', () => {
    renderApp()
    open()
    key(option(/Personal/), 'End')
    expect(focused()).toBe(option(/Work/))
    act(() => { useNotebookStore.getState().replaceListsFromRemote([PERSONAL, CAFE]) })
    expect(optionNames()).toEqual(['Personal', 'Café'])
    expect(focused()).toBe(option(/Personal/))
  })

  it('announces nothing of its own, and does once the selection changes outside it', () => {
    renderApp()
    open()
    fireEvent.click(option(/Work/))
    expect(announcement()).toHaveTextContent('')
    fireEvent.click(showAll()!)
    expect(announcement()).toHaveTextContent('')
    act(() => { useNotebookStore.getState().narrowTo('cafe') })
    expect(announcement()).toHaveTextContent('Showing notes in Café')
  })
})

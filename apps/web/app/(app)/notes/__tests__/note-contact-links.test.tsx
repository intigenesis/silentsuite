import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { create } from 'zustand'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { discardLinkedItem } from '@/app/hooks/use-linked-item-selection'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore, type StoredContact } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useNoteStore, type StoredNote } from '@/app/stores/use-note-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import NotesPage from '../page'
import { chooseNoteAction, openNoteActions } from './note-actions'
import ContactsPage from '../../contacts/page'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  setLinked: vi.fn<(noteId: string, contactId: string, linked: boolean) => Promise<'saved' | 'unavailable' | 'failed'>>(),
  removeUnavailable: vi.fn(),
  refresh: vi.fn(async () => {}),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('../MarkdownEditor', () => ({ MarkdownEditor: () => <div /> }))

type Unavailable = { id: string; collectionId: string; item: null; linkKey: string }
type LinkRow<T> = Unavailable | { id: string; collectionId: string; item: T }

const useLinkFixture = create<{
  canLink: boolean
  status: 'ready' | 'error'
  contacts: LinkRow<StoredContact>[]
  notes: LinkRow<StoredNote>[]
}>(() => ({ canLink: true, status: 'ready', contacts: [], notes: [] }))

vi.mock('@/app/stores/use-note-contact-link-store', () => ({
  useLinkedContacts: () => useLinkFixture((state) => state.contacts),
  useLinkedNotes: () => useLinkFixture((state) => state.notes),
  useLinkableContacts: () => useContactStore((state) => state.contacts),
  useCanLinkNoteContact: () => useLinkFixture((state) => state.canLink),
  useCanRemoveUnavailableNoteContactLink: () => useLinkFixture((state) => state.canLink),
  useNoteContactLinkStore: (select: (state: object) => unknown) => select({
    status: useLinkFixture.getState().status,
    setLinked: mocks.setLinked,
    removeUnavailable: mocks.removeUnavailable,
    refresh: mocks.refresh,
  }),
}))

const date = new Date('2026-01-01T00:00:00Z')
const notebook = { id: 'notes', name: 'Notebook', color: '#123456', visible: true, accessLevel: 0 }
const addressBook = { id: 'contacts', name: 'Address book', color: '#123456', visible: true, accessLevel: 0 }

function makeNote(id: string, content: string): StoredNote {
  return { id, uid: id, title: 'Meeting', content, notebookId: notebook.id, created_at: date, updated_at: date, revision: null }
}

function makeContact(id: string, displayName: string, notes: string, listId = addressBook.id): StoredContact {
  return {
    id, uid: id, displayName, listId, name: { prefix: '', given: displayName, family: '', suffix: '' },
    emails: [{ type: 'work', value: `${id}@example.invalid` }], phones: [], addresses: [], organization: '',
    title: '', notes, birthday: null, photoUrl: '', created_at: date, updated_at: date, revision: null,
  }
}

const linkedNote = makeNote('linked-note', 'Notes from this meeting')
const otherNote = makeNote('other-note', 'Notes from a different meeting')
const linkedContact = makeContact('linked-contact', 'Alex', 'Personal notes for the right contact')
const otherContact = makeContact('other-contact', 'Alex', 'Personal notes for a different contact')
const secondContact = makeContact('second-contact', 'Mara', '')
const hiddenContact = makeContact('hidden-contact', 'Hidden Contact', '', 'hidden-address-book')
const allContacts = [otherContact, linkedContact, secondContact, hiddenContact]

function openNote() {
  fireEvent.click(screen.getByRole('button', { name: /Notes from this meeting/ }))
}

function openContact() {
  fireEvent.click(screen.getByRole('button', { name: /\blinked-contact@example\.invalid$/ }))
}

beforeEach(() => {
  bumpAccountEpoch()
  discardLinkedItem('contacts')
  discardLinkedItem('notes')
  vi.clearAllMocks()
  mocks.setLinked.mockResolvedValue('saved')
  mocks.removeUnavailable.mockResolvedValue('saved')
  useLinkFixture.setState(useLinkFixture.getInitialState(), true)
  useEtebaseStore.setState({
    ...useEtebaseStore.getInitialState(),
    accountFingerprint: 'account-a',
    domainLoadState: { ...useEtebaseStore.getInitialState().domainLoadState, notes: 'loaded', contacts: 'loaded' },
  })
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['account-a'] })
  useAuthStore.setState({ canWrite: () => true })
  useNotebookStore.setState({ lists: [notebook] })
  useContactListStore.setState({
    lists: [addressBook, { ...addressBook, id: 'hidden-address-book', visible: false }],
  })
  useNoteStore.setState({ notes: [otherNote, linkedNote], updateNote: vi.fn() })
  useContactStore.setState({ contacts: allContacts, searchQuery: '', updateContact: vi.fn() })
})

afterEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useContactListStore.setState(useContactListStore.getInitialState(), true)
  useContactStore.setState(useContactStore.getInitialState(), true)
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useExperimentalStore.setState(useExperimentalStore.getInitialState(), true)
  useNotebookStore.setState(useNotebookStore.getInitialState(), true)
  useNoteStore.setState(useNoteStore.getInitialState(), true)
  usePreferencesStore.setState(usePreferencesStore.getInitialState(), true)
})

describe('private Notes and Contacts links', () => {
  it('picks multiple contacts on a readable note and opens either exact linked item', async () => {
    mocks.setLinked.mockImplementation(async (noteId, contactId, linked) => {
      const contact = allContacts.find((entry) => entry.id === contactId)!
      useLinkFixture.setState((state) => ({
        contacts: linked
          ? [...state.contacts, { id: contact.id, collectionId: addressBook.id, item: contact }]
          : state.contacts.filter((entry) => entry.id !== contactId),
        notes: contactId === linkedContact.id
          ? (linked ? [{ id: noteId, collectionId: notebook.id, item: linkedNote }] : [])
          : state.notes,
      }))
      return 'saved'
    })
    const view = renderWithIntl(<NotesPage />)
    openNote()
    // Link contacts is an item of the note's "..." menu; the dialog gives focus back to that button.
    const opener = screen.getByRole('button', { name: 'Note actions' })
    opener.focus()
    chooseNoteAction('Link contacts…')
    const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
    const search = dialog.getByRole('searchbox', { name: 'Search contacts' })
    await waitFor(() => expect(search).toHaveFocus())
    // Grammarly and the browser's writing suggestions are asked to stay out of the search.
    expect(search).toHaveAttribute('writingsuggestions', 'false')
    expect(search).toHaveAttribute('data-gramm', 'false')
    expect(dialog.queryByText('Hidden Contact')).not.toBeInTheDocument()
    expect(dialog.getByRole('checkbox', { name: 'Alex other-contact@example.invalid' })).toBeVisible()
    fireEvent.change(search, { target: { value: 'linked-contact@example.invalid' } })
    expect(dialog.queryByRole('checkbox', { name: 'Alex other-contact@example.invalid' })).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Alex linked-contact@example.invalid' }))
    fireEvent.change(search, { target: { value: 'Mara' } })
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Mara second-contact@example.invalid' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Link 2 contacts' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // The dialog closes after the saves resolve, outside act: React removes it in its commit and runs
    // the focus restore in a passive-effect task scheduled afterward, which the wait above can beat.
    await waitFor(() => expect(opener).toHaveFocus())
    expect(mocks.setLinked.mock.calls).toEqual([
      [linkedNote.id, linkedContact.id, true],
      [linkedNote.id, secondContact.id, true],
    ])
    expect(useNoteStore.getState().updateNote).not.toHaveBeenCalled()

    const linkedContacts = within(screen.getByRole('list', { name: 'Linked contacts' }))
    expect(linkedContacts.getByRole('button', { name: 'Mara' })).toBeVisible()
    fireEvent.click(linkedContacts.getByRole('button', { name: 'Remove link to Mara' }))
    await waitFor(() => expect(linkedContacts.queryByRole('button', { name: 'Mara' })).not.toBeInTheDocument())
    expect(mocks.setLinked).toHaveBeenLastCalledWith(linkedNote.id, secondContact.id, false)
    fireEvent.click(linkedContacts.getByRole('button', { name: 'Alex' }))
    expect(mocks.push.mock.calls).toEqual([['/contacts']])
    view.rerender(<ContactsPage />)
    expect(await screen.findByText(linkedContact.notes)).toBeVisible()
    expect(screen.queryByText(otherContact.notes)).not.toBeInTheDocument()

    const linkedNotes = within(screen.getByRole('list', { name: 'Linked notes' }))
    fireEvent.click(linkedNotes.getByRole('button', { name: 'Meeting' }))
    expect(mocks.push.mock.calls).toEqual([['/contacts'], ['/notes']])
    view.rerender(<NotesPage />)
    expect(screen.getByRole('button', { name: /Notes from this meeting/ })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('button', { name: /Notes from a different meeting/ })).not.toHaveAttribute('aria-current')
  })

  it('shows a proved unavailable note on the contact and removes only its private link', async () => {
    const unavailable = { id: linkedNote.id, collectionId: notebook.id, item: null, linkKey: 'absent-note-exact-link' } as const
    renderWithIntl(<ContactsPage />)
    openContact()
    expect(screen.queryByText('Unavailable note')).not.toBeInTheDocument()
    act(() => useLinkFixture.setState({ notes: [unavailable] }))
    const row = within(screen.getByRole('list', { name: 'Linked notes' }))
    expect(row.getByText('Unavailable note')).toBeVisible()
    expect(row.queryByRole('button', { name: 'Meeting' })).not.toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'Remove link to Unavailable note' }))
    await waitFor(() => expect(mocks.removeUnavailable).toHaveBeenCalledWith(unavailable.linkKey))
    expect(mocks.setLinked).not.toHaveBeenCalled()
    expect(useContactStore.getState().updateContact).not.toHaveBeenCalled()
    expect(screen.getByText(linkedContact.notes)).toBeVisible()

    act(() => useNotebookStore.setState({ lists: [{ ...notebook, visible: false }] }))
    expect(screen.queryByText('Unavailable note')).not.toBeInTheDocument()
    act(() => useNotebookStore.setState({ lists: [notebook] }))
    act(() => useExperimentalStore.setState({ notesAccounts: [] }))
    expect(screen.queryByRole('list', { name: 'Linked notes' })).not.toBeInTheDocument()
  })

  it('removes a proved unavailable contact from the note without opening it', async () => {
    const unavailable = { id: linkedContact.id, collectionId: addressBook.id, item: null, linkKey: 'absent-contact-exact-link' } as const
    useLinkFixture.setState({ contacts: [unavailable] })
    renderWithIntl(<NotesPage />)
    openNote()
    const row = within(screen.getByRole('list', { name: 'Linked contacts' }))
    expect(row.getByText('Unavailable contact')).toBeVisible()
    expect(row.queryByRole('button', { name: 'Alex' })).not.toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: 'Remove link to Unavailable contact' }))
    await waitFor(() => expect(mocks.removeUnavailable).toHaveBeenCalledWith(unavailable.linkKey))
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.setLinked).not.toHaveBeenCalled()
    expect(useNoteStore.getState().updateNote).not.toHaveBeenCalled()
  })

  it('shows dated linked notes newest first, ahead of unavailable links', () => {
    const latest = new Date(2026, 1, 14, 12)
    const oldest = new Date(2026, 0, 3, 12)
    const snapshots = [
      { id: 'old', title: 'Older note', updated_at: oldest },
      { id: 'b-new', title: 'Second latest note', updated_at: latest },
      { id: 'a-new', title: 'First latest note', updated_at: latest },
      { id: 'undated', title: 'Undated note', updated_at: new Date(NaN) },
    ]
    usePreferencesStore.setState({ dateFormat: 'YYYY-MM-DD' })
    useLinkFixture.setState({ notes: [
      { id: 'removed', collectionId: notebook.id, item: null, linkKey: 'absent-note-exact-link' },
      ...snapshots.map((item) => ({ id: item.id, collectionId: notebook.id, item: { ...linkedNote, ...item } })),
    ] })
    renderWithIntl(<ContactsPage />)
    openContact()
    const rows = within(screen.getByRole('list', { name: 'Linked notes' })).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual([
      'First latest noteEdited 2026-02-14',
      'Second latest noteEdited 2026-02-14',
      'Older noteEdited 2026-01-03',
      'Undated note',
      'Unavailable note',
    ])
    expect(within(rows[0]!).getByRole('button', { name: 'First latest note' })).toHaveAccessibleDescription('Edited 2026-02-14')
  })

  it('unlinks a resolved note from Contacts without editing the contact', async () => {
    useLinkFixture.setState({ notes: [{ id: linkedNote.id, collectionId: notebook.id, item: linkedNote }] })
    renderWithIntl(<ContactsPage />)
    openContact()
    fireEvent.click(screen.getByRole('button', { name: 'Remove link to Meeting' }))
    await waitFor(() => expect(mocks.setLinked).toHaveBeenCalledWith(linkedNote.id, linkedContact.id, false))
    expect(useContactStore.getState().updateContact).not.toHaveBeenCalled()
  })

  it('keeps failed selections for retry and hides writes when account mutation is unavailable', async () => {
    mocks.setLinked.mockResolvedValueOnce('failed')
    renderWithIntl(<NotesPage />)
    openNote()
    const opener = screen.getByRole('button', { name: 'Note actions' })
    chooseNoteAction('Link contacts…')
    const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
    const choice = dialog.getByRole('checkbox', { name: 'Alex linked-contact@example.invalid' })
    fireEvent.click(choice)
    fireEvent.click(dialog.getByRole('button', { name: 'Link 1 contact' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent('Some contacts could not be linked.')
    expect(choice).toBeChecked()
    act(() => useLinkFixture.setState({ canLink: false }))
    expect(dialog.getByRole('button', { name: 'Link 1 contact' })).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(within(openNoteActions()).getByRole('menuitem', { name: 'Link contacts…' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('shows linked contacts under the title, and nothing there when the note has none', () => {
    renderWithIntl(<NotesPage />)
    openNote()
    expect(screen.queryByRole('region', { name: 'Linked contacts' })).toBeNull()
    expect(screen.queryByRole('list', { name: 'Linked contacts' })).toBeNull()
    act(() => useLinkFixture.setState({ contacts: [{ id: linkedContact.id, collectionId: addressBook.id, item: linkedContact }] }))
    const list = within(screen.getByRole('list', { name: 'Linked contacts' }))
    expect(list.getByRole('button', { name: 'Alex' })).toBeVisible()
    // No Link contacts button is left in the page: the item is in the menu.
    expect(screen.queryByRole('button', { name: 'Link contacts' })).toBeNull()
  })

  it('keeps the message and Reload when the links did not load', () => {
    useLinkFixture.setState({ status: 'error' })
    renderWithIntl(<NotesPage />)
    openNote()
    expect(screen.getByRole('status')).toHaveTextContent('Could not load links.')
    fireEvent.click(screen.getByRole('button', { name: 'Reload links' }))
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
  })

  it('returns focus to the "..." button when the contact dialog is cancelled', () => {
    renderWithIntl(<NotesPage />)
    openNote()
    const opener = screen.getByRole('button', { name: 'Note actions' })
    opener.focus()
    chooseNoteAction('Link contacts…')
    const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener).toHaveFocus()
  })

  it('returns focus to the "..." button on screen when the breakpoint was crossed under the contact dialog', () => {
    let phone = true
    const listeners = new Set<() => void>()
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() { return query.includes('max-width') ? phone : !phone },
      media: query,
      addEventListener: (_name: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_name: string, listener: () => void) => listeners.delete(listener),
    }))
    renderWithIntl(<NotesPage />)
    openNote()
    const actionsButton = () => screen.getByRole('button', { name: 'Note actions' })
    for (const next of [false, true]) {
      chooseNoteAction('Link contacts…')
      const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
      const before = actionsButton()
      phone = next
      act(() => listeners.forEach((listener) => listener()))
      expect(actionsButton()).not.toBe(before)
      fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(actionsButton()).toHaveFocus()
    }
    vi.unstubAllGlobals()
  })

  it('shows Link contacts turned off in the menu while the note cannot be linked right now', () => {
    useLinkFixture.setState({ canLink: false })
    renderWithIntl(<NotesPage />)
    openNote()
    const item = within(openNoteActions()).getByRole('menuitem', { name: 'Link contacts…' })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(item)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('on Free, marks Link contacts Premium in the menu, goes to Compare plans, and drops the line under the title', () => {
    useAuthStore.setState({ hostedPlan: 'free' })
    renderWithIntl(<NotesPage />)
    openNote()
    expect(screen.queryByText(/Link notes to contacts with Premium/)).toBeNull()
    expect(screen.queryByRole('link', { name: 'Compare plans' })).toBeNull()
    // It goes to another page, so it carries no ellipsis: the name is the label and the tag.
    const item = within(openNoteActions()).getByRole('menuitem', { name: 'Link contacts Premium' })
    expect(item).toHaveTextContent('Premium')
    expect(item).toHaveAttribute('href', '/settings/subscription')
    fireEvent.click(item)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('on Free, shows no linked contacts under the title even when links from an earlier Premium period are stored', () => {
    useAuthStore.setState({ hostedPlan: 'free' })
    useLinkFixture.setState({ contacts: [{ id: linkedContact.id, collectionId: addressBook.id, item: linkedContact }] })
    renderWithIntl(<NotesPage />)
    openNote()
    expect(screen.queryByRole('region', { name: 'Linked contacts' })).toBeNull()
    expect(screen.queryByRole('list', { name: 'Linked contacts' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Alex' })).toBeNull()
    // The load-failed notice is hidden too.
    act(() => useLinkFixture.setState({ status: 'error' }))
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reload links' })).toBeNull()
  })

  it('offers only contacts that are not linked to the note yet', () => {
    act(() => useLinkFixture.setState({ contacts: [{ id: linkedContact.id, collectionId: addressBook.id, item: linkedContact }] }))
    renderWithIntl(<NotesPage />)
    openNote()
    chooseNoteAction('Link contacts…')
    const dialog = within(screen.getByRole('dialog', { name: 'Link contacts' }))
    expect(dialog.queryByRole('checkbox', { name: 'Alex linked-contact@example.invalid' })).toBeNull()
    expect(dialog.getByRole('checkbox', { name: 'Alex other-contact@example.invalid' })).toBeVisible()
  })

  it('closes the contact dialog when the note starts moving', async () => {
    const writable = { ...notebook, accessLevel: 2 }
    useNotebookStore.setState({ lists: [writable, { ...writable, id: 'notes-2', name: 'Second' }] })
    useNoteStore.setState({ moveNote: vi.fn(() => new Promise<string | null>(() => {})) })
    renderWithIntl(<NotesPage />)
    openNote()
    chooseNoteAction('Link contacts…')
    expect(screen.getByRole('dialog', { name: 'Link contacts' })).toBeInTheDocument()
    // The Move button sits behind the dialog; a move that starts anyway takes the dialog down, as it turns the menu off.
    fireEvent.change(screen.getByRole('combobox', { name: 'Notebook', hidden: true }), { target: { value: 'notes-2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move', hidden: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Link contacts' })).toBeNull())
  })

  it('closes the contact dialog when the plan changes to Free, and does not bring it back on Premium', async () => {
    renderWithIntl(<NotesPage />)
    openNote()
    const opener = screen.getByRole('button', { name: 'Note actions' })
    opener.focus()
    chooseNoteAction('Link contacts…')
    expect(screen.getByRole('dialog', { name: 'Link contacts' })).toBeInTheDocument()
    act(() => useAuthStore.setState({ hostedPlan: 'free' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // The plan returns while the page is open: the dialog the user left is not opened again.
    act(() => useAuthStore.setState({ hostedPlan: 'premium' }))
    await waitFor(() => expect(within(openNoteActions()).getByRole('menuitem', { name: 'Link contacts…' })).toBeInTheDocument())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('discards an old account navigation even if the new account has the same item ID', () => {
    useLinkFixture.setState({ notes: [{ id: linkedNote.id, collectionId: notebook.id, item: linkedNote }] })
    const view = renderWithIntl(<ContactsPage />)
    openContact()
    fireEvent.click(within(screen.getByRole('list', { name: 'Linked notes' })).getByRole('button', { name: 'Meeting' }))
    act(() => {
      bumpAccountEpoch()
      useExperimentalStore.setState({ notesAccounts: ['account-a', 'account-b'] })
      useEtebaseStore.setState({ accountFingerprint: 'account-b' })
      useLinkFixture.setState({ notes: [] })
    })
    expect(screen.queryByText(linkedContact.notes)).not.toBeInTheDocument()
    view.rerender(<NotesPage />)
    expect(screen.getByRole('button', { name: /Notes from this meeting/ })).not.toHaveAttribute('aria-current')
  })
})

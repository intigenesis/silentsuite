import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { discardLinkedItem } from '@/app/hooks/use-linked-item-selection'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useNoteStore, type StoredNote } from '@/app/stores/use-note-store'
import NotesPage from '../page'
import { openNoteActions } from './note-actions'

// The iOS app has no plans page: on the Free plan its Link contacts item is turned off, and a note with nothing else to do has no "..." button.
vi.mock('@/app/lib/ios-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/ios-store')>()
  return { ...actual, isIOSStore: true }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('../MarkdownEditor', () => ({ MarkdownEditor: () => <div /> }))
vi.mock('@/app/stores/use-note-contact-link-store', () => ({
  useLinkedContacts: () => [],
  useLinkedNotes: () => [],
  useLinkableContacts: () => [],
  useCanLinkNoteContact: () => false,
  useCanRemoveUnavailableNoteContactLink: () => false,
  useNoteContactLinkStore: (select: (state: object) => unknown) => select({
    status: 'ready', setLinked: vi.fn(), removeUnavailable: vi.fn(), refresh: async () => {},
  }),
}))

const date = new Date('2026-01-01T00:00:00Z')
const writable = { id: 'notes', name: 'Notebook', color: '#123456', visible: true, accessLevel: 2 }
const readOnly = { ...writable, id: 'shared', name: 'Shared', accessLevel: 0 }
const note = (id: string, notebookId: string): StoredNote => ({
  id, uid: id, title: id, content: 'text of ' + id, notebookId, created_at: date, updated_at: date, revision: null,
})

beforeEach(() => {
  bumpAccountEpoch()
  discardLinkedItem('contacts')
  discardLinkedItem('notes')
  useEtebaseStore.setState({
    ...useEtebaseStore.getInitialState(),
    accountFingerprint: 'account-a',
    domainLoadState: { ...useEtebaseStore.getInitialState().domainLoadState, notes: 'loaded', contacts: 'loaded' },
  })
  useExperimentalStore.setState({ hydrated: true, notesAccounts: ['account-a'] })
  useAuthStore.setState({ canWrite: () => true, hostedPlan: 'free' })
  useNotebookStore.setState({ lists: [writable, readOnly] })
  useContactListStore.setState({ lists: [] })
  useContactStore.setState({ contacts: [] })
  useNoteStore.setState({ notes: [note('mine', 'notes'), note('theirs', 'shared')] })
})

afterEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  useContactListStore.setState(useContactListStore.getInitialState(), true)
  useContactStore.setState(useContactStore.getInitialState(), true)
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useExperimentalStore.setState(useExperimentalStore.getInitialState(), true)
  useNotebookStore.setState(useNotebookStore.getInitialState(), true)
  useNoteStore.setState(useNoteStore.getInitialState(), true)
})

describe('the note actions menu in the iOS app on the Free plan', () => {
  it('shows Link contacts turned off with its sentence, beside Delete, and links nowhere', () => {
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /mine/ }))
    const menu = within(openNoteActions())
    const item = menu.getByRole('menuitem', { name: /^Link contacts Premium/ })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).not.toHaveAttribute('href')
    expect(item).toHaveTextContent('Premium')
    expect(item).toHaveTextContent('Link notes to contacts with Premium.')
    expect(screen.queryByRole('link', { name: 'Compare plans' })).toBeNull()
    fireEvent.click(item)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(menu.getByRole('menuitem', { name: 'Delete note…' })).toBeInTheDocument()
  })

  it('on a phone leaves the bar room for Preview alone when the note has no menu, and for both when it has one', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'), media: query, addEventListener: () => {}, removeEventListener: () => {},
    }))
    try {
      renderWithIntl(<NotesPage />)
      fireEvent.click(screen.getByRole('button', { name: /theirs/ }))
      const bar = screen.getByTestId('note-bar')
      expect(screen.queryByRole('button', { name: 'Note actions' })).toBeNull()
      expect(bar.querySelector('[data-actions-off]')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Back to notes' }))
      fireEvent.click(screen.getByRole('button', { name: /mine/ }))
      expect(within(screen.getByTestId('note-bar')).getByRole('button', { name: 'Note actions' })).toBeInTheDocument()
      expect(screen.getByTestId('note-bar').querySelector('[data-actions-off]')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('draws no "..." button on a read-only note, which has no action left', () => {
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /theirs/ }))
    expect(screen.getByRole('textbox', { name: 'Note title' })).toHaveAttribute('readonly')
    expect(screen.queryByRole('button', { name: 'Note actions' })).toBeNull()
  })
})

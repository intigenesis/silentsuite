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

// The Android app links no contacts: its bundle replaces NoteContactLinks with a stub, so the note's menu has no Link contacts item.
// NoteContactLinks is the bundle's stub here, as webpack aliases it, so the page only gets what the stub exports.
vi.mock('@/app/lib/android-bundle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/android-bundle')>()
  return { ...actual, isAndroidBundle: true }
})
vi.mock('@/app/lib/android-presentation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/android-presentation')>()
  return { ...actual, useAndroidNotesVisible: () => true, androidDomainCanWrite: () => true }
})
vi.mock('../NoteContactLinks', () => import('@/android-bundle/hidden-settings'))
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

describe('the note actions menu in the Android app', () => {
  it.each(['free', 'premium'])('has no Link contacts item on the %s plan, only Delete note', (plan) => {
    useAuthStore.setState({ hostedPlan: plan } as never)
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /mine/ }))
    const menu = within(openNoteActions())
    expect(menu.queryByRole('menuitem', { name: /Link contacts/ })).toBeNull()
    expect(menu.getByRole('menuitem', { name: 'Delete note…' })).toBeInTheDocument()
    expect(menu.getAllByRole('menuitem')).toHaveLength(1)
  })

  it('draws no "..." button on a read-only note, which has no action left', () => {
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /theirs/ }))
    expect(screen.queryByRole('button', { name: 'Note actions' })).toBeNull()
  })
})

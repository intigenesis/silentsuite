// A default notebook that leaves the account's list leaves no default behind: the
// Notes page and the sidebar panel over the real notebook store.
import { act, fireEvent, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { NotebookListPanel } from '@/app/components/NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

const storeMock = vi.hoisted(() => ({
  etebaseState: {
    accountFingerprint: 'notes-test-account',
    account: null,
    isInitialized: false,
    restoreBlocked: false,
    domainLoadState: { notes: 'loaded' },
  },
  noteState: {
    notes: [] as unknown[],
    isLoading: false,
    editingPaused: false,
    closingNoteIds: [] as string[],
    canWriteNote: () => true,
  },
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof storeMock.etebaseState) => unknown) => selector(storeMock.etebaseState),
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
}))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: { isOnline: boolean }) => unknown) => selector({ isOnline: true }),
}))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: { canWrite: () => boolean }) => unknown) => selector({ canWrite: () => true }),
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
  MobileCollectionSheet: () => null,
}))

// The real editor is covered by its own test file.
vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: () => null,
}))

// In the order the server lists them; "Work" comes first there and is neither the
// open note's notebook nor the first by name.
const WORK: Notebook = { id: 'work', name: 'Work', color: '#111', visible: true, accessLevel: 2 }
const IDEAS: Notebook = { id: 'ideas', name: 'Ideas', color: '#222', visible: true, accessLevel: 1 }
const JOURNAL: Notebook = { id: 'journal', name: 'Journal', color: '#333', visible: true, accessLevel: 1 }
const ARCHIVE: Notebook = { id: 'archive', name: 'Archive', color: '#444', visible: true, accessLevel: 2 }

const NOTE: StoredNote = {
  id: 'n', uid: 'n', title: 'Trip plans', content: '', notebookId: 'journal',
  created_at: new Date('2026-01-01T00:00:00Z'), updated_at: new Date('2026-01-01T00:00:00Z'), revision: null,
}

/** The names of the notebook rows that show the default star. */
const starred = () => screen.queryAllByLabelText('Default notebook')
  .map((star) => star.parentElement!.parentElement!.textContent)

const target = () => screen.getByTestId('new-note-target')

/** The next listing from the server no longer has the default notebook. */
const defaultLeavesTheList = () => act(() => {
  useNotebookStore.getState().replaceListsFromRemote([WORK, JOURNAL, ARCHIVE])
})

describe('a default notebook that leaves the list', () => {
  beforeEach(() => {
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    useNotebookStore.setState({ lists: [WORK, IDEAS, JOURNAL, ARCHIVE], activeListId: 'ideas' })
    storeMock.noteState.notes = [NOTE]
    renderWithIntl(
      <>
        <NotebookListPanel />
        <NotesPage />
      </>,
    )
    expect(starred()).toEqual(['Ideas'])
  })

  it('stars no other notebook, and New note follows the open note', () => {
    fireEvent.click(screen.getByRole('button', { name: /Trip plans/ }))
    expect(target()).toHaveTextContent('in Ideas')

    defaultLeavesTheList()

    expect(screen.queryByRole('button', { name: 'Open Ideas actions' })).not.toBeInTheDocument()
    expect(starred()).toEqual([])
    expect(target()).toHaveTextContent('in Journal')
  })

  it('names the first notebook by name while no note is open', () => {
    expect(target()).toHaveTextContent('in Ideas')

    defaultLeavesTheList()

    expect(starred()).toEqual([])
    expect(target()).toHaveTextContent('in Archive')
  })
})

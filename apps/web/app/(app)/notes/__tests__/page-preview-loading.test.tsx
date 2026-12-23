// The page stays on screen while the preview's code is still loading, with the busy box where
// the preview will be. Without a loading placeholder on the preview import, the preview's lazy component
// suspends to the nearest Suspense boundary above the page, which in the browser hides the whole page until the
// code arrives. jsdom does not hide the page the way a browser
// does (the base leaves the preview column empty), so the failing check here is the busy box; the page-wide
// blank itself is measured in a browser.
import { act, fireEvent, screen } from '@testing-library/react'
import { Suspense, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'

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
  // The preview's code does not arrive until the test lets it.
  previewCode: (() => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    return { gate, open }
  })(),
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

vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: () => <textarea aria-label="Note body" />,
}))

// The real preview, delivered only once the test opens the gate (a slow network).
vi.mock('../NoteMarkdownPreview', async (importOriginal) => {
  await storeMock.previewCode.gate
  return importOriginal<typeof import('../NoteMarkdownPreview')>()
})

const NOTEBOOK: Notebook = { id: 'journal', name: 'Journal', color: '#333', visible: true, accessLevel: 1 }
const NOTE: StoredNote = {
  id: 'n', uid: 'n', title: 'Trip plans', content: 'Pack the **tent**', notebookId: 'journal',
  created_at: new Date('2026-01-01T00:00:00Z'), updated_at: new Date('2026-01-01T00:00:00Z'), revision: null,
}

describe('the first Preview while its code is still loading', () => {
  beforeEach(() => {
    vi.stubGlobal('Worker', OkWorker)
    clearNotePreviewVerdict()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    useNotebookStore.setState({ lists: [NOTEBOOK], activeListId: 'all' })
    storeMock.noteState.notes = [NOTE]
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps the page on screen, with the busy box where the preview will be, and shows the text when the code arrives', async () => {
    // A Suspense boundary above the page, as in the app.
    renderWithIntl(
      <Suspense fallback={<p data-testid="app-fallback">Loading the app</p>}>
        <NotesPage />
      </Suspense>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Trip plans/ }))
    const row = screen.getByRole('button', { name: /Trip plans/ })
    expect(row).toBeVisible()
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))

    // The code has not arrived (the gate is shut): the page is still there, in the same place.
    const box = await screen.findByTestId('note-preview')
    expect(box).toBeVisible()
    expect(screen.queryByTestId('app-fallback')).toBeNull()
    expect(row).toBeVisible()
    expect(screen.getByRole('button', { name: 'Preview' })).toBeVisible()
    const busy = box.querySelector('[data-note-preview="pending"]')
    expect(busy).toHaveAttribute('aria-busy', 'true')
    expect(box).not.toHaveTextContent('tent')

    await act(async () => {
      storeMock.previewCode.open()
      await storeMock.previewCode.gate
    })
    expect(await screen.findByText('tent')).toBeVisible()
    expect(box.querySelector('[data-note-preview="pending"]')).toBeNull()
    expect(screen.queryByTestId('app-fallback')).toBeNull()
  })
})

// The swap from the loading box to the preview's own busy box is one commit in a real Suspense boundary, so the
// placeholder bars count their 300 ms from the press, not from the swap. (The unit tests mount the second box by hand;
// this one lets React and next/dynamic do it.)
import { act, fireEvent, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'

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
  // How many probe workers the preview has made: it makes one when its check starts, after the swap.
  workersMade: 0,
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

describe("the busy box after the preview's code arrives", () => {
  beforeEach(() => {
    clearNotePreviewVerdict()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    useNotebookStore.setState({ lists: [NOTEBOOK], activeListId: 'all' })
    storeMock.noteState.notes = [NOTE]
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('counts the wait from the press, across the swap from the loading box to the check\'s busy box', async () => {
    // A worker that never says ready keeps the check, and so its busy box, going.
    class SilentWorker {
      onmessage: unknown = null
      onerror: unknown = null
      onmessageerror: unknown = null
      constructor() {
        storeMock.workersMade += 1
      }
      postMessage() {}
      terminate() {}
    }
    vi.stubGlobal('Worker', SilentWorker)
    const realSetTimeout = globalThis.setTimeout
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Trip plans/ }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await act(async () => {})
    const box = screen.getByTestId('note-preview')
    const bars = () => box.querySelectorAll('[aria-hidden="true"]').length
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(box.querySelector('[data-note-preview="pending"]')).not.toBeNull()
    expect(storeMock.workersMade).toBe(0)
    expect(bars()).toBe(0)

    // The code arrives 100 ms into the wait; wait in real time until the check has started, which is after the swap.
    storeMock.previewCode.open()
    for (let tries = 0; tries < 500 && storeMock.workersMade === 0; tries += 1) {
      await act(async () => {
        await new Promise((resolve) => realSetTimeout(resolve, 10))
      })
    }
    expect(storeMock.workersMade).toBe(1)
    expect(box.querySelector('[data-note-preview="pending"]')).not.toBeNull()
    expect(bars()).toBe(0)

    // 300 ms after the press, not 300 ms after the swap.
    act(() => {
      vi.advanceTimersByTime(199)
    })
    expect(bars()).toBe(0)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(bars()).toBe(3)
  })
})

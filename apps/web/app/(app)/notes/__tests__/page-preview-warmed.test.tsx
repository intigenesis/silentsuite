// Once the warm-up has fetched the preview's code, the first Preview renders it at once. A next/dynamic
// component suspends on its first render even when its code is here, and React then shows the loading
// placeholder for at least 300 ms (measured: the first Preview took 330 ms in every browser and network
// profile with only the placeholder), so the page uses the warmed-up component directly.
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import NotesPage from '../page'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import type { StoredNote } from '@/app/stores/use-note-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { OkWorker } from './probe-test-workers'
import { resetNotePreviewWarmupForTests } from '../note-preview-warmup'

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

describe('the first Preview after the warm-up', () => {
  const idleCallbacks: Array<() => void> = []

  beforeEach(() => {
    idleCallbacks.length = 0
    vi.stubGlobal('Worker', OkWorker)
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => idleCallbacks.push(callback))
    vi.stubGlobal('cancelIdleCallback', () => {})
    resetNotePreviewWarmupForTests()
    clearNotePreviewVerdict()
    useExperimentalStore.setState({ hydrated: true, notesAccounts: ['notes-test-account'] })
    useNotebookStore.setState({ lists: [NOTEBOOK], activeListId: 'all' })
    storeMock.noteState.notes = [NOTE]
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('shows the formatted note in the same step as the click, with no loading step', async () => {
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Trip plans/ }))
    const button = await screen.findByRole('button', { name: 'Preview' })
    expect(idleCallbacks).toHaveLength(1)

    // The code arrives and the idle callback runs.
    await act(async () => {
      storeMock.previewCode.open()
      for (const callback of idleCallbacks.splice(0)) callback()
      await import('../NoteMarkdownPreview')
    })

    fireEvent.click(button)
    // No await: a lazy component would still be waiting for its promise here.
    expect(screen.getByText('tent').tagName).toBe('STRONG')
    expect(document.querySelector('[data-note-preview="pending"]')).toBeNull()
  })

  it('without the warm-up, the same click only shows the busy box (the lazy path)', async () => {
    // A control for the test above: nothing ran the idle callback, so the preview is still the lazy one.
    renderWithIntl(<NotesPage />)
    fireEvent.click(screen.getByRole('button', { name: /Trip plans/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }))
    expect(screen.queryByText('tent')).toBeNull()
    expect(document.querySelector('[data-note-preview="pending"]')).not.toBeNull()
    // The code arrives (the gate is opened here too, so this test does not depend on the one before it).
    await act(async () => {
      storeMock.previewCode.open()
    })
    expect(await screen.findByText('tent')).toBeVisible()
  })
})

import { act, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PendingSyncBanner } from '../PendingSyncBanner'
import { setSessionScope } from '@/app/lib/session-scope'

const syncState = {
  pendingQueueCount: 2,
  failedQueueCount: 1,
  isOnline: true,
  replayOfflineQueue: vi.fn(),
}

const getAll = vi.hoisted(() => vi.fn())
/** A sealed note edit that replay held. */
const HELD = { id: 'held-1', rev: 1, itemUid: 'note-1', collectionType: 'notes', collectionUid: 'notes-1', sealed: {}, held: 'retry-exhausted' }

const etebaseState = {
  account: {},
  accountFingerprint: 'account-fingerprint',
  collections: { notes: [] },
  domainLoadState: { notes: 'loaded' },
}

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
  isNotebookKnownDeleted: () => false,
}))

vi.mock('@/app/lib/offline-queue', () => ({
  MAX_QUEUE_SIZE: 2,
  clearFailed: vi.fn(),
  retryFailed: vi.fn(),
  getStaleEntries: vi.fn().mockResolvedValue([{}]),
  // No held or legacy records here; the #744 notices have their own rendered test.
  getAll: getAll.mockResolvedValue([]),
  onCountChange: vi.fn(() => () => {}),
  isLegacyEntry: () => false,
  casStub: vi.fn(),
  dismissLegacy: vi.fn(),
}))

vi.mock('@/app/lib/account-epoch', () => ({
  AccountBoundaryChangedError: class AccountBoundaryChangedError extends Error {},
  getAccountEpoch: () => 1,
}))

describe('PendingSyncBanner', () => {
  it('uses contrasting foregrounds for every light and dark warning state', async () => {
    const { container } = renderWithIntl(<PendingSyncBanner />)

    const mainBanner = container.firstElementChild?.firstElementChild
    expect(mainBanner).toHaveClass('text-amber-800', 'dark:text-amber-200')
    expect(screen.getByRole('button', { name: /retry/i })).toHaveClass(
      'text-amber-800',
      'dark:text-amber-300',
    )
    expect(screen.getByRole('button', { name: /discard/i })).toHaveClass(
      'text-red-800',
      'dark:text-red-400',
    )

    expect(screen.getByText(/Offline queue is full/i).parentElement).toHaveClass(
      'text-red-800',
      'dark:text-red-200',
    )

    await waitFor(() => {
      expect(screen.getByText(/pending for over 24 hours/i).parentElement).toHaveClass(
        'text-orange-800',
        'dark:text-orange-200',
      )
    })
  })

  describe('where the waiting changes are kept', () => {
    afterEach(() => act(() => setSessionScope(null)))

    it('asks to keep the tab open when the device is not remembered', () => {
      setSessionScope('tab')
      renderWithIntl(<PendingSyncBanner />)
      expect(screen.getByText(/keep this tab open/)).toBeInTheDocument()
    })

    // Without a space on each side of the dot, the last word of the count and the first of the new words
    // cannot wrap apart, and German and Italian run out of the banner at 200% text.
    it('leaves a place to wrap on both sides of the dot before those words', () => {
      setSessionScope('tab')
      renderWithIntl(<PendingSyncBanner />)
      expect(screen.getByText(/keep this tab open/).parentElement?.textContent).toContain(' · keep this tab open')
    })

    it.each(['device', null] as const)('does not say so when the scope is %s', (scope) => {
      setSessionScope(scope)
      renderWithIntl(<PendingSyncBanner />)
      expect(screen.queryByText(/this tab/)).toBeNull()
    })

    it('says so above held changes when nothing else waits', async () => {
      syncState.pendingQueueCount = 0
      syncState.failedQueueCount = 0
      getAll.mockResolvedValue([HELD])
      try {
        setSessionScope('tab')
        renderWithIntl(<PendingSyncBanner />)
        expect(await screen.findByText('These changes can be lost if you close this tab.')).toBeInTheDocument()
        act(() => setSessionScope('device'))
        expect(screen.queryByText(/this tab/)).toBeNull()
      } finally {
        syncState.pendingQueueCount = 2
        syncState.failedQueueCount = 1
        getAll.mockResolvedValue([])
      }
    })

    it('follows the scope while the banner is open', () => {
      renderWithIntl(<PendingSyncBanner />)
      act(() => setSessionScope('tab'))
      expect(screen.getByText(/keep this tab open/)).toBeInTheDocument()
      act(() => setSessionScope('device'))
      expect(screen.queryByText(/this tab/)).toBeNull()
    })
  })
})

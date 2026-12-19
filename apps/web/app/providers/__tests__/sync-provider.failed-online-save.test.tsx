import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncEngine } from '@silentsuite/core'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { _resetOwedReplayForTests, useSyncStore } from '@/app/stores/use-sync-store'
import type { EnqueuedEntry } from '@/app/lib/offline-queue'
import { SyncProvider } from '../sync-provider'

const queue = vi.hoisted(() => ({ listeners: new Set<(entry: EnqueuedEntry) => void>() }))
/** The queue tells every enqueue listener of a new entry. */
const enqueued = (entry: EnqueuedEntry) => { for (const listener of queue.listeners) listener(entry) }
vi.mock('@/app/stores/connected-calendars', () => ({ refreshConnectedCalendars: vi.fn() }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: { getState: () => ({ initialize: async () => {}, loadFromRemote: async () => {}, status: 'loaded' }) },
}))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ initialize: async () => {}, seedFromVisibleItems: vi.fn() }) },
}))
vi.mock('@/app/lib/offline-queue', () => ({
  getPendingCount: async () => 1, getFailedCount: async () => 0, getHeldCount: async () => 0,
  // One note edit waits that replay would send.
  getAll: async () => [{ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1', status: 'pending' }],
  queueCounts: (entries: unknown[]) => ({ pendingQueueCount: entries.length, failedQueueCount: 0, heldQueueCount: 0 }),
  onCountChange: () => () => {},
  onEnqueue: (fn: (entry: EnqueuedEntry) => void) => {
    queue.listeners.add(fn)
    return () => { queue.listeners.delete(fn) }
  },
}))

// The provider hands the engine a successful-poll hook; with a note save that failed while the
// browser was online, that hook sends the waiting edit and then syncs, as the other replays do.
describe('a successful poll after a note save failed while the browser was online', () => {
  const replay = vi.fn(async () => 0)
  const cycle = vi.fn()
  let onSuccessfulPoll: (() => void) | undefined
  let engine: SyncEngine
  let unmount: () => void

  beforeEach(async () => {
    _resetOwedReplayForTests()
    onSuccessfulPoll = undefined
    const account = { getCollectionManager: () => ({ fetch: async () => ({ uid: 'notebook' }), getItemManager: () => ({ list: async () => ({ data: [], done: true, stoken: 's' }) }) }) }
    engine = new SyncEngine({ serverUrl: 'https://example.test' }, undefined, { owns: () => true, begin: () => async () => {} })
    useEtebaseStore.setState({
      account, accountFingerprint: 'test', isInitialized: true, syncEngine: engine,
      initialize: async (options?: { onSuccessfulPoll?: () => void }) => { onSuccessfulPoll = options?.onSuccessfulPoll },
      reconcileCollections: async () => {},
    })
    useSyncStore.setState({ replayOfflineQueue: replay, simulateSyncCycle: cycle, isOnline: true })
    unmount = render(<SyncProvider><div /></SyncProvider>).unmount
    await waitFor(() => expect(onSuccessfulPoll).toBeTypeOf('function'), { timeout: 5000 })
    // The page start replays once, as before; the cases count only what follows.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    replay.mockReset().mockResolvedValue(0)
    cycle.mockReset()
  })

  afterEach(() => {
    unmount()
    engine.stop()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    _resetOwedReplayForTests()
  })

  it('sends the waiting edit at the poll and then syncs', async () => {
    enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })
    replay.mockResolvedValueOnce(1)

    act(() => onSuccessfulPoll!())

    await waitFor(() => expect(replay).toHaveBeenCalledOnce(), { timeout: 5000 })
    await waitFor(() => expect(cycle).toHaveBeenCalledOnce(), { timeout: 5000 })
    expect(replay.mock.invocationCallOrder[0]!).toBeLessThan(cycle.mock.invocationCallOrder[0]!)
  })

  it('does not replay at a poll when nothing is owed', async () => {
    act(() => onSuccessfulPoll!())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })

    expect(replay).not.toHaveBeenCalled()
    expect(cycle).not.toHaveBeenCalled()
  })

  it('does not sync again when the replay confirmed nothing', async () => {
    enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })

    act(() => onSuccessfulPoll!())

    await waitFor(() => expect(replay).toHaveBeenCalledOnce(), { timeout: 5000 })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    expect(cycle).not.toHaveBeenCalled()
  })
})

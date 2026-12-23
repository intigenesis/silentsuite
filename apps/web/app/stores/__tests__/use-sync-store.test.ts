import { afterEach, describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest'
import { _resetOwedReplayForTests, heldEditRetried, isFullRefreshPending, replayAfterServerAnswered, useSyncStore } from '../use-sync-store'
import { getAll, getPendingCount, getStaleEntries, onEnqueue, remove, replay, type EnqueuedEntry, type QueueEntry, type ReplayResult } from '@/app/lib/offline-queue'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { contactSource } from '@/app/lib/contact-source'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'
import { useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'

const activityOutcome = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/sync-activity', () => ({ recordSyncOutcome: activityOutcome, recordActivity: vi.fn() }))
const etebaseMock = vi.hoisted(() => ({
  state: {
    account: {} as unknown,
    accountFingerprint: 'test-account',
    syncEngine: null as { syncNow: ReturnType<typeof vi.fn>; getStatus: () => string } | null,
    offlineReplayBlocked: undefined as boolean | undefined,
    domainLoadState: { tasks: 'loaded', contacts: 'loaded', calendar: 'loaded', notes: 'loaded', preferences: 'unknown' },
    reconcileCollections: vi.fn().mockResolvedValue(undefined),
    refreshCollection: vi.fn().mockResolvedValue([]),
    replayQueuedMutation: vi.fn(),
    moveItem: vi.fn(),
  },
}))

const calendarStoreMock = vi.hoisted(() => ({
  events: [] as { id: string; calendarId?: string }[],
  syncFromRemote: vi.fn(),
}))

const preferencesSyncMock = vi.hoisted(() => ({
  loadFromRemote: vi.fn(async () => {}),
  pushNow: vi.fn(async () => true),
  setRemoteItemUid: vi.fn(),
}))

// Mock the heavy dependencies that simulateSyncCycle imports dynamically
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: {
    getState: () => etebaseMock.state,
  },
}))

vi.mock('@silentsuite/core', () => ({
  deserializeTask: vi.fn(),
  deserializeContact: vi.fn(),
  deserializeCalendarEvent: vi.fn(),
  noteFromEtebaseItem: vi.fn((uid: string, content: string) => ({ id: uid, uid, title: 'note', content })),
}))

vi.mock('@/app/stores/use-task-store', () => ({
  useTaskStore: { getState: () => ({ syncFromRemote: vi.fn() }) },
}))

const contactStoreMock = vi.hoisted(() => ({ syncFromRemote: vi.fn() }))

vi.mock('@/app/stores/use-contact-store', () => ({
  useContactStore: { getState: () => contactStoreMock },
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: { getState: () => ({ syncFromRemote: vi.fn() }) },
}))

vi.mock('@/app/stores/use-calendar-store', () => ({
  useCalendarStore: {
    getState: () => ({
      events: calendarStoreMock.events,
      syncFromRemote: (events: { id: string; calendarId?: string }[]) => {
        calendarStoreMock.events = events
        calendarStoreMock.syncFromRemote(events)
      },
    }),
  },
}))

vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: {
    getState: () => preferencesSyncMock,
  },
}))

vi.mock('@/app/lib/offline-queue', () => ({
  ReplayNotConfirmedError: class ReplayNotConfirmedError extends Error {},
  replay: vi.fn().mockResolvedValue([]),
  getPendingCount: vi.fn().mockResolvedValue(0),
  getAll: vi.fn().mockResolvedValue([]),
  // As the queue counts entries replay would send: pending and not held.
  queueCounts: (entries: { status: string; held?: string }[]) => ({
    pendingQueueCount: entries.filter((entry) => entry.status === 'pending' && !entry.held).length, failedQueueCount: 0, heldQueueCount: 0,
  }),
  getFailedCount: vi.fn().mockResolvedValue(0),
  getHeldCount: vi.fn().mockResolvedValue(0),
  onCountChange: vi.fn().mockReturnValue(() => {}),
  onEnqueue: vi.fn().mockReturnValue(() => {}),
  getStaleEntries: vi.fn().mockResolvedValue([]),
  remove: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/app/stores/use-toast-store', () => ({
  showErrorToast: vi.fn(),
}))

// A refused session token ends the session in the auth store (#1267); here only that it was asked to.
const refusal = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async () => true) }))
vi.mock('@/app/lib/sync-session-refusal', async (importOriginal) => ({ ...await importOriginal<object>(), ...refusal }))
const keptChanges = vi.hoisted(() => ({ dropReturnedKeptChange: vi.fn(async (_keptId: string) => {}) }))
vi.mock('@/app/lib/kept-changes', () => keptChanges)

function resetStore() {
  etebaseMock.state.account = {}
  etebaseMock.state.accountFingerprint = 'test-account'
  etebaseMock.state.syncEngine = null
  etebaseMock.state.offlineReplayBlocked = undefined
  etebaseMock.state.domainLoadState = { tasks: 'loaded', contacts: 'loaded', calendar: 'loaded', notes: 'loaded', preferences: 'unknown' }
  etebaseMock.state.reconcileCollections.mockReset().mockResolvedValue(undefined)
  etebaseMock.state.refreshCollection.mockReset().mockResolvedValue([])
  etebaseMock.state.replayQueuedMutation.mockReset()
  etebaseMock.state.moveItem.mockReset()
  calendarStoreMock.events = []
  calendarStoreMock.syncFromRemote.mockReset()
  preferencesSyncMock.loadFromRemote.mockClear()
  preferencesSyncMock.pushNow.mockClear()
  preferencesSyncMock.setRemoteItemUid.mockClear()
  useSyncStore.setState({
    syncStatus: 'synced',
    lastSyncedAt: null,
    isOnline: true,
    error: null,
    pendingQueueCount: 0,
    failedQueueCount: 0,
    partialLoad: false,
    partialLoadDomainCount: 0,
  })
}

/** Wait for all pending microtasks/promises to flush */
function flushPromises() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0))
}

describe('useSyncStore', () => {
  beforeEach(() => {
    resetStore()
  })

  it('counts one failure when an inner poll handles an error and the outer refresh completes', async () => {
    activityOutcome.mockClear()
    // An incomplete poll can deliver other collections and leave the engine synced.
    etebaseMock.state.syncEngine = {
      syncNow: vi.fn(async (report: (success: boolean) => void) => report(false)),
      getStatus: () => 'synced',
    }
    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(activityOutcome).toHaveBeenCalledOnce())
    expect(activityOutcome).toHaveBeenCalledWith(getAccountEpoch(), 'sync_failed')
    expect(useSyncStore.getState().syncStatus).toBe('synced')
  })

  it('keeps the previous timestamp and failure on a deferred manual snapshot until a genuine result arrives', async () => {
    activityOutcome.mockClear()
    const previous = new Date(12345)
    useSyncStore.setState({ syncStatus: 'error', error: 'Prior error', lastSyncedAt: previous })
    const refreshSnapshots = vi.fn().mockResolvedValueOnce('deferred').mockResolvedValueOnce(false)
    etebaseMock.state.syncEngine = Object.assign({ syncNow: vi.fn(), getStatus: () => 'synced' },
      { appliesSnapshots: true, refreshSnapshots })
    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
    expect(activityOutcome).not.toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ error: 'Prior error', lastSyncedAt: previous })
    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(activityOutcome).toHaveBeenCalledExactlyOnceWith(getAccountEpoch(), 'sync_failed'))
    expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'error', lastSyncedAt: previous })
  })

  it('setSyncStatus updates the status', () => {
    useSyncStore.getState().setSyncStatus('syncing')
    expect(useSyncStore.getState().syncStatus).toBe('syncing')
  })

  it('setOnline updates online state', () => {
    useSyncStore.getState().setOnline(false)
    expect(useSyncStore.getState().isOnline).toBe(false)
  })

  it('setError updates error state', () => {
    useSyncStore.getState().setError('Connection lost')
    expect(useSyncStore.getState().error).toBe('Connection lost')

    useSyncStore.getState().setError(null)
    expect(useSyncStore.getState().error).toBeNull()
  })

  it('simulateSyncCycle transitions synced→syncing→synced', async () => {
    expect(useSyncStore.getState().syncStatus).toBe('synced')

    useSyncStore.getState().simulateSyncCycle()
    expect(useSyncStore.getState().syncStatus).toBe('syncing')

    // The cycle uses dynamic imports and Promises — wait for them to resolve
    await flushPromises()
    expect(useSyncStore.getState().syncStatus).toBe('synced')
    expect(useSyncStore.getState().lastSyncedAt).toBeInstanceOf(Date)
    expect(preferencesSyncMock.loadFromRemote).toHaveBeenCalledTimes(1)
    expect(preferencesSyncMock.pushNow).not.toHaveBeenCalled()
  })

  it.each(['manual sync', 'online recovery'])('requests private link discovery after %s', async (trigger) => {
    const refresh = vi.fn()
    onTestFinished(bindNoteContactLinkSync({ refresh, reset: vi.fn(), moved: vi.fn() }))
    if (trigger === 'manual sync') {
      useSyncStore.getState().simulateSyncCycle()
    } else {
      onTestFinished(useSyncStore.getState().initializeSync())
      await flushPromises()
      useSyncStore.getState().setOnline(false)
      window.dispatchEvent(new Event('online'))
      expect(useSyncStore.getState().isOnline).toBe(true)
      await vi.waitFor(() => expect(etebaseMock.state.reconcileCollections).toHaveBeenCalled())
    }
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledExactlyOnceWith(getAccountEpoch()))
  })

  it('still runs the sync cycle on reconnect when the offline queue cannot be read (full disk)', async () => {
    // The store's own actions, wrapped so their calls and outcomes can be read; both run for real.
    const { replayOfflineQueue, simulateSyncCycle } = useSyncStore.getState()
    const replaySpy = vi.fn(replayOfflineQueue)
    const syncSpy = vi.fn(simulateSyncCycle)
    useSyncStore.setState({ replayOfflineQueue: replaySpy, simulateSyncCycle: syncSpy })
    onTestFinished(() => useSyncStore.setState({ replayOfflineQueue, simulateSyncCycle }))
    // The handler the store registers for the browser's online event, so its own promise can be read.
    const addListener = vi.spyOn(window, 'addEventListener')
    onTestFinished(useSyncStore.getState().initializeSync())
    const onOnline = addListener.mock.calls.find(([type]) => type === 'online')?.[1] as ((event: Event) => Promise<void>) | undefined
    addListener.mockRestore()
    expect(onOnline).toBeTypeOf('function')
    await flushPromises()
    // The queue read the replay starts with fails on storage (the queue module is mocked in this file).
    const storageError = new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    vi.mocked(getPendingCount).mockRejectedValueOnce(storageError)
    useSyncStore.getState().setOnline(false)

    await expect(onOnline!(new Event('online'))).resolves.toBeUndefined()

    expect(replaySpy.mock.settledResults).toEqual([{ type: 'rejected', value: storageError }])
    expect(syncSpy).toHaveBeenCalledOnce()
    expect(useSyncStore.getState().isOnline).toBe(true)
    // The sync cycle runs to its end, so it cannot reach into the next case.
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))
    await flushPromises()
  })

  it('keeps a failed engine poll visible after successful full domain refreshes', async () => {
    activityOutcome.mockClear()
    const previous = new Date('2026-01-01T00:00:00Z')
    useSyncStore.setState({ lastSyncedAt: previous })
    const getStatus = vi.fn(() => 'error')
    etebaseMock.state.syncEngine = { syncNow: vi.fn().mockResolvedValue(undefined), getStatus }
    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()

    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledTimes(4)
    expect(calendarStoreMock.syncFromRemote).toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'error', lastSyncedAt: previous, partialLoad: false })
    expect(useSyncStore.getState().error).toBeTruthy()
    expect(activityOutcome).toHaveBeenCalledExactlyOnceWith(getAccountEpoch(), 'sync_failed')

    getStatus.mockReturnValue('synced')
    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    expect(useSyncStore.getState().syncStatus).toBe('synced')
    expect(useSyncStore.getState().lastSyncedAt!.getTime()).toBeGreaterThan(previous.getTime())
    expect(useSyncStore.getState().error).toBeNull()
    expect(activityOutcome.mock.calls).toEqual([[getAccountEpoch(), 'sync_failed'], [getAccountEpoch(), 'success']])
  })

  it('never age-purges unconfirmed or checkpointed queue entries during sync', async () => {
    vi.mocked(getStaleEntries).mockResolvedValueOnce([{
      id: 'old-unconfirmed', type: 'move', collectionType: 'calendar',
      collectionUid: 'source', targetCollectionUid: 'target', itemUid: 'item-1',
      content: 'encrypted-at-rest-content', createdAt: 0, retryCount: 0,
      status: 'pending', accountFingerprint: 'test-account',
      replayPhase: 'target-confirmed', confirmedTargetUid: 'target-item',
    }])

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    expect(getStaleEntries).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('simulateSyncCycle does nothing when offline', () => {
    useSyncStore.getState().setOnline(false)
    useSyncStore.getState().simulateSyncCycle()

    // Should remain synced (not transition to syncing)
    expect(useSyncStore.getState().syncStatus).toBe('synced')
  })

  it('reports whether a sync cycle started or was skipped while offline or busy', async () => {
    useSyncStore.getState().setOnline(false)
    expect(useSyncStore.getState().simulateSyncCycle('background-recovery')).toBe(false)
    useSyncStore.getState().setOnline(true)

    let failReconcile!: (err: Error) => void
    etebaseMock.state.reconcileCollections.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      failReconcile = reject
    }))
    expect(useSyncStore.getState().simulateSyncCycle()).toBe(true)
    await flushPromises()
    // A scheduled attempt during the running refresh does not send another request.
    expect(useSyncStore.getState().simulateSyncCycle('background-recovery')).toBe(false)
    expect(etebaseMock.state.reconcileCollections).toHaveBeenCalledTimes(1)

    failReconcile(new Error('Collection discovery unavailable'))
    await flushPromises()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
    expect(useSyncStore.getState().simulateSyncCycle('background-recovery')).toBe(true)
    await flushPromises()
  })

  it('quietly cancels a manual sync cycle when the account epoch changes', async () => {
    let releaseReconcile!: () => void
    etebaseMock.state.reconcileCollections.mockImplementationOnce(() => new Promise<void>((resolve) => {
      releaseReconcile = resolve
    }))

    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    bumpAccountEpoch()
    useSyncStore.setState({ syncStatus: 'synced', error: null, lastSyncedAt: null })
    releaseReconcile()
    await flushPromises()
    await flushPromises()

    expect(etebaseMock.state.refreshCollection).not.toHaveBeenCalled()
    expect(preferencesSyncMock.loadFromRemote).not.toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ syncStatus: 'synced', error: null, lastSyncedAt: null })
  })

  it('supports offline→syncing→synced transition', async () => {
    // Go offline
    useSyncStore.getState().setSyncStatus('offline')
    useSyncStore.getState().setOnline(false)
    expect(useSyncStore.getState().syncStatus).toBe('offline')

    // Come back online
    useSyncStore.getState().setOnline(true)
    useSyncStore.getState().simulateSyncCycle()
    expect(useSyncStore.getState().syncStatus).toBe('syncing')

    await flushPromises()
    expect(useSyncStore.getState().syncStatus).toBe('synced')
  })

  it('reconciles collection deletion from another device before refreshing items', async () => {
    const syncNow = vi.fn().mockResolvedValue(undefined)
    etebaseMock.state.syncEngine = { syncNow, getStatus: () => 'synced' }

    useSyncStore.getState().simulateSyncCycle()

    await flushPromises()
    await flushPromises()
    expect(etebaseMock.state.reconcileCollections).toHaveBeenCalledTimes(1)
    expect(syncNow).toHaveBeenCalledTimes(1)
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledTimes(4)
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('tasks')
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('contacts')
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('calendar')
    expect(etebaseMock.state.refreshCollection).toHaveBeenCalledWith('notes')

    const reconcileOrder = etebaseMock.state.reconcileCollections.mock.invocationCallOrder[0]!
    const firstRefreshOrder = etebaseMock.state.refreshCollection.mock.invocationCallOrder[0]!
    expect(reconcileOrder).toBeLessThan(firstRefreshOrder)
  })

  it('publishes reloaded contacts with their unsupported properties through the real deserializer (#865)', async () => {
    // Contacts deserialize through the real core parser, so the mock cannot fabricate preservation.
    const actual = await vi.importActual<typeof import('@silentsuite/core')>('@silentsuite/core')
    const { serializeContact } = actual
    const core = await import('@silentsuite/core')
    vi.mocked(core.deserializeContact).mockImplementation(actual.deserializeContact)
    const extras = ['X-TESTA:testA', 'X-TestB:testB', 'item4.URL:https://example.invalid', 'item4.X-ABLabel:Site']
    const content = ['BEGIN:VCARD', 'VERSION:3.0', 'UID:reload-865', 'FN:John Doe', 'TEL;TYPE=cell:+1 234 567890', ...extras, 'REV:20261024T000000Z', 'END:VCARD'].join('\r\n')
    contactStoreMock.syncFromRemote.mockClear()
    etebaseMock.state.refreshCollection.mockImplementation(async (type: string) =>
      type === 'contacts' ? [{ uid: 'reload-item', collectionUid: 'contacts-1', revision: 'rev-1', content }] : [])

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(contactStoreMock.syncFromRemote).toHaveBeenCalledTimes(1))

    const published = contactStoreMock.syncFromRemote.mock.calls[0]![0] as import('@silentsuite/core').Contact[]
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ id: 'reload-item', listId: 'contacts-1', revision: 'rev-1', displayName: 'John Doe', unknownProperties: extras, [contactSource]: content })
    const edited = serializeContact({ ...published[0]!, displayName: 'John Q. Doe' })
    expect(edited).toContain('FN:John Q. Doe')
    expect(edited.split('\r\n').filter((line) => extras.includes(line))).toEqual(extras)
    vi.mocked(core.deserializeContact).mockReset()
  })

  it('skips an event or task that does not parse instead of failing the whole sync cycle', async () => {
    // The core parsers throw these for an item without DTSTART or without a VTODO.
    const core = await import('@silentsuite/core')
    vi.mocked(core.deserializeCalendarEvent).mockImplementation(((content: string) => {
      if (content.includes('Secret title')) throw new Error('VEVENT missing required DTSTART property')
      return { title: 'Kept' }
    }) as never)
    vi.mocked(core.deserializeTask).mockImplementation(((content: string) => {
      if (!content.includes('VTODO')) throw new Error('VCALENDAR contains no VTODO component')
      return { title: 'Kept task' }
    }) as never)
    const goodEvent = 'BEGIN:VEVENT DTSTART SUMMARY:Kept'
    const noDtstart = 'BEGIN:VEVENT UID:bad-event SUMMARY:Secret title'
    const goodTask = 'BEGIN:VTODO SUMMARY:Kept task'
    const noVtodo = 'BEGIN:VCALENDAR END:VCALENDAR'
    etebaseMock.state.refreshCollection.mockImplementation(async (type: string) => {
      if (type === 'calendar') return [
        { uid: 'item-bad', collectionUid: 'cal-1', content: noDtstart },
        { uid: 'item-good', collectionUid: 'cal-1', content: goodEvent },
      ]
      if (type === 'tasks') return [
        { uid: 'task-bad', collectionUid: 'list-1', content: noVtodo },
        { uid: 'task-good', collectionUid: 'list-1', content: goodTask },
      ]
      return []
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      useSyncStore.getState().simulateSyncCycle()
      await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

      expect(calendarStoreMock.syncFromRemote).toHaveBeenCalledTimes(1)
      expect(calendarStoreMock.events.map((event) => event.id)).toEqual(['item-good'])
      expect(preferencesSyncMock.loadFromRemote).toHaveBeenCalledTimes(1)
      // Only a count is reported: no uid, title or content of the bad item.
      const logged = JSON.stringify(warn.mock.calls)
      expect(logged).toMatch(/1 calendar/)
      expect(logged).toMatch(/1 tasks?/)
      expect(logged).not.toMatch(/bad-event|item-bad|task-bad|Secret title/)
    } finally {
      warn.mockRestore()
      vi.mocked(core.deserializeCalendarEvent).mockReset()
      vi.mocked(core.deserializeTask).mockReset()
    }
  })

  it('does not replace a domain store when that domain refresh failed', async () => {
    etebaseMock.state.refreshCollection.mockImplementation(async (type: string) => {
      if (type === 'calendar') {
        etebaseMock.state.domainLoadState = { ...etebaseMock.state.domainLoadState, calendar: 'failed' }
        return []
      }
      return []
    })
    calendarStoreMock.events = [{ id: 'existing', calendarId: 'cal-1' }]

    useSyncStore.getState().simulateSyncCycle()

    await flushPromises()
    await flushPromises()
    expect(calendarStoreMock.syncFromRemote).not.toHaveBeenCalled()
    expect(calendarStoreMock.events).toEqual([{ id: 'existing', calendarId: 'cal-1' }])
    expect(useSyncStore.getState().partialLoad).toBe(true)
    expect(useSyncStore.getState().partialLoadDomainCount).toBe(1)
  })

  it('ends the session when a replayed change is refused with 401, and the queue still sees the failure (#1267)', async () => {
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    etebaseMock.state.replayQueuedMutation.mockRejectedValue(unauthorized)
    refusal.endSessionOnSyncRefusal.mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    let seen: unknown
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const }
      seen = await executeMutation(entry as never, async () => {}).catch((err) => err)
      return [{ entry, success: false }]
    })

    await useSyncStore.getState().replayOfflineQueue()

    expect(seen).toBe(unauthorized)
    expect(refusal.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized)
  })

  it('leaves a later session alone when a request sent before it is refused with 401 (#1267)', async () => {
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    // The account changes while the request is out.
    etebaseMock.state.replayQueuedMutation.mockImplementationOnce(async () => {
      bumpAccountEpoch()
      throw unauthorized
    })
    refusal.endSessionOnSyncRefusal.mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    let seen: unknown
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const }
      seen = await executeMutation(entry as never, async () => {}).catch((err) => err)
      return []
    })

    await useSyncStore.getState().replayOfflineQueue().catch(() => {})

    expect(seen).toBe(unauthorized)
    expect(refusal.endSessionOnSyncRefusal).not.toHaveBeenCalled()
  })

  it('sends a change returned from being kept only after deleting its kept copy (#1267)', async () => {
    const order: string[] = []
    keptChanges.dropReturnedKeptChange.mockReset().mockImplementation(async (keptId) => { order.push(`drop ${keptId}`) })
    etebaseMock.state.replayQueuedMutation.mockImplementation(async () => {
      order.push('send')
      return { remoteMutationConfirmed: true }
    })
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const, keptId: 'kept-1' }
      await executeMutation(entry as never, async () => {})
      return [{ entry, success: true }]
    })

    await useSyncStore.getState().replayOfflineQueue()

    expect(order).toEqual(['drop kept-1', 'send'])
  })

  it('does not send a returned change whose kept copy could not be deleted, and spends no retry on it (#1267)', async () => {
    keptChanges.dropReturnedKeptChange.mockReset().mockRejectedValueOnce(new Error('synthetic storage failure'))
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    let seen: unknown
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = { id: 'queue-1', type: 'delete' as const, collectionType: 'tasks' as const, itemUid: 'task-1', createdAt: 1, retryCount: 0, status: 'pending' as const, keptId: 'kept-1' }
      seen = await executeMutation(entry as never, async () => {}).catch((err) => err)
      return [{ entry, success: false }]
    })

    await useSyncStore.getState().replayOfflineQueue()

    const { ReplayNotConfirmedError } = await import('@/app/lib/offline-queue')
    expect(seen).toBeInstanceOf(ReplayNotConfirmedError)
    expect(etebaseMock.state.replayQueuedMutation).not.toHaveBeenCalled()
  })

  it('ends the session when a manual sync cycle is refused with 401 (#1267)', async () => {
    const unauthorized = Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
    etebaseMock.state.reconcileCollections.mockRejectedValueOnce(unauthorized)
    refusal.endSessionOnSyncRefusal.mockClear()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(refusal.endSessionOnSyncRefusal).toHaveBeenCalledWith(unauthorized))
    errorSpy.mockRestore()
  })

  it('replays queued collection moves and remaps the calendar event id', async () => {
    etebaseMock.state.account = {}
    etebaseMock.state.replayQueuedMutation.mockResolvedValue({ remoteMutationConfirmed: true, itemUid: 'item-new' })
    calendarStoreMock.events = [{ id: 'item-old', calendarId: 'cal-a' }]
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    vi.mocked(replay).mockImplementationOnce(async (executeMutation) => {
      const entry = {
        id: 'queue-1',
        type: 'move' as const,
        collectionType: 'calendar' as const,
        collectionUid: 'cal-a',
        targetCollectionUid: 'cal-b',
        itemUid: 'item-old',
        content: 'VEVENT content',
        createdAt: 1,
        retryCount: 0,
        status: 'pending' as const,
      }
      const result = await executeMutation(entry)
      return [{ entry, success: true, itemUid: result.itemUid }]
    })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(1)

    expect(etebaseMock.state.replayQueuedMutation).toHaveBeenCalledWith(expect.objectContaining({ type: 'move', itemUid: 'item-old' }), expect.objectContaining({ accountFingerprint: 'test-account' }), undefined)
    expect(calendarStoreMock.syncFromRemote).toHaveBeenCalledWith([{ id: 'item-new', calendarId: 'cal-b' }])
  })

  // #748: a queued change could not be replayed while initial collection
  // discovery had failed; the cycle that recovers discovery replays it.
  it('replays the queue once reconcile recovers discovery and starts the SyncEngine, before refreshing', async () => {
    const syncNow = vi.fn().mockResolvedValue(undefined)
    etebaseMock.state.reconcileCollections.mockImplementationOnce(async () => {
      etebaseMock.state.syncEngine = { syncNow, getStatus: () => 'synced' }
    })
    vi.mocked(replay).mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    expect(replay).toHaveBeenCalledTimes(1)
    expect(replay).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ accountFingerprint: 'test-account' }))
    const replayOrder = vi.mocked(replay).mock.invocationCallOrder[0]!
    expect(etebaseMock.state.reconcileCollections.mock.invocationCallOrder[0]!).toBeLessThan(replayOrder)
    expect(replayOrder).toBeLessThan(syncNow.mock.invocationCallOrder[0]!)
    expect(replayOrder).toBeLessThan(etebaseMock.state.refreshCollection.mock.invocationCallOrder[0]!)
  })

  it('quietly cancels the recovery cycle when the account epoch changes during its replay', async () => {
    const syncNow = vi.fn().mockResolvedValue(undefined)
    etebaseMock.state.reconcileCollections.mockImplementationOnce(async () => {
      etebaseMock.state.syncEngine = { syncNow, getStatus: () => 'synced' }
    })
    vi.mocked(replay).mockClear()
    vi.mocked(getPendingCount).mockResolvedValueOnce(1)
    vi.mocked(replay).mockImplementationOnce(async () => {
      bumpAccountEpoch()
      return []
    })

    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    await flushPromises()
    await flushPromises()

    expect(replay).toHaveBeenCalledTimes(1)
    expect(syncNow).not.toHaveBeenCalled()
    expect(etebaseMock.state.refreshCollection).not.toHaveBeenCalled()
    expect(preferencesSyncMock.loadFromRemote).not.toHaveBeenCalled()
    expect(useSyncStore.getState()).toMatchObject({ error: null, lastSyncedAt: null })
  })

  // Guard: a steady-state cycle (engine already running) does not replay, so a
  // manual sync never spends retry budget beyond the existing replay callers.
  it('does not replay the queue from a cycle whose SyncEngine was already running', async () => {
    etebaseMock.state.syncEngine = { syncNow: vi.fn().mockResolvedValue(undefined), getStatus: () => 'synced' }
    vi.mocked(replay).mockClear()
    vi.mocked(getPendingCount).mockResolvedValue(1)

    try {
      useSyncStore.getState().simulateSyncCycle()
      await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))
      expect(replay).not.toHaveBeenCalled()
    } finally {
      vi.mocked(getPendingCount).mockResolvedValue(0)
    }
  })
})

// ── WEB-07 review follow-up: snapshot marks follow the store write ──
// Retry publishes 'loaded' for a recovered domain inside refreshCollection,
// while a slower sibling refresh is still in flight. Export readiness must not
// see that domain as ready until its items have reached the UI store.

describe('simulateSyncCycle marks a domain snapshot only after its store write (WEB-07)', () => {
  beforeEach(() => {
    resetStore()
    useDomainSnapshotStore.setState({ appliedEpoch: {} })
  })

  it('does not mark a recovered domain while a sibling refresh is still running', async () => {
    let releaseCalendar!: (items: unknown[]) => void
    etebaseMock.state.refreshCollection.mockImplementation((type: string) =>
      type === 'calendar' ? new Promise((resolve) => { releaseCalendar = resolve }) : Promise.resolve([]),
    )

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(releaseCalendar).toBeTypeOf('function'))
    await flushPromises()

    expect(useDomainSnapshotStore.getState().appliedEpoch).toEqual({})

    releaseCalendar([])
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    const epoch = getAccountEpoch()
    expect(useDomainSnapshotStore.getState().appliedEpoch).toEqual({ tasks: epoch, contacts: epoch, calendar: epoch })
  })

  it('does not mark a domain whose refresh did not load', async () => {
    etebaseMock.state.domainLoadState = { ...etebaseMock.state.domainLoadState, contacts: 'failed' }

    useSyncStore.getState().simulateSyncCycle()
    await vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'))

    expect(useDomainSnapshotStore.getState().appliedEpoch.contacts).toBeUndefined()
    expect(useDomainSnapshotStore.getState().appliedEpoch.tasks).toBe(getAccountEpoch())
  })
})

// A note save that fails while the browser says it is online is queued, and no online event
// follows to send it: the tab owes the queue a replay while a note edit waits (a successful poll,
// at most three times per such save, and Sync now).
describe('a replay owed by a note save that failed while the browser was online', () => {
  /** The queue tells every enqueue listener the sync store registered of a new entry. */
  const enqueued = (entry: EnqueuedEntry) => {
    for (const [listener] of vi.mocked(onEnqueue).mock.calls) listener(entry)
  }
  const engine = () => ({
    syncNow: vi.fn().mockResolvedValue(undefined),
    syncOnReturn: vi.fn(async (observe: (success: boolean) => void) => observe(true)),
    getStatus: () => 'synced',
  })
  const noteSaveFailsOnline = () => enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })
  const noteEntry = { type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1', status: 'pending' } as QueueEntry
  const calendarEntry = { type: 'update', collectionType: 'calendar', itemUid: 'event-1', status: 'pending' } as QueueEntry
  /** What waits in the queue: `notes` note edits replay would send, and `others` changes of other apps. */
  const waiting = (notes: number, others = 0) => {
    vi.mocked(getPendingCount).mockResolvedValue(notes + others)
    vi.mocked(getAll).mockResolvedValue([...Array(notes).fill(noteEntry), ...Array(others).fill(calendarEntry)])
  }
  /** Replay sends the waiting note edit: the server accepts it, and `others` changes of other apps still wait. */
  const replaySends = (others = 0) => vi.mocked(replay).mockImplementationOnce(async () => {
    waiting(0, others)
    return [{ entry: noteEntry, success: true }] satisfies ReplayResult[]
  })
  /** Replay reaches no server: the edit stays waiting, as after a network error mid-replay. */
  const replayFails = () => vi.mocked(replay).mockImplementation(async () => [{ entry: noteEntry, success: false, error: 'Network request failed' }])
  const synced = () => vi.waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('synced'), { timeout: 5000 })
  /** A press of Sync now: a browser task of its own, after whatever ran before it. */
  const syncNow = async () => {
    await flushPromises()
    useSyncStore.getState().simulateSyncCycle()
    await synced()
  }
  const poll = () => replayAfterServerAnswered(getAccountEpoch())
  /** Waits for the end of a sync cycle: each loads preferences once, near its end. */
  const cycleEnds = async (before: number) => {
    await vi.waitFor(() => expect(preferencesSyncMock.loadFromRemote.mock.calls.length).toBeGreaterThan(before), { timeout: 5000 })
    await flushPromises()
  }

  beforeEach(async () => {
    resetStore()
    _resetOwedReplayForTests()
    vi.mocked(replay).mockReset().mockResolvedValue([])
    vi.mocked(getPendingCount).mockReset().mockResolvedValue(0)
    vi.mocked(getAll).mockReset().mockResolvedValue([])
    vi.mocked(remove).mockClear()
    vi.mocked(onEnqueue).mockClear()
    onTestFinished(useSyncStore.getState().initializeSync())
    // The store's own count reads at start end before a case sets the queue it reads.
    await flushPromises()
    vi.mocked(getPendingCount).mockClear()
  })

  afterEach(async () => {
    // A refresh a case started (the one after an automatic send) ends before the next case.
    await vi.waitFor(() => expect(isFullRefreshPending(getAccountEpoch())).toBe(false), { timeout: 5000 })
    _resetOwedReplayForTests()
    vi.mocked(replay).mockReset().mockResolvedValue([])
    vi.mocked(getPendingCount).mockReset().mockResolvedValue(0)
    vi.mocked(getAll).mockReset().mockResolvedValue([])
    vi.unstubAllGlobals()
  })

  it('sends the waiting edit at the next successful poll', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replaySends()

    await expect(poll()).resolves.toBe(1)
    expect(replay).toHaveBeenCalledExactlyOnceWith(expect.any(Function), expect.objectContaining({ accountFingerprint: 'test-account' }))
  })

  it('does not replay at a poll when no note save failed while online', async () => {
    // Something waits (an edit queued offline, which the online event sends), but nothing is owed.
    waiting(1, 1)
    await expect(poll()).resolves.toBe(0)
    // Calendar, tasks and contacts keep their behavior: only a note save sets the mark.
    enqueued({ type: 'update', collectionType: 'calendar', itemUid: 'event-1' })
    await expect(poll()).resolves.toBe(0)
    expect(replay).not.toHaveBeenCalled()
  })

  it('owes nothing for a note save queued while the browser says it is offline', async () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: false })
    noteSaveFailsOnline()
    vi.unstubAllGlobals()
    waiting(1)

    await expect(poll()).resolves.toBe(0)
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).not.toHaveBeenCalled()
  })

  it.each(['Sync now', 'a poll'])('owes nothing for a note record that replay never sends, such as refused text kept here (%s first)', async (first) => {
    noteSaveFailsOnline()
    vi.mocked(getPendingCount).mockResolvedValue(1)
    vi.mocked(getAll).mockResolvedValue([{ ...noteEntry, held: 'base-changed' }, calendarEntry])
    etebaseMock.state.syncEngine = engine()

    if (first === 'Sync now') await syncNow()
    await expect(poll()).resolves.toBe(0)
    await syncNow()
    // Nor does the calendar change waiting beside it get sent.
    expect(replay).not.toHaveBeenCalled()
  })

  it('a refresh started right after another replay does not replay again; a later press does', async () => {
    etebaseMock.state.syncEngine = engine()
    noteSaveFailsOnline()
    waiting(1)
    replayFails()

    // As after a page start, an engine recovery or a banner's Retry: a replay, then a refresh.
    await useSyncStore.getState().replayOfflineQueue()
    useSyncStore.getState().simulateSyncCycle()
    await synced()
    expect(replay).toHaveBeenCalledOnce()

    await syncNow()
    expect(replay).toHaveBeenCalledTimes(2)
  })

  it('sends at most three times automatically while the edit still waits; Sync now still sends it', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replayFails()

    for (let n = 0; n < 5; n++) await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(3)

    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).toHaveBeenCalledTimes(4)
    // Nothing in the trigger removes or changes a queue entry.
    expect(remove).not.toHaveBeenCalled()
  })

  it('allows three more automatic sends after another note save fails while online', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)

    noteSaveFailsOnline()
    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(6)
  })

  it('Sync now presses do not use the automatic sends', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    await syncNow()
    expect(replay).toHaveBeenCalledTimes(2)

    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(5)
  })

  it('Sync now sends the waiting edit before it refreshes', async () => {
    const running = engine()
    etebaseMock.state.syncEngine = running
    noteSaveFailsOnline()
    waiting(1)
    replaySends()

    await syncNow()

    expect(replay).toHaveBeenCalledOnce()
    const replayOrder = vi.mocked(replay).mock.invocationCallOrder[0]!
    expect(replayOrder).toBeLessThan(running.syncNow.mock.invocationCallOrder[0]!)
    expect(replayOrder).toBeLessThan(etebaseMock.state.refreshCollection.mock.invocationCallOrder[0]!)
  })

  it.each([undefined, false])('Sync now without a failed online note save does not replay (offline copy state %s)', async (blocked) => {
    etebaseMock.state.syncEngine = engine()
    etebaseMock.state.offlineReplayBlocked = blocked
    waiting(1)
    await syncNow()
    expect(replay).not.toHaveBeenCalled()
  })

  it.each(['foreground', 'background-recovery'] as const)('a %s cycle does not replay for the mark, before or after the cap', async (source) => {
    const running = engine()
    etebaseMock.state.syncEngine = running
    noteSaveFailsOnline()
    waiting(1)
    replayFails()

    for (let round = 0; round < 2; round++) {
      const before = preferencesSyncMock.loadFromRemote.mock.calls.length
      useSyncStore.getState().simulateSyncCycle(source)
      await cycleEnds(before)
      expect(source === 'foreground' ? running.syncOnReturn : running.syncNow).toHaveBeenCalledTimes(round + 1)
      expect(replay).not.toHaveBeenCalled()
      // Spend the automatic sends: the second round runs after the cap.
      if (round === 0) for (let n = 0; n < 3; n++) await poll()
      vi.mocked(replay).mockClear()
    }
  })

  it('the refresh after a confirmed automatic send lists it and does not replay again', async () => {
    const running = engine()
    etebaseMock.state.syncEngine = running
    noteSaveFailsOnline()
    // Two note edits wait; the replay sends one.
    waiting(2)
    vi.mocked(replay).mockImplementationOnce(async () => {
      waiting(1)
      return [{ entry: noteEntry, success: true }, { entry: noteEntry, success: false, error: 'Network request failed' }]
    })

    await expect(poll()).resolves.toBe(1)
    await vi.waitFor(() => expect(running.syncNow).toHaveBeenCalledOnce(), { timeout: 5000 })
    await synced()
    expect(replay).toHaveBeenCalledOnce()
  })

  it('the refresh after a reconnect replays once, as before', async () => {
    etebaseMock.state.syncEngine = engine()
    noteSaveFailsOnline()
    waiting(1)
    replayFails()

    useSyncStore.getState().setOnline(false)
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(etebaseMock.state.reconcileCollections).toHaveBeenCalled(), { timeout: 5000 })
    await synced()
    expect(replay).toHaveBeenCalledOnce()
  })

  it('forgets the owed replay once no note edit waits, while other apps\' changes still wait', async () => {
    noteSaveFailsOnline()
    waiting(1, 1)
    replaySends(1)
    await expect(poll()).resolves.toBe(1)

    // The calendar change, and an edit queued later by another path, are not owed a replay.
    waiting(1, 1)
    await expect(poll()).resolves.toBe(0)
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).toHaveBeenCalledOnce()
  })

  it('forgets the owed replay when another replay finds nothing waiting', async () => {
    noteSaveFailsOnline()
    // The online event, a page start or another tab sent it first.
    waiting(0)
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    waiting(1)
    await expect(poll()).resolves.toBe(0)
    expect(replay).not.toHaveBeenCalled()
  })

  it('a replay that throws leaves the edit waiting and spends one automatic send', async () => {
    noteSaveFailsOnline()
    waiting(1)
    vi.mocked(replay).mockRejectedValue(new Error('IndexedDB closed'))

    for (let n = 0; n < 4; n++) await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(3)
    expect(remove).not.toHaveBeenCalled()

    // Still owed: Sync now tries again.
    vi.mocked(replay).mockReset().mockResolvedValue([])
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).toHaveBeenCalledOnce()
  })

  it('a queue that cannot be read sends nothing and spends one automatic send', async () => {
    noteSaveFailsOnline()
    vi.mocked(getPendingCount).mockResolvedValue(1)
    vi.mocked(getAll).mockRejectedValue(new DOMException('The quota has been exceeded.', 'QuotaExceededError'))

    for (let n = 0; n < 4; n++) await expect(poll()).resolves.toBe(0)
    expect(getAll).toHaveBeenCalledTimes(3)
    expect(replay).not.toHaveBeenCalled()
  })

  it('keeps the owed replay when the queue after a replay cannot be read', async () => {
    noteSaveFailsOnline()
    waiting(1)
    vi.mocked(getAll).mockResolvedValueOnce([noteEntry]).mockRejectedValueOnce(new Error('IndexedDB closed')).mockResolvedValue([noteEntry])
    replayFails()

    await expect(poll()).resolves.toBe(0)
    await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(2)
  })

  it('keeps the mark of a note save that fails online while a replay reads the queue', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    // The read after the replay finds no note edit just before another failed save queues one.
    vi.mocked(getAll).mockResolvedValueOnce([noteEntry]).mockImplementationOnce(async () => {
      noteSaveFailsOnline()
      return []
    }).mockResolvedValue([noteEntry])
    await poll()
    expect(replay).toHaveBeenCalledOnce()

    // That save is owed three automatic sends of its own.
    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(4)
  })

  it('runs one automatic send at a time in this tab, and Sync now waits for it', async () => {
    etebaseMock.state.syncEngine = engine()
    noteSaveFailsOnline()
    waiting(1)
    let finish!: () => void
    vi.mocked(replay).mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve([]) }))

    const first = poll()
    await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce(), { timeout: 5000 })
    await expect(poll()).resolves.toBe(0)
    useSyncStore.getState().simulateSyncCycle()
    await flushPromises()
    expect(replay).toHaveBeenCalledOnce()
    finish()
    await expect(first).resolves.toBe(0)
    await synced()
    expect(replay).toHaveBeenCalledOnce()
  })

  it('does not send automatically while a full refresh runs, and spends nothing then', async () => {
    etebaseMock.state.syncEngine = engine()
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    let release!: () => void
    etebaseMock.state.reconcileCollections.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve }))
    useSyncStore.getState().simulateSyncCycle('foreground')
    await vi.waitFor(() => expect(etebaseMock.state.reconcileCollections).toHaveBeenCalled(), { timeout: 5000 })

    await expect(poll()).resolves.toBe(0)
    expect(replay).not.toHaveBeenCalled()
    const before = preferencesSyncMock.loadFromRemote.mock.calls.length
    release()
    await cycleEnds(before)

    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)
  })

  it('belongs to one account epoch: after sign-out or an account switch nothing replays for it', async () => {
    noteSaveFailsOnline()
    waiting(1)
    bumpAccountEpoch()

    await expect(poll()).resolves.toBe(0)
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).not.toHaveBeenCalled()
  })

  it('waits while an offline start still has to discover permissions, without spending a send', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    etebaseMock.state.offlineReplayBlocked = true
    await expect(poll()).resolves.toBe(0)
    useSyncStore.setState({ isOnline: false })
    await expect(poll()).resolves.toBe(0)
    expect(replay).not.toHaveBeenCalled()

    useSyncStore.setState({ isOnline: true })
    etebaseMock.state.offlineReplayBlocked = false
    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)
  })

  // The banner's Retry of a held note edit, or more typing that joins it, makes the edit one replay
  // sends again. With the browser online no online event follows, so it is owed as a failed save is.
  it('a Retry of a held note edit owes three automatic sends, and Sync now sends it after them', async () => {
    heldEditRetried('notes', getAccountEpoch())
    waiting(1)
    replayFails()

    for (let n = 0; n < 4; n++) await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(3)
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).toHaveBeenCalledTimes(4)
  })

  it('a Retry of a held note edit gives three automatic sends again once they were spent', async () => {
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)

    heldEditRetried('notes', getAccountEpoch())
    for (let n = 0; n < 4; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(6)
  })

  it.each([
    ['with the browser offline', () => {
      vi.stubGlobal('navigator', { ...navigator, onLine: false })
      heldEditRetried('notes', getAccountEpoch())
      vi.unstubAllGlobals()
    }],
    ['of a calendar, task or contact record', () => {
      for (const type of ['calendar', 'tasks', 'contacts'] as const) heldEditRetried(type, getAccountEpoch())
    }],
    ['for an earlier account epoch', () => {
      const accountEpoch = getAccountEpoch()
      bumpAccountEpoch()
      heldEditRetried('notes', accountEpoch)
    }],
  ])('a Retry %s owes nothing', async (_case, retry) => {
    retry()
    waiting(1)
    replayFails()

    await expect(poll()).resolves.toBe(0)
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).not.toHaveBeenCalled()
  })

  // A Retry that started before the account changed ends after a failed save of the new account owed sends.
  it('a Retry for an earlier account epoch leaves the sends the current one owes', async () => {
    const earlier = getAccountEpoch()
    bumpAccountEpoch()
    noteSaveFailsOnline()
    waiting(1)
    replayFails()

    heldEditRetried('notes', earlier)
    await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(1)
  })

  // A replay can end with a note edit still waiting: it could not reach the server, or a newer save
  // replaced the edit it read. No online event follows it either, so the tab owes the queue more.
  const pageStart = () => useSyncStore.getState().replayOfflineQueue()
  const reconnect = async () => {
    useSyncStore.getState().setOnline(false)
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(isFullRefreshPending(getAccountEpoch())).toBe(false), { timeout: 5000 })
  }

  it.each([['page start', pageStart], ['reconnect', reconnect]] as const)('a %s that leaves a note edit waiting owes three automatic sends, and Sync now sends it after them', async (_case, start) => {
    etebaseMock.state.syncEngine = engine()
    waiting(1)
    replayFails()
    await start()
    expect(replay).toHaveBeenCalledTimes(1)

    for (let n = 0; n < 5; n++) await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(4)
    await syncNow()
    expect(replay).toHaveBeenCalledTimes(5)
    // Neither gives automatic sends back.
    await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(5)
  })

  it.each([['reconnect', 3, reconnect], ['replay of another trigger, such as a Retry in the banner', 0, pageStart]] as const)('once the automatic sends were spent, a %s that leaves the edit waiting allows %i more', async (_case, more, start) => {
    etebaseMock.state.syncEngine = engine()
    noteSaveFailsOnline()
    waiting(1)
    replayFails()
    for (let n = 0; n < 5; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)

    await start()
    expect(replay).toHaveBeenCalledTimes(4)
    for (let n = 0; n < 5; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(4 + more)
  })

  /** Each replay leaves the one note record at the next `rev`, with `retryCount` failed tries counted. */
  const replayMovesRecordOn = (retryCount: (rev: number) => number) => {
    const record = (rev: number) => ({ ...noteEntry, id: 'record-1', rev, retryCount: retryCount(rev) }) as QueueEntry
    let rev = 1
    vi.mocked(getPendingCount).mockResolvedValue(1)
    vi.mocked(getAll).mockImplementation(async () => [record(rev)])
    vi.mocked(replay).mockImplementation(async () => {
      const entry = record(rev)
      rev += 1
      return [{ entry, success: false, error: 'Sealed custody changed during replay' }]
    })
  }

  it('a newer save that replaced the edit while a replay ran gives three automatic sends again', async () => {
    noteSaveFailsOnline()
    replayMovesRecordOn(() => 0)
    for (let n = 0; n < 5; n++) await expect(poll()).resolves.toBe(0)
    expect(replay).toHaveBeenCalledTimes(5)

    // The replays that follow leave the record as it is.
    replayFails()
    for (let n = 0; n < 5; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(8)
  })

  it('another note whose edit waits at another revision gives no automatic sends back', async () => {
    noteSaveFailsOnline()
    const tried = { ...noteEntry, id: 'record-1', rev: 1, retryCount: 0 } as QueueEntry
    vi.mocked(getPendingCount).mockResolvedValue(2)
    vi.mocked(getAll).mockResolvedValue([tried, { ...tried, id: 'record-2', itemUid: 'note-2', rev: 4 }])
    vi.mocked(replay).mockResolvedValue([{ entry: tried, success: false, error: 'Network request failed' }])
    for (let n = 0; n < 5; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)
  })

  it('a failed try counted on the record gives no automatic sends back', async () => {
    noteSaveFailsOnline()
    replayMovesRecordOn((rev) => rev - 1)
    for (let n = 0; n < 5; n++) await poll()
    expect(replay).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['only a calendar change still waits', () => waiting(0, 1)],
    ['the note edit was held', () => { vi.mocked(getAll).mockResolvedValue([{ ...noteEntry, held: 'base-changed' }]) }],
    ['the queue cannot be read', () => { vi.mocked(getAll).mockRejectedValueOnce(new Error('IndexedDB closed')) }],
    ['the browser went offline', () => { vi.stubGlobal('navigator', { ...navigator, onLine: false }) }],
    ['the account changed', () => { bumpAccountEpoch() }],
  ] as const)('owes nothing after a replay when %s', async (_case, during) => {
    waiting(1, 1)
    vi.mocked(replay).mockImplementationOnce(async () => {
      during()
      return [{ entry: noteEntry, success: false, error: 'Network request failed' }]
    })
    await expect(pageStart()).resolves.toBe(0)
    vi.unstubAllGlobals()

    waiting(1)
    await expect(poll()).resolves.toBe(0)
    etebaseMock.state.syncEngine = engine()
    await syncNow()
    expect(replay).toHaveBeenCalledOnce()
  })
})

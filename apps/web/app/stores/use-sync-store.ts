'use client'

import { offlineGeneration } from '@/app/lib/offline-generation'
import { recordActivity, recordSyncOutcome } from '@/app/lib/sync-activity'
import { ACTIVITY_DOMAINS, DOMAIN_FAILURES } from '@/app/lib/activity-log'
import { create } from 'zustand'
import type { SyncStatus } from '@silentsuite/core'
import { replay, getAll, getHeldCount, getPendingCount, getFailedCount, onCountChange, onEnqueue, queueCounts, ReplayNotConfirmedError, type ConfirmedRemoteMutation, type EnqueuedEntry, type QueueEntry, type OfflineQueueAccountGuard, type ReplayCheckpoint, type ReplayResult } from '@/app/lib/offline-queue'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { logger } from '@/app/lib/logger'
import { contactSource } from '@/app/lib/contact-source'
import { parseRemoteItems } from '@/app/lib/parse-remote-items'
import { requestNoteContactLinkRefresh } from '@/app/lib/note-contact-links/trigger'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { allowsAndroidQueueReplay, isAndroidBundle } from '@/app/lib/android-bundle'
import { androidDomainVisible, captureAndroidNotesAccess, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import { endSessionOnSyncRefusal } from '@/app/lib/sync-session-refusal'
import { startTabOnlyLeaveGuard } from '@/app/lib/tab-only-changes'

async function captureQueueGuard(replaying = false): Promise<OfflineQueueAccountGuard> {
  const accountEpoch = getAccountEpoch()
  const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
  assertCurrentAccountEpoch(accountEpoch)
  const { account, accountFingerprint, offlineReplayBlocked } = useEtebaseStore.getState()
  if (replaying && offlineReplayBlocked) throw new AccountBoundaryChangedError()
  if (!account || !accountFingerprint) throw new AccountBoundaryChangedError()
  return { accountEpoch, accountFingerprint }
}

async function readQueueCounts(guard: OfflineQueueAccountGuard) {
  const [pendingQueueCount, failedQueueCount, heldQueueCount] = await Promise.all([
    getPendingCount(guard), getFailedCount(guard), getHeldCount(guard),
  ])
  assertCurrentAccountEpoch(guard.accountEpoch)
  return { pendingQueueCount, failedQueueCount, heldQueueCount }
}

/** Deletes the kept copy of a returned change; when that fails, the change is not sent this time. */
async function dropKeptCopy(keptId: string): Promise<void> {
  try {
    await (await import('@/app/lib/kept-changes')).dropReturnedKeptChange(keptId)
  } catch {
    throw new ReplayNotConfirmedError('The kept copy of a returned change could not be deleted')
  }
}

let reconnectEpoch: number | null = null
let activeManualSync: { epoch: number; foreground: boolean } | null = null

/** A full refresh already owns connected calendar discovery as well as the poll. */
export function isFullRefreshPending(epoch: number) {
  return reconnectEpoch === epoch || (activeManualSync?.epoch === epoch && !activeManualSync.foreground)
}

let activePollRecovery: { epoch: number; promise: Promise<void> } | null = null

export function runPollRecovery(epoch: number, recover: () => Promise<void>) {
  if (!useSyncStore.getState().isOnline || activeManualSync?.epoch === epoch || activePollRecovery?.epoch === epoch) return
  const operation = {
    epoch,
    promise: recover().catch((err) => {
      if (!(err instanceof AccountBoundaryChangedError)) {
        logger.warn('[sync-store] Background recovery failed', getSafeErrorDetails(err))
      }
    }),
  }
  activePollRecovery = operation
  void operation.promise.then(() => {
    if (activePollRecovery === operation) activePollRecovery = null
  })
}

const engineRecoveryReplays = new WeakMap<object, Promise<number>>()

/** The recovered-engine watcher and a full refresh share a single queue replay. */
export function replayAfterEngineRecovery(engine: object, accountEpoch: number, startupReplay?: Promise<number>) {
  const existing = engineRecoveryReplays.get(engine)
  if (existing) return existing
  const replay = (async () => {
    try {
      await startupReplay
      assertCurrentAccountEpoch(accountEpoch)
      const store = useSyncStore.getState()
      if (store.isOnline) return await store.replayOfflineQueue()
    } catch (err) {
      if (!(err instanceof AccountBoundaryChangedError)) {
        logger.warn('[sync-store] Offline queue replay after collection recovery failed', getSafeErrorDetails(err))
      }
    }
    return 0
  })()
  engineRecoveryReplays.set(engine, replay)
  return replay
}

/**
 * A note save that fails while the browser says it is online is queued, and no online event
 * follows to send it. This tab then owes the queue a replay while a note edit waits in it: each
 * successful poll replays, at most AUTOMATIC_REPLAYS times, and so does a full refresh with no
 * source (Sync now). Another such failed change in Notes, a held note edit made one replay
 * sends again (heldEditRetried), or a replay that left a note edit waiting (settleAfterReplay)
 * allows that many again. In memory and for one account epoch; a page start replays anyway.
 */
const AUTOMATIC_REPLAYS = 3
let owedReplay: { accountEpoch: number; automaticLeft: number } | null = null
let automaticReplay: Promise<number> | null = null
/**
 * True from the end of a replay of this store until the next task. A full refresh started then
 * follows that replay (after a reconnect, a page start, an engine recovery, a banner's Retry or an
 * automatic send) and does not replay again for the mark.
 */
let replayJustEnded = false

function markReplayEnded() {
  replayJustEnded = true
  setTimeout(() => { replayJustEnded = false }, 0)
}

function owesReplay(collectionType: EnqueuedEntry['collectionType'], accountEpoch: number) {
  // A change queued while the browser says it is offline waits for the online event, as before.
  if (collectionType !== 'notes' || typeof navigator === 'undefined' || !navigator.onLine || !isCurrentAccountEpoch(accountEpoch)) return
  owedReplay = { accountEpoch, automaticLeft: AUTOMATIC_REPLAYS }
}

function noteQueuedWhileOnline(entry: EnqueuedEntry) {
  owesReplay(entry.collectionType, getAccountEpoch())
}

/**
 * A held note edit was made one replay sends again, by the banner's Retry or by more typing that
 * joined it. With the browser online no online event follows, so a replay that then loses its
 * connection would leave it waiting with nothing owed: this tab owes the queue a replay, as after
 * a note save that failed online. Only for a note edit, with the browser online, in `accountEpoch`
 * while it is current.
 */
export function heldEditRetried(collectionType: EnqueuedEntry['collectionType'], accountEpoch: number) {
  owesReplay(collectionType, accountEpoch)
}

function replayOwed(accountEpoch: number) {
  return owedReplay !== null && owedReplay.accountEpoch === accountEpoch && isCurrentAccountEpoch(accountEpoch)
}

/** The note edits in this account's queue that replay would send. Other apps' changes do not count. */
async function waitingNoteEdits(guard: OfflineQueueAccountGuard): Promise<QueueEntry[]> {
  const entries = await getAll(guard)
  assertCurrentAccountEpoch(guard.accountEpoch)
  return entries.filter((entry) => entry.collectionType === 'notes' && queueCounts([entry]).pendingQueueCount > 0)
}

async function noteEditWaits(guard: OfflineQueueAccountGuard): Promise<boolean> {
  return (await waitingNoteEdits(guard)).length > 0
}

/** Forgets the owed replay `owed` once no note edit waits, unless a later one took its place. */
function forgetOwedReplay(owed: typeof owedReplay) {
  if (owedReplay === owed) owedReplay = null
}

/**
 * After a replay: forgets the owed replay once no note edit waits that replay would send. While one
 * still waits, no online event follows to send it, so this tab owes the queue the automatic replays:
 * - when a newer save replaced an edit this replay tried to send (another `rev`, and no failed try
 *   counted on it): that send was overtaken, it did not fail;
 * - when nothing was owed, or this replay belongs to a reconnect.
 * Otherwise a replay that failed is spent. A queue that cannot be read changes nothing.
 */
async function settleAfterReplay(guard: OfflineQueueAccountGuard, owed: typeof owedReplay, results: ReplayResult[]) {
  try {
    const waiting = await waitingNoteEdits(guard)
    if (waiting.length === 0) {
      forgetOwedReplay(owed)
      return
    }
    const overtaken = results.some(({ entry }) => waiting.some((now) => now.id === entry.id && now.rev !== entry.rev && now.retryCount === 0))
    if (overtaken || !replayOwed(guard.accountEpoch) || reconnectEpoch === guard.accountEpoch) owesReplay('notes', guard.accountEpoch)
  } catch (err) {
    if (!(err instanceof AccountBoundaryChangedError)) logger.warn('[sync-store] Failed to read the queue after a replay', getSafeErrorDetails(err))
  }
}

/**
 * After a successful poll: the server answers again, so a replay owed by a note save that failed
 * while online runs once, with no Sync now and no reload, then a full refresh lists what it sent.
 * Each run spends one of the automatic replays before it reads the queue, so a replay or a read
 * that throws, or a replay that confirms nothing, still counts. One run at a time in this tab, and
 * none while a full refresh or a reconnect replays. Resolves to how many it confirmed.
 */
export function replayAfterServerAnswered(accountEpoch: number, active: () => boolean = () => true): Promise<number> {
  const owed = owedReplay
  if (automaticReplay || !owed || !replayOwed(accountEpoch) || owed.automaticLeft <= 0 || !useSyncStore.getState().isOnline
    || reconnectEpoch === accountEpoch || activeManualSync?.epoch === accountEpoch) {
    return Promise.resolve(0)
  }
  const run = (async () => {
    try {
      const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
      if (owedReplay !== owed || !replayOwed(accountEpoch) || owed.automaticLeft <= 0) return 0
      // As every replay caller: not while an offline start still has to discover permissions.
      if (useEtebaseStore.getState().offlineReplayBlocked === true || !useSyncStore.getState().isOnline) return 0
      owed.automaticLeft -= 1
      const guard = await captureQueueGuard(true)
      // A record that never replays (refused note text kept here) owes nothing.
      if (!await noteEditWaits(guard)) {
        if (owedReplay === owed) owedReplay = null
        return 0
      }
      const confirmed = await useSyncStore.getState().replayOfflineQueue()
      // Lists what it sent, as after the other replays; that refresh does not replay again.
      if (confirmed > 0 && active() && isCurrentAccountEpoch(accountEpoch)) useSyncStore.getState().simulateSyncCycle()
      return confirmed
    } catch (err) {
      if (!(err instanceof AccountBoundaryChangedError)) {
        logger.warn('[sync-store] Offline queue replay after a successful poll failed', getSafeErrorDetails(err))
      }
      return 0
    }
  })()
  automaticReplay = run
  void run.finally(() => {
    if (automaticReplay === run) automaticReplay = null
  })
  return run
}

export function _resetOwedReplayForTests() {
  owedReplay = null
  automaticReplay = null
  replayJustEnded = false
}

interface SyncState {
  syncStatus: SyncStatus
  lastSyncedAt: Date | null
  isOnline: boolean
  error: string | null
  pendingQueueCount: number
  failedQueueCount: number
  /** Held and legacy records (#744): never sent until the user acts, so never "synced". */
  heldQueueCount: number
  partialLoad: boolean
  partialLoadDomainCount: number
}

interface SyncActions {
  setSyncStatus: (status: SyncStatus) => void
  setLastSynced: (date: Date) => void
  setOnline: (online: boolean) => void
  setError: (error: string | null) => void
  setPartialLoad: (partial: boolean, domainCount?: number) => void
  initializeSync: () => () => void
  /**
   * Trigger a real sync cycle via the SyncEngine.
   * Falls back to a brief visual indicator if no SyncEngine is available.
   * Returns false when skipped because the browser is offline or a cycle is already running.
   */
  simulateSyncCycle: (source?: 'background-recovery' | 'foreground', current?: () => boolean) => boolean
  /** Replay queued offline mutations. Resolves to how many were confirmed remotely. */
  replayOfflineQueue: () => Promise<number>
}

export const useSyncStore = create<SyncState & SyncActions>((set, get) => ({
  syncStatus: 'synced',
  lastSyncedAt: null,
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  error: null,
  pendingQueueCount: 0,
  failedQueueCount: 0,
  heldQueueCount: 0,
  partialLoad: false,
  partialLoadDomainCount: 0,

  setSyncStatus: (status) => set({ syncStatus: status }),
  setLastSynced: (date) => set({ lastSyncedAt: date }),
  setOnline: (online) => set({ isOnline: online }),
  setError: (error) => set({ error }),
  setPartialLoad: (partial, domainCount = 0) => set({ partialLoad: partial, partialLoadDomainCount: partial ? domainCount : 0 }),

  initializeSync: () => {
    startTabOnlyLeaveGuard(useSyncStore)

    const reconnect = async (epoch: number) => {
      // A local copy can open without discovery. Reconcile ownership first
      // on reconnect, including when an older engine is already running.
      try {
        if (offlineGeneration()) {
          const { useEtebaseStore } = await import('./use-etebase-store')
          if (!isCurrentAccountEpoch(epoch)) return
          if (useEtebaseStore.getState().offlineReplayBlocked !== undefined) {
            get().simulateSyncCycle('background-recovery')
            return
          }
        }
      } catch { /* Ordinary reconnect still works without local storage. */ }
      // Replay offline queue before regular sync. A queue that cannot be read or written
      // (a full disk) keeps its changes for a later replay and does not stop the sync.
      try {
        await get().replayOfflineQueue()
      } catch (err) {
        logger.warn('[sync-store] Offline queue replay on reconnect failed', getSafeErrorDetails(err))
      }
      if (isCurrentAccountEpoch(epoch)) get().simulateSyncCycle()
    }

    const handleOnline = async () => {
      const epoch = getAccountEpoch()
      set({ isOnline: true })
      if (reconnectEpoch === epoch) return
      reconnectEpoch = epoch
      try {
        await reconnect(epoch)
      } finally {
        if (reconnectEpoch === epoch) reconnectEpoch = null
      }
    }

    const handleOffline = () => {
      set({ isOnline: false, syncStatus: 'offline', error: null })
    }

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    let disposed = false

    // Subscribe to queue changes and refresh counts for the active account only.
    const refreshCounts = async () => {
      try {
        const guard = await captureQueueGuard()
        const counts = await readQueueCounts(guard)
        assertCurrentAccountEpoch(guard.accountEpoch)
        if (disposed) return
        set(counts)
      } catch (err) {
        if (!(err instanceof AccountBoundaryChangedError)) logger.warn('[sync-store] Failed to refresh queue counts', getSafeErrorDetails(err))
      }
    }
    const unsubQueue = onCountChange(() => { void refreshCounts() })
    const unsubEnqueue = onEnqueue(noteQueuedWhileOnline)

    void refreshCounts()

    // The restored account does not exist yet when this runs, so the read above
    // cannot see its queue: read the counts again once an account is published.
    let unsubAccount: (() => void) | null = null
    void import('@/app/stores/use-etebase-store').then(({ useEtebaseStore }) => {
      if (disposed) return
      unsubAccount = useEtebaseStore.subscribe((state, prev) => {
        if (state.domainLoadState !== prev.domainLoadState && state.accountFingerprint) {
          for (const domain of ACTIVITY_DOMAINS) {
            if (state.domainLoadState[domain] === 'failed' && prev.domainLoadState[domain] !== 'failed') {
              recordActivity(getAccountEpoch(), DOMAIN_FAILURES[domain])
            }
          }
        }
        if (state.account && state.accountFingerprint && (state.accountFingerprint !== prev.accountFingerprint || !prev.account)) {
          void refreshCounts()
        }
      })
      void refreshCounts()
    }).catch((err) => logger.warn('[sync-store] Failed to watch the account for queue counts', getSafeErrorDetails(err)))

    // Set initial state. Mutations queued by a previous session are replayed
    // by SyncProvider once the Etebase session has been restored.
    if (navigator.onLine) {
      set({ isOnline: true })
    } else {
      set({ syncStatus: 'offline', isOnline: false })
    }

    return () => {
      disposed = true
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      unsubQueue()
      unsubEnqueue()
      unsubAccount?.()
    }
  },

  replayOfflineQueue: async () => {
    try {
    const desktopAuth = isDesktopBundle ? (await import('@/app/stores/use-auth-store')).useAuthStore : null
    if (desktopAuth && !desktopAuth.getState().canWrite()) return 0
    const guard = await captureQueueGuard(true)
    if (isAndroidBundle && !allowsAndroidQueueReplay(guard.accountEpoch, guard.accountFingerprint)) return 0
    const owed = replayOwed(guard.accountEpoch) ? owedReplay : null
    const count = await getPendingCount(guard)
    assertCurrentAccountEpoch(guard.accountEpoch)
    if (count === 0) {
      forgetOwedReplay(owed)
      return 0
    }

    logger.log(`[sync-store] Replaying ${count} queued offline mutations...`)

    const executeMutation = (entry: QueueEntry, checkpoint: ReplayCheckpoint): Promise<ConfirmedRemoteMutation | null> => {
      const notesAccess = captureAndroidNotesAccess(entry.collectionType, guard.accountFingerprint)
      return runAndroidDomainWrite<ConfirmedRemoteMutation | null>(entry.collectionType, null, async () => {
        const { useEtebaseStore } = await import('@/app/stores/use-etebase-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        if (!notesAccess()) return null
        const etebase = useEtebaseStore.getState()
        if (!etebase.account || etebase.accountFingerprint !== guard.accountFingerprint
          || (desktopAuth && !desktopAuth.getState().canWrite())) throw new AccountBoundaryChangedError()
        // A change returned from being kept is sent only once its kept copy is gone (#1267).
        if (entry.keptId) await dropKeptCopy(entry.keptId)
        try {
          const result = await etebase.replayQueuedMutation(entry, guard, checkpoint)
          if (result && etebase.offlineReplayBlocked === false && entry.type !== 'replica-intent') {
            result.beforeAcknowledgement = () => etebase.retireOfflineBase(entry.collectionType, guard)
          }
          return result
        } catch (err) {
          // A refused session token (401) ends the session, keeping the queue (#1267), while it is
          // still the session this request was sent for.
          if (isCurrentAccountEpoch(guard.accountEpoch)) void endSessionOnSyncRefusal(err)
          throw err
        }
      })
    }

    const results = await replay(executeMutation, guard)
    assertCurrentAccountEpoch(guard.accountEpoch)

    // Replace tempIds in domain stores for successful creates, and old item IDs
    // for successful collection moves that recreate the Etebase item.
    for (const result of results) {
      assertCurrentAccountEpoch(guard.accountEpoch)
      if (!result.success || !result.itemUid) continue

      const { collectionType } = result.entry
      const oldId = result.entry.type === 'create' ? result.entry.tempId : result.entry.type === 'move' ? result.entry.itemUid : undefined
      const targetCollectionUid = result.entry.type === 'move' ? result.entry.targetCollectionUid : undefined
      if (!oldId) continue

      if (collectionType === 'tasks') {
        const { useTaskStore } = await import('@/app/stores/use-task-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        useTaskStore.getState().syncFromRemote(
          useTaskStore.getState().tasks.map((t) =>
            t.id === oldId ? { ...t, id: result.itemUid!, listId: targetCollectionUid ?? t.listId } : t,
          ),
        )
      } else if (collectionType === 'contacts') {
        const { useContactStore } = await import('@/app/stores/use-contact-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        useContactStore.getState().syncFromRemote(
          useContactStore.getState().contacts.map((c) =>
            c.id === oldId ? { ...c, id: result.itemUid!, listId: targetCollectionUid ?? c.listId } : c,
          ),
        )
      } else if (collectionType === 'calendar') {
        const { useCalendarStore } = await import('@/app/stores/use-calendar-store')
        assertCurrentAccountEpoch(guard.accountEpoch)
        useCalendarStore.getState().syncFromRemote(
          useCalendarStore.getState().events.map((e) =>
            e.id === oldId ? { ...e, id: result.itemUid!, calendarId: targetCollectionUid ?? e.calendarId } : e,
          ),
        )
      }
    }

    await settleAfterReplay(guard, owed, results)
    assertCurrentAccountEpoch(guard.accountEpoch)
    const succeeded = results.filter((r) => r.success).length
    const failed = results.filter((r) => !r.success).length
    logger.log(`[sync-store] Queue replay done: ${succeeded} succeeded, ${failed} failed`)
    return succeeded
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError) return 0
      throw err
    } finally {
      markReplayEnded()
    }
  },

  simulateSyncCycle: (source, current) => {
    const accountEpoch = getAccountEpoch()
    const afterReplay = replayJustEnded
    const { isOnline, syncStatus: previousStatus } = get()
    if (!isOnline || activeManualSync?.epoch === accountEpoch) return false
    const foreground = source === 'foreground'
    activeManualSync = { epoch: accountEpoch, foreground }

    if (!foreground) set({ syncStatus: 'syncing' })

    // Full refresh: re-fetch all collections from the server and update stores
    Promise.all([
      import('@/app/stores/use-etebase-store'),
      import('@silentsuite/core'),
    ]).then(async ([{ useEtebaseStore }, core]) => {
      if (activePollRecovery?.epoch === accountEpoch) await activePollRecovery.promise
      assertCurrentAccountEpoch(accountEpoch)
      if (!get().isOnline || (current && !current())) return
      const etebase = useEtebaseStore.getState()
      const accountFingerprint = etebase.accountFingerprint
      if (!etebase.account || !accountFingerprint) throw new AccountBoundaryChangedError()
      const guard = { accountEpoch, accountFingerprint }

      // First reconcile collection membership so manual sync notices calendars,
      // task lists, or address books deleted or created on another device.
      const syncEngineBeforeReconcile = etebase.syncEngine
      await etebase.reconcileCollections()
      assertCurrentAccountEpoch(accountEpoch)
      if (current && !current()) return
      const reconciledEtebase = useEtebaseStore.getState()
      if (reconciledEtebase.accountFingerprint !== accountFingerprint) throw new AccountBoundaryChangedError()

      // If reconciliation recovered the engine, finish its replay before
      // reading domain snapshots. Without a provider, this call owns the replay.
      // A cycle of a running engine with no source (Sync now) also replays while a note
      // save that failed online is owed one and a note edit waits, unless it follows a replay of
      // this store or permissions are still to be discovered. A replay of the poll already
      // running is awaited. A queue that cannot be read owes nothing, as before.
      const engine = reconciledEtebase.syncEngine
      let owed = !source && !afterReplay && replayOwed(accountEpoch) && reconciledEtebase.offlineReplayBlocked !== true
      if (owed && !automaticReplay) {
        const mark = owedReplay
        const waits = await noteEditWaits(guard).catch(() => null)
        assertCurrentAccountEpoch(accountEpoch)
        if (waits === false) forgetOwedReplay(mark)
        owed = waits === true
      }
      if (engine && syncEngineBeforeReconcile && ((source && reconciledEtebase.offlineReplayBlocked === false) || owed)) {
        await (automaticReplay ?? get().replayOfflineQueue().catch(() => 0))
        assertCurrentAccountEpoch(accountEpoch)
      } else if (engine && (!syncEngineBeforeReconcile || engineRecoveryReplays.has(engine))) {
        await replayAfterEngineRecovery(engine, accountEpoch)
        assertCurrentAccountEpoch(accountEpoch)
        if (useEtebaseStore.getState().accountFingerprint !== accountFingerprint) throw new AccountBoundaryChangedError()
      }

      if (current && !current()) return
      // Then run the SyncEngine poll to advance stokens for active collections.
      // syncNow only calls the result observer for a terminal poll.
      let pollSucceeded: boolean | 'deferred' | undefined = foreground ? 'deferred' : undefined
      let pollStatus: SyncStatus | 'rejected' | undefined
      if (engine) {
        try {
          if (foreground || (engine.appliesSnapshots && source === 'background-recovery' && reconciledEtebase.offlineReplayBlocked === false)) {
            // A newly started engine already polled using the restored cursors.
            const observe = (success: boolean) => { pollSucceeded = success }
            if (!syncEngineBeforeReconcile) pollSucceeded = engine.getStatus() === 'synced'
            else if (foreground) await engine.syncOnReturn(observe)
            else await engine.syncNow(observe)
          } else if (engine.appliesSnapshots) pollSucceeded = await engine.refreshSnapshots()
          else await engine.syncNow((success: boolean) => { pollSucceeded = success })
          pollStatus = engine.getStatus()
        } catch (err) {
          assertCurrentAccountEpoch(accountEpoch)
          logger.error('SyncStore', 'SyncEngine.syncNow() failed', err)
          void endSessionOnSyncRefusal(err)
          pollStatus = 'rejected'
          pollSucceeded = false
        }
        assertCurrentAccountEpoch(accountEpoch)
        if (pollStatus === 'error' || pollStatus === 'rejected') {
          set({ syncStatus: 'error', error: 'Sync error occurred' })
        }
      }

      // Visibility already refreshes connected calendars independently.
      if (!foreground) {
        const { refreshConnectedCalendars } = await import('./connected-calendars')
        await refreshConnectedCalendars()
        assertCurrentAccountEpoch(accountEpoch)
      }

      const { usePreferencesSyncStore } = await import('@/app/stores/use-preferences-sync-store')
      let partialDomainCount = 0
      if (!engine?.appliesSnapshots) {
        const notesAccess = captureAndroidNotesAccess('notes', accountFingerprint)
        // Then refresh every collection of each type from the server
        const [taskItems, contactItems, eventItems, noteItems] = await Promise.all([
          androidDomainVisible('tasks') ? reconciledEtebase.refreshCollection('tasks') : Promise.resolve([]),
          androidDomainVisible('contacts') ? reconciledEtebase.refreshCollection('contacts') : Promise.resolve([]),
          androidDomainVisible('calendar') ? reconciledEtebase.refreshCollection('calendar') : Promise.resolve([]),
          androidDomainVisible('notes') ? reconciledEtebase.refreshCollection('notes') : Promise.resolve([]),
        ])
        assertCurrentAccountEpoch(accountEpoch)

        // Push fresh data into stores
        const { useTaskStore } = await import('@/app/stores/use-task-store')
        const { useContactStore } = await import('@/app/stores/use-contact-store')
        const { useCalendarStore } = await import('@/app/stores/use-calendar-store')
        const { useNoteStore } = await import('@/app/stores/use-note-store')
        const { useDomainSnapshotStore } = await import('@/app/stores/use-domain-snapshot-store')
        assertCurrentAccountEpoch(accountEpoch)

        const refreshedEtebase = useEtebaseStore.getState()
        const domainLoadState = refreshedEtebase.domainLoadState
        const tasks = parseRemoteItems('tasks', taskItems, (item) => {
          const task = core.deserializeTask(item.content)
          return { ...task, id: item.uid, listId: item.collectionUid }
        })
        if (androidDomainVisible('tasks') && domainLoadState.tasks === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useTaskStore.getState().syncFromRemote(tasks)
          useDomainSnapshotStore.getState().markApplied('tasks', accountEpoch)
        } else if (androidDomainVisible('tasks')) {
          partialDomainCount += 1
        }

        const contacts = contactItems.map((item) => {
          const contact = core.deserializeContact(item.content)
          // Content and revision are paired from the same SDK item (#744).
          return { ...contact, id: item.uid, listId: item.collectionUid, revision: item.revision, [contactSource]: item.content }
        })
        if (androidDomainVisible('contacts') && domainLoadState.contacts === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useContactStore.getState().syncFromRemote(contacts)
          useDomainSnapshotStore.getState().markApplied('contacts', accountEpoch)
        } else if (androidDomainVisible('contacts')) {
          partialDomainCount += 1
        }

        const events = parseRemoteItems('calendar', eventItems, (item) => {
          const event = core.deserializeCalendarEvent(item.content)
          return { ...event, id: item.uid, calendarId: item.collectionUid, ...(item.revision ? { revision: item.revision } : {}) }
        })
        if (androidDomainVisible('calendar') && domainLoadState.calendar === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useCalendarStore.getState().syncFromRemote(events)
          useDomainSnapshotStore.getState().markApplied('calendar', accountEpoch)
        } else if (androidDomainVisible('calendar')) {
          partialDomainCount += 1
        }

        const notes = noteItems.map((item) => ({ ...core.noteFromEtebaseItem(item.uid, item.content, item.meta, item.collectionUid), revision: item.revision }))
        if (notesAccess() && domainLoadState.notes === 'loaded') {
          assertCurrentAccountEpoch(accountEpoch)
          useNoteStore.getState().syncFromRemote(notes)
        } else if (androidDomainVisible('notes')) {
          partialDomainCount += 1
        }

      }

      try {
        await usePreferencesSyncStore.getState().loadFromRemote()
        assertCurrentAccountEpoch(accountEpoch)
      } catch (err) {
        assertCurrentAccountEpoch(accountEpoch)
        logger.warn('[sync-store] Preferences refresh failed during sync cycle', getSafeErrorDetails(err))
      }

      requestNoteContactLinkRefresh(accountEpoch)

      // Refresh counts to ensure UI is accurate after sync
      const { pendingQueueCount: pc, failedQueueCount: fc, heldQueueCount: hc } = await readQueueCounts(guard)
      assertCurrentAccountEpoch(guard.accountEpoch)
      if (engine?.appliesSnapshots) {
        partialDomainCount = Object.entries(useEtebaseStore.getState().domainLoadState)
          .filter(([type, status]) => type !== 'preferences' && androidDomainVisible(type) && status !== 'loaded').length
      }
      if (pollSucceeded === 'deferred') {
        const status = previousStatus === 'syncing' ? engine.getStatus() : previousStatus
        set({ syncStatus: status, pendingQueueCount: pc, failedQueueCount: fc, heldQueueCount: hc,
          partialLoad: partialDomainCount > 0, partialLoadDomainCount: partialDomainCount })
        return
      }
      const currentEngineStatus = engine?.getStatus()
      const engineFailed = (engine?.appliesSnapshots && pollSucceeded === false) || pollStatus === 'rejected' || currentEngineStatus === 'error'
        || (pollStatus === 'error' && currentEngineStatus !== 'synced')
      const refreshFailed = pollSucceeded === false || pollStatus === 'error' || pollStatus === 'rejected'
      recordSyncOutcome(accountEpoch, refreshFailed ? 'sync_failed' : 'success')
      set({
        ...(engineFailed
          ? { syncStatus: 'error', error: 'Sync error occurred' }
          : { syncStatus: 'synced', lastSyncedAt: new Date(), error: null }),
        pendingQueueCount: pc,
        failedQueueCount: fc,
        heldQueueCount: hc,
        partialLoad: partialDomainCount > 0,
        partialLoadDomainCount: partialDomainCount,
      })
    }).catch((err) => {
      if (err instanceof AccountBoundaryChangedError) return
      try { assertCurrentAccountEpoch(accountEpoch) } catch { return }
      recordSyncOutcome(accountEpoch, 'sync_failed')
      console.error('[sync-store] Manual sync failed', getSafeErrorDetails(err))
      // A refused session token (401) ends the session, keeping local changes (#1267).
      void endSessionOnSyncRefusal(err)
      set({ syncStatus: 'error', error: 'Sync failed' })
      const isOnline = get().isOnline
      if (!source) {
        showErrorToast(isOnline ? 'Sync failed. Check your connection.' : 'Sync failed. Retrying...')
      }
    }).finally(() => {
      if (activeManualSync?.epoch === accountEpoch) activeManualSync = null
    })
    return true
  },
}))

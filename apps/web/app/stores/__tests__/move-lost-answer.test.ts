// @vitest-environment node
// The pinned Etebase SDK and libsodium reject byte arrays from the jsdom realm, so this file runs in
// node like the web744 suites.
import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, getAll, holdQueueForSessionEnd, insertIfNoOutstanding, onEnqueue, replay, type EnqueuedEntry, type QueueEntry } from '@/app/lib/offline-queue'
import { isOfflineToastQuietFor } from '@/app/lib/offline-save-notice'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { failCommits } from '@/app/lib/__tests__/idb-commit-failure'
import { installLocks } from '@/app/lib/__tests__/web-locks-test-utils'
import { serializeCalendarEvent, type CalendarEvent } from '@silentsuite/core'
import { bindNoteContactLinkSync } from '@/app/lib/note-contact-links/trigger'

// Set before any module reads it (the sync store captures it at load); restored after the file.
const onLineDescriptor = vi.hoisted(() => {
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
  return original
})
afterAll(() => {
  if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
  else delete (globalThis.navigator as any).onLine
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { useEtebaseStore } from '../use-etebase-store'
import { markNoteObligation, resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useCalendarStore } from '../use-calendar-store'
import { useSyncStore } from '../use-sync-store'
import { useAuthStore } from '../use-auth-store'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
  respond,
} from './web744-sdk-fixture'

/**
 * A move creates the copy in the target and then deletes the source. When the server applies
 * that delete but its answer is lost (a 5xx from a proxy), the move keeps the copy and queues the
 * source delete, as an offline move does; only a definite refusal takes the copy back. Synthetic
 * data only.
 */

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title'
const BASE_BODY = 'BASE BODY R0'
const NOTE_MOVE_FAILED = 'Failed to move note. Please try again.'
const NOTE_MOVE_UNCONFIRMED = 'Move not confirmed: the note may be in both notebooks. Check after the next sync.'
const EVENT_MOVE_UNCONFIRMED = 'Move not confirmed: the event may be in both calendars. Check after the next sync.'
const EVENT_RESTORED = 'Couldn\'t delete "event" because it changed after you deleted it. It\'s been restored.'

/** What the server holds for one item: its text, 'deleted' for a tombstone, or 'absent'. */
async function serverState(account: any, collection: any, uid: string): Promise<string> {
  const response = await account.getCollectionManager().getItemManager(collection).list()
  const found = response.data.find((candidate: any) => candidate.uid === uid)
  if (!found) return 'absent'
  if (found.isDeleted) return 'deleted'
  return new TextDecoder().decode(await found.getContent())
}

async function liveTexts(account: any, collection: any): Promise<string[]> {
  const response = await account.getCollectionManager().getItemManager(collection).list()
  const live = response.data.filter((candidate: any) => !candidate.isDeleted)
  return Promise.all(live.map(async (candidate: any) => new TextDecoder().decode(await candidate.getContent())))
}

/** The items the server holds live in `collection`. */
async function liveItems(account: any, collection: any): Promise<any[]> {
  const response = await account.getCollectionManager().getItemManager(collection).list()
  return response.data.filter((candidate: any) => !candidate.isDeleted)
}

/** Another device deletes the item at the revision it holds. */
async function peerDeletes(account: any, collection: any, item: any) {
  const peer = item._clone()
  peer.delete()
  await account.getCollectionManager().getItemManager(collection).transaction([peer])
}

async function peerWrites(account: any, collection: any, item: any, body: string) {
  const peer = item._clone()
  await peer.setContent(body)
  await account.getCollectionManager().getItemManager(collection).transaction([peer])
}

/** A request path as the fixture matches it: no leading or trailing slash. */
const requestPath = (url: string) => new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent).join('/')

const isWriteTo = (collection: any) => (method: string, path: string) => (
  method === 'post' && path.includes(collection.uid) && (path.endsWith('item/transaction') || path.endsWith('item/batch'))
)

const queued = (entries: QueueEntry[]) => entries.map((entry) => [entry.type, entry.collectionUid, entry.itemUid, entry.expectedEtag])

function calendarEvent(calendarId: string, title = 'Planning'): CalendarEvent {
  return {
    id: 'event-move',
    uid: 'vevent-move',
    title,
    description: '',
    location: '',
    startDate: new Date('2026-06-01T09:00:00Z'),
    endDate: new Date('2026-06-01T09:30:00Z'),
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [],
    calendarId,
    created: new Date('2026-06-01T08:00:00Z'),
    updated: new Date('2026-06-01T08:00:00Z'),
  } as CalendarEvent
}

describe('a move whose answer is lost keeps the copy', () => {
  const originalRequest = EtebaseRequest.default
  const originalReplay = useSyncStore.getState().replayOfflineQueue
  let server: ReferenceServer
  let replayRuns: Promise<number>[]
  let queuedAtReplay: QueueEntry[][]
  let offlineToasts: EnqueuedEntry[]

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    toastMock.showErrorToast.mockReset()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
    // Every queue replay a move starts is recorded with the queue it starts from.
    replayRuns = []
    queuedAtReplay = []
    useSyncStore.setState({
      replayOfflineQueue: () => {
        const run = getAll(queueGuard()).then((entries) => {
          queuedAtReplay.push(entries)
          return originalReplay()
        })
        replayRuns.push(run)
        return run
      },
    })
    // Each queued change the shared "Saved offline" toast would show, as OfflineToast.tsx decides it.
    offlineToasts = []
    onEnqueue((entry) => {
      if (!isOfflineToastQuietFor(entry)) offlineToasts.push(entry)
    })
  })

  afterEach(async () => {
    await Promise.allSettled(replayRuns)
    useSyncStore.setState({ replayOfflineQueue: originalReplay })
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
    useCalendarStore.setState({ events: [] })
    useBirthdayMarkerStore.setState({ snapshot: null } as any)
  })

  /** One replay started by the move, finished. */
  async function startedReplay() {
    await vi.waitFor(() => expect(replayRuns).toHaveLength(1))
    await Promise.all(replayRuns)
  }

  async function replayAll() {
    const guard = queueGuard()
    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
  }

  /**
   * The first write to `collection` (a transaction or a batch) after `skip` earlier ones is answered
   * with `status`, or fails as a lost connection for 'network'. With `applied`, the server applies
   * it first, as when a proxy loses the server's answer.
   */
  function answerFirstWrite(collection: any, status: number | 'network', applied: boolean, skip = 0): string[] {
    const sent: string[] = []
    let earlier = 0
    const matches = isWriteTo(collection)
    EtebaseRequest.default = async (url: string, options: any) => {
      const method = String(options?.method ?? 'get').toLowerCase()
      if (sent.length === 0 && matches(method, requestPath(url)) && earlier++ === skip) {
        sent.push(applied ? `applied ${(await server.handle(url, options)).status}` : 'not applied')
        if (status === 'network') throw new TypeError('Network request failed')
        return respond(status, { detail: `Answer ${status}` })
      }
      return server.handle(url, options)
    }
    return sent
  }

  function answerNormally() {
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
  }

  /** The statuses the server gave to writes to `collection`, in the order they were answered. */
  function recordWrites(collection: any): number[] {
    const statuses: number[] = []
    const matches = isWriteTo(collection)
    EtebaseRequest.default = async (url: string, options: any) => {
      const response = await server.handle(url, options)
      if (matches(String(options?.method ?? 'get').toLowerCase(), requestPath(url))) statuses.push(response.status)
      return response
    }
    return statuses
  }

  async function shownNote() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
    const target = await account.getCollectionManager().create('etebase.md.note', { name: 'Target', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    server.seed(target, [])
    const { collections } = useEtebaseStore.getState()
    useEtebaseStore.setState({ collections: { ...collections, notes: [...collections.notes, target] } } as any)
    useNotebookStore.setState((state: any) => ({ lists: [...state.lists, { id: target.uid, name: 'Target', color: '#fff', visible: true, accessLevel: 2 }] }))
    return { account, collection, item, target }
  }

  async function shownEvent() {
    const { account } = await makeSavedNote('unused', '')
    const collectionManager = account.getCollectionManager()
    const source = await collectionManager.create('etebase.vevent', { name: 'Calendar', mtime: 1 }, '')
    source.encryptedCollection.__markSaved()
    const target = await collectionManager.create('etebase.vevent', { name: 'Target calendar', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    const event = calendarEvent(source.uid)
    const content = serializeCalendarEvent(event)
    const item = await collectionManager.getItemManager(source).create({ mtime: 1 }, content)
    item.encryptedItem.__markSaved()
    server.seed(source, [item])
    server.seed(target, [])
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useEtebaseStore.setState({
      account,
      accountFingerprint: FINGERPRINT,
      collections: { calendar: [source, target], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([[item.uid, item]]),
      itemTypeMap: new Map([[item.uid, 'calendar']]),
      itemCollectionMap: new Map([[item.uid, source.uid]]),
      domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
      isInitialized: true,
      syncEngine: null,
    } as any)
    // Neither calendar is a Birthdays calendar: its markers were read for this account.
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: FINGERPRINT, activeIds: [], retiredIds: [] } } as any)
    useCalendarStore.setState({ events: [{ ...event, id: item.uid }] })
    return { account, source, target, item, event, content }
  }

  describe('note moves', () => {
    /**
     * moveItem used to take the copy back at its own revision after any error that was not
     * offline, so a source delete applied on the server left the note in neither notebook.
     */
    it.each([502, 500, 504])('keeps the note in the target when the source delete lands but answers %i, and finishes the move at once', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      // Precondition: the source delete reached the server and was applied there.
      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      // The note's text is still live, in the target notebook.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).not.toBeNull()
      expect(useNoteStore.getState().notes.map((note) => [note.id, note.notebookId])).toEqual([[moved, target.uid]])
      // The source delete was queued at the revision the move was authorized at and sent at once;
      // replay finds it already deleted and records it as done, with no toast.
      await startedReplay()
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([503, 500])('keeps the copy when the source delete answers %i without landing, and deletes the source at once', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).not.toBeNull()
      // No reconnect and no replay of the test's own: the move sends the queued delete itself.
      await startedReplay()
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    // The queued delete is sent at once while online, so "Saved offline, will sync when connected" would be wrong.
    it.each([
      [502, true],
      [503, false],
    ])('a source delete that answers %i (applied: %s) online shows no Saved offline toast', async (status, applied) => {
      const { collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, applied)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()
      await startedReplay()

      // Preconditions: the move kept the copy and queued the source delete.
      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      expect(moved).not.toBeNull()
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(offlineToasts).toEqual([])
      // The move lets go of the note: a delete of it queued later shows the toast.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      expect(offlineToasts).toEqual([{ type: 'delete', collectionType: 'notes', itemUid: item.uid }])
    })

    it('a source delete that loses its connection still shows the Saved offline toast', async () => {
      const { collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 'network', false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(moved).not.toBeNull()
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect((await getAll(queueGuard())).map((entry) => entry.movedCopy)).toEqual([{ collectionUid: target.uid, itemUid: moved }])
      expect(replayRuns).toEqual([])
      expect(offlineToasts).toEqual([{ type: 'delete', collectionType: 'notes', itemUid: item.uid }])
    })

    // A 409 (a source changed after the move was authorized) is web744-destructive.test.ts's own test.
    it.each([403, 404])('takes the copy back when the source delete is refused with %i', async (status) => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, status, false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(moved).toBeNull()
      expect(await liveTexts(account, target)).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_FAILED]])
    })

    it.each([
      [502, true],
      [502, false],
      [500, true],
    ])('an obligated note whose source delete answers %i (applied: %s) keeps both, queues nothing and says so', async (status, applied) => {
      const { account, collection, item, target } = await shownNote()
      // An owed reconciliation (#744 section 5): its source delete may never be queued.
      markNoteObligation(item.uid)
      const sourceWrites = answerFirstWrite(collection, status, applied)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      // The copy is not taken back: a duplicate is possible here, a loss is not.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(applied ? 'deleted' : BASE_BODY)
      expect(moved).toBeNull()
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
      expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([item.uid])
    })

    it('an obligated note whose source delete lands but loses its connection stays in the target', async () => {
      const { account, collection, item, target } = await shownNote()
      markNoteObligation(item.uid)
      const sourceWrites = answerFirstWrite(collection, 'network', true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      // Precondition: the source delete reached the server and was applied there.
      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      // Before, the copy was taken back and the note was in neither notebook.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).toBeNull()
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    // The queue refuses the source delete while another entry for the note waits, and the delete may have landed.
    it.each([true, false])('a note with a change already waiting whose source delete loses its connection (applied: %s) keeps both and says so', async (applied) => {
      const { account, collection, item, target } = await shownNote()
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      const sourceWrites = answerFirstWrite(collection, 'network', applied)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      answerNormally()

      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      expect(await serverState(account, collection, item.uid)).toBe(applied ? 'deleted' : BASE_BODY)
      // Before, the copy was taken back, and a delete that had landed left the note in neither notebook.
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(moved).toBeNull()
      const waiting = await getAll(queueGuard())
      expect(queued(waiting)).toEqual([['delete', collection.uid, item.uid, item.etag]])
      expect(waiting[0]!.movedCopy).toBeUndefined()
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it.each([
      ['a 502 that did not land', 'server'],
      ['a network error', 'offline'],
    ])('a full disk while queuing the source delete after %s keeps both and says so', async (_label, answer) => {
      const { account, collection, item, target } = await shownNote()
      let sourceWrites: string[] = []
      let sourceDelete: { arrived: Promise<void>; release: (networkFailure: boolean) => void } | null = null
      if (answer === 'server') sourceWrites = answerFirstWrite(collection, 502, false)
      else sourceDelete = server.holdNext(isWriteTo(collection))
      const disk = failCommits('QuotaExceededError', { storeName: 'mutations' })

      try {
        const moving = useNoteStore.getState().moveNote(item.uid, target.uid)
        if (sourceDelete) {
          await sourceDelete.arrived
          sourceDelete.release(true)
        }
        expect(await moving).toBeNull()
      } finally {
        disk.restore()
        answerNormally()
      }

      // Preconditions: the source delete did not land, and the queue write met the full disk.
      if (answer === 'server') expect(sourceWrites).toEqual(['not applied'])
      expect(disk.log.map((failure) => failure.storeNames)).toEqual([['mutations']])
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })

    it('a queue that refuses the source delete after a 502 keeps both and says so', async () => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 502, false)
      // This account's session ended on this device (in another tab): the queue refuses its writes.
      const uninstallLocks = installLocks()
      try {
        const hold = await holdQueueForSessionEnd(FINGERPRINT, 1000)
        expect(hold).not.toBeNull()
        hold!.release()

        expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()
      } finally {
        uninstallLocks()
        answerNormally()
      }

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveTexts(account, target)).toEqual([BASE_BODY])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      // Not "Please try again": a second move would leave a third copy.
      expect(toastMock.showErrorToast.mock.calls).toEqual([[NOTE_MOVE_UNCONFIRMED, { stay: true }]])
    })
  })

  describe('queued deletes on replay', () => {
    it('a queued source delete whose source is already deleted replays as done, with no toast', async () => {
      const { account, collection, item } = await shownNote()
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      await peerDeletes(account, collection, item)
      const statuses = recordWrites(collection)

      await replayAll()

      // Found deleted when read, so no delete is sent: a 409 and the read after it are not needed.
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('a queued conditional delete whose item is deleted after replay read it finishes quietly', async () => {
      const { account, collection, item } = await shownNote()
      await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      // Another device's delete (or this move's own, answered late) lands between replay's read and its delete.
      await peerDeletes(account, collection, item)
      replayDelete.release(false)
      await replaying

      // Precondition: the peer delete landed and replay's own delete was answered 409.
      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('a queued conditional delete whose item changed after replay read it still says it was restored', async () => {
      const { account, collection, item } = await shownNote()
      await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      await peerWrites(account, collection, item, 'NEWER PEER BODY')
      replayDelete.release(false)
      await replaying

      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('NEWER PEER BODY')
      expect(toastMock.showErrorToast.mock.calls).toEqual([[`Couldn't delete "${BASE_TITLE}" because it changed after you deleted it. It's been restored.`]])
      expect(await getAll(queueGuard())).toEqual([])
    })
  })

  describe('a queued move delete checks its copy first', () => {
    let linkMoves: ReturnType<typeof vi.fn>

    beforeEach(() => {
      linkMoves = vi.fn()
      onTestFinished(bindNoteContactLinkSync({ refresh: vi.fn(), reset: vi.fn(), moved: linkMoves }))
    })

    /**
     * A note move whose source delete answers 503 without landing, and whose send at once loses its
     * connection: the copy is live in the target, and the source delete waits in the queue.
     */
    async function noteMoveWaiting() {
      const shown = await shownNote()
      const sourceWrites = answerFirstWrite(shown.collection, 503, false)
      const sendAtOnce = server.holdNext(isWriteTo(shown.collection))

      const moved = await useNoteStore.getState().moveNote(shown.item.uid, shown.target.uid)
      await sendAtOnce.arrived
      sendAtOnce.release(true)
      await startedReplay()
      answerNormally()

      // Preconditions: the copy and the original are both live, and the original's delete waits.
      expect(sourceWrites).toEqual(['not applied'])
      const [copy] = await liveItems(shown.account, shown.target)
      expect(copy?.uid).toBe(moved)
      expect(await serverState(shown.account, shown.collection, shown.item.uid)).toBe(BASE_BODY)
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', shown.collection.uid, shown.item.uid, shown.item.etag]])
      // Links stay with the original while its delete waits.
      expect(linkMoves).not.toHaveBeenCalled()
      return { ...shown, copy }
    }

    /**
     * Reads of `collection` are answered with `answer` instead of reaching the server: a status, a
     * lost connection, or ('unlisted') an item list without any item. The statuses of writes to
     * `writes` are recorded.
     */
    function answerReadsOf(collection: any, answer: number | 'network' | 'unlisted', writes: any) {
      const reads: string[] = []
      const statuses: number[] = []
      const isWrite = isWriteTo(writes)
      EtebaseRequest.default = async (url: string, options: any) => {
        const method = String(options?.method ?? 'get').toLowerCase()
        const path = requestPath(url)
        const listing = path.endsWith(`${collection.uid}/item`)
        if (method === 'get' && path.includes(collection.uid) && (answer !== 'unlisted' || listing)) {
          reads.push(path)
          if (answer === 'network') throw new TypeError('Network request failed')
          if (answer === 'unlisted') return respond(200, { data: [], stoken: '1', done: true })
          return respond(answer, { detail: answer === 404 ? 'Not found.' : `Answer ${answer}` })
        }
        const response = await server.handle(url, options)
        if (isWrite(method, path)) statuses.push(response.status)
        return response
      }
      return { reads, statuses }
    }

    /** A queue record written straight into the queue database, as web744-destructive.test.ts does. */
    async function putRawQueueRecord(record: Record<string, unknown>) {
      await getAll(queueGuard())
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('silentsuite-offline-queue')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('mutations', 'readwrite')
        tx.objectStore('mutations').put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      db.close()
    }

    const linkMove = (collection: any, item: any, target: any, copyUid: string) => ({
      epoch: getAccountEpoch(),
      source: { collectionUid: collection.uid, itemUid: item.uid },
      destination: { collectionUid: target.uid, itemUid: copyUid },
    })

    it('records the copy with the queued source delete, as ids only', async () => {
      const { collection, item, target, copy } = await noteMoveWaiting()

      expect(await getAll(queueGuard())).toEqual([{
        id: expect.any(String),
        type: 'delete',
        collectionType: 'notes',
        collectionUid: collection.uid,
        itemUid: item.uid,
        expectedEtag: item.etag,
        movedCopy: { collectionUid: target.uid, itemUid: copy.uid },
        createdAt: expect.any(Number),
        retryCount: 0,
        status: 'pending',
        accountFingerprint: FINGERPRINT,
      }])
    })

    it('records no copy with the queued take-back of a copy', async () => {
      const { account, collection, item, target } = await shownNote()
      await peerWrites(account, collection, item, 'NEWER PEER BODY')
      // The source delete answers 409, and the take-back of the copy then cannot reach the server.
      server.offlineAfterConflict = true
      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()
      server.offlineAfterConflict = false
      server.offline = false

      const [copy] = await liveItems(account, target)
      const entries = await getAll(queueGuard())
      expect(queued(entries)).toEqual([['delete', target.uid, copy.uid, copy.etag]])
      expect(entries[0]).not.toHaveProperty('movedCopy')
    })

    it('keeps the original when the copy was deleted before the queued delete is sent', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      // The user deletes the duplicate, here or on another device.
      await peerDeletes(account, target, copy)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when the copy\'s notebook was deleted', async () => {
      const { account, collection, item, target } = await noteMoveWaiting()
      const gone = await account.getCollectionManager().fetch(target.uid)
      gone.delete()
      server.replaceCollection(gone)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([
      ['is not found (no longer shared)', 404],
      ['does not list the copy', 'unlisted'],
    ] as const)('keeps the original when the copy\'s notebook %s', async (_label, answer) => {
      const { account, collection, item, target } = await noteMoveWaiting()
      const { reads, statuses } = answerReadsOf(target, answer, collection)

      await replayAll()
      answerNormally()

      expect(reads).not.toEqual([])
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each([
      [503, 1],
      ['network', 0],
    ] as const)('sends no delete while the copy cannot be read (%s), and deletes the original once it can', async (answer, retries) => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      const { reads, statuses } = answerReadsOf(target, answer, collection)

      await replayAll()
      answerNormally()

      expect(reads).not.toEqual([])
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      // A server error counts a retry; a lost connection does not.
      expect((await getAll(queueGuard())).map((entry) => [entry.status, entry.retryCount])).toEqual([['pending', retries]])

      await replayAll()

      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await serverState(account, target, copy.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('a queued delete without a recorded copy deletes the original at its revision, as before', async () => {
      const { account, collection, item, target } = await shownNote()
      // Queued by a build before this change: no copy is recorded, and none exists.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid, expectedEtag: item.etag },
        queueGuard(),
      )).toBe(true)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([200])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await liveItems(account, target)).toEqual([])
      expect(await getAll(queueGuard())).toEqual([])
    })

    // Records this app never writes, such as from a damaged or edited queue database.
    it.each([
      ['null', () => null],
      ['without ids', () => ({})],
      ['with an empty id', (target: any) => ({ collectionUid: target.uid, itemUid: '' })],
      ['with ids that are not text', () => ({ collectionUid: 1, itemUid: 2 })],
      ['naming the original itself', (_target: any, collection: any, item: any) => ({ collectionUid: collection.uid, itemUid: item.uid })],
    ])('keeps the original when the recorded copy is %s', async (_label, movedCopy) => {
      const { account, collection, item, target } = await shownNote()
      await putRawQueueRecord({
        id: 'odd-move-delete', type: 'delete', collectionType: 'notes', collectionUid: collection.uid, itemUid: item.uid,
        expectedEtag: item.etag, movedCopy: movedCopy(target, collection, item), createdAt: Date.now(), retryCount: 0,
        status: 'pending', accountFingerprint: FINGERPRINT,
      })
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('sends no delete when the account changes while replay reads the copy', async () => {
      const { account, collection, item, target } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      const copyRead = server.holdNext((method, path) => method === 'get' && path.includes(target.uid))

      const replaying = replayAll()
      await copyRead.arrived
      bumpAccountEpoch()
      copyRead.release(false)
      await replaying

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect((await getAll(queueGuard())).map((entry) => [entry.type, entry.status, entry.retryCount])).toEqual([['delete', 'pending', 0]])
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when a delete of the copy waits behind its own', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      // The user deletes the duplicate while the server still fails: that delete waits behind the original's.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: target.uid, itemUid: copy.uid, expectedEtag: copy.etag },
        queueGuard(),
      )).toBe(true)
      const statuses = recordWrites(collection)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when a delete of the copy is queued while replay reads the copy', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      // The last read before the delete: the listing of the copy's notebook.
      const copyListing = server.holdNext((method, path) => method === 'get' && path.endsWith(`${target.uid}/item`))

      const replaying = replayAll()
      await copyListing.arrived
      // Another tab deletes the duplicate meanwhile: that delete waits behind the original's.
      expect(await insertIfNoOutstanding(
        { type: 'delete', collectionType: 'notes', collectionUid: target.uid, itemUid: copy.uid, expectedEtag: copy.etag },
        queueGuard(),
      )).toBe(true)
      copyListing.release(false)
      await replaying
      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps the original when a delete of the copy failed and waits for the user', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      // The user deleted the duplicate and that delete ran out of retries: it waits for Retry or Discard.
      await putRawQueueRecord({
        id: 'failed-copy-delete', type: 'delete', collectionType: 'notes', collectionUid: target.uid, itemUid: copy.uid,
        expectedEtag: copy.etag, createdAt: Date.now() + 1, retryCount: 3, status: 'failed', accountFingerprint: FINGERPRINT,
      })
      const statuses = recordWrites(collection)
      const recordingWrites = EtebaseRequest.default
      const copyReads: string[] = []
      EtebaseRequest.default = async (url: string, options: any) => {
        const path = requestPath(url)
        if (String(options?.method ?? 'get').toLowerCase() === 'get' && path.includes(target.uid)) copyReads.push(path)
        return recordingWrites(url, options)
      }

      await replayAll()

      // The waiting delete decides it: nothing of the copy's notebook is read.
      expect(copyReads).toEqual([])
      expect(statuses).toEqual([])
      expect(await serverState(account, collection, item.uid)).toBe(BASE_BODY)
      expect(await serverState(account, target, copy.uid)).toBe(BASE_BODY)
      expect((await getAll(queueGuard())).map((entry) => [entry.id, entry.status])).toEqual([['failed-copy-delete', 'failed']])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('moves the note\'s links to the copy once replay deletes the original', async () => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 503, false)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      await startedReplay()
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, moved!))
    })

    it('moves the note\'s links to the copy when replay finds the original already deleted', async () => {
      const { account, collection, item, target } = await shownNote()
      const sourceWrites = answerFirstWrite(collection, 502, true)

      const moved = await useNoteStore.getState().moveNote(item.uid, target.uid)
      await startedReplay()
      answerNormally()

      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, moved!))
    })

    it('moves the note\'s links to the copy when the original is deleted after replay read it', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      // The move's own first delete, answered late, or another device's lands first.
      await peerDeletes(account, collection, item)
      replayDelete.release(false)
      await replaying

      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, copy.uid))
    })

    it('finishes a delete whose original is already deleted when the copy cannot be read, and moves no links', async () => {
      const { account, collection, item, target } = await noteMoveWaiting()
      await peerDeletes(account, collection, item)
      const { reads } = answerReadsOf(target, 503, collection)

      await replayAll()
      answerNormally()

      // The server already holds the end state: the copy read decides only the links.
      expect(reads).not.toEqual([])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('keeps a delete whose original is already deleted while the copy read loses its connection, and moves the links next time', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      await peerDeletes(account, collection, item)
      const { reads } = answerReadsOf(target, 'network', collection)

      await replayAll()
      answerNormally()

      expect(reads).not.toEqual([])
      expect((await getAll(queueGuard())).map((entry) => [entry.status, entry.retryCount])).toEqual([['pending', 0]])
      expect(linkMoves).not.toHaveBeenCalled()

      await replayAll()

      expect(await getAll(queueGuard())).toEqual([])
      expect(linkMoves).toHaveBeenCalledExactlyOnceWith(linkMove(collection, item, target, copy.uid))
    })

    it('moves no links when the original is already deleted and the copy is gone', async () => {
      const { account, collection, item, target, copy } = await noteMoveWaiting()
      await peerDeletes(account, collection, item)
      await peerDeletes(account, target, copy)

      await replayAll()

      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('moves no links when the original changed after replay read it', async () => {
      const { account, collection, item } = await noteMoveWaiting()
      const statuses = recordWrites(collection)
      const replayDelete = server.holdNext(isWriteTo(collection))

      const replaying = replayAll()
      await replayDelete.arrived
      await peerWrites(account, collection, item, 'NEWER PEER BODY')
      replayDelete.release(false)
      await replaying

      expect(statuses).toEqual([200, 409])
      expect(await serverState(account, collection, item.uid)).toBe('NEWER PEER BODY')
      expect(toastMock.showErrorToast.mock.calls).toEqual([[`Couldn't delete "${BASE_TITLE}" because it changed after you deleted it. It's been restored.`]])
      expect(linkMoves).not.toHaveBeenCalled()
    })

    it('a calendar move\'s queued delete moves no links', async () => {
      const { account, source, target, item } = await shownEvent()
      answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await startedReplay()
      answerNormally()

      expect(await serverState(account, source, item.uid)).toBe('deleted')
      expect(linkMoves).not.toHaveBeenCalled()
    })
  })

  describe('calendar moves', () => {
    async function liveEventCount(account: any, collection: any): Promise<number> {
      return (await liveTexts(account, collection)).length
    }

    it('a single event move whose source delete lands but answers 502 keeps the event in the new calendar and sends the delete at once', async () => {
      const { account, source, target, item } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, 502, true)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['applied 200'])
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      // The new copy stays: before, it was deleted and the event was in neither calendar.
      expect(await liveEventCount(account, target)).toBe(1)
      const [shown] = useCalendarStore.getState().events
      expect([shown?.calendarId, shown?.id === item.uid]).toEqual([target.uid, false])
      await startedReplay()
      // Queued at the revision the move was asked at, as a note move's is.
      expect(queued(queuedAtReplay[0]!)).toEqual([['delete', source.uid, item.uid, item.etag]])
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      // Sent at once, not saved offline.
      expect(offlineToasts).toEqual([])
    })

    it('a single event move whose source delete answers 503 without landing deletes the source at once', async () => {
      const { account, source, target, item } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveEventCount(account, target)).toBe(1)
      await startedReplay()
      const [copy] = await liveItems(account, target)
      expect(queuedAtReplay[0]!.map((entry) => entry.movedCopy)).toEqual([{ collectionUid: target.uid, itemUid: copy.uid }])
      expect(await serverState(account, source, item.uid)).toBe('deleted')
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('a single event move whose source delete answers 503 keeps an edit made before the queued delete is sent', async () => {
      const { account, source, target, item, event } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, 503, false)
      // The send at once loses its connection, so the delete stays queued and the event shows
      // in its old calendar again, where another device edits it.
      const sendAtOnce = server.holdNext(isWriteTo(source))

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await sendAtOnce.arrived
      sendAtOnce.release(true)
      await startedReplay()
      answerNormally()
      expect(sourceWrites).toEqual(['not applied'])
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', source.uid, item.uid, item.etag]])
      const peerContent = serializeCalendarEvent({ ...event, title: 'Peer title' })
      await peerWrites(account, source, item, peerContent)

      await replayAll()

      // The edit stays: the event is in both calendars, and the user is told.
      expect(await serverState(account, source, item.uid)).toBe(peerContent)
      expect(await liveEventCount(account, target)).toBe(1)
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast.mock.calls).toEqual([[EVENT_RESTORED]])
    })

    it('a single event move whose source delete answers 503 keeps both when another tab\'s edit of the event waits', async () => {
      const { account, source, target, item, event } = await shownEvent()
      // Another tab edits the event while the connection is lost; this tab still shows the old text.
      const otherTabContent = serializeCalendarEvent({ ...event, title: 'Other tab title' })
      server.offline = true
      expect(await useEtebaseStore.getState().updateItem('calendar', item.uid, otherTabContent, { persistEncryptedOfflineContent: true })).toBe('queued')
      server.offline = false
      expect(queued(await getAll(queueGuard()))).toEqual([['update', source.uid, item.uid, item.etag]])
      const sourceWrites = answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      // The source delete is not merged into the waiting edit: both stay, and the user is told.
      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveTexts(account, target)).toEqual([expect.stringContaining('SUMMARY:Planning\r\n')])
      expect(queued(await getAll(queueGuard()))).toEqual([['update', source.uid, item.uid, item.etag]])
      expect(toastMock.showErrorToast.mock.calls[0]).toEqual([EVENT_MOVE_UNCONFIRMED, { stay: true }])
      expect(replayRuns).toEqual([])

      await replayAll()

      // The other tab's edit reaches the server; the copy holds what this tab showed.
      expect(await serverState(account, source, item.uid)).toBe(otherTabContent)
      expect(await liveTexts(account, target)).toEqual([expect.stringContaining('SUMMARY:Planning\r\n')])
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('a single event move whose source delete answers 503 at an unknown revision keeps both and says so', async () => {
      const { account, source, target, item, content } = await shownEvent()
      // A cached item whose saved revision is not known: no revision to queue the delete at.
      item.encryptedItem.lastEtag = null
      const sourceWrites = answerFirstWrite(source, 503, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveEventCount(account, target)).toBe(1)
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      // The calendar store adds its own "Failed to save event" after a move that returns nothing;
      // that second message is a separate issue.
      expect(toastMock.showErrorToast.mock.calls[0]).toEqual([EVENT_MOVE_UNCONFIRMED, { stay: true }])
    })

    it.each([409, 403])('a single event move whose source delete is refused with %i deletes the copy as before', async (status) => {
      const { account, source, target, item, content } = await shownEvent()
      const sourceWrites = answerFirstWrite(source, status, false)

      await useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      answerNormally()

      expect(sourceWrites).toEqual(['not applied'])
      expect(await liveEventCount(account, target)).toBe(0)
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
    })

    // A scoped series edit saves both parts in the source calendar, then moves the new part.
    it.each([
      [502, true],
      ['network', true],
      ['network', false],
    ] as const)('a scoped series move whose source delete answers %s (applied: %s) keeps the new part in the target', async (answer, applied) => {
      const { account, source, target, item, event } = await shownEvent()
      // The first write to the source saves both parts; the second is the move's source delete.
      const sourceWrites = answerFirstWrite(source, answer, applied, 1)
      const copyContent = serializeCalendarEvent({ ...event, uid: 'vevent-move-part', title: 'Planning from June' })

      const result = await useEtebaseStore.getState().saveScopedCalendarEdit({
        masterUid: item.uid,
        baseRevision: item.etag,
        sourceCalendarUid: source.uid,
        targetCalendarUid: target.uid,
        masterContent: serializeCalendarEvent({ ...event, title: 'Planning until May' }),
        copyContent,
        intent: 'this-and-following',
      })
      answerNormally()

      expect(sourceWrites).toEqual([applied ? 'applied 200' : 'not applied'])
      // The new part stays in the target: before, a lost answer after a delete that landed took it
      // back there too, and that part of the series was in neither calendar.
      expect(await liveTexts(account, target)).toEqual([copyContent])
      if (result.kind !== 'saved') throw new Error(`scoped edit ${result.kind}`)
      expect(await serverState(account, source, result.copy.uid)).toBe(applied ? 'deleted' : copyContent)
      // Not confirmed: the caller keeps saying "The move could not be confirmed", which stays true.
      expect([result.moveUnconfirmed, result.copy.collectionUid]).toEqual([true, source.uid])
      expect(await getAll(queueGuard())).toEqual([])
      expect(replayRuns).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('an offline single event move queues its source delete at the shown revision, so replay keeps a newer edit', async () => {
      const { account, source, target, item, event } = await shownEvent()
      // An offline-copy session whose collections were discovered: deleteProof records revisions.
      useEtebaseStore.setState({ offlineReplayBlocked: false })
      const sourceDelete = server.holdNext(isWriteTo(source))

      const saving = useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await sourceDelete.arrived
      server.offline = true
      sourceDelete.release(true)
      await saving
      server.offline = false

      expect(queued(await getAll(queueGuard()))).toEqual([['delete', source.uid, item.uid, item.etag]])
      expect(useEtebaseStore.getState().itemCache.get(item.uid)?.isDeleted).toBe(false)
      const peerContent = serializeCalendarEvent({ ...event, title: 'Peer title' })
      await peerWrites(account, source, item, peerContent)

      await replayAll()

      expect(await serverState(account, source, item.uid)).toBe(peerContent)
      expect(await liveEventCount(account, target)).toBe(1)
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('an offline single event move queued at no known revision keeps the event when its copy was deleted', async () => {
      const { account, source, target, item, content } = await shownEvent()
      const sourceDelete = server.holdNext(isWriteTo(source))

      const saving = useCalendarStore.getState().updateEvent(item.uid, { calendarId: target.uid })
      await sourceDelete.arrived
      server.offline = true
      sourceDelete.release(true)
      await saving
      server.offline = false

      // Precondition: no revision was known, so the queued delete is unconditional.
      expect(queued(await getAll(queueGuard()))).toEqual([['delete', source.uid, item.uid, undefined]])
      const [copy] = await liveItems(account, target)
      expect((await getAll(queueGuard())).map((entry) => entry.movedCopy)).toEqual([{ collectionUid: target.uid, itemUid: copy.uid }])
      await peerDeletes(account, target, copy)
      const statuses = recordWrites(source)

      await replayAll()

      expect(statuses).toEqual([])
      expect(await serverState(account, source, item.uid)).toBe(content)
      expect(await getAll(queueGuard())).toEqual([])
    })
  })
})

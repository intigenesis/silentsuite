// @vitest-environment node
// The pinned Etebase SDK and libsodium reject byte arrays from the jsdom realm, so this file
// runs in node like the web744 suites; navigator.onLine keeps the browser's online default.
import 'fake-indexeddb/auto'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { anotherAccountOwnsCache, browserCloses, stopTracking, trackConnections } from '@/app/lib/__tests__/closed-database'
import { installLocks, installNamedLocks } from '@/app/lib/__tests__/web-locks-test-utils'
import { taskEditBinding, holdReplayLock, _setEncryptedQueuePersistenceAvailableForTests, clearFailed, enqueue, getAll, getFailedCount, getPendingCount, replay, retryFailed } from '@/app/lib/offline-queue'
import {
  clearAll as clearDataCache,
  _resetForTests as resetDataCache,
  _setEncryptedCacheAvailableForTests,
  _setEnvelopeKeyForTests,
  getMeta,
  putMeta, ensureFingerprint, CACHE_SCHEMA_VERSION, openQueuePayload,
  getItemsByType,
} from '@/app/lib/data-cache'
import * as dataCache from '@/app/lib/data-cache'
import * as generation from '@/app/lib/offline-generation'
import { AccountBoundaryChangedError, bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { TEST_FINGERPRINT, bumpEpochWhenQueuePutRuns, changeAccountWhenQueuePutRuns, queueGuard, resetRealOfflineQueue } from './offline-queue-store-test-utils'
import { EtebaseRequest, ReferenceServer, makeSavedNote } from './web744-sdk-fixture'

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

const coreMock = vi.hoisted(() => ({ createItem: vi.fn(), updateItem: vi.fn(), deleteItem: vi.fn(), listItems: vi.fn() }))
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))

vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  ...coreMock,
}))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({ useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) } }))

import { useEtebaseStore } from '../use-etebase-store'
import { useSyncStore } from '../use-sync-store'
import { useCalendarStore } from '../use-calendar-store'
import { useContactStore } from '../use-contact-store'
import { useContactListStore } from '../use-contact-list-store'
import { useTaskStore } from '../use-task-store'
import { useAuthStore } from '../use-auth-store'
import { useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { projectBirthdayMarkers, useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { birthdayMarkerContent } from '@silentsuite/core'

// These tests exercise real fake-IndexedDB transactions and remote-replay
// reconciliation. Leave headroom for heavily loaded CI/review workers so a
// single timeout cannot cascade into later singleton-state assertions.
vi.setConfig({ testTimeout: 15_000 })

const offlineError = () => new TypeError('Failed to fetch')
const collection = (uid: string) => ({ uid, accessLevel: 1, getMeta: vi.fn(() => ({})) })
const cachedItem = (uid: string) => ({ uid, isDeleted: false, delete: vi.fn(), getContent: vi.fn(async () => 'OLD') })
const remoteItem = (uid: string, content: string) => ({ uid, isDeleted: false, delete: vi.fn(), getContent: vi.fn(async () => content) })

function setAccount(options: {
  collections?: { uid: string }[]
  items?: { uid: string; collectionUid: string; item: any }[]
  manager?: { create: ReturnType<typeof vi.fn>; batch: ReturnType<typeof vi.fn> }
} = {}) {
  const collections = options.collections ?? [collection('col-1')]
  const manager = options.manager ?? { create: vi.fn(), batch: vi.fn() }
  const items = options.items ?? []
  useEtebaseStore.setState({
    account: { getCollectionManager: () => ({ getItemManager: () => manager }) } as any,
    accountFingerprint: TEST_FINGERPRINT,
    collections: { calendar: collections as any[], tasks: [], contacts: [], notes: [], preferences: [] },
    itemCache: new Map(items.map(({ uid, item }) => [uid, item])),
    itemTypeMap: new Map(items.map(({ uid }) => [uid, 'calendar' as const])),
    itemCollectionMap: new Map(items.map(({ uid, collectionUid }) => [uid, collectionUid])),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    isInitialized: true,
    syncEngine: null,
  } as any)
  markBirthdayMarkersRead()
  return manager
}

/** Markers read for the current account; only `retiredIds` are (retired) Birthdays calendars. */
function markBirthdayMarkersRead(retiredIds: string[] = []) {
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: TEST_FINGERPRINT, activeIds: [], retiredIds } })
}

function setNoteAccount(items: { uid: string; collectionUid: string; item: any }[] = []) {
  const notesCollection = collection('notes-1')
  useEtebaseStore.setState({
    account: { getCollectionManager: () => ({}) } as any,
    accountFingerprint: TEST_FINGERPRINT,
    collections: { calendar: [], tasks: [], contacts: [], notes: [notesCollection], preferences: [] },
    itemCache: new Map(items.map(({ uid, item }) => [uid, item])),
    itemTypeMap: new Map(items.map(({ uid }) => [uid, 'notes' as const])),
    itemCollectionMap: new Map(items.map(({ uid, collectionUid }) => [uid, collectionUid])),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    isInitialized: true,
    syncEngine: null,
  } as any)
  return notesCollection
}

async function readRawCacheItems(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-data-cache')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    return await new Promise<unknown[]>((resolve, reject) => {
      const request = db.transaction('items', 'readonly').objectStore('items').getAll()
      request.onsuccess = () => resolve(request.result ?? [])
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

function switchAccountAtBoundary() {
  useEtebaseStore.setState({
    account: {} as any,
    accountFingerprint: 'new-account',
    itemCache: new Map([['new-item', cachedItem('new-item')]]),
    itemTypeMap: new Map([['new-item', 'calendar']]),
    itemCollectionMap: new Map([['new-item', 'new-col']]),
  })
}

/**
 * initializeSync subscribes to the browser's online/offline events on window, which the node
 * environment lacks. The sync tests lend it Node's real EventTarget only while their
 * subscriptions exist, so add/remove listener behavior stays real and no other test sees a window.
 */
function lendBrowserEventWindow(): () => void {
  if (typeof (globalThis as any).window !== 'undefined') return () => {}
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  return () => { delete (globalThis as any).window }
}

function expectNewAccountStateUntouched() {
  expect([...useEtebaseStore.getState().itemCache.keys()]).toEqual(['new-item'])
  expect([...useEtebaseStore.getState().itemTypeMap.keys()]).toEqual(['new-item'])
  expect([...useEtebaseStore.getState().itemCollectionMap.entries()]).toEqual([['new-item', 'new-col']])
}

async function expectOwned(types: string[]) {
  const entries = await getAll(queueGuard())
  expect(entries.map((entry) => entry.type)).toEqual(types)
  expect(entries.every((entry) => entry.accountFingerprint === TEST_FINGERPRINT)).toBe(true)
  expect(await getPendingCount(queueGuard())).toBe(entries.length)
  const execute = vi.fn(async () => ({ remoteMutationConfirmed: true }))
  await replay(execute, queueGuard())
  expect(execute).toHaveBeenCalledTimes(entries.length)
  expect(await getAll(queueGuard())).toEqual([])
}

describe('useEtebaseStore real guarded offline queue integration', () => {
  beforeEach(async () => {
    await resetRealOfflineQueue()
    await resetDataCache()
    _setEnvelopeKeyForTests(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
    _setEncryptedCacheAvailableForTests(true)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    coreMock.createItem.mockReset()
    coreMock.updateItem.mockReset()
    coreMock.deleteItem.mockReset()
    coreMock.listItems.mockReset().mockResolvedValue({ items: [], stoken: null, done: true })
    toastMock.showErrorToast.mockReset()
    markBirthdayMarkersRead()
  })

  it('never sends a queued calendar edit into a Birthdays calendar and leaves it for Retry or Discard', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:own-1\r\nEND:VEVENT\r\nEND:VCALENDAR'
    setAccount({
      collections: [collection('col-1'), collection('col-bday')],
      items: [{ uid: 'item-1', collectionUid: 'col-bday', item: cachedItem('item-1') }],
    })
    markBirthdayMarkersRead(['col-bday'])
    await enqueue({ type: 'update', collectionType: 'calendar', collectionUid: 'col-bday', itemUid: 'item-1', content }, queueGuard())
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-bday', content, tempId: 'temp-1' }, queueGuard())
    await enqueue({ type: 'move', collectionType: 'calendar', collectionUid: 'col-1', targetCollectionUid: 'col-bday', itemUid: 'item-2', content }, queueGuard())

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(coreMock.updateItem).not.toHaveBeenCalled()
    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect((await getAll(queueGuard())).map(entry => entry.status)).toEqual(['failed', 'failed', 'failed'])
  })

  it('keeps a queued calendar edit pending until the Birthdays markers are read', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:own-2\r\nEND:VEVENT\r\nEND:VCALENDAR'
    setAccount()
    useBirthdayMarkerStore.setState({ snapshot: null })
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-2' }, queueGuard())

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.createItem).not.toHaveBeenCalled()
    const [entry] = await getAll(queueGuard())
    expect(entry).toMatchObject({ status: 'pending', retryCount: 0 })
  })

  it('keeps a queued calendar edit pending while its marker is unreadable, then leaves it for Retry once it reads as retired', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:own-3\r\nEND:VEVENT\r\nEND:VCALENDAR'
    setAccount({ collections: [collection('col-1'), collection('col-bday')] })
    useBirthdayMarkerStore.setState({ snapshot: null })
    const scope = { epoch: getAccountEpoch(), fingerprint: TEST_FINGERPRINT, isCurrent: () => true }
    const marker = vi.fn(async (): Promise<string> => { throw offlineError() })
    const markedCalendars = [{ uid: 'col-1', getContent: async () => '' }, { uid: 'col-bday', getContent: marker }]
    await projectBirthdayMarkers(scope, markedCalendars)
    expect(useBirthdayMarkerStore.getState().snapshot).toMatchObject({ retiredIds: [], unreadableIds: ['col-bday'] })
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-bday', content, tempId: 'temp-3' }, queueGuard())

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect((await getAll(queueGuard()))[0]).toMatchObject({ status: 'pending', retryCount: 0 })

    marker.mockResolvedValue(birthdayMarkerContent('retired'))
    await projectBirthdayMarkers(scope, markedCalendars)
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect((await getAll(queueGuard()))[0]).toMatchObject({ status: 'failed' })
  })

  it('keeps a queued calendar edit pending for a calendar discovered after the last marker read', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:own-4\r\nEND:VEVENT\r\nEND:VCALENDAR'
    setAccount({ collections: [collection('col-1'), collection('col-new')] })
    useBirthdayMarkerStore.setState({
      snapshot: { epoch: getAccountEpoch(), fingerprint: TEST_FINGERPRINT, activeIds: [], retiredIds: [], unreadableIds: [], readIds: ['col-1'] },
    })
    await enqueue({ type: 'move', collectionType: 'calendar', collectionUid: 'col-1', targetCollectionUid: 'col-new', itemUid: 'item-4', content }, queueGuard())

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect((await getAll(queueGuard()))[0]).toMatchObject({ status: 'pending', retryCount: 0 })
  })

  it('persists and replays an offline favorite update from a cold cache without plaintext queue content', async () => {
    // This favorite path must create its encrypted envelope and fingerprint
    // from an empty IndexedDB database before it queues.
    await resetDataCache()
    _setEncryptedCacheAvailableForTests(true)
    expect(await getMeta()).toBeNull()
    // A saved SDK item at its own revision; the conditional write goes through a clone (#744 §8).
    const savedItem: any = {
      uid: 'item-1', isDeleted: false, etag: 'rev-1', encryptedItem: { lastEtag: 'rev-1' },
      getContent: vi.fn(async () => 'OLD'),
      _clone: () => ({ ...savedItem, encryptedItem: { lastEtag: 'rev-1' }, setContent: vi.fn(async () => {}), getMeta: () => ({}) }),
    }
    const manager = { create: vi.fn(), batch: vi.fn(), transaction: vi.fn().mockRejectedValueOnce(offlineError()) }
    setAccount({ items: [{ uid: 'item-1', collectionUid: 'col-1', item: savedItem }], manager })
    useEtebaseStore.setState({
      collections: { calendar: [], tasks: [], contacts: [collection('col-1')], notes: [], preferences: [] },
    } as any)
    useContactListStore.setState({
      lists: [{ id: 'col-1', name: 'Contacts', color: '#fff', visible: true, accessLevel: 2 }],
      activeListId: 'col-1',
    })
    useContactStore.setState({
      contacts: [{
        id: 'item-1', uid: 'contact-uid', displayName: 'PRIVATE FAVORITE',
        name: { prefix: '', given: 'PRIVATE', family: 'FAVORITE', suffix: '' },
        phones: [], emails: [], addresses: [], organization: '', title: '', notes: '',
        birthday: null, photoUrl: null, categories: [], favorite: false, listId: 'col-1',
        created_at: new Date(), updated_at: new Date(), revision: 'rev-1',
      }],
    })
    try {
      await useContactStore.getState().setContactFavorite('item-1', true)
      expect(useContactStore.getState().contacts[0]!.favorite).toBe(true)

      // The favorite is sealed custody: ciphertext only, never a plaintext or content-free update.
      const entries = await getAll(queueGuard())
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ type: 'sealed-update', itemUid: 'item-1', collectionUid: 'col-1', rev: 1 })
      expect(entries[0]!.content).toBeUndefined()
      expect(JSON.stringify(entries)).not.toContain('PRIVATE FAVORITE')
      expect(JSON.stringify(entries)).not.toContain('X-SILENTSUITE-FAVORITE')
      const sealedBytes = entries[0]!.sealed

      expect(sealedBytes).toBeDefined()

      // Replay proves the live child is still at the favorite's original revision and
      // writes the sealed vCard there, with the collection's main item as a dependency.
      const liveCollection = { ...collection('col-1'), isDeleted: false, item: { uid: 'col-1-main' } }
      const account = useEtebaseStore.getState().account as any
      account.getCollectionManager = () => ({ getItemManager: () => manager, fetch: vi.fn(async () => liveCollection) })
      coreMock.listItems.mockResolvedValue({ items: [savedItem], stoken: null, done: true })
      await useSyncStore.getState().replayOfflineQueue()
      const [written, deps] = manager.transaction.mock.calls.at(-1)!
      expect(written[0].encryptedItem.lastEtag).toBe('rev-1')
      expect(written[0].setContent).toHaveBeenCalledWith(expect.stringContaining('X-SILENTSUITE-FAVORITE:1'))
      expect(deps).toEqual([liveCollection.item])
      expect(coreMock.updateItem).not.toHaveBeenCalled()
      expect(await getAll(queueGuard())).toEqual([])
      expect(await getItemsByType('contacts')).toEqual([])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps an offline note update with a content-free queue entry as legacy work that is never sent from the cache', async () => {
    _setEncryptedQueuePersistenceAvailableForTests(false)
    const item = { ...cachedItem('note-1'), getMeta: vi.fn(() => ({ name: 'Old title', mtime: 1 })) }
    setNoteAccount([{ uid: 'note-1', collectionUid: 'notes-1', item }])
    coreMock.updateItem.mockRejectedValueOnce(offlineError()).mockResolvedValueOnce(item)

    await expect(useEtebaseStore.getState().updateItem(
      'notes',
      'note-1',
      'PRIVATE UPDATED BODY',
      { persistEncryptedOfflineContent: true, meta: { name: 'PRIVATE UPDATED TITLE', mtime: 222 } },
    )).resolves.toBe('queued')

    // Neither the queue nor the raw IndexedDB cache record holds plaintext.
    const [entry] = await getAll(queueGuard())
    expect(entry).toMatchObject({ type: 'update', itemUid: 'note-1', collectionUid: 'notes-1' })
    expect(entry!.content).toBeUndefined()
    expect(JSON.stringify(entry)).not.toContain('PRIVATE UPDATED')
    expect(JSON.stringify(await readRawCacheItems())).not.toContain('PRIVATE UPDATED')
    expect(JSON.parse((await getItemsByType('notes')).find((record) => record.itemUid === 'note-1')!.content))
      .toEqual({ title: 'PRIVATE UPDATED TITLE', content: 'PRIVATE UPDATED BODY', mtime: 222 })

    // The cached body cannot be verified (#744 §12): replay never sends it, and the entry stays for Dismiss.
    await replay(
      (queued, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(queued, queueGuard(), checkpoint),
      queueGuard(),
    )
    expect(coreMock.updateItem).toHaveBeenCalledTimes(1)
    expect(await getAll(queueGuard())).toEqual([entry])
  })

  it('queues an edit made after a reload while offline for a note known only from the cache, and never sends it as legacy work', async () => {
    _setEncryptedQueuePersistenceAvailableForTests(false)
    // Reload while offline: the session is restored, but no collections or item objects are in memory.
    setNoteAccount([])
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] } })

    await expect(useEtebaseStore.getState().updateItem(
      'notes',
      'note-1',
      'EDITED AFTER RELOAD',
      { persistEncryptedOfflineContent: true, meta: { name: 'Cached title', mtime: 444 }, collectionUid: 'notes-1' },
    )).resolves.toBe('queued')
    expect(coreMock.updateItem).not.toHaveBeenCalled()

    const [entry] = await getAll(queueGuard())
    expect(entry).toMatchObject({ type: 'update', itemUid: 'note-1', collectionUid: 'notes-1' })
    expect(entry!.content).toBeUndefined()
    expect(JSON.stringify(entry)).not.toContain('EDITED AFTER RELOAD')
    expect(JSON.stringify(await readRawCacheItems())).not.toContain('EDITED AFTER RELOAD')

    // Back online: collections are listed again, but the item map stays empty until the replay fetches the item.
    const remote = { ...cachedItem('note-1'), getMeta: vi.fn(() => ({ name: 'Cached title', mtime: 1 })) }
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [collection('notes-1')], preferences: [] } })
    coreMock.listItems.mockResolvedValue({ items: [remote], stoken: null, done: true })
    coreMock.updateItem.mockResolvedValueOnce(remote)

    // Legacy work (#744 §12): replay neither reads the server copy nor sends the cached body.
    await replay(
      (queued, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(queued, queueGuard(), checkpoint),
      queueGuard(),
    )
    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect(coreMock.updateItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([entry])
    expect(useEtebaseStore.getState().itemCache.has('note-1')).toBe(false)
  })

  it('queues a delete for a cached note with no item in memory and replays it by fetching the item', async () => {
    setNoteAccount([])

    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect((await getAll(queueGuard()))[0]).toMatchObject({ type: 'delete', itemUid: 'note-1', collectionUid: 'notes-1' })

    const remote = cachedItem('note-1')
    coreMock.listItems.mockResolvedValue({ items: [remote], stoken: null, done: true })
    coreMock.deleteItem.mockResolvedValueOnce(undefined)
    await replay(
      (queued, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(queued, queueGuard(), checkpoint),
      queueGuard(),
    )
    expect(coreMock.deleteItem).toHaveBeenCalledWith(useEtebaseStore.getState().account, expect.objectContaining({ uid: 'notes-1' }), remote)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('resolves a queued delete as done when a complete listing of the owning collection no longer has the note', async () => {
    const notesCollection = setNoteAccount([])

    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    const [queued] = await getAll(queueGuard())
    expect(queued).toMatchObject({ type: 'delete', itemUid: 'note-1', collectionUid: 'notes-1', accountFingerprint: TEST_FINGERPRINT })
    expect(queued!.content).toBeUndefined()
    expect(await getPendingCount(queueGuard())).toBe(1)

    // Deleted on another device meanwhile: the live notebook lists completely and without the note.
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(1)

    expect(coreMock.listItems).toHaveBeenCalledTimes(1)
    expect(coreMock.listItems).toHaveBeenCalledWith(useEtebaseStore.getState().account, notesCollection, undefined)
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([])
    expect(await getPendingCount(queueGuard())).toBe(0)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().itemCache.has('note-1')).toBe(false)
  })

  it('resolves a queued delete as done when the last page of the listing holds only a deleted tombstone of the note', async () => {
    const notesCollection = setNoteAccount([])
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')

    const other = remoteItem('other-note', 'OTHER')
    coreMock.listItems
      .mockResolvedValueOnce({ items: [other], stoken: 's1', done: false })
      .mockResolvedValueOnce({ items: [{ ...cachedItem('note-1'), isDeleted: true }], stoken: null, done: true })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(1)

    expect(coreMock.listItems).toHaveBeenCalledTimes(2)
    expect(coreMock.listItems).toHaveBeenNthCalledWith(1, useEtebaseStore.getState().account, notesCollection, undefined)
    expect(coreMock.listItems).toHaveBeenNthCalledWith(2, useEtebaseStore.getState().account, notesCollection, 's1')
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([])
    expect(useEtebaseStore.getState().itemCache.size).toBe(0)
  })

  it('converges a delete whose server response was lost once a reload finds the note gone', async () => {
    const item = cachedItem('note-1')
    setNoteAccount([{ uid: 'note-1', collectionUid: 'notes-1', item }])
    // The server commits the delete but the response never arrives.
    coreMock.deleteItem.mockRejectedValueOnce(offlineError())

    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1')).resolves.toBe('queued')
    expect(await getAll(queueGuard())).toEqual([
      expect.objectContaining({ type: 'delete', itemUid: 'note-1', collectionUid: 'notes-1', status: 'pending', retryCount: 0 }),
    ])

    // Reload: the item maps are empty and the notebook no longer lists the note.
    setNoteAccount([])
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(1)

    expect(coreMock.deleteItem).toHaveBeenCalledTimes(1)
    expect(await getAll(queueGuard())).toEqual([])
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('keeps a queued delete pending without spending retries when the listing fails on a temporary network error', async () => {
    setNoteAccount([])
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    const [original] = await getAll(queueGuard())

    coreMock.listItems.mockRejectedValueOnce(offlineError())
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)
    expect(await getAll(queueGuard())).toEqual([original!])

    // A listing that breaks off after its first page proves nothing about the note either.
    coreMock.listItems
      .mockResolvedValueOnce({ items: [], stoken: 's1', done: false })
      .mockRejectedValueOnce(offlineError())
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.listItems).toHaveBeenCalledTimes(3)
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([original!])
    expect(original).toMatchObject({ status: 'pending', retryCount: 0 })
  })

  it('does not treat a not-found listing error as the note being gone', async () => {
    setNoteAccount([])
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    const [original] = await getAll(queueGuard())

    coreMock.listItems.mockRejectedValueOnce(Object.assign(new Error('Not found'), { name: 'NotFoundError' }))
    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([{ ...original!, retryCount: 1, status: 'pending' }])
  })

  it('keeps a queued delete pending without listing when its notebook is not available', async () => {
    setNoteAccount([])
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    const [original] = await getAll(queueGuard())
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] } })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([original!])
  })

  it('keeps a queued note edit pending when a complete listing no longer has the note', async () => {
    _setEncryptedQueuePersistenceAvailableForTests(false)
    setNoteAccount([])
    await expect(useEtebaseStore.getState().updateItem(
      'notes',
      'note-1',
      'EDITED BEFORE REMOTE DELETE',
      { persistEncryptedOfflineContent: true, meta: { name: 'Cached title', mtime: 555 }, collectionUid: 'notes-1' },
    )).resolves.toBe('queued')
    const [original] = await getAll(queueGuard())
    expect(original).toMatchObject({ type: 'update', itemUid: 'note-1', collectionUid: 'notes-1' })
    expect(original!.content).toBeUndefined()
    // The body is in the encrypted cache, but a content-free update is legacy work (#744 §12): it is never looked up or sent.
    expect(JSON.parse((await getItemsByType('notes')).find((record) => record.itemUid === 'note-1')!.content))
      .toMatchObject({ content: 'EDITED BEFORE REMOTE DELETE' })
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect(coreMock.updateItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([original!])
  })

  it('keeps a queued delete pending when the note in memory belongs to another notebook', async () => {
    const item = cachedItem('note-1')
    setNoteAccount([{ uid: 'note-1', collectionUid: 'notes-2', item }])
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'notes-1', itemUid: 'note-1' }, queueGuard())
    const [original] = await getAll(queueGuard())

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([original!])
    expect(useEtebaseStore.getState().itemCache.get('note-1')).toBe(item)
  })

  it('keeps a queued delete that only carries a temporary id pending', async () => {
    setNoteAccount([])
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'notes-1', tempId: 'temp-note-1' }, queueGuard())
    const [original] = await getAll(queueGuard())

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.listItems).not.toHaveBeenCalled()
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([original!])
  })

  it('account boundary during the delete listing leaves the old entry queued and the new account untouched', async () => {
    setNoteAccount([])
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    const [original] = await getAll(queueGuard())
    coreMock.listItems.mockImplementationOnce(async () => {
      bumpAccountEpoch()
      switchAccountAtBoundary()
      return { items: [], stoken: null, done: true }
    })

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(0)

    expect(coreMock.listItems).toHaveBeenCalledTimes(1)
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
    expect(await getAll()).toEqual([original!])
    expect(original!.accountFingerprint).toBe(TEST_FINGERPRINT)
    expect(await getAll(queueGuard('new-account'))).toEqual([])
    expectNewAccountStateUntouched()
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('drops queued note edits once a newer online update or a delete succeeds', async () => {
    const item = cachedItem('note-1')
    setNoteAccount([{ uid: 'note-1', collectionUid: 'notes-1', item }])
    // Queued edits carrying their body are ordinary work; a content-free one would be legacy and kept until Dismiss (#744).
    await enqueue({ type: 'update', collectionType: 'notes', collectionUid: 'notes-1', itemUid: 'note-1', content: 'OLDER BODY' }, queueGuard())

    coreMock.updateItem.mockResolvedValueOnce(item)
    await expect(useEtebaseStore.getState().updateItem(
      'notes', 'note-1', 'NEWER BODY', { meta: { name: 'Newer title', mtime: 333 } },
    )).resolves.toBe('remote')
    expect(await getAll(queueGuard())).toEqual([])

    await enqueue({ type: 'update', collectionType: 'notes', collectionUid: 'notes-1', itemUid: 'note-1', content: 'OLDER BODY' }, queueGuard())
    coreMock.deleteItem.mockResolvedValueOnce(undefined)
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1')).resolves.toBe('remote')
    expect(await getAll(queueGuard())).toEqual([])
    expect(useEtebaseStore.getState().itemCache.has('note-1')).toBe(false)
  })

  it('keeps the pending offline note edit when the collection is refreshed from the server', async () => {
    const item = { ...cachedItem('note-1'), getMeta: vi.fn(() => ({ name: 'Server title', mtime: 1 })) }
    const notesCollection = setNoteAccount([{ uid: 'note-1', collectionUid: 'notes-1', item }])
    const serverItem = { ...remoteItem('note-1', 'SERVER BODY'), getMeta: vi.fn(() => ({ name: 'Server title', mtime: 1 })) }
    useEtebaseStore.setState({
      account: {
        getCollectionManager: () => ({
          fetch: async () => notesCollection,
          getItemManager: () => ({ list: async () => ({ data: [serverItem], stoken: null, done: true }) }),
        }),
      } as any,
    })
    coreMock.updateItem.mockRejectedValueOnce(offlineError()).mockResolvedValueOnce(item)
    await expect(useEtebaseStore.getState().updateItem(
      'notes', 'note-1', 'OFFLINE BODY', { persistEncryptedOfflineContent: true, meta: { name: 'Offline title', mtime: 2 } },
    )).resolves.toBe('queued')

    await useEtebaseStore.getState().refreshCollection('notes')

    // The refresh must not overwrite the queued edit's payload with the stale server copy.
    expect(JSON.parse((await getItemsByType('notes')).find((record) => record.itemUid === 'note-1')!.content))
      .toMatchObject({ title: 'Offline title', content: 'OFFLINE BODY' })
    await replay(
      (queued, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(queued, queueGuard(), checkpoint),
      queueGuard(),
    )
    expect(coreMock.updateItem).toHaveBeenLastCalledWith(
      useEtebaseStore.getState().account,
      expect.objectContaining({ uid: 'notes-1' }),
      expect.objectContaining({ uid: 'note-1' }),
      'OFFLINE BODY',
      { name: 'Offline title', mtime: 2 },
    )
  })

  it('skips items with a non-empty type when refreshing a notebook', async () => {
    const notesCollection = setNoteAccount()
    const note = { ...remoteItem('note-1', 'BODY'), getMeta: vi.fn(() => ({ name: 'Note', mtime: 1 })) }
    const attachment = { ...remoteItem('att-1', 'BLOB'), getMeta: vi.fn(() => ({ name: 'file', type: 'attachment' })) }
    useEtebaseStore.setState({
      account: {
        getCollectionManager: () => ({
          fetch: async () => notesCollection,
          getItemManager: () => ({ list: async () => ({ data: [note, attachment], stoken: null, done: true }) }),
        }),
      } as any,
    })

    const items = await useEtebaseStore.getState().refreshCollection('notes')

    // This fake item carries no saved SDK revision, so its paired revision is unknown (#744).
    expect(items).toEqual([{ uid: 'note-1', content: 'BODY', collectionUid: 'notes-1', meta: { name: 'Note', mtime: 1 }, revision: null }])
    expect(useEtebaseStore.getState().itemCache.has('att-1')).toBe(false)
  })

  it.each(['cold', 'lost response'])('keeps new events encrypted through reload and replay (%s)', async mode => {
    await resetDataCache()
    _setEncryptedQueuePersistenceAvailableForTests(false)
    setAccount()
    useAuthStore.setState({ subscriptionStatus: 'active' })
    useCalendarStore.setState({ events: [] })
    useEtebaseStore.setState({ offlineReplayBlocked: mode === 'cold' })
    const saved = remoteItem('remote', '')
    if (mode === 'lost response') coreMock.createItem.mockRejectedValueOnce(offlineError())
    const event = await useCalendarStore.getState().createEvent({
      calendarId: 'col-1', title: 'Private draft', startDate: new Date(), endDate: new Date(),
    })
    expect(useCalendarStore.getState().events).toContainEqual(event)
    const [queued] = await getAll(queueGuard())
    expect(queued).toMatchObject({ type: 'create', tempId: event.id, sealed: expect.anything() })
    expect(JSON.stringify(queued)).not.toContain('Private draft')
    if (mode === 'cold') {
      await useCalendarStore.getState().updateEvent(event.id, { title: 'Private draft amended' })
      expect(JSON.stringify(await getAll(queueGuard()))).not.toContain('amended')
    }
    _setEnvelopeKeyForTests(null)
    const [row] = await useEtebaseStore.getState().fetchAllItems('calendar', getAccountEpoch(), true)
    expect(row?.content).toContain(mode === 'cold' ? 'Private draft amended' : 'Private draft')
    if (mode === 'cold') {
      expect(coreMock.createItem).not.toHaveBeenCalled()
      coreMock.createItem.mockResolvedValueOnce(saved)
    } else {
      const uploaded = remoteItem('remote', row!.content)
      coreMock.listItems.mockResolvedValue({ items: [uploaded], done: true })
      useEtebaseStore.setState({
        itemCache: new Map([['remote', uploaded]]), itemCollectionMap: new Map([['remote', 'col-1']]),
        itemTypeMap: new Map([['remote', 'calendar' as const]]),
      })
      const refreshed = await useEtebaseStore.getState().fetchAllItems('calendar', getAccountEpoch(), true)
      expect(refreshed.map(item => item.uid)).toEqual(['remote'])
    }
    useEtebaseStore.setState({ offlineReplayBlocked: false, retireOfflineBase: vi.fn() })
    await Promise.all([useSyncStore.getState().replayOfflineQueue(), useSyncStore.getState().replayOfflineQueue()])
    await useSyncStore.getState().replayOfflineQueue()
    expect(await getAll(queueGuard())).toEqual([])
    expect(coreMock.createItem).toHaveBeenCalledTimes(1)
    expect(useCalendarStore.getState().events.map(e => e.id)).toEqual(['remote'])
  })

  it('does not upload a draft if the calendar became read-only during disconnection', async () => {
    await resetDataCache()
    _setEncryptedQueuePersistenceAvailableForTests(false)
    const target = collection('col-1')
    setAccount({ collections: [target] })
    useEtebaseStore.setState({ offlineReplayBlocked: true })
    await useEtebaseStore.getState().createItem('calendar', 'UID:draft', 'draft', target.uid)
    target.accessLevel = 0
    useEtebaseStore.setState({ offlineReplayBlocked: false })
    await useSyncStore.getState().replayOfflineQueue()
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toHaveLength(1)
  })

  it('real createItem fallback persists the active fingerprint and is visible to guarded count and replay', async () => {
    setAccount()
    coreMock.createItem.mockRejectedValueOnce(offlineError())
    await expect(useEtebaseStore.getState().createItem('calendar', 'VEVENT', 'temp-1', 'col-1')).resolves.toBeNull()
    await expectOwned(['create'])
  })

  describe('a new note offline, through the real queue', () => {
    const NOTEBOOK = { id: 'notes-1', name: 'Notes', color: '#fff', visible: true, accessLevel: 1 }

    beforeEach(() => {
      setNoteAccount()
      useAuthStore.setState({ subscriptionStatus: 'active' })
      useNotebookStore.setState({ lists: [NOTEBOOK], activeListId: 'all' })
      useNoteStore.setState({ notes: [] })
      coreMock.createItem.mockRejectedValue(offlineError())
    })

    it('reports a queued create through onQueued, not as a refusal, and shows no toast', async () => {
      const onQueued = vi.fn()
      const onRefused = vi.fn()

      await expect(useEtebaseStore.getState().createItem('notes', '', undefined, 'notes-1', undefined, undefined, { suppressErrorToast: true, onQueued, onRefused })).resolves.toBeNull()

      // Its own precondition: the queue really holds the create.
      expect((await getAll(queueGuard())).map((entry) => [entry.type, entry.collectionType])).toEqual([['create', 'notes']])
      expect(onQueued).toHaveBeenCalledTimes(1)
      expect(onRefused).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('reports the queue refusing the create (the real class) through onRefused, not onQueued', async () => {
      _setEncryptedQueuePersistenceAvailableForTests(false)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const onQueued = vi.fn()
      const onRefused = vi.fn()
      try {
        await expect(useEtebaseStore.getState().createItem('notes', '', undefined, 'notes-1', undefined, undefined, { suppressErrorToast: true, onQueued, onRefused })).resolves.toBeNull()
      } finally {
        errorSpy.mockRestore()
      }

      expect(await getAll(queueGuard())).toEqual([])
      expect(onRefused).toHaveBeenCalledWith('queue-refused')
      expect(onQueued).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('createNote rejects as queued when the queue holds the create, and adds no note to the list', async () => {
      await expect(useNoteStore.getState().createNote({ notebookId: 'notes-1' })).rejects.toMatchObject({ name: 'NoteNotCreatedError', reason: 'queued' })

      expect((await getAll(queueGuard())).map((entry) => entry.type)).toEqual(['create'])
      expect(useNoteStore.getState().notes).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('createNote rejects as queue-refused when the queue will not hold it, with nothing queued and no toast', async () => {
      _setEncryptedQueuePersistenceAvailableForTests(false)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await expect(useNoteStore.getState().createNote({ notebookId: 'notes-1' })).rejects.toMatchObject({ name: 'NoteNotCreatedError', reason: 'queue-refused' })
      } finally {
        errorSpy.mockRestore()
      }

      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })
  })

  it('real createItem fallback quietly cancels at the IndexedDB commit boundary', async () => {
    setAccount()
    coreMock.createItem.mockRejectedValueOnce(offlineError())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = bumpEpochWhenQueuePutRuns(switchAccountAtBoundary)
    try {
      await expect(useEtebaseStore.getState().createItem('calendar', 'OLD', 'temp-old', 'col-1')).resolves.toBeNull()
      expect(await getAll()).toEqual([])
      expectNewAccountStateUntouched()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally {
      putSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('batch create fallback enqueues each create with the captured owner', async () => {
    const manager = setAccount()
    manager.create.mockRejectedValueOnce(offlineError())
    await useEtebaseStore.getState().createItemsBatch('calendar', [{ content: 'A', tempId: 'a' }, { content: 'B', tempId: 'b' }], 'col-1')
    await expectOwned(['create', 'create'])
  })

  it('batch create stops after a second put boundary and preserves the first committed create', async () => {
    const manager = setAccount()
    manager.create.mockRejectedValueOnce(offlineError())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = changeAccountWhenQueuePutRuns(switchAccountAtBoundary, { putNumber: 2 })
    try {
      await expect(useEtebaseStore.getState().createItemsBatch('calendar', [
        { content: 'A', tempId: 'a' }, { content: 'B', tempId: 'b' }, { content: 'C', tempId: 'c' },
      ], 'col-1')).resolves.toEqual([null, null, null])
      expect((await getAll()).map((entry) => entry.tempId)).toEqual(['a'])
      expectNewAccountStateUntouched()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally { putSpy.mockRestore(); errorSpy.mockRestore() }
  })

  it.each([
    ['updateItem', async () => useEtebaseStore.getState().updateItem('calendar', 'item-1', 'NEW'), 'update'],
    ['deleteItem', async () => useEtebaseStore.getState().deleteItem('calendar', 'item-1'), 'delete'],
  ] as const)('%s cached offline fallback enqueues with the captured owner', async (_name, mutate, expectedType) => {
    setAccount({ items: [{ uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') }] })
    coreMock.updateItem.mockRejectedValueOnce(offlineError())
    coreMock.deleteItem.mockRejectedValueOnce(offlineError())
    await mutate()
    await expectOwned([expectedType])
  })

  it.each([
    ['updateItem', async () => useEtebaseStore.getState().updateItem('calendar', 'item-1', 'NEW'), false],
    ['deleteItem', async () => useEtebaseStore.getState().deleteItem('calendar', 'item-1'), false],
  ] as const)('%s quietly cancels at its real queue put boundary', async (_name, mutate, expectedResult) => {
    setAccount({ items: [{ uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') }] })
    coreMock.updateItem.mockRejectedValueOnce(offlineError())
    coreMock.deleteItem.mockRejectedValueOnce(offlineError())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = changeAccountWhenQueuePutRuns(switchAccountAtBoundary)
    try {
      await expect(mutate()).resolves.toBe(expectedResult)
      expect(await getAll()).toEqual([])
      expectNewAccountStateUntouched()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally { putSpy.mockRestore(); errorSpy.mockRestore() }
  })

  it('collection clear fallback enqueues remaining source deletes with the captured owner', async () => {
    const manager = setAccount({ items: [
      { uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') },
      { uid: 'item-2', collectionUid: 'col-1', item: cachedItem('item-2') },
    ] })
    manager.batch.mockRejectedValueOnce(offlineError())
    await useEtebaseStore.getState().deleteItemsInCollection('calendar', 'col-1')
    await expectOwned(['delete', 'delete'])
  })

  it('collection clear stops after a later put abort, preserves prior committed deletes, and skips stale cleanup', async () => {
    const manager = setAccount({ items: [
      { uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') },
      { uid: 'item-2', collectionUid: 'col-1', item: cachedItem('item-2') },
      { uid: 'item-3', collectionUid: 'col-1', item: cachedItem('item-3') },
    ] })
    manager.batch.mockRejectedValueOnce(offlineError())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = changeAccountWhenQueuePutRuns(switchAccountAtBoundary, { putNumber: 2 })
    try {
      await expect(useEtebaseStore.getState().deleteItemsInCollection('calendar', 'col-1')).resolves.toBe(0)
      expect((await getAll()).map((entry) => entry.itemUid)).toEqual(['item-1'])
      expectNewAccountStateUntouched()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally { putSpy.mockRestore(); errorSpy.mockRestore() }
  })

  it('move source-delete fallback enqueues against the source collection with the captured owner', async () => {
    setAccount({ collections: [collection('source'), collection('target')], items: [{ uid: 'item-1', collectionUid: 'source', item: cachedItem('item-1') }] })
    coreMock.createItem.mockResolvedValueOnce(cachedItem('created-target'))
    coreMock.deleteItem.mockRejectedValueOnce(offlineError())
    await useEtebaseStore.getState().moveItem('calendar', 'item-1', 'NEW', 'target', 'source')
    const [entry] = await getAll(queueGuard())
    expect(entry).toMatchObject({ type: 'delete', collectionUid: 'source', itemUid: 'item-1', accountFingerprint: TEST_FINGERPRINT })
    await expectOwned(['delete'])
  })

  it('move source-delete quietly cancels at the real queue put boundary without publishing the target', async () => {
    setAccount({ collections: [collection('source'), collection('target')], items: [{ uid: 'item-1', collectionUid: 'source', item: cachedItem('item-1') }] })
    coreMock.createItem.mockResolvedValueOnce(cachedItem('created-target'))
    coreMock.deleteItem.mockRejectedValueOnce(offlineError())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = changeAccountWhenQueuePutRuns(switchAccountAtBoundary)
    try {
      await expect(useEtebaseStore.getState().moveItem('calendar', 'item-1', 'NEW', 'target', 'source')).resolves.toBeNull()
      expect(await getAll()).toEqual([])
      expectNewAccountStateUntouched()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally { putSpy.mockRestore(); errorSpy.mockRestore() }
  })

  it('missing fingerprint quietly cancels before queue persistence', async () => {
    setAccount()
    useEtebaseStore.setState({ accountFingerprint: null })
    coreMock.createItem.mockRejectedValueOnce(offlineError())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put')
    try {
      await expect(useEtebaseStore.getState().createItem('calendar', 'OLD', 'temp-old', 'col-1')).resolves.toBeNull()
      expect(await getAll()).toEqual([])
      expect(putSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally { putSpy.mockRestore(); errorSpy.mockRestore() }
  })

  it.each([
    ['create', { type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content: 'NEW', tempId: 'temp-1' }],
    ['update', { type: 'update', collectionType: 'calendar', collectionUid: 'col-1', content: 'NEW', itemUid: 'item-1' }],
    ['delete', { type: 'delete', collectionType: 'calendar', collectionUid: 'col-1', itemUid: 'item-1' }],
    ['move', { type: 'move', collectionType: 'calendar', collectionUid: 'col-1', targetCollectionUid: 'col-2', content: 'NEW', itemUid: 'item-1' }],
  ] as const)('real sync replay retains exactly one owned %s entry when the remote path is offline', async (_name, queued) => {
    setAccount({
      collections: [collection('col-1'), collection('col-2')],
      items: [{ uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') }],
    })
    await enqueue(queued, queueGuard())
    coreMock.createItem.mockRejectedValue(offlineError())
    coreMock.updateItem.mockRejectedValue(offlineError())
    coreMock.deleteItem.mockRejectedValue(offlineError())

    await useSyncStore.getState().replayOfflineQueue()

    const entries = await getAll(queueGuard())
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ id: expect.any(String), type: queued.type, accountFingerprint: TEST_FINGERPRINT, status: 'pending', retryCount: 0 })
  })

  it.each([
    ['create collection', { type: 'create', collectionType: 'calendar', collectionUid: 'missing', content: 'NEW', tempId: 'temp-1' }],
    ['update item', { type: 'update', collectionType: 'calendar', collectionUid: 'col-1', content: 'NEW', itemUid: 'missing' }],
    ['delete item', { type: 'delete', collectionType: 'calendar', collectionUid: 'col-1', itemUid: 'missing' }],
    ['move target collection', { type: 'move', collectionType: 'calendar', collectionUid: 'col-1', targetCollectionUid: 'missing', content: 'NEW', itemUid: 'item-1' }],
  ] as const)('real sync replay retains the original entry when the %s prerequisite is unavailable', async (name, queued) => {
    setAccount({ items: [{ uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') }] })
    await enqueue(queued, queueGuard())
    const [original] = await getAll(queueGuard())
    // A complete listing without the item confirms a delete; only a listing
    // that could not be read leaves the delete's item unavailable.
    if (name === 'delete item') coreMock.listItems.mockRejectedValueOnce(offlineError())

    await useSyncStore.getState().replayOfflineQueue()

    expect(await getAll(queueGuard())).toEqual([original!])
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(coreMock.updateItem).not.toHaveBeenCalled()
    expect(coreMock.deleteItem).not.toHaveBeenCalled()
  })

  it.each([
    ['create', { type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content: 'NEW', tempId: 'temp-1' }],
    ['update', { type: 'update', collectionType: 'calendar', collectionUid: 'col-1', content: 'NEW', itemUid: 'item-1' }],
    ['delete', { type: 'delete', collectionType: 'calendar', collectionUid: 'col-1', itemUid: 'item-1' }],
    ['move', { type: 'move', collectionType: 'calendar', collectionUid: 'col-1', targetCollectionUid: 'col-2', content: 'NEW', itemUid: 'item-1' }],
  ] as const)('real sync replay removes %s only after confirmed remote success', async (name, queued) => {
    setAccount({
      collections: [collection('col-1'), collection('col-2')],
      items: [{ uid: 'item-1', collectionUid: 'col-1', item: cachedItem('item-1') }],
    })
    await enqueue(queued, queueGuard())
    coreMock.createItem.mockResolvedValue({ uid: name === 'create' ? 'server-created' : 'server-moved' })
    coreMock.updateItem.mockResolvedValue({ uid: 'item-1' })
    coreMock.deleteItem.mockResolvedValue(undefined)

    await useSyncStore.getState().replayOfflineQueue()

    expect(await getAll(queueGuard())).toEqual([])
    if (name === 'create') expect(coreMock.createItem).toHaveReturnedWith(Promise.resolve({ uid: 'server-created' }))
  })

  it('fresh create publishes the returned item atomically, removes temp maps, and supports immediate update', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:fresh-create\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const temp = cachedItem('temp-1')
    const created = remoteItem('server-fresh', content)
    setAccount({ items: [{ uid: 'temp-1', collectionUid: 'col-1', item: temp }] })
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-1' }, queueGuard())
    coreMock.createItem.mockResolvedValueOnce(created)

    await useSyncStore.getState().replayOfflineQueue()

    const state = useEtebaseStore.getState()
    expect(state.itemCache.get('server-fresh')).toBe(created)
    expect(state.itemTypeMap.get('server-fresh')).toBe('calendar')
    expect(state.itemCollectionMap.get('server-fresh')).toBe('col-1')
    expect(state.itemCache.has('temp-1')).toBe(false)
    expect(state.itemTypeMap.has('temp-1')).toBe(false)
    expect(state.itemCollectionMap.has('temp-1')).toBe(false)
    expect(await getAll(queueGuard())).toEqual([])

    coreMock.updateItem.mockResolvedValueOnce(created)
    await useEtebaseStore.getState().updateItem('calendar', 'server-fresh', 'UPDATED')
    expect(coreMock.updateItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ uid: 'col-1' }), created, 'UPDATED', undefined)
  })

  it('account boundary inside create cache publication publishes nothing and leaves a reconciliable checkpoint', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:publish-boundary\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const created = remoteItem('server-boundary', content)
    const remote = [created]
    setAccount()
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-boundary' }, queueGuard())
    coreMock.listItems.mockResolvedValue({ items: [], stoken: null, done: true })
    coreMock.createItem.mockResolvedValueOnce(created)
    const originalMapSet = Map.prototype.set
    let switched = false
    const mapSetSpy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (key, value) {
      const result = originalMapSet.call(this, key, value)
      if (!switched && key === 'server-boundary') {
        switched = true
        bumpAccountEpoch()
        switchAccountAtBoundary()
      }
      return result
    })

    try {
      await useSyncStore.getState().replayOfflineQueue()
    } finally {
      mapSetSpy.mockRestore()
    }

    expectNewAccountStateUntouched()
    expect((await getAll())[0]).toMatchObject({ replayPhase: 'target-confirmed', confirmedTargetUid: 'server-boundary' })

    bumpAccountEpoch()
    setAccount()
    coreMock.listItems.mockResolvedValue({ items: remote, stoken: null, done: true })
    await useSyncStore.getState().replayOfflineQueue()
    expect(coreMock.createItem).toHaveBeenCalledTimes(1)
    expect(useEtebaseStore.getState().itemCache.get('server-boundary')).toBe(created)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('startup replay publishes a fresh target before queue success is exposed', async () => {
    // SyncProvider calls replayOfflineQueue once the restored session and item
    // maps are live; this is the same entry point.
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:cold-start\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const created = remoteItem('server-cold', content)
    setAccount()
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-cold' }, queueGuard())
    coreMock.createItem.mockResolvedValueOnce(created)

    await expect(useSyncStore.getState().replayOfflineQueue()).resolves.toBe(1)

    expect(useEtebaseStore.getState().itemCache.get('server-cold')).toBe(created)
    expect(useEtebaseStore.getState().itemTypeMap.get('server-cold')).toBe('calendar')
    expect(useEtebaseStore.getState().itemCollectionMap.get('server-cold')).toBe('col-1')
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('account boundary after create commit retains recoverable old work and retry reconciles exactly one remote object', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:logical-1\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const remote: any[] = []
    setAccount()
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-1' }, queueGuard())
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    coreMock.listItems.mockImplementation(async () => ({ items: remote, stoken: null, done: true }))
    coreMock.createItem.mockImplementationOnce(async () => {
      const created = remoteItem('server-1', content)
      remote.push(created)
      bumpAccountEpoch()
      switchAccountAtBoundary()
      return created
    })
    try {
      await useSyncStore.getState().replayOfflineQueue()
      expect(remote).toHaveLength(1)
      expect(await getAll()).toHaveLength(1)
      expectNewAccountStateUntouched()

      bumpAccountEpoch()
      setAccount()
      await useSyncStore.getState().replayOfflineQueue()
      expect(remote).toHaveLength(1)
      expect(coreMock.createItem).toHaveBeenCalledTimes(1)
      expect(await getAll(queueGuard())).toEqual([])
      expect(errorSpy).not.toHaveBeenCalled()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally { errorSpy.mockRestore() }
  })

  it('response loss after server commit is reconciled by PIM UID without a second create', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:response-loss-logical\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const created = remoteItem('server-contact', content)
    const remote: any[] = []
    setAccount({ collections: [collection('col-1')] })
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-1' }, queueGuard())
    coreMock.listItems.mockImplementation(async () => ({ items: remote, stoken: null, done: true }))
    coreMock.createItem.mockImplementationOnce(async () => { remote.push(created); throw offlineError() })

    await useSyncStore.getState().replayOfflineQueue()
    expect(remote).toHaveLength(1)
    await useSyncStore.getState().replayOfflineQueue()

    expect(coreMock.createItem).toHaveBeenCalledTimes(1)
    expect(await getAll(queueGuard())).toEqual([])
    expect(useEtebaseStore.getState().itemCache.get('server-contact')).toBe(created)
    expect(useEtebaseStore.getState().itemTypeMap.get('server-contact')).toBe('calendar')
    expect(useEtebaseStore.getState().itemCollectionMap.get('server-contact')).toBe('col-1')

    const updated = remoteItem('server-contact', 'UPDATED')
    coreMock.updateItem.mockResolvedValueOnce(updated)
    await useEtebaseStore.getState().updateItem('calendar', 'server-contact', 'UPDATED')
    expect(coreMock.updateItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ uid: 'col-1' }), created, 'UPDATED', undefined)

    coreMock.deleteItem.mockResolvedValueOnce(undefined)
    await useEtebaseStore.getState().deleteItem('calendar', 'server-contact')
    expect(coreMock.deleteItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ uid: 'col-1' }), updated)
  })

  it('local queue removal abort after create checkpoint retains progress and retry does not duplicate', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:idb-failure-logical\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const created = remoteItem('server-idb', content)
    const remote = [created]
    setAccount()
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'col-1', content, tempId: 'temp-idb' }, queueGuard())
    coreMock.listItems.mockResolvedValue({ items: remote, stoken: null, done: true })
    const originalDelete = IDBObjectStore.prototype.delete
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(function (...args) {
      const request = originalDelete.apply(this, args)
      this.transaction.abort()
      return request
    })
    try {
      await useSyncStore.getState().replayOfflineQueue()
    } finally {
      deleteSpy.mockRestore()
    }
    expect((await getAll(queueGuard()))[0]).toMatchObject({
      replayPhase: 'target-confirmed', confirmedTargetUid: 'server-idb',
      retryCount: 0, status: 'pending',
    })
    expect(useEtebaseStore.getState().itemCache.get('server-idb')).toBe(created)
    expect(useEtebaseStore.getState().itemTypeMap.get('server-idb')).toBe('calendar')
    expect(useEtebaseStore.getState().itemCollectionMap.get('server-idb')).toBe('col-1')

    const secondDeleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(function (...args) {
      const request = originalDelete.apply(this, args)
      this.transaction.abort()
      return request
    })
    try {
      await useSyncStore.getState().replayOfflineQueue()
    } finally {
      secondDeleteSpy.mockRestore()
    }
    expect((await getAll(queueGuard()))[0]).toMatchObject({ retryCount: 0, status: 'pending' })

    await useSyncStore.getState().replayOfflineQueue()
    expect(coreMock.createItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('move checkpoints one target and retries only source deletion after an ambiguous failure', async () => {
    const content = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:move-logical\r\nEND:VEVENT\r\nEND:VCALENDAR'
    const source = remoteItem('source-item', content)
    const target: any[] = []
    const sourceItems: any[] = [source]
    setAccount({ collections: [collection('source'), collection('target')], items: [{ uid: 'source-item', collectionUid: 'source', item: source }] })
    await enqueue({ type: 'move', collectionType: 'calendar', collectionUid: 'source', targetCollectionUid: 'target', content, itemUid: 'source-item' }, queueGuard())
    coreMock.listItems.mockImplementation(async (_account, col) => ({ items: col.uid === 'target' ? target : sourceItems, stoken: null, done: true }))
    coreMock.createItem.mockImplementationOnce(async () => { const item = remoteItem('target-item', content); target.push(item); return item })
    coreMock.deleteItem.mockRejectedValueOnce(offlineError()).mockImplementationOnce(async () => { sourceItems.splice(0) })

    await useSyncStore.getState().replayOfflineQueue()
    expect(target).toHaveLength(1)
    expect((await getAll(queueGuard()))[0]).toMatchObject({ replayPhase: 'target-confirmed', confirmedTargetUid: 'target-item' })
    expect(useEtebaseStore.getState().itemCache.get('source-item')).toBe(source)
    expect(useEtebaseStore.getState().itemTypeMap.get('source-item')).toBe('calendar')
    expect(useEtebaseStore.getState().itemCollectionMap.get('source-item')).toBe('source')
    await useSyncStore.getState().replayOfflineQueue()

    expect(coreMock.createItem).toHaveBeenCalledTimes(1)
    expect(target).toHaveLength(1)
    expect(sourceItems).toEqual([])
    expect(await getAll(queueGuard())).toEqual([])
    expect(useEtebaseStore.getState().itemCache.get('target-item')).toBe(target[0])
    expect(useEtebaseStore.getState().itemTypeMap.get('target-item')).toBe('calendar')
    expect(useEtebaseStore.getState().itemCollectionMap.get('target-item')).toBe('target')
    expect(useEtebaseStore.getState().itemCache.has('source-item')).toBe(false)
    expect(useEtebaseStore.getState().itemTypeMap.has('source-item')).toBe(false)
    expect(useEtebaseStore.getState().itemCollectionMap.has('source-item')).toBe(false)

    coreMock.deleteItem.mockResolvedValueOnce(undefined)
    await useEtebaseStore.getState().deleteItem('calendar', 'target-item')
    expect(coreMock.deleteItem).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ uid: 'target' }), target[0])
  })

  it('publishes the pending count of a previous session once the account is restored after sync initialization', async () => {
    // A previous page load queued a note delete while offline.
    setNoteAccount([])
    await expect(useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })).resolves.toBe('queued')
    const [queued] = await getAll(queueGuard())
    expect(queued).toMatchObject({ type: 'delete', itemUid: 'note-1', collectionUid: 'notes-1', accountFingerprint: TEST_FINGERPRINT, status: 'pending' })
    expect(queued!.content).toBeUndefined()

    // Reload: sync initialization runs before the session is restored, in the same account epoch.
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState({ pendingQueueCount: 0, failedQueueCount: 0 })
    const restoreWindow = lendBrowserEventWindow()
    const cleanup = useSyncStore.getState().initializeSync()
    try {
      // Let the count read that started without an account finish before one is published.
      await vi.dynamicImportSettled()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(useSyncStore.getState().pendingQueueCount).toBe(0)

      setNoteAccount([])

      await vi.waitFor(() => expect(useSyncStore.getState().pendingQueueCount).toBe(1))
      expect(useSyncStore.getState().failedQueueCount).toBe(0)
      expect(await getAll(queueGuard())).toEqual([queued!])
      expect(coreMock.listItems).not.toHaveBeenCalled()
      expect(coreMock.deleteItem).not.toHaveBeenCalled()
    } finally {
      cleanup()
      restoreWindow()
      useSyncStore.setState(useSyncStore.getInitialState(), true)
    }
  })

  it('publishes only the new account pending count after an account switch, also while the old account count read is in flight', async () => {
    const queueDelete = (itemUid: string, fingerprint: string) =>
      enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'notes-1', itemUid }, queueGuard(fingerprint))
    await queueDelete('note-1', TEST_FINGERPRINT)
    await queueDelete('note-2', 'new-account')
    await queueDelete('note-3', 'new-account')
    useSyncStore.setState({ pendingQueueCount: 0, failedQueueCount: 0 })
    const published: number[] = []
    const stopRecording = useSyncStore.subscribe((state) => { published.push(state.pendingQueueCount) })
    const restoreWindow = lendBrowserEventWindow()
    const cleanup = useSyncStore.getState().initializeSync()
    try {
      await vi.dynamicImportSettled()
      await new Promise((resolve) => setTimeout(resolve, 0))

      setNoteAccount([])
      await vi.waitFor(() => expect(useSyncStore.getState().pendingQueueCount).toBe(1))

      bumpAccountEpoch()
      switchAccountAtBoundary()
      await vi.waitFor(() => expect(useSyncStore.getState().pendingQueueCount).toBe(2))

      // Back to the first account, then away again before its count read can finish.
      bumpAccountEpoch()
      setNoteAccount([])
      await vi.waitFor(() => expect(useSyncStore.getState().pendingQueueCount).toBe(1))
      published.length = 0
      bumpAccountEpoch()
      switchAccountAtBoundary()
      bumpAccountEpoch()
      setNoteAccount([])
      bumpAccountEpoch()
      switchAccountAtBoundary()
      await vi.waitFor(() => expect(useSyncStore.getState().pendingQueueCount).toBe(2))
      await new Promise((resolve) => setTimeout(resolve, 50))

      expect(useSyncStore.getState().pendingQueueCount).toBe(2)
      expect(published).not.toContain(1)
      expect((await getAll()).map((entry) => entry.itemUid)).toEqual(['note-1', 'note-2', 'note-3'])
    } finally {
      stopRecording()
      cleanup()
      restoreWindow()
      useSyncStore.setState(useSyncStore.getInitialState(), true)
    }
  })

  it('does not publish a restored account pending count after sync initialization was cleaned up', async () => {
    await enqueue({ type: 'delete', collectionType: 'notes', collectionUid: 'notes-1', itemUid: 'note-1' }, queueGuard())
    useSyncStore.setState({ pendingQueueCount: 0, failedQueueCount: 0 })
    const restoreWindow = lendBrowserEventWindow()
    try {
      // Cleaned up before the account watcher could attach, as in a double-invoked effect.
      useSyncStore.getState().initializeSync()()
      await vi.dynamicImportSettled()
      await new Promise((resolve) => setTimeout(resolve, 0))
      setNoteAccount([])
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(useSyncStore.getState().pendingQueueCount).toBe(0)

      // Cleaned up after the watcher attached, with the restored account's count read still in flight.
      useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
      const cleanup = useSyncStore.getState().initializeSync()
      await vi.dynamicImportSettled()
      await new Promise((resolve) => setTimeout(resolve, 0))
      setNoteAccount([])
      cleanup()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(useSyncStore.getState().pendingQueueCount).toBe(0)

      expect(await getPendingCount(queueGuard())).toBe(1)
    } finally {
      restoreWindow()
      useSyncStore.setState(useSyncStore.getInitialState(), true)
    }
  })

  describe('C3a-R14 acknowledged-prefix settlement through the pinned SDK', () => {
    const originalRequest = EtebaseRequest.default
    const isItemBatch = (method: string, path: string) => method === 'post' && /(^|\/)item\/batch$/.test(path)
    const vtodo = (index: number) => `BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:c3a-r14-${index}\r\nSUMMARY:C3a-R14 ${index}\r\nEND:VTODO\r\nEND:VCALENDAR`
    const contents = Array.from({ length: 25 }, (_, index) => ({ content: vtodo(index), tempId: `c3a-r14-temp-${index}` }))
    let server: ReferenceServer
    let batchOutcomes: string[]

    beforeEach(() => {
      server = new ReferenceServer()
      batchOutcomes = []
      // Records what each item batch request did at the transport; everything else passes through.
      EtebaseRequest.default = async (url: string, options: any = {}) => {
        const method = String(options.method ?? 'get').toLowerCase()
        const path = new URL(url).pathname.split('/').filter(Boolean).join('/')
        if (!isItemBatch(method, path)) return server.handle(url, options)
        try {
          const response = await server.handle(url, options)
          batchOutcomes.push(response.ok ? 'acknowledged' : `status-${response.status}`)
          return response
        } catch (err) {
          batchOutcomes.push('network-failure')
          throw err
        }
      }
    })

    afterEach(() => {
      EtebaseRequest.default = originalRequest
    })

    async function installRealTasksAccount() {
      const { account } = await makeSavedNote('C3a-R14 unused', '')
      const tasksCollection = await account.getCollectionManager().create('etebase.vtodo', { name: 'C3a-R14 tasks', mtime: 1 }, '')
      tasksCollection.encryptedCollection.__markSaved()
      server.seed(tasksCollection, [])
      useEtebaseStore.setState({
        account,
        accountFingerprint: TEST_FINGERPRINT,
        collections: { calendar: [], tasks: [tasksCollection], contacts: [], notes: [], preferences: [] },
        itemCache: new Map(),
        itemTypeMap: new Map(),
        itemCollectionMap: new Map(),
        domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
        isInitialized: true,
        syncEngine: null,
      } as any)
      return { account, tasksCollection }
    }

    async function serverItemUids(account: any, tasksCollection: any): Promise<string[]> {
      const response = await account.getCollectionManager().getItemManager(tasksCollection).list()
      return response.data.filter((item: any) => !item.isDeleted).map((item: any) => item.uid).sort()
    }

    it('C3a-R14 control: the pinned SDK fixture acknowledges all 25 items in two chunks', async () => {
      const { account, tasksCollection } = await installRealTasksAccount()
      const onCommitted = vi.fn()

      const uids = await useEtebaseStore.getState().createItemsBatch('tasks', contents, tasksCollection.uid, onCommitted)

      expect(batchOutcomes).toEqual(['acknowledged', 'acknowledged'])
      expect(uids.every((uid) => typeof uid === 'string')).toBe(true)
      expect(onCommitted).toHaveBeenCalledTimes(25)
      expect(await serverItemUids(account, tasksCollection)).toEqual([...uids as string[]].sort())
      expect(await getAll(queueGuard())).toEqual([])
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it.each<[string, boolean, string[]]>([
      ['production queue config', false, []],
      ['test queue config', true, contents.slice(20).map(({ tempId }) => tempId)],
    ])('C3a-R14 keeps the 20 acknowledged items when the second chunk fails offline before it is applied (%s)', async (_label, encryptedQueue, expectedQueuedTempIds) => {
      _setEncryptedQueuePersistenceAvailableForTests(encryptedQueue)
      const { account, tasksCollection } = await installRealTasksAccount()
      let batchRequests = 0
      const secondChunk = server.holdNext((method, path) => isItemBatch(method, path) && ++batchRequests === 2)
      const onCommitted = vi.fn()
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const settling = useEtebaseStore.getState().createItemsBatch('tasks', contents, tasksCollection.uid, onCommitted)

        // Fixture proof: chunk 1 was acknowledged and applied before chunk 2 reached the transport.
        await secondChunk.arrived
        expect(batchOutcomes).toEqual(['acknowledged'])
        const acknowledgedOnServer = await serverItemUids(account, tasksCollection)
        expect(acknowledgedOnServer).toHaveLength(20)

        // Chunk 2 fails as a network error before the server applies it.
        secondChunk.release(true)
        const uids = await settling

        // Fixture proof: chunk 2 failed at the transport, was not retried, and the server still holds only chunk 1.
        expect(batchOutcomes).toEqual(['acknowledged', 'network-failure'])
        expect(await serverItemUids(account, tasksCollection)).toEqual(acknowledgedOnServer)

        // Settlement: the acknowledged prefix is returned and published; the unsent suffix is not.
        expect(uids).toHaveLength(25)
        expect(uids.slice(0, 20).every((uid) => typeof uid === 'string')).toBe(true)
        expect([...uids.slice(0, 20) as string[]].sort()).toEqual(acknowledgedOnServer)
        expect(uids.slice(20)).toEqual([null, null, null, null, null])
        expect(onCommitted.mock.calls.map(([tempId]) => tempId)).toEqual(contents.slice(0, 20).map(({ tempId }) => tempId))
        expect(onCommitted.mock.calls.map(([, item]) => item.uid)).toEqual(uids.slice(0, 20))
        const state = useEtebaseStore.getState()
        expect([...state.itemCache.keys()].sort()).toEqual(acknowledgedOnServer)
        for (const [tempId, item] of onCommitted.mock.calls) {
          expect(state.itemCache.get(item.uid), `itemCache for ${tempId}`).toBe(item)
          expect(state.itemTypeMap.get(item.uid)).toBe('tasks')
          expect(state.itemCollectionMap.get(item.uid)).toBe(tasksCollection.uid)
        }

        // No acknowledged item is re-enqueued; only the unacknowledged suffix may be, when the queue can hold it.
        const queued = await getAll(queueGuard())
        expect(queued.map((entry) => entry.tempId)).toEqual(expectedQueuedTempIds)
        expect(queued.every((entry) => entry.type === 'create' && entry.collectionType === 'tasks' && entry.collectionUid === tasksCollection.uid)).toBe(true)
        expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      } finally {
        errorSpy.mockRestore()
      }
    })
  })

  // C3b single-create outcomes (PLAN §7 R10, R10b) through the real bridge, the actual core
  // createItem and the pinned, patched SDK against the reference transport. The transport proves
  // what the synthetic server holds; it is not real-provider or deployed-server proof.
  describe('C3b createTask through the pinned SDK', () => {
    const originalRequest = EtebaseRequest.default
    const isItemBatch = (method: string, path: string) => method === 'post' && /(^|\/)item\/(batch|transaction)$/.test(path)
    const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ resolved: value }), (error: unknown) => ({ rejected: error }))
    let server: ReferenceServer
    let batches: string[]
    let fault: 'none' | 'offline-before-apply' | 'response-lost'

    let restoreLocks: () => void
    beforeEach(async () => {
      restoreLocks = installLocks()
      const actualCore = await vi.importActual<typeof import('@silentsuite/core')>('@silentsuite/core')
      // This file mocks core createItem; these cases use the actual one, so the SDK sends the write.
      coreMock.createItem.mockImplementation(actualCore.createItem)
      // Production queue configuration: plaintext create content is refused.
      _setEncryptedQueuePersistenceAvailableForTests(false)
      useAuthStore.setState({ canWrite: () => true } as any)
      useTaskStore.setState({ tasks: [] })
      server = new ReferenceServer()
      batches = []
      fault = 'none'
      // Logs what each item batch request did at the transport; everything else passes through.
      EtebaseRequest.default = async (url: string, options: any = {}) => {
        const method = String(options.method ?? 'get').toLowerCase()
        const path = new URL(url).pathname.split('/').filter(Boolean).join('/')
        if (!isItemBatch(method, path)) return server.handle(url, options)
        if (fault === 'offline-before-apply') {
          batches.push('network-failure')
          throw new TypeError('Network request failed')
        }
        const response = await server.handle(url, options)
        if (fault === 'response-lost') {
          batches.push('applied-response-lost')
          throw new TypeError('Network request failed')
        }
        batches.push(response.ok ? 'acknowledged' : `status-${response.status}`)
        return response
      }
    })

    afterEach(async () => {
      restoreLocks()
      EtebaseRequest.default = originalRequest
      vi.restoreAllMocks()
      await clearDataCache()
    })

    async function installRealTaskList() {
      const { account } = await makeSavedNote('C3b unused', '')
      const tasksCollection = await account.getCollectionManager().create('etebase.vtodo', { name: 'C3b tasks', mtime: 1 }, '')
      tasksCollection.encryptedCollection.__markSaved()
      server.seed(tasksCollection, [])
      useEtebaseStore.setState({
        account,
        accountFingerprint: TEST_FINGERPRINT,
        collections: { calendar: [], tasks: [tasksCollection], contacts: [], notes: [], preferences: [] },
        itemCache: new Map(),
        itemTypeMap: new Map(),
        itemCollectionMap: new Map(),
        domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
        isInitialized: true,
        syncEngine: null,
      } as any)
      const serverTexts = async (): Promise<{ uid: string; text: string }[]> => {
        const response = await account.getCollectionManager().getItemManager(tasksCollection).list()
        return Promise.all(response.data
          .filter((item: any) => !item.isDeleted)
          .map(async (item: any) => ({ uid: item.uid, text: new TextDecoder().decode(await item.getContent()) })))
      }
      return { tasksCollection, serverTexts }
    }

    async function existingTask() {
      // Exercise the durable envelope key, not the in-memory key used by other fixtures.
      await resetDataCache()
      const marker = vi.spyOn(generation, 'offlineGeneration').mockReturnValue('test')
      const { tasksCollection, serverTexts } = await installRealTaskList()
      const core = await vi.importActual<typeof import('@silentsuite/core')>('@silentsuite/core')
      coreMock.updateItem.mockImplementation(core.updateItem)
      coreMock.listItems.mockImplementation(core.listItems)
      const task = await useTaskStore.getState().createTask({ title: 'Original', listId: tasksCollection.uid })
      useEtebaseStore.setState({ offlineCopy: { generation: 'test', saved: {} }, offlineReplayBlocked: false, retireOfflineBase: vi.fn() })
      const manager = useEtebaseStore.getState().account!.getCollectionManager().getItemManager(tasksCollection)
      const peerEdit = async () => {
        const peer = await manager.fetch(task.id)
        await peer.setContent(core.serializeTask({ ...task, title: 'Peer edit' }))
        await manager.batch([peer])
      }
      return { task, serverTexts, peerEdit, marker, manager }
    }

    it.each(['online', 'offline', 'read-only'] as const)('checks task access while discovery holds replay (%s)', async mode => {
      const { task, serverTexts } = await existingTask()
      useEtebaseStore.setState({ offlineReplayBlocked: true })
      if (mode === 'read-only') useEtebaseStore.getState().collections.tasks[0].encryptedCollection.accessLevel = 0
      if (mode === 'offline') fault = 'offline-before-apply'
      const outcome = await useTaskStore.getState().updateTask(task.id, { title: 'During discovery' })
      await useTaskStore.getState().toggleComplete(task.id)
      if (mode === 'read-only') {
        expect(outcome).toBe(false)
        expect(batches).toEqual(['acknowledged'])
        expect(await getAll()).toEqual([])
        expect(useTaskStore.getState().tasks[0]).toMatchObject({ title: 'Original', completed: false })
        return
      }
      expect(outcome).toBe(mode === 'online' ? 'remote' : 'queued')
      if (mode === 'offline') {
        fault = 'none'
        expect(await useSyncStore.getState().replayOfflineQueue()).toBe(0)
        expect(await getAll()).toHaveLength(1)
        useEtebaseStore.setState({ offlineReplayBlocked: false })
        expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
      }
      const saved = (await serverTexts())[0]!.text
      expect(saved).toContain('SUMMARY:During discovery')
      expect(saved).toContain('STATUS:COMPLETED')
    })

    it.each(['edit', 'delete'])('discard restores the polled task after a peer %s and an empty delta', async action => {
      const { task, manager, peerEdit } = await existingTask()
      const { createWebPageConsumer } = await import('@/app/lib/sync-page-consumer')
      const core = await import('@silentsuite/core')
      const consumer = createWebPageConsumer(core, useEtebaseStore.getState().account, getAccountEpoch())
      const poll = async (rows: any[]) => {
        const page = await consumer.begin('etebase.vtodo', task.listId!)!(rows, false, () => true)
        page!.check()
        page!.publish()
      }
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Local' })).toBe('queued')
      fault = 'none'
      if (action === 'edit') await peerEdit()
      else {
        const peer = await manager.fetch(task.id)
        peer.delete()
        await manager.batch([peer])
      }
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getFailedCount(queueGuard())).toBe(1)
      useSyncStore.setState({ failedQueueCount: 1 })
      try {
        await poll([await manager.fetch(task.id)])
        expect(useTaskStore.getState().tasks[0]?.title).toBe('Local')
        await clearFailed(queueGuard())
      } finally {
        useSyncStore.setState({ failedQueueCount: 0 })
      }
      await poll([])
      expect(await getAll()).toEqual([])
      expect(useTaskStore.getState().tasks.map(row => row.title)).toEqual(action === 'edit' ? ['Peer edit'] : [])
    })

    it('refuses offline task custody without Web Locks but still saves online', async () => {
      const { task } = await existingTask()
      restoreLocks()
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Online' })).toBe('remote')
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Cannot keep' })).toBe(false)
      expect(await getAll()).toEqual([])
      expect(await getItemsByType('tasks')).toEqual([])
      expect(useTaskStore.getState().tasks[0]?.title).toBe('Online')
      expect(toastMock.showErrorToast).toHaveBeenCalledOnce()
    })

    it.each(['open', 'closed'])('leaves the local cache to the account that signed in since, and refuses an offline task edit (databases %s)', async databases => {
      trackConnections()
      try {
        const { task } = await existingTask()
        await ensureFingerprint(TEST_FINGERPRINT, getAccountEpoch())
        expect(await dataCache.ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
        expect(await getAll(queueGuard())).toEqual([])
        const expectTheirsKept = await anotherAccountOwnsCache('another account')
        if (databases === 'closed') await browserCloses(['silentsuite-data-cache', 'silentsuite-offline-queue'])
        fault = 'offline-before-apply'

        expect(await useTaskStore.getState().updateTask(task.id, { title: 'Of this account' })).toBe(false)

        await expectTheirsKept()
        expect(await getAll()).toEqual([])
        expect(useTaskStore.getState().tasks[0]?.title).toBe('Original')
        expect(toastMock.showErrorToast.mock.calls).toEqual([['Failed to save task. Sync and try again.']])
      } finally {
        stopTracking()
      }
    })

    it('accepts a second save on the exact bytes just written even if parsing normalizes them', async () => {
      const { task } = await existingTask()
      expect(await useTaskStore.getState().updateTask(task.id, { categories: [''], percent_complete: 100, completed: false })).toBe('remote')
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Second' })).toBe('remote')
    })

    it.each(['account', 'disabled', 'other tab'] as const)('rejects an interrupted save after a boundary (%s)', async boundary => {
      const { task, marker } = await existingTask()
      const request = server.holdNext((_, path) => path.endsWith('item/transaction'))
      const saving = useTaskStore.getState().updateTask(task.id, { title: 'Interrupted' })
      await request.arrived
      if (boundary === 'account') {
        bumpAccountEpoch()
        useEtebaseStore.setState({ accountFingerprint: 'other' })
        useTaskStore.setState({ tasks: [{ ...task, title: 'Other account' }] })
      } else if (boundary === 'disabled') {
        useEtebaseStore.setState({ offlineCopy: null, offlineReplayBlocked: undefined })
      } else {
        marker.mockReturnValue('another-generation')
      }
      request.release(true)
      expect(await saving).toBe(false)
      expect(await getAll()).toEqual([])
      expect(useTaskStore.getState().tasks[0]?.title).toBe(boundary === 'account' ? 'Other account' : 'Original')
      if (boundary === 'account') expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    })

    it('excludes another tab from task replay until acknowledgement', async () => {
      const { task } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Exclusive' })).toBe('queued')
      let granted = false
      await replay(async () => {
        const second = await holdReplayLock('shared', 20)
        granted = !!second
        second?.()
        return { remoteMutationConfirmed: true }
      }, queueGuard())
      expect(granted).toBe(false)
      expect(await getAll()).toEqual([])
    })

    it('does not retry a task that failed while another replay waited for the lock', async () => {
      const locks = installNamedLocks()
      try {
        const { task, peerEdit } = await existingTask()
        fault = 'offline-before-apply'
        expect(await useTaskStore.getState().updateTask(task.id, { title: 'Local' })).toBe('queued')
        fault = 'none'
        await peerEdit()
        const request = server.holdNext((_, path) => path.endsWith('item/transaction'))
        const first = useSyncStore.getState().replayOfflineQueue()
        await request.arrived
        const send = vi.fn(async () => ({ remoteMutationConfirmed: true as const }))
        const second = replay(send, queueGuard())
        try {
          await vi.waitFor(() => expect(locks.pending()).toHaveLength(1))
        } finally {
          request.release(false)
        }
        await Promise.all([first, second])
        expect(send).not.toHaveBeenCalled()
        expect(await getFailedCount(queueGuard())).toBe(1)
      } finally {
        locks.restore()
      }
    })

    it('retains the edit for discard after confirmed remote deletion, including on retry', async () => {
      const { task, manager, serverTexts } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Never recreate' })).toBe('queued')
      fault = 'none'
      const deleted = await manager.fetch(task.id)
      deleted.delete()
      await manager.batch([deleted])
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getFailedCount(queueGuard())).toBe(1)
      await retryFailed(queueGuard())
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getFailedCount(queueGuard())).toBe(1)
      expect(await serverTexts()).toEqual([])
      expect(server.transactions).toHaveLength(0)
    })

    async function queuedTaskText() {
      const [row] = await getAll(queueGuard())
      const opened = await openQueuePayload(row!.sealed!,
        taskEditBinding(TEST_FINGERPRINT, row!.itemUid!), getAccountEpoch())
      return opened.kind === 'opened' ? JSON.parse(opened.plaintext).content : undefined
    }

    it('restores the original task on Discard after repeated server refusals', async () => {
      const { task } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Local' })).toBe('queued')
      fault = 'none'
      for (let attempt = 0; attempt < 3; attempt++) {
        await replay(async () => { throw new Error('Forbidden') }, queueGuard())
      }
      expect(await getFailedCount(queueGuard())).toBe(1)
      await clearFailed(queueGuard())
      expect(useTaskStore.getState().tasks[0]?.title).toBe('Original')
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Next' })).toBe('remote')
    })

    it('leaves a queued task editable only by Retry or Discard when its list disappears', async () => {
      const { task } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Local' })).toBe('queued')
      fault = 'none'
      const { collections } = useEtebaseStore.getState()
      useEtebaseStore.setState({ collections: { ...collections, tasks: [] } })
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getFailedCount(queueGuard())).toBe(1)
      expect(await queuedTaskText()).toContain('SUMMARY:Local')
      await clearFailed(queueGuard())
      expect(await getAll()).toEqual([])
      expect(server.transactions).toHaveLength(0)
    })

    it('removes a pending task deletion with its list after an offline edit', async () => {
      const { task } = await existingTask()
      const { account, collections } = useEtebaseStore.getState()
      const other = await account!.getCollectionManager().create('etebase.vtodo', { name: 'Other', mtime: 1 }, '')
      useEtebaseStore.setState({ collections: { ...collections, tasks: [...collections.tasks, other] } })
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Local' })).toBe('queued')
      await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: task.listId, itemUid: task.id }, queueGuard())
      expect(await getAll()).toMatchObject([{ type: 'delete' }])
      fault = 'none'
      useEtebaseStore.setState({ syncEngine: { getStatus: () => 'synced', untrackCollection: vi.fn() } as never })
      expect(await useEtebaseStore.getState().deleteCollection('tasks', task.listId!)).toBe(true)
      expect(await getAll()).toEqual([])
    })

    it('replays the latest encrypted task after a display cache schema reset', async () => {
      const { task, serverTexts } = await existingTask()
      fault = 'offline-before-apply'
      const keyReady = vi.spyOn(dataCache, 'ensureEncryptedEnvelope')
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Local revision' })).toBe('queued')
      // Only this account's key may seal it.
      expect(keyReady.mock.calls).toEqual([[getAccountEpoch(), TEST_FINGERPRINT]])
      await useTaskStore.getState().toggleComplete(task.id)
      expect(JSON.stringify(await getAll())).not.toContain('Local revision')
      await putMeta({ accountFingerprint: TEST_FINGERPRINT, cacheSchemaVersion: CACHE_SCHEMA_VERSION - 1, lastInvalidatedAt: null })
      expect(await ensureFingerprint(TEST_FINGERPRINT)).toBe(false)
      expect(await getItemsByType('tasks')).toEqual([])
      fault = 'none'
      expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
      const rows = await serverTexts()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.text).toContain('SUMMARY:Local revision')
      expect(rows[0]?.text).toContain('STATUS:COMPLETED')
      expect(await getAll()).toEqual([])
    })

    it.each(['first', 'replacement'] as const)('checks opt-out at the final IndexedDB write (%s)', async phase => {
      const { task, marker } = await existingTask()
      fault = 'offline-before-apply'
      if (phase === 'replacement') {
        expect(await useTaskStore.getState().updateTask(task.id, { title: 'Accepted' })).toBe('queued')
      }
      const put = IDBObjectStore.prototype.put
      let interrupted = false
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (...args) {
        const request = put.apply(this, args)
        if (this.name === 'mutations') {
          interrupted = true
          marker.mockReturnValue(null)
        }
        return request
      })
      const outcome = await useTaskStore.getState().updateTask(task.id, { title: 'After opt-out' })
      expect(interrupted).toBe(true)
      expect(outcome).toBe(false)
      expect(await getAll()).toHaveLength(phase === 'first' ? 0 : 1)
      if (phase === 'replacement') expect(await queuedTaskText()).toContain('SUMMARY:Accepted')
    })

    it('keeps the previous encrypted edit when a replacement queue transaction aborts', async () => {
      const { task, serverTexts } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Accepted' })).toBe('queued')
      const put = IDBObjectStore.prototype.put
      const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (...args) {
        const request = put.apply(this, args)
        if (this.name === 'mutations') this.transaction.abort()
        return request
      })
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await useTaskStore.getState().updateTask(task.id, { title: 'Unconfirmed' })).toBe(false)
      } finally {
        fail.mockRestore()
        errors.mockRestore()
      }
      expect(useTaskStore.getState().tasks[0]?.title).toBe('Accepted')
      fault = 'none'
      expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
      expect((await serverTexts())[0]?.text).toContain('SUMMARY:Accepted')
    })

    it('retries retirement without a second write after interrupted acknowledgement', async () => {
      const { task } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Only once' })).toBe('queued')
      fault = 'none'
      const retire = vi.fn().mockRejectedValueOnce(new Error('Interrupted')).mockResolvedValue(undefined)
      useEtebaseStore.setState({ retireOfflineBase: retire })
      expect(await useSyncStore.getState().replayOfflineQueue()).toBe(0)
      expect(await getAll(queueGuard())).toMatchObject([{ status: 'pending', retryCount: 0 }])
      expect(await useSyncStore.getState().replayOfflineQueue()).toBe(1)
      expect(retire).toHaveBeenCalledTimes(2)
      expect(server.transactions).toHaveLength(1)
      expect(await getAll()).toEqual([])
    })

    it('never sends a waiting completion unconditionally after disabling the copy', async () => {
      const { task, serverTexts } = await existingTask()
      const request = server.holdNext((_, path) => path.endsWith('item/transaction'))
      const title = useTaskStore.getState().updateTask(task.id, { title: 'Acknowledged' })
      await request.arrived
      const completing = useTaskStore.getState().toggleComplete(task.id)
      useEtebaseStore.setState({ offlineCopy: null, offlineReplayBlocked: undefined })
      request.release(false)
      expect(await title).toBe('remote')
      await completing
      expect(batches).toEqual(['acknowledged', 'acknowledged'])
      expect((await serverTexts())[0]?.text).toContain('STATUS:NEEDS-ACTION')
      expect(useTaskStore.getState().tasks[0]?.completed).toBe(false)
    })

    it('refuses a stale live task save and rolls back only the optimistic edit', async () => {
      const { task, serverTexts, peerEdit } = await existingTask()
      await peerEdit()
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Stale' })).toBe(false)
      expect((await serverTexts())[0]?.text).toContain('SUMMARY:Peer edit')
      expect(useTaskStore.getState().tasks[0]?.title).toBe('Original')
      expect(await getAll(queueGuard())).toHaveLength(0)
    })

    it('refuses an older displayed task after the SDK cache advances', async () => {
      const { task, serverTexts, peerEdit } = await existingTask()
      await peerEdit()
      const state = useEtebaseStore.getState()
      const manager = state.account!.getCollectionManager().getItemManager(state.collections.tasks[0])
      useEtebaseStore.setState({ itemCache: new Map([[task.id, await manager.fetch(task.id)]]) })
      await useTaskStore.getState().toggleComplete(task.id)
      expect((await serverTexts())[0]?.text).toContain('SUMMARY:Peer edit')
      expect(server.transactions).toHaveLength(0)
    })

    it('keeps a failed task edit intact when completion is refused', async () => {
      const { task, peerEdit } = await existingTask()
      fault = 'offline-before-apply'
      await useTaskStore.getState().updateTask(task.id, { title: 'Held' })
      fault = 'none'
      await peerEdit()
      await useSyncStore.getState().replayOfflineQueue()
      await useTaskStore.getState().toggleComplete(task.id)
      expect(useTaskStore.getState().tasks[0]?.completed).toBe(false)
      expect(await getFailedCount(queueGuard())).toBe(1)
      const content = await queuedTaskText()
      expect(content).toContain('SUMMARY:Held')
      expect(content).toContain('STATUS:NEEDS-ACTION')
    })

    it('reconciles an applied task edit after a lost response without writing twice', async () => {
      const { task } = await existingTask()
      fault = 'response-lost'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Applied' })).toBe('queued')
      fault = 'none'
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getAll(queueGuard())).toHaveLength(0)
      expect(server.transactions).toHaveLength(1)
    })

    it('preserves completion when the earlier title edit loses its connection late', async () => {
      const { task, serverTexts } = await existingTask()
      const request = server.holdNext((_, path) => path.endsWith('item/transaction'))
      const title = useTaskStore.getState().updateTask(task.id, { title: 'Both' })
      await request.arrived
      fault = 'offline-before-apply'
      const completion = useTaskStore.getState().toggleComplete(task.id)
      expect(useTaskStore.getState().tasks[0]?.completed).toBe(true)
      request.release(true)
      await Promise.all([title, completion])
      fault = 'none'
      expect(await getAll(queueGuard())).toHaveLength(1)
      await useSyncStore.getState().replayOfflineQueue()
      const saved = (await serverTexts())[0]!.text
      expect(saved).toContain('SUMMARY:Both')
      expect(saved).toContain('STATUS:COMPLETED')
    })

    it('does not send a completion past a queued edit or lose it on replay', async () => {
      const { task, serverTexts } = await existingTask()
      fault = 'offline-before-apply'
      expect(await useTaskStore.getState().updateTask(task.id, { title: 'Queued' })).toBe('queued')
      fault = 'none'
      await useTaskStore.getState().toggleComplete(task.id)
      expect(server.transactions).toHaveLength(0)
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getAll(queueGuard())).toHaveLength(0)
      expect((await serverTexts())[0]?.text).toContain('STATUS:COMPLETED')
    })

    it.each([false, true])('keeps an existing task edit encrypted when the network drops (conflict %s)', async conflict => {
      const { task, serverTexts, peerEdit } = await existingTask()
      fault = 'offline-before-apply'
      const outcome = await useTaskStore.getState().updateTask(task.id, { title: 'Local edit' })
      const pending = await getAll(queueGuard())
      expect(batches).toEqual(['acknowledged', 'network-failure'])
      expect((await serverTexts())[0]?.text).toContain('SUMMARY:Original')
      expect({ outcome, pending: pending.length, shown: useTaskStore.getState().tasks[0]?.title }).toEqual({ outcome: 'queued', pending: 1, shown: 'Local edit' })
      expect(JSON.stringify(pending)).not.toContain('Local edit')
      expect(JSON.stringify(await readRawCacheItems())).not.toContain('Local edit')
      expect(pending[0]?.expectedEtag).toBeTruthy()
      fault = 'none'
      if (conflict) await peerEdit()
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getFailedCount(queueGuard())).toBe(conflict ? 1 : 0)
      expect(useEtebaseStore.getState().retireOfflineBase).toHaveBeenCalledTimes(conflict ? 0 : 1)
      expect((await serverTexts())[0]?.text).toContain(conflict ? 'SUMMARY:Peer edit' : 'SUMMARY:Local edit')
      expect(await getAll(queueGuard())).toHaveLength(conflict ? 1 : 0)
    })

    it('C3b createTask control: an acknowledged create resolves with the item the server holds', async () => {
      const { tasksCollection, serverTexts } = await installRealTaskList()

      const outcome = await settle(useTaskStore.getState().createTask({ title: 'C3b acknowledged task', listId: tasksCollection.uid }))

      expect(batches).toEqual(['acknowledged'])
      const held = await serverTexts()
      expect(held).toHaveLength(1)
      expect(held[0]!.text).toContain('SUMMARY:C3b acknowledged task')
      expect(outcome).toMatchObject({ resolved: { id: held[0]!.uid, title: 'C3b acknowledged task' } })
      expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual([held[0]!.uid])
      expect(await getAll(queueGuard())).toEqual([])
    })

    it('C3b-R10 createTask: an offline create the production queue refuses rejects as unconfirmed and leaves no optimistic task', async () => {
      const { tasksCollection, serverTexts } = await installRealTaskList()
      fault = 'offline-before-apply'
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const outcome = await settle(useTaskStore.getState().createTask({ title: 'C3b offline task', listId: tasksCollection.uid }))

        // Witnesses: the write failed at the transport, nothing reached the server, and the queue refused custody.
        expect(batches).toEqual(['network-failure'])
        expect(await serverTexts()).toEqual([])
        expect(await getAll(queueGuard())).toEqual([])
        expect(toastMock.showErrorToast).toHaveBeenCalledWith('Failed to save task for offline sync. Please try again.')

        expect(outcome).toMatchObject({ rejected: { name: 'TaskSaveError', unconfirmed: true } })
        expect(useTaskStore.getState().tasks).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('C3b-R10b createTask: a create the server applied but whose response was lost rejects as unconfirmed while the server holds the task', async () => {
      const { tasksCollection, serverTexts } = await installRealTaskList()
      fault = 'response-lost'
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const outcome = await settle(useTaskStore.getState().createTask({ title: 'C3b lost-response task', listId: tasksCollection.uid }))

        // Witnesses: the server applied the write and holds exactly that task, but no acknowledgement arrived.
        expect(batches).toEqual(['applied-response-lost'])
        const held = await serverTexts()
        expect(held).toHaveLength(1)
        expect(held[0]!.text).toContain('SUMMARY:C3b lost-response task')
        expect(await getAll(queueGuard())).toEqual([])

        // The outcome is unconfirmed, never "not saved": the task exists remotely and a retry could duplicate it.
        expect(outcome).toMatchObject({ rejected: { name: 'TaskSaveError', unconfirmed: true } })
        expect(useTaskStore.getState().tasks).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })
  })

  describe('scoped calendar writes with an existing series', () => {
    const originalRequest = EtebaseRequest.default
    const slot = new Date('2026-06-03T09:00:00Z')
    let server: ReferenceServer
    let writes: { collection: string; route: string }[]
    let loseResponse: 'source' | 'target' | 'unsent' | null
    let blockSourceRead = false
    let online = true

    async function setupSeries() {
      const core = await vi.importActual<typeof import('@silentsuite/core')>('@silentsuite/core')
      coreMock.createItem.mockImplementation(core.createItem)
      const { account } = await makeSavedNote('Fixture account', '')
      const collections = account.getCollectionManager()
      const source = await collections.create('etebase.vevent', { name: 'Source' }, '')
      const target = await collections.create('etebase.vevent', { name: 'Target' }, '')
      const manager = collections.getItemManager(source)
      const base = core.deserializeCalendarEvent([
        'BEGIN:VEVENT', 'UID:series', 'SUMMARY:Weekly meeting', 'DTSTART:20260601T090000Z',
        'DTEND:20260601T100000Z', 'RRULE:FREQ=DAILY;COUNT=7', 'END:VEVENT',
      ].join('\r\n'))
      const sourceItem = await manager.create({ name: 'series' }, core.serializeCalendarEvent(base))
      sourceItem.encryptedItem.__markSaved()
      server.seed(source, [sourceItem])
      server.seed(target, [])
      const opened = { ...base, id: sourceItem.uid, calendarId: source.uid, revision: sourceItem.etag }
      useEtebaseStore.setState({
        account, accountFingerprint: TEST_FINGERPRINT,
        collections: { calendar: [await collections.fetch(source.uid), await collections.fetch(target.uid)], tasks: [], contacts: [], notes: [], preferences: [] },
        itemCache: new Map([[sourceItem.uid, sourceItem]]), itemTypeMap: new Map([[sourceItem.uid, 'calendar']]),
        itemCollectionMap: new Map([[sourceItem.uid, source.uid]]), domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
      } as any)
      useCalendarStore.setState({ events: [opened] })
      const realMove = useEtebaseStore.getState().moveItem
      const moveItem = vi.fn(async (...args: Parameters<typeof realMove>) => {
        const copy = useEtebaseStore.getState().itemCache.get(args[1])
        expect(copy).toBeDefined()
        expect(useEtebaseStore.getState().itemTypeMap.get(args[1])).toBe('calendar')
        expect(useEtebaseStore.getState().itemCollectionMap.get(args[1])).toBe(source.uid)
        expect(args[6]).toMatchObject({ sourceRevision: core.savedRevisionOf(copy), offlineAllowed: false, suppressErrorToast: true })
        expect(writes.map((write) => write.route)).toEqual(['transaction'])
        return realMove(...args)
      })
      useEtebaseStore.setState({ moveItem })
      EtebaseRequest.default = async (url: string, options: any = {}) => {
        const parts = new URL(url).pathname.split('/').filter(Boolean)
        const method = String(options.method ?? 'get').toLowerCase()
        const collection = parts[3]!
        const route = parts[5]!
        if (blockSourceRead && method === 'get' && collection === source.uid && parts[4] === 'item') throw offlineError()
        if (method !== 'post' || (route !== 'transaction' && route !== 'batch')) return server.handle(url, options)
        writes.push({ collection, route })
        if (loseResponse === 'unsent') throw offlineError()
        const response = await server.handle(url, options)
        if (loseResponse === 'source' && collection === source.uid && route === 'transaction') throw offlineError()
        if (loseResponse === 'target' && collection === target.uid && route === 'batch') throw offlineError()
        return response
      }
      const list = async (col: any) => (await collections.getItemManager(col).list()).data.filter((item: any) => !item.isDeleted)
      return { core, opened, source, target, manager, sourceItem, moveItem, list }
    }

    beforeEach(() => {
      server = new ReferenceServer()
      writes = []
      loseResponse = null
      blockSourceRead = false
      online = true
      EtebaseRequest.default = (url: string, options: any) => server.handle(url, options)
      Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => online })
      _setEncryptedQueuePersistenceAvailableForTests(false)
      useAuthStore.setState({ canWrite: () => true } as any)
    })

    afterEach(() => {
      EtebaseRequest.default = originalRequest
      Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    })

    it.each(['normal', 'copy', 'conflict', 'copy-conflict'])('encrypts an existing event edit offline and syncs it on reconnect (%s)', async mode => {
      const { core, opened, source, list, sourceItem, manager } = await setupSeries()
      const retireOfflineBase = vi.fn()
      const conflict = mode.endsWith('conflict')
      const copy = mode.startsWith('copy')
      if (copy) useEtebaseStore.setState({ offlineReplayBlocked: false, retireOfflineBase })
      coreMock.listItems.mockImplementation(core.listItems)
      const title = 'Private offline edit'
      const request = EtebaseRequest.default
      coreMock.updateItem.mockImplementation(core.updateItem)
      online = false
      EtebaseRequest.default = async () => { throw offlineError() }
      await useCalendarStore.getState().updateEvent(opened.id, { title })

      expect(await getAll(queueGuard())).toMatchObject([
        { type: 'update', collectionType: 'calendar', itemUid: opened.id, collectionUid: source.uid, expectedEtag: opened.revision },
      ])
      expect(JSON.stringify(await getAll(queueGuard()))).not.toContain(title)
      expect(JSON.stringify(await readRawCacheItems())).not.toContain(title)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()

      EtebaseRequest.default = request
      online = true
      if (conflict) {
        const newer = sourceItem._clone()
        await newer.setContent(core.serializeCalendarEvent({ ...opened, title: 'Remote edit' }))
        await manager.batch([newer])
      }
      await useSyncStore.getState().replayOfflineQueue()
      expect(await getPendingCount(queueGuard())).toBe(0)
      if (conflict) {
        // Keep the edit available until the user chooses Discard in the sync banner.
        expect(await getFailedCount(queueGuard())).toBe(1)
        await retryFailed(queueGuard())
        expect(await getPendingCount(queueGuard())).toBe(1)
        await useSyncStore.getState().replayOfflineQueue()
        expect(await getFailedCount(queueGuard())).toBe(1)
        await clearFailed(queueGuard())
      }
      expect(await getAll(queueGuard())).toHaveLength(0)
      expect(retireOfflineBase).toHaveBeenCalledTimes(copy && !conflict ? 1 : 0)
      // No poll yet. Discard must still remove the offline text from the view.
      const saved = useEtebaseStore.getState().itemCache.get(opened.id)
      expect(useCalendarStore.getState().events).toMatchObject([{
        id: opened.id, title: conflict ? opened.title : title, revision: saved.etag,
      }])
      const events = await list(source)
      expect(events).toHaveLength(1)
      expect(events[0].uid).toBe(opened.id)
      expect(new TextDecoder().decode(await events[0].getContent())).toContain('SUMMARY:' + (conflict ? 'Remote edit' : title))
    })

    it.each(['offline', 'queued-delete'] as const)('leaves both the series and the queue alone when %s', async (reason) => {
      const { opened, source, list } = await setupSeries()
      if (reason === 'offline') online = false
      else await enqueue({ type: 'delete', collectionType: 'calendar', collectionUid: source.uid, itemUid: opened.id }, queueGuard())
      const priorQueue = await getAll(queueGuard())

      await expect(useCalendarStore.getState().updateRecurringEvent(opened.id, { title: 'Edited' }, 'this', slot, opened)).resolves.toBe('retry-online')
      expect(writes).toEqual([])
      expect(await getAll(queueGuard())).toEqual(priorQueue)
      expect(useCalendarStore.getState().events).toEqual([opened])
      expect((await list(source)).map((item: any) => item.etag)).toEqual([opened.revision])
    })

    it('refuses a draft opened at revision A when the cached source is already at B', async () => {
      const { core, opened, source, manager, sourceItem, list } = await setupSeries()
      const newer = sourceItem._clone()
      await newer.setContent(core.serializeCalendarEvent({ ...opened, title: 'Newer server title' }))
      await manager.batch([newer])
      useEtebaseStore.setState({ itemCache: new Map([[opened.id, newer]]) })
      writes.length = 0

      await expect(useCalendarStore.getState().updateRecurringEvent(opened.id, { title: 'Edited' }, 'this_and_future', slot, opened)).resolves.toBe('failed')
      expect(writes).toEqual([{ collection: source.uid, route: 'transaction' }])
      expect((await list(source)).map((item: any) => item.etag)).toEqual([newer.etag])
      expect(useCalendarStore.getState().events).toMatchObject([{ title: 'Newer server title', revision: newer.etag }])
    })

    it.each([false, true])('moves a source-committed occurrence after confirming the transaction (lost destination response %s)', async (loseTarget) => {
      const { core, opened, source, target, moveItem, list } = await setupSeries()
      if (loseTarget) loseResponse = 'target'
      const run = () => useCalendarStore.getState().updateRecurringEvent(opened.id, {
        title: 'Edited', calendarId: target.uid,
      }, 'this_and_future', slot, opened)
      await expect(run()).resolves.toBe(loseTarget ? 'move-unconfirmed' : 'saved')

      const sourceItems = await list(source)
      const [targetCopy] = await list(target)
      expect(sourceItems).toHaveLength(loseTarget ? 2 : 1)
      expect(moveItem).toHaveBeenCalledTimes(1)
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
      const edited = useCalendarStore.getState().events.find((event) => event.title === 'Edited')!
      expect(edited.calendarId).toBe(loseTarget ? source.uid : target.uid)
      const itemInStore = loseTarget ? sourceItems.find((item: any) => item.uid === edited.id) : targetCopy
      expect(edited.id).toBe(itemInStore.uid)
      expect(edited.revision).toBe(itemInStore.etag)
      expect(edited.uid).toBe(core.deserializeCalendarEvent(new TextDecoder().decode(await targetCopy.getContent())).uid)
      await run()
      expect(writes.filter((write) => write.collection === source.uid && write.route === 'transaction')).toHaveLength(loseTarget ? 1 : 2)
      expect(moveItem).toHaveBeenCalledTimes(1)
    })

    it.each([false, true])('releases a missing copy after refreshing the draft (other edit %s)', async (otherEdit) => {
      const { core, opened, source, manager, sourceItem, list } = await setupSeries()
      const edit = (title: string, base = opened) =>
        useCalendarStore.getState().updateRecurringEvent(opened.id, { title }, 'this', slot, base)
      loseResponse = 'unsent'
      await expect(edit('First')).resolves.toBe('unconfirmed')
      loseResponse = null
      if (otherEdit) {
        const newer = sourceItem._clone()
        await newer.setContent(core.serializeCalendarEvent({ ...opened, title: 'Updated elsewhere' }))
        await manager.batch([newer])
      }
      await expect(edit('Second')).resolves.toBe('failed')
      const refreshed = useCalendarStore.getState().events[0]!
      await expect(edit('Second', refreshed)).resolves.toBe('saved')
      expect(await list(source)).toHaveLength(2)
    })

    it('reconciles the exact source transaction on retry after losing its response and the first read', async () => {
      const { opened, source, list } = await setupSeries()
      const run = () => useCalendarStore.getState().updateRecurringEvent(opened.id, { title: 'Edited' }, 'this', slot, opened)
      loseResponse = 'source'
      blockSourceRead = true
      await expect(run()).resolves.toBe('unconfirmed')
      expect(useCalendarStore.getState().events).toEqual([opened])
      blockSourceRead = false
      await expect(run()).resolves.toBe('saved')
      expect(writes).toEqual([{ collection: source.uid, route: 'transaction' }])
      expect(await list(source)).toHaveLength(2)
      expect(useCalendarStore.getState().events.map((event) => event.title)).toEqual(['Weekly meeting', 'Edited'])
    })
  })

})

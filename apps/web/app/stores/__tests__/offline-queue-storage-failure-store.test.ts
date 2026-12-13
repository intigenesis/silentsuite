// @vitest-environment node
// What the Etebase store does when the offline queue's IndexedDB work fails on storage (a full
// disk, an I/O error, a closed connection): the failure is said and the user's item or text stays.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enqueue, getAll, onEnqueue } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache, _setEncryptedCacheAvailableForTests, _setEnvelopeKeyForTests, ensureEncryptedEnvelope } from '@/app/lib/data-cache'
import { TEST_FINGERPRINT, queueGuard, resetRealOfflineQueue } from './offline-queue-store-test-utils'
import { failCommits, failRequests } from '@/app/lib/__tests__/idb-commit-failure'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { logger } from '@/app/lib/logger'

const coreMock = vi.hoisted(() => ({ createItem: vi.fn(), updateItem: vi.fn(), deleteItem: vi.fn(), listItems: vi.fn(), deleteItemIfUnchanged: vi.fn() }))
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@silentsuite/core', async (importOriginal) => ({ ...await importOriginal<typeof import('@silentsuite/core')>(), ...coreMock }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({ useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) } }))

import { useEtebaseStore } from '../use-etebase-store'
import { useNoteStore } from '../use-note-store'
import { useCalendarStore } from '../use-calendar-store'
import { useTaskStore } from '../use-task-store'

const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
function setOnline(value: boolean) {
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => value })
}

let failure: ReturnType<typeof failCommits> | null = null
beforeEach(async () => {
  await resetRealOfflineQueue()
  await resetDataCache()
  _setEnvelopeKeyForTests(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
  _setEncryptedCacheAvailableForTests(true)
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  toastMock.showErrorToast.mockReset()
  for (const fn of Object.values(coreMock)) fn.mockReset()
  useEtebaseStore.setState({
    account: { getCollectionManager: () => ({}) } as any,
    accountFingerprint: TEST_FINGERPRINT,
    collections: { calendar: [], tasks: [], contacts: [], notes: [{ uid: 'notes-1', getMeta: () => ({}) }], preferences: [] },
    itemCache: new Map(), itemTypeMap: new Map(), itemCollectionMap: new Map(),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    isInitialized: true, syncEngine: null,
  } as any)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  failure?.restore()
  failure = null
  vi.restoreAllMocks()
  if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
  else delete (globalThis.navigator as { onLine?: boolean }).onLine
  useNoteStore.setState({ notes: [] } as any)
  useCalendarStore.setState({ events: [] } as any)
  useTaskStore.setState({ tasks: [] } as any)
  _setEncryptedCacheAvailableForTests(null)
  _setEnvelopeKeyForTests(null)
})

describe('deleting a note with no item in memory', () => {
  it('says the delete failed when its queued delete does not commit on a full disk, and queues nothing', async () => {
    failure = failCommits('QuotaExceededError', { storeName: 'mutations' })
    const result = await useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1' })
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(result).toBe(false)
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Failed to delete note for offline sync. Please try again.')
    expect(await getAll(queueGuard())).toEqual([])
  })
})

describe('deleting a note held in memory while offline', () => {
  const holdNote = () => {
    setOnline(false)
    useEtebaseStore.setState({
      itemCache: new Map([['note-1', { uid: 'note-1' }]]),
      itemTypeMap: new Map([['note-1', 'notes']]),
      itemCollectionMap: new Map([['note-1', 'notes-1']]),
    } as any)
    coreMock.deleteItemIfUnchanged.mockRejectedValue(new TypeError('Failed to fetch'))
  }

  it.each(['QuotaExceededError', 'AbortError'])('says the delete failed when its checked admission fails on storage (%s), and queues nothing', async (errorName) => {
    holdNote()
    failure = failCommits(errorName, { storeName: 'mutations' })
    const result = await useEtebaseStore.getState().deleteItem('notes', 'note-1', { collectionUid: 'notes-1', conditional: true, expectedRevision: 'r1' })
    failure.restore()

    expect(coreMock.deleteItemIfUnchanged).toHaveBeenCalledOnce()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe(errorName)
    expect(result).toBe(false)
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Failed to delete note for offline sync. Please try again.')
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('control: says nothing when the account changed during the admission', async () => {
    holdNote()
    const epoch = getAccountEpoch()
    const result = await useEtebaseStore.getState().deleteItem('notes', 'note-1', {
      collectionUid: 'notes-1', conditional: true, expectedRevision: 'r1',
      admit: () => { bumpAccountEpoch(); return true },
    })

    expect(getAccountEpoch()).toBe(epoch + 1)
    expect(result).toBe(false)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })
})

describe('saving a note when the queue fails on storage', () => {
  const noteSave = (onRefused: () => void, revision: string | null) => useEtebaseStore.getState().updateItem('notes', 'note-1', 'EDITED BODY', {
    sealIntent: 'note',
    collectionUid: 'notes-1',
    meta: { name: 'Synthetic note', mtime: 2 },
    base: { title: 'Synthetic note', content: 'BASE BODY', revision },
    onRefused,
  } as any)

  it.each(['UnknownError', 'AbortError'])('fails the save without naming a conflict when the custody read fails (%s)', async (errorName) => {
    const onRefused = vi.fn()
    const warn = vi.spyOn(logger, 'warn')
    failure = failCommits(errorName, { storeName: 'mutations', includeReadOnlyWork: true, count: 1 })
    const result = await noteSave(onRefused, 'r1')
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe(errorName)
    expect(result).toBe(false)
    expect(onRefused).not.toHaveBeenCalled()
    // Taken as a failed read of this device's storage, not as an account change.
    expect(warn).toHaveBeenCalledWith('[etebase-store] Note custody read failed', expect.objectContaining({ errorName }))
    expect(coreMock.updateItem).not.toHaveBeenCalled()
    expect(await getAll(queueGuard())).toEqual([])
  })

  it.each(['QuotaExceededError', 'AbortError'])('fails an offline admission whose queue write fails on storage (%s) without naming a conflict', async (errorName) => {
    // No notebook object in memory (a reload while offline): only checked admission is possible.
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [] } } as any)
    // The sealed record is encrypted with the stored envelope key, so one is stored first.
    _setEnvelopeKeyForTests(null)
    expect(await ensureEncryptedEnvelope()).toBe(true)
    const onRefused = vi.fn()
    failure = failCommits(errorName, { storeName: 'mutations' })
    const result = await noteSave(onRefused, null)
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe(errorName)
    expect(result).toBe(false)
    expect(onRefused).not.toHaveBeenCalled()
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Failed to save note for offline sync. Please try again.')
    expect(await getAll(queueGuard())).toEqual([])
  })
})

describe('saving a contact when the queue cannot be read', () => {
  it.each(['UnknownError', 'AbortError'])('keeps the draft as not saved instead of rolling it back (%s)', async (errorName) => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, contacts: [{ uid: 'book-1', getMeta: () => ({}) }] } } as any)
    const onRefused = vi.fn()
    failure = failCommits(errorName, { storeName: 'mutations', includeReadOnlyWork: true, count: 1 })
    const result = await useEtebaseStore.getState().updateItem('contacts', 'contact-1', 'BEGIN:VCARD\nEND:VCARD', {
      contactBase: { revision: 'r1', witness: 'BEGIN:VCARD\nEND:VCARD' },
      collectionUid: 'book-1',
      suppressErrorToast: true,
      onRefused,
    } as any)
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe(errorName)
    expect(result).toBe(false)
    // A refusal keeps the contact store's draft with "Not saved"; a quiet false rolls it back.
    expect(onRefused).toHaveBeenCalledOnce()
    expect(coreMock.updateItem).not.toHaveBeenCalled()
  })
})

describe('replacing a note kept offline when the queue fails on storage', () => {
  it.each(['QuotaExceededError', 'AbortError'])('fails a second offline save whose replacement of the kept text fails (%s) without naming a conflict', async (errorName) => {
    // No notebook object in memory (a reload while offline): the first save is admitted and kept.
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [] } } as any)
    _setEnvelopeKeyForTests(null)
    expect(await ensureEncryptedEnvelope()).toBe(true)
    const save = (body: string, base: string, mtime: number, onRefused: () => void) => useEtebaseStore.getState().updateItem('notes', 'note-1', body, {
      sealIntent: 'note',
      collectionUid: 'notes-1',
      meta: { name: 'Synthetic note', mtime },
      base: { title: 'Synthetic note', content: base, revision: null },
      onRefused,
    } as any)
    const firstRefused = vi.fn()
    await save('FIRST BODY', 'BASE BODY', 2, firstRefused)
    expect(firstRefused).not.toHaveBeenCalled()
    const [kept] = await getAll(queueGuard())
    expect(kept).toMatchObject({ type: 'sealed-update', itemUid: 'note-1' })

    // The second save was typed on the kept text, so it replaces that record.
    const onRefused = vi.fn()
    const warn = vi.spyOn(logger, 'warn')
    failure = failCommits(errorName, { storeName: 'mutations' })
    const result = await save('SECOND BODY', 'FIRST BODY', 3, onRefused)
    failure.restore()

    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe(errorName)
    expect(result).toBe(false)
    expect(onRefused).not.toHaveBeenCalled()
    // Taken as storage that failed, not as an account change.
    expect(warn).toHaveBeenCalledWith('[etebase-store] Sealed note succession failed', expect.objectContaining({ errorName }))
    expect((await getAll(queueGuard())).map((entry) => [entry.id, entry.rev])).toEqual([[kept!.id, kept!.rev]])
  })
})

describe('clearing a notebook offline when the queue fails on storage', () => {
  it('keeps every note it could not queue a delete for and says how many were deleted', async () => {
    setOnline(false)
    const at = new Date(1000)
    useEtebaseStore.setState({
      itemCache: new Map([['note-1', { uid: 'note-1' }], ['note-2', { uid: 'note-2' }]]),
      itemTypeMap: new Map([['note-1', 'notes'], ['note-2', 'notes']]),
      itemCollectionMap: new Map([['note-1', 'notes-1'], ['note-2', 'notes-1']]),
    } as any)
    useNoteStore.setState({
      notes: ['note-1', 'note-2'].map((id, index) => ({
        id, uid: id, title: `Synthetic ${id}`, content: 'SYNTHETIC BODY', notebookId: 'notes-1', created_at: at, updated_at: at, revision: `r${index + 1}`,
      })),
    } as any)
    coreMock.deleteItemIfUnchanged.mockRejectedValue(new TypeError('Failed to fetch'))
    failure = failCommits('QuotaExceededError', { storeName: 'mutations' })

    const clearing = useEtebaseStore.getState().deleteItemsInCollection('notes', 'notes-1')
    await expect(clearing).resolves.toBe(0)
    failure.restore()

    expect(coreMock.deleteItemIfUnchanged).toHaveBeenCalled()
    expect(failure.log[0]?.transactionErrorName).toBe('QuotaExceededError')
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Deleted 0 of 2 notes. Please try again to delete the rest.')
    expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual(['note-1', 'note-2'])
    expect([...useEtebaseStore.getState().itemCache.keys()]).toEqual(['note-1', 'note-2'])
    // Each member's delete was tried, and none was queued.
    expect(failure.log).toHaveLength(2)
    expect(await getAll(queueGuard())).toEqual([])
  })
})

describe('clearing a notebook when the queue cannot be read for a note', () => {
  it('keeps that note, deletes the rest and says how many were deleted', async () => {
    setOnline(true)
    const at = new Date(1000)
    useEtebaseStore.setState({
      itemCache: new Map([['note-1', { uid: 'note-1' }], ['note-2', { uid: 'note-2' }]]),
      itemTypeMap: new Map([['note-1', 'notes'], ['note-2', 'notes']]),
      itemCollectionMap: new Map([['note-1', 'notes-1'], ['note-2', 'notes-1']]),
    } as any)
    useNoteStore.setState({
      notes: ['note-1', 'note-2'].map((id, index) => ({
        id, uid: id, title: `Synthetic ${id}`, content: 'SYNTHETIC BODY', notebookId: 'notes-1', created_at: at, updated_at: at, revision: `r${index + 1}`,
      })),
    } as any)
    coreMock.deleteItemIfUnchanged.mockResolvedValue({ kind: 'deleted' })
    // The first note's read of its queued work fails on storage; the second one's works.
    const requests = failRequests('getAll', 'UnknownError', 1)

    const result = await useEtebaseStore.getState().deleteItemsInCollection('notes', 'notes-1')
    requests.restore()

    expect(requests.failed()).toBe(1)
    expect(result).toBe(1)
    expect(coreMock.deleteItemIfUnchanged).toHaveBeenCalledOnce()
    expect(coreMock.deleteItemIfUnchanged.mock.calls[0]![2]).toMatchObject({ uid: 'note-2' })
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith('Deleted 1 of 2 notes. Please try again to delete the rest.')
    expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual(['note-1'])
  })
})

/** A cached item as the Etebase SDK has it: `delete()` marks the object itself deleted. */
function sdkItem(uid: string): { uid: string; isDeleted: boolean; delete: () => void; _clone: () => ReturnType<typeof sdkItem> } {
  const item = {
    uid,
    isDeleted: false,
    delete() { item.isDeleted = true },
    _clone: () => { const copy = sdkItem(uid); copy.isDeleted = item.isDeleted; return copy },
  }
  return item
}

describe('a delete that fails leaves the cached item as it was', () => {
  it('deleteItem marks only a copy deleted, so a row shown again stays an ordinary item', async () => {
    setOnline(true)
    const cached = sdkItem('task-1')
    useEtebaseStore.setState({
      collections: { ...useEtebaseStore.getState().collections, tasks: [{ uid: 'tasks-1', getMeta: () => ({}) }] },
      itemCache: new Map([['task-1', cached]]),
      itemTypeMap: new Map([['task-1', 'tasks']]),
      itemCollectionMap: new Map([['task-1', 'tasks-1']]),
    } as any)
    // As the core call does: delete() on the object it is given, then a batch the server refuses.
    coreMock.deleteItem.mockImplementation(async (_account: unknown, _collection: unknown, item: { delete: () => void }) => {
      item.delete()
      throw new Error('The server refused the delete')
    })

    const result = await useEtebaseStore.getState().deleteItem('tasks', 'task-1')

    expect(result).toBe(false)
    expect(coreMock.deleteItem).toHaveBeenCalledOnce()
    expect(coreMock.deleteItem.mock.calls[0]![2]).not.toBe(cached)
    expect((coreMock.deleteItem.mock.calls[0]![2] as { isDeleted: boolean }).isDeleted).toBe(true)
    expect(useEtebaseStore.getState().itemCache.get('task-1')).toBe(cached)
    expect(cached.isDeleted).toBe(false)
  })
})

describe('clearing a calendar or task list offline when the queue fails on storage', () => {
  const collectionUid = { calendar: 'cal-1', tasks: 'tasks-1' } as const
  const nouns = { calendar: 'events', tasks: 'tasks' } as const
  const shownIds = (type: 'calendar' | 'tasks') => type === 'calendar'
    ? useCalendarStore.getState().events.map((event) => event.id)
    : useTaskStore.getState().tasks.map((task) => task.id)

  it.each(['calendar', 'tasks'] as const)('%s: stops at the first delete the queue refuses and keeps what was not deleted or queued', async (type) => {
    setOnline(false)
    const uid = collectionUid[type]
    const batch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const collection = { uid, getMeta: () => ({}) }
    const kept = sdkItem('item-2')
    useEtebaseStore.setState({
      account: { getCollectionManager: () => ({ getItemManager: () => ({ batch }) }) },
      collections: { ...useEtebaseStore.getState().collections, [type]: [collection] },
      itemCache: new Map([['item-1', sdkItem('item-1')], ['item-2', kept]]),
      itemTypeMap: new Map([['item-1', type], ['item-2', type]]),
      itemCollectionMap: new Map([['item-1', uid], ['item-2', uid]]),
    } as any)
    if (type === 'calendar') {
      useCalendarStore.setState({ events: ['item-1', 'item-2'].map((id) => ({ id, uid: id, title: id, calendarId: uid })) } as any)
    } else {
      useTaskStore.setState({ tasks: ['item-1', 'item-2'].map((id) => ({ id, uid: id, title: id, listId: uid })) } as any)
    }
    // The first delete is queued; the second one's commit fails on a full disk.
    let queuedBeforeFailure = 0
    const stopListening = onEnqueue(() => {
      queuedBeforeFailure += 1
      if (!failure) failure = failCommits('QuotaExceededError', { storeName: 'mutations', count: 1 })
    })

    const result = await useEtebaseStore.getState().deleteItemsInCollection(type, uid)
    stopListening()
    failure?.restore()

    expect(batch).toHaveBeenCalledTimes(1)
    expect(queuedBeforeFailure).toBe(1)
    expect(failure?.log).toHaveLength(1)
    expect(failure?.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(result).toBe(0)
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith(`Deleted 1 of 2 ${nouns[type]}. Please try again to delete the rest.`)
    expect([...useEtebaseStore.getState().itemCache.keys()]).toEqual(['item-2'])
    expect(shownIds(type)).toEqual(['item-2'])
    // The batch that failed deleted copies: the item still shown is not marked deleted.
    expect(useEtebaseStore.getState().itemCache.get('item-2')).toBe(kept)
    expect(kept.isDeleted).toBe(false)
    expect((await getAll(queueGuard())).map((entry) => [entry.type, entry.itemUid])).toEqual([['delete', 'item-1']])
  })

  it.each(['calendar', 'tasks'] as const)('%s: an item made offline goes with the rest, as its queued create was removed, when the clear stops', async (type) => {
    setOnline(false)
    const uid = collectionUid[type]
    const batch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const collection = { uid, getMeta: () => ({}) }
    useEtebaseStore.setState({
      account: { getCollectionManager: () => ({ getItemManager: () => ({ batch }) }) },
      collections: { ...useEtebaseStore.getState().collections, [type]: [collection] },
      itemCache: new Map([['item-1', { delete: vi.fn() }], ['item-2', { delete: vi.fn() }]]),
      itemTypeMap: new Map([['item-1', type], ['item-2', type]]),
      itemCollectionMap: new Map([['item-1', uid], ['item-2', uid]]),
    } as any)
    // 'temp-3' was made offline: shown, with only its queued create behind it.
    const ids = ['item-1', 'item-2', 'temp-3']
    if (type === 'calendar') {
      useCalendarStore.setState({ events: ids.map((id) => ({ id, uid: id, title: id, calendarId: uid })) } as any)
    } else {
      useTaskStore.setState({ tasks: ids.map((id) => ({ id, uid: id, title: id, listId: uid })) } as any)
    }
    await enqueue({ type: 'create', collectionType: type, collectionUid: uid, tempId: 'temp-3' }, queueGuard())
    expect((await getAll(queueGuard())).map((entry) => [entry.type, entry.tempId])).toEqual([['create', 'temp-3']])
    // The first delete is queued; the second one's commit fails on a full disk.
    const stopListening = onEnqueue(() => {
      if (!failure) failure = failCommits('QuotaExceededError', { storeName: 'mutations', count: 1 })
    })

    const result = await useEtebaseStore.getState().deleteItemsInCollection(type, uid)
    stopListening()
    failure?.restore()

    expect(batch).toHaveBeenCalledTimes(1)
    expect(failure?.log).toHaveLength(1)
    expect(failure?.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(result).toBe(0)
    // Nothing is shown that the queue no longer backs: the create of 'temp-3' was removed with the clear.
    expect((await getAll(queueGuard())).map((entry) => [entry.type, entry.itemUid ?? entry.tempId])).toEqual([['delete', 'item-1']])
    expect(shownIds(type)).toEqual(['item-2'])
    expect(toastMock.showErrorToast).toHaveBeenCalledExactlyOnceWith(`Deleted 2 of 3 ${nouns[type]}. Please try again to delete the rest.`)
  })
})

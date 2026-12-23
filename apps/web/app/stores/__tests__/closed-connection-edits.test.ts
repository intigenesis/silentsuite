// @vitest-environment node
// Offline edits made after the browser closed the page's IndexedDB connections, as it does when site
// data is cleared or its database process ends: an edit is queued and still there after a reload, or
// it is refused. Real Etebase store, note store, offline queue and data cache on fake-indexeddb, with
// the real Etebase SDK against a local reference server. All data is synthetic.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import {
  anotherAccountOwnsCache, anotherTabSignsIn, browserCloses, nextOpenThrows, removeDatabases, stopTracking, storedCacheItems, trackConnections,
} from '@/app/lib/__tests__/closed-database'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useBirthdayMarkerStore } from '@/app/lib/birthday-calendar/markers'
import { _resetForTests as forgetCache, ensureEncryptedEnvelope, ensureFingerprint, getItemsByType } from '@/app/lib/data-cache'
import { _resetForTests as forgetQueue, getAll, replay } from '@/app/lib/offline-queue'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { useAuthStore } from '../use-auth-store'
import { useEtebaseStore } from '../use-etebase-store'
import { resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { SharingServer } from './read-only-sharing-server'
import { EtebaseRequest, FINGERPRINT, installNoteAccount, makeSavedNote, queueGuard, serverText } from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 30_000 })

const CACHE = 'silentsuite-data-cache'
const QUEUE = 'silentsuite-offline-queue'
const BASE = { title: 'Base title', content: 'Base body' }
const DRAFT = { title: 'Title typed here', content: 'Text typed here' }

const event = (summary: string) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Synthetic//EN', 'BEGIN:VEVENT', 'UID:event-1', 'DTSTAMP:20260601T080000Z',
  'DTSTART:20260601T090000Z', 'DTEND:20260601T093000Z', `SUMMARY:${summary}`, 'END:VEVENT', 'END:VCALENDAR',
].join('\r\n')

const originalRequest = EtebaseRequest.default
let server: SharingServer

beforeEach(async () => {
  await forgetQueue()
  await forgetCache()
  trackConnections()
  await removeDatabases([CACHE, QUEUE])
  bumpAccountEpoch()
  resetNoteLifecycle()
  vi.mocked(showErrorToast).mockClear()
  server = new SharingServer()
  EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
  useAuthStore.setState({ canWrite: () => true } as any)
})

afterEach(() => {
  vi.restoreAllMocks()
  stopTracking()
  EtebaseRequest.default = originalRequest
  resetNoteLifecycle()
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  useNoteStore.setState({ notes: [] })
})

/** What a signed-in start does: the cache names the account and its key is ready. */
async function start() {
  await ensureFingerprint(FINGERPRINT, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  // The queue is read at every start, so its connection is open too.
  return getAll(queueGuard())
}

/** The page is loaded again: nothing of its memory is left, and only what is stored can be read. */
async function reload() {
  await forgetQueue()
  await forgetCache()
  return start()
}

const sendQueue = () => {
  const guard = queueGuard()
  server.offline = false
  return replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
}

/** A saved note, open in this signed-in tab, which is offline. */
async function openNote() {
  const { account, collection, item } = await makeSavedNote(BASE.title, BASE.content)
  server.seed(collection, [item])
  installNoteAccount(account, collection, item)
  useNotebookStore.setState({ activeListId: 'all', lists: [{ id: collection.uid, name: 'Notebook', color: '#fff', visible: true, accessLevel: 2 }] } as any)
  const at = new Date(1000)
  useNoteStore.setState({ notes: [{ id: item.uid, uid: item.uid, ...BASE, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }] } as any)
  await start()
  server.offline = true
  return {
    save: () => useNoteStore.getState().updateNote(item.uid, DRAFT, { base: { ...BASE, revision: item.etag as string } }),
    sent: () => serverText(account, collection, item.uid),
  }
}

/** A saved calendar event in this signed-in tab, which is offline. */
async function openEvent() {
  const { account } = await makeSavedNote('unused', '')
  const collectionManager = account.getCollectionManager()
  const calendar = await collectionManager.create('etebase.vevent', { name: 'Calendar', mtime: 1 }, '')
  calendar.encryptedCollection.__markSaved()
  const item = await collectionManager.getItemManager(calendar).create({ mtime: 1 }, event('Base'))
  item.encryptedItem.__markSaved()
  server.seed(calendar, [item])
  installNoteAccount(account, calendar, item)
  useEtebaseStore.setState({
    collections: { calendar: [calendar], tasks: [], contacts: [], notes: [], preferences: [] },
    itemTypeMap: new Map([[item.uid, 'calendar']]),
  } as any)
  // It is no Birthdays calendar: the markers were read for this account.
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: FINGERPRINT, activeIds: [], retiredIds: [] } } as any)
  await start()
  server.offline = true
  return {
    save: (summary: string) => useEtebaseStore.getState().updateItem('calendar', item.uid, event(summary), { persistEncryptedOfflineContent: true }),
    create: (summary: string) => useEtebaseStore.getState().createItem('calendar', event(summary), 'new-event', calendar.uid),
    sent: () => serverText(account, calendar, item.uid),
  }
}

describe('an offline edit made after the browser closed the databases', () => {
  it.each([
    ['closed', false],
    ['closed and emptied', true],
  ])('of a note is queued, and sent after a reload (%s)', async (_state, emptied) => {
    const note = await openNote()
    await browserCloses([CACHE, QUEUE], { emptied })

    expect(await note.save()).toBe(true)

    expect(await reload()).toMatchObject([{ type: 'sealed-update', collectionType: 'notes' }])
    await sendQueue()
    expect(await note.sent()).toBe(DRAFT.content)
    expect(await getAll(queueGuard())).toEqual([])
  })

  it.each([
    ['closed', false],
    ['closed and emptied', true],
  ])('of a calendar event is queued, and sent after a reload (%s)', async (_state, emptied) => {
    const calendar = await openEvent()
    await browserCloses([CACHE, QUEUE], { emptied })

    expect(await calendar.save('Edited')).toBe('queued')

    expect(await reload()).toMatchObject([{ type: 'update', collectionType: 'calendar' }])
    await sendQueue()
    expect(await calendar.sent()).toBe(event('Edited'))
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('is refused, not queued, when the emptied database got a new key while the edit was being encrypted', async () => {
    const calendar = await openEvent()
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    const usedAgain = vi.fn(async () => {
      await browserCloses([CACHE, QUEUE], { emptied: true })
      await start()
    })
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      const sealed = await encrypt(...args)
      await usedAgain()
      return sealed
    })

    expect(await calendar.save('Encrypted with the old key')).toBe(false)

    expect(usedAgain).toHaveBeenCalledTimes(1)
    expect(await getAll(queueGuard())).toEqual([])
    expect(await calendar.save('Encrypted with the new key')).toBe('queued')
    await reload()
    await sendQueue()
    expect(await calendar.sent()).toBe(event('Encrypted with the new key'))
  })

  it.each([
    ['an edited', 'before the key is read', 'save'],
    ['an edited', 'after an item is encrypted', 'save'],
    ['a new', 'before the key is read', 'create'],
  ] as const)('stores and queues nothing of %s calendar event, and says so, when another tab signs in to another account %s', async (_state, when, action) => {
    const calendar = await openEvent()
    await browserCloses([CACHE, QUEUE])
    const expectSignedIn = await anotherTabSignsIn('another account', when)

    expect(await calendar[action]('Of this account')).toBe(action === 'save' ? false : null)

    expectSignedIn()
    expect(await getAll()).toEqual([])
    expect(await storedCacheItems()).toEqual([])
    expect(vi.mocked(showErrorToast).mock.calls).toEqual([['Failed to save event for offline sync. Please try again.']])
  })

  it.each(['save', 'create'] as const)('says nothing when this tab\'s account ends during a calendar %s', async (action) => {
    const calendar = await openEvent()
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    const ends = vi.fn(() => { bumpAccountEpoch() })
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      const sealed = await encrypt(...args)
      ends()
      return sealed
    })

    expect(await calendar[action]('Of an ended session')).toBe(action === 'save' ? false : null)

    expect(ends).toHaveBeenCalledTimes(1)
    expect(await getAll()).toEqual([])
    expect(showErrorToast).not.toHaveBeenCalled()
  })

  /** The next read of the stored cache key fails. */
  function nextKeyReadFails() {
    const get = IDBObjectStore.prototype.get
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name !== 'crypto') return get.call(this, key)
      spy.mockRestore()
      throw new DOMException('The read failed', 'UnknownError')
    })
    return () => expect(IDBObjectStore.prototype.get).toBe(get)
  }

  it.each([
    ['the database does not open', () => { nextOpenThrows(CACHE); return () => undefined }],
    ['the stored key cannot be read', nextKeyReadFails],
  ])('is refused while %s, keeps the key in memory, and is queued when tried again', async (_state, fail) => {
    const calendar = await openEvent()
    expect(await calendar.save('Before')).toBe('queued')
    await browserCloses([CACHE, QUEUE])
    const expectFailed = fail()

    expect(await calendar.save('Edited')).toBe(false)

    expectFailed()
    expect((await getItemsByType('calendar')).map((cached) => cached.content)).toEqual([expect.stringContaining('SUMMARY:Before')])
    expect(await calendar.save('Edited')).toBe('queued')
    await reload()
    await sendQueue()
    expect(await calendar.sent()).toBe(event('Edited'))
  })
})

describe('an offline save after another account signed in in another tab', () => {
  it.each([
    ['an edited', 'open', 'save'],
    ['an edited', 'closed', 'save'],
    ['a new', 'open', 'create'],
    ['a new', 'closed', 'create'],
  ] as const)('of %s calendar event is refused with a message, and that account keeps its cache (databases %s)', async (_state, databases, action) => {
    const calendar = await openEvent()
    const expectTheirsKept = await anotherAccountOwnsCache('another account')
    if (databases === 'closed') await browserCloses([CACHE, QUEUE])

    expect(await calendar[action]('Of this account')).toBe(action === 'save' ? false : null)

    await expectTheirsKept()
    expect(await getAll()).toEqual([])
    expect(vi.mocked(showErrorToast).mock.calls).toEqual([['Failed to save event for offline sync. Please try again.']])
  })
})

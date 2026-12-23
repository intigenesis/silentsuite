import { typedCollection } from '@/app/stores/__tests__/discovery-sdk-fixture'
import 'fake-indexeddb/auto'
import { act, render, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { activityOwner } from '@/app/lib/sync-activity'
import { accessActivityLog } from '@/app/lib/data-cache'
import { anotherTabSignsIn, storedCacheItems } from '@/app/lib/__tests__/closed-database'
import * as keptChanges from '@/app/lib/kept-changes'
import { OFFLINE_GENERATION } from '@/app/lib/offline-generation'
import * as offlineResume from '@/app/lib/offline-resume'
import { StrictMode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { _setEncryptedQueuePersistenceAvailableForTests, enqueue, getAll } from '@/app/lib/offline-queue'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import {
  _resetForTests as resetDataCache,
  _setEncryptedCacheAvailableForTests,
  _setEnvelopeKeyForTests,
  ensureFingerprint,
} from '@/app/lib/data-cache'
import { TEST_FINGERPRINT, queueGuard, resetRealOfflineQueue } from './offline-queue-store-test-utils'
import { Etebase as Sdk } from './web744-sdk-fixture'

// Only the session restore, fingerprint and live SyncEngine are replaced. Collection
// discovery, default creation and item listing run through the real @silentsuite/core
// functions against a fake Etebase collection manager (the external SDK boundary).
const engineControl = vi.hoisted(() => ({
  instances: [] as any[],
  startGate: null as Promise<void> | null,
  startError: null as Error | null,
  onStarted: null as (() => void) | null,
}))
const coreMock = vi.hoisted(() => {
  class FakeSyncEngine {
    trackCollection = vi.fn()
    untrackCollection = vi.fn()
    setStoken = vi.fn()
    onStokenAdvance = vi.fn()
    onChange = vi.fn(() => vi.fn())
    onStatusChange = vi.fn(() => vi.fn())
    start = vi.fn(async () => {
      if (engineControl.startGate) await engineControl.startGate
      if (engineControl.startError) throw engineControl.startError
      engineControl.onStarted?.()
    })
    stop = vi.fn()
    pause = vi.fn()
    resume = vi.fn()
    syncNow = vi.fn(async () => {})
    getStatus = vi.fn(() => 'synced' as const)
    constructor() {
      engineControl.instances.push(this)
    }
  }
  return {
    restoreSession: vi.fn(),
    getAccountFingerprint: vi.fn(),
    SyncEngine: FakeSyncEngine,
  }
})
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
const sentryMock = vi.hoisted(() => ({ captureException: vi.fn() }))

vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  ...coreMock,
}))
vi.mock('@/app/lib/secure-storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/secure-storage')>(),
  secureGet: vi.fn(async () => 'raw-session'),
}))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@sentry/nextjs', () => sentryMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: {
    getState: () => ({ initialize: vi.fn(async () => {}), seedFromVisibleItems: vi.fn(), recordUsage: vi.fn() }),
  },
}))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: {
    getState: () => ({ initialize: vi.fn(async () => {}), loadFromRemote: vi.fn(async () => {}) }),
  },
}))

import { _createdCollectionMarksForTests, CONTACTS_REQUEST_TIMEOUT_MS, useEtebaseStore, type InitialDomainLoadEvent } from '../use-etebase-store'
import { useSyncStore } from '../use-sync-store'
import { useAuthStore } from '../use-auth-store'
import { useTaskStore } from '../use-task-store'
import { useNotebookStore } from '../use-notebook-store'
import { useNoteStore } from '../use-note-store'
import { useCalendarListStore } from '../use-calendar-list-store'
import { useCalendarStore } from '../use-calendar-store'
import { SyncProvider } from '@/app/providers/sync-provider'
import { PartialLoadBanner } from '@/app/components/partial-load-banner'

vi.setConfig({ testTimeout: 15_000 })

const CALENDAR = 'etebase.vevent'
const TASKS = 'etebase.vtodo'
const CONTACTS = 'etebase.vcard'
const NOTES = 'etebase.md.note'
const VISIBLE = ['calendar', 'tasks', 'contacts', 'notes'] as const
const RESTORE_TOAST = 'Failed to restore session. Please try signing in again.'

type ListPage = { data: any[]; stoken: string | null; done: boolean }
type ListPlan = Record<string, (options?: { stoken?: string }) => Promise<ListPage>>

const collection = (uid: string, name = uid) => ({ uid, isDeleted: false, getMeta: () => ({ name }) })
const page = (data: any[]): ListPage => ({ data, stoken: 'end', done: true })
const serverError = () => new Error('collection list 500')

// Each SDK call returns one page across all requested types.
function combinedList(read: (type: string, options?: { stoken?: string }) => Promise<ListPage>) {
  return vi.fn(async (request: string | string[], options?: { stoken?: string }) => {
    const types = Array.isArray(request) ? request : [request]
    const pages = await Promise.all(types.map(async type => {
      const result = await read(type, options)
      return { ...result, data: result.data.map(entry =>
        entry.encryptedCollection ? entry : typedCollection(entry, entry.getCollectionType?.() ?? type)) }
    }))
    const data = pages.flatMap(result => result.data)
    const partial = pages.find(result => !result.done)
    return partial ? { ...partial, data } : page(data)
  })
}

/** Fake Etebase SDK account: only the collection manager surface core touches. */
function fakeAccount(plan: ListPlan) {
  const known = new Map<string, any>()
  const list = combinedList(async (type, options) => {
    const response = await plan[type](options)
    for (const entry of response.data) known.set(entry.uid, entry)
    return response
  })
  const create = vi.fn(async (type: string, meta: { name: string }) => collection(`created-${type}`, meta.name))
  const upload = vi.fn(async () => {})
  const manager = {
    list,
    create,
    upload,
    fetch: vi.fn(async (uid: string) => known.get(uid)),
    getItemManager: () => ({ list: vi.fn(async () => ({ data: [], stoken: null, done: true })) }),
  }
  const account = { getCollectionManager: () => manager }
  coreMock.restoreSession.mockResolvedValue(account)
  return { account, list, create, upload }
}

function existingPlan(): ListPlan {
  return {
    [CALENDAR]: async () => page([collection('calendar-1')]),
    [TASKS]: async () => page([collection('tasks-1')]),
    [CONTACTS]: async () => page([collection('contacts-1')]),
    [NOTES]: async () => page([]),
  }
}

/**
 * Real SDK task collections for one synthetic account: `honest`, and a copy of
 * its UID whose main item verifies under another collection's key.
 */
async function pinnedTasks() {
  await Sdk.ready
  // The SDK's own Uint8Array: under jsdom, raw bytes and TextEncoder output come
  // from another realm, which libsodium rejects.
  const Bytes = Sdk.randomBytes(1).constructor as Uint8ArrayConstructor
  const encode = TextEncoder.prototype.encode
  vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (this: TextEncoder, text?: string) {
    return Bytes.from(encode.call(this, text))
  })
  try {
    const accountCrypto = new Sdk.AccountCryptoManager(new Bytes(32).fill(7))
    const create = async () => {
      const created = await Sdk.EncryptedCollection.create(accountCrypto, TASKS, { name: 'Tasks' }, new Bytes())
      created.__markSaved()
      return created
    }
    const x = await create()
    const y = await create()
    const yCrypto = y.getCryptoManager(accountCrypto)
    const item = await Sdk.EncryptedCollectionItem.create(yCrypto, { name: 'Tasks' }, new Bytes())
    item.uid = x.uid
    item.setMeta(item.getCryptoManager(yCrypto), { name: 'Tasks' })
    item.__markSaved()
    const open = (json: object) => {
      const encrypted = Sdk.EncryptedCollection.deserialize({ accessLevel: 1, stoken: 's', ...json })
      return new Sdk.Collection(encrypted.getCryptoManager(accountCrypto), encrypted)
    }
    const pubkey = new Bytes(32).fill(3)
    return {
      honest: open(x.serialize()),
      otherKey: open({ ...y.serialize(), item: item.serialize() }),
      accountSurface: { _getCryptoManager: () => accountCrypto, getInvitationManager: () => ({ pubkey }) },
      fingerprint: Sdk.getPrettyFingerprint(pubkey) as string,
    }
  } finally {
    vi.mocked(TextEncoder.prototype.encode).mockRestore()
  }
}

function visibleDomainState() {
  const state = useEtebaseStore.getState().domainLoadState
  return Object.fromEntries(VISIBLE.map((key) => [key, state[key]]))
}

describe('useEtebaseStore collection discovery error state', () => {
  beforeEach(async () => {
    await resetRealOfflineQueue()
    await resetDataCache()
    // The key set next is this account's, as after an earlier start.
    await ensureFingerprint(TEST_FINGERPRINT, getAccountEpoch())
    _setEnvelopeKeyForTests(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
    _setEncryptedCacheAvailableForTests(true)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    useSyncStore.setState({ isOnline: true })
    coreMock.restoreSession.mockReset()
    coreMock.getAccountFingerprint.mockReset().mockReturnValue(TEST_FINGERPRINT)
    toastMock.showErrorToast.mockReset()
    sentryMock.captureException.mockReset()
    engineControl.instances.length = 0
    engineControl.startGate = null
    engineControl.startError = null
    engineControl.onStarted = null
  })

  it.each([
    ['/contacts', CONTACTS], ['/tasks', TASKS], ['/notes/', NOTES],
    ['/calendar', CALENDAR], ['/settings', CALENDAR], ['/contacts-archive', CALENDAR],
  ])('publishes the collection for %s first and loads all remaining collections', async (path, expected) => {
    const original = window.location.pathname
    window.history.replaceState({}, '', path)
    const {account} = fakeAccount({
      [CALENDAR]: async () => page([collection(CALENDAR)]),
      [TASKS]: async () => page([collection(TASKS)]),
      [CONTACTS]: async () => page([collection(CONTACTS)]),
      [NOTES]: async () => page([collection(NOTES)]),
    })
    const seen: string[] = []
    const manager = account.getCollectionManager()
    Object.assign(manager, {
      getItemManager: (col: {uid: string}) => ({
        list: async () => { seen.push(col.uid); return { data: [], done: true, stoken: 'final' } },
      }),
    })
    const mounted = render(<SyncProvider><div /></SyncProvider>)
    try {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      expect(seen).toEqual([expected, ...[CALENDAR, TASKS, CONTACTS, NOTES].filter(type => type !== expected)])
      expect(Object.values(visibleDomainState())).toEqual(['loaded','loaded','loaded','loaded'])
    } finally {
      mounted.unmount()
      window.history.replaceState({}, '', original)
    }
  })

  it('never lists or shows the External sharing approvals collection as a calendar, task list, address book or notebook', async () => {
    const approvals = 'silentsuite.sharing-approvals'
    const { list, create, upload } = fakeAccount({ ...existingPlan(), [approvals]: async () => page([collection('approvals-1', 'Sharing approvals')]) })

    await useEtebaseStore.getState().initialize()

    const state = useEtebaseStore.getState()
    expect(state.isInitialized).toBe(true)
    expect(create).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(list.mock.calls).toEqual([[[CALENDAR, TASKS, CONTACTS, NOTES]]])
    expect(Object.values(state.collections).flat().map((listed: any) => listed.uid)).not.toContain('approvals-1')
  })

  it('starts without the local cache when another tab signs in to another account during the start', async () => {
    fakeAccount(existingPlan())
    // An earlier page load left this account's cache; this page has not read its key yet.
    await ensureFingerprint(TEST_FINGERPRINT, getAccountEpoch())
    _setEnvelopeKeyForTests(null)
    const expectSignedIn = await anotherTabSignsIn('another account', 'before the key is read')
    const returnKept = vi.spyOn(keptChanges, 'restoreKeptChanges')

    await useEtebaseStore.getState().initialize()

    expectSignedIn()
    expect(useEtebaseStore.getState().isInitialized).toBe(true)
    expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
    expect(engineControl.instances).toHaveLength(1)
    expect(engineControl.instances[0].start).toHaveBeenCalledTimes(1)
    // This account's kept changes stay kept, and nothing goes into the other account's cache.
    expect(returnKept).not.toHaveBeenCalled()
    returnKept.mockRestore()
    expect(await storedCacheItems()).toEqual([])
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('starts when a kept change waiting for its revision cannot return as the cache went to another account', async () => {
    fakeAccount(existingPlan())
    localStorage.setItem(OFFLINE_GENERATION, 'test')
    const resume = vi.spyOn(offlineResume, 'resumeOfflineCopy').mockRejectedValue(new Error('No offline copy'))
    const returnKept = vi.spyOn(keptChanges, 'restoreKeptChanges')
      .mockImplementationOnce(async ({ onDeferredRevision }) => {
        onDeferredRevision?.()
        return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] }
      })
      .mockRejectedValueOnce(new Error('The local cache belongs to another account'))
    try {
      await useEtebaseStore.getState().initialize({ onEngineReady: () => {}, onDomainLoaded: async () => true })

      expect(returnKept).toHaveBeenCalledTimes(2)
      expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
      expect(engineControl.instances).toHaveLength(1)
      expect(useEtebaseStore.getState().offlineReplayBlocked).toBeUndefined()
      expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    } finally {
      useEtebaseStore.getState().destroy()
      localStorage.removeItem(OFFLINE_GENERATION)
      returnKept.mockRestore()
      resume.mockRestore()
    }
  })

  it('drops an approvals collection that a server returns in another domain\'s listing', async () => {
    const hidden = { ...collection('approvals-1', 'Sharing approvals'), getCollectionType: () => 'silentsuite.sharing-approvals' }
    fakeAccount({ ...existingPlan(), [NOTES]: async () => page([collection('notes-1'), hidden]), [CALENDAR]: async () => page([collection('calendar-1'), hidden]) })

    await useEtebaseStore.getState().initialize()

    const state = useEtebaseStore.getState()
    expect(state.isInitialized).toBe(true)
    expect(state.collections.notes.map((listed: any) => listed.uid)).toEqual(['notes-1'])
    expect(state.collections.calendar.map((listed: any) => listed.uid)).toEqual(['calendar-1'])
  })

  it('marks every visible domain failed and reports each terminal domain when a restored discovery page fails', async () => {
    const { create, upload } = fakeAccount({ ...existingPlan(), [TASKS]: async () => { throw serverError() } })
    await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: 'tasks-1', itemUid: 'task-1' }, queueGuard())
    const events: InitialDomainLoadEvent[] = []

    await useEtebaseStore.getState().initialize({ onDomainLoaded: (event) => { events.push(event) } })

    const state = useEtebaseStore.getState()
    expect(state.restoreBlocked).toBe(false)
    expect(state.isInitialized).toBe(true)
    // All-or-nothing: a failing combined request cannot publish any calendars.
    expect(state.collections.calendar).toEqual([])
    expect(create).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    // Pending local work is untouched by the failed discovery.
    expect((await getAll(queueGuard())).map((entry) => entry.itemUid)).toEqual(['task-1'])
    // Honest, recoverable error through the existing per-domain contract.
    expect(visibleDomainState()).toEqual({ calendar: 'failed', tasks: 'failed', contacts: 'failed', notes: 'failed' })
    expect(events.map((event) => [event.type, event.status])).toEqual(VISIBLE.map((key) => [key, 'failed']))
  })

  it('fails a stalled startup contacts download after the request timeout and still loads the other domains', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    try {
      const { account } = fakeAccount(existingPlan())
      const manager = account.getCollectionManager() as any
      const healthy = manager.getItemManager
      let releaseLate!: (page: ListPage) => void
      const stalled = vi.fn(() => new Promise<ListPage>((resolve) => { releaseLate = resolve }))
      manager.getItemManager = (c: { uid: string }) => c.uid === 'contacts-1' ? { list: stalled } : healthy(c)
      const events: InitialDomainLoadEvent[] = []
      const pending = useEtebaseStore.getState().initialize({ onDomainLoaded: (event) => { events.push(event) } })
      await vi.waitFor(() => expect(stalled).toHaveBeenCalled())
      expect(useEtebaseStore.getState().domainLoadState.contacts).toBe('unknown')
      await vi.advanceTimersByTimeAsync(CONTACTS_REQUEST_TIMEOUT_MS)
      await pending

      const state = useEtebaseStore.getState()
      expect(state.domainLoadState.contacts).toBe('failed')
      expect(state.domainLoadState.calendar).toBe('loaded')
      expect(state.domainLoadState.tasks).toBe('loaded')
      expect(events.find((event) => event.type === 'contacts')?.status).toBe('failed')
      expect(state.isInitialized).toBe(true)

      // The late page is ignored.
      releaseLate(page([{ uid: 'late', isDeleted: false }]))
      await vi.advanceTimersByTimeAsync(0)
      expect(useEtebaseStore.getState().domainLoadState.contacts).toBe('failed')
      expect(useEtebaseStore.getState().itemCache.has('late')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not tell a restored user to sign in again when only collection discovery fails', async () => {
    fakeAccount({ ...existingPlan(), [CONTACTS]: async () => { throw serverError() } })

    await useEtebaseStore.getState().initialize()

    expect(useEtebaseStore.getState().restoreBlocked).toBe(false)
    expect(toastMock.showErrorToast).not.toHaveBeenCalledWith(RESTORE_TOAST)
  })

  it('does not publish a partial page or create defaults when the second combined request fails', async () => {
    const { list, create, upload } = fakeAccount(existingPlan())
    list.mockResolvedValueOnce({ data: [collection('calendar-1')], done: false, stoken: 'next' })
      .mockRejectedValueOnce(serverError())

    await useEtebaseStore.getState().initialize()

    const types = [CALENDAR, TASKS, CONTACTS, NOTES]
    expect(list.mock.calls).toEqual([[types], [types, { stoken: 'next' }]])
    expect(useEtebaseStore.getState().collections.calendar).toEqual([])
    expect(Object.values(visibleDomainState())).toEqual(VISIBLE.map(() => 'failed'))
    expect(create).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('creates no default collection when the combined listing lacks a continuation cursor', async () => {
    const { create, upload } = fakeAccount({
      ...existingPlan(),
      [CALENDAR]: async () => page([]),
      // Not done, but no continuation cursor: core rejects the partial listing.
      [TASKS]: async () => ({ data: [collection('tasks-1')], stoken: null, done: false }),
    })

    await useEtebaseStore.getState().initialize()

    expect(create).not.toHaveBeenCalled()
    expect(upload).not.toHaveBeenCalled()
    expect(useEtebaseStore.getState().collections.calendar).toEqual([])
  })

  it('still creates core defaults, but never Notes, after a complete empty discovery', async () => {
    const { create } = fakeAccount({
      [CALENDAR]: async () => page([]),
      [TASKS]: async () => page([]),
      [CONTACTS]: async () => page([]),
      [NOTES]: async () => page([]),
    })

    await useEtebaseStore.getState().initialize()

    expect(create.mock.calls.map((call) => call[0])).toEqual([CALENDAR, TASKS, CONTACTS])
    expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
  })

  it('keeps existing collections and item maps when manual reconcile discovery fails', async () => {
    const { create } = fakeAccount({ ...existingPlan(), [NOTES]: async () => { throw serverError() } })
    const calendar = collection('calendar-1')
    const item = { uid: 'event-1', isDeleted: false }
    useEtebaseStore.setState({
      account: (await coreMock.restoreSession()) as any,
      accountFingerprint: TEST_FINGERPRINT,
      collections: { calendar: [calendar], tasks: [], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['event-1', item]]),
      itemTypeMap: new Map([['event-1', 'calendar']]),
      itemCollectionMap: new Map([['event-1', 'calendar-1']]),
    } as any)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(useEtebaseStore.getState().reconcileCollections()).rejects.toThrow('collection list 500')
    } finally {
      errorSpy.mockRestore()
    }

    const state = useEtebaseStore.getState()
    expect(state.collections.calendar).toEqual([calendar])
    expect(state.itemCollectionMap.get('event-1')).toBe('calendar-1')
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps a collection and its queued work when the collection fails its integrity check', async () => {
    // The SDK rejects a listing that holds a collection failing its integrity check.
    const integrityError = Object.assign(new Error('mac verification failed.'), { name: 'IntegrityError' })
    fakeAccount({ ...existingPlan(), [TASKS]: async () => { throw integrityError } })
    await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: 'tasks-1', itemUid: 'task-1' }, queueGuard())
    const tasks = collection('tasks-1')
    const item = { uid: 'task-1', isDeleted: false }
    useEtebaseStore.setState({
      account: (await coreMock.restoreSession()) as any,
      accountFingerprint: TEST_FINGERPRINT,
      collections: { calendar: [], tasks: [tasks], contacts: [], notes: [], preferences: [] },
      itemCache: new Map([['task-1', item]]),
      itemTypeMap: new Map([['task-1', 'tasks']]),
      itemCollectionMap: new Map([['task-1', 'tasks-1']]),
    } as any)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(useEtebaseStore.getState().reconcileCollections()).rejects.toBe(integrityError)
    } finally {
      errorSpy.mockRestore()
    }

    const state = useEtebaseStore.getState()
    expect(state.collections.tasks).toEqual([tasks])
    expect(state.itemCollectionMap.get('task-1')).toBe('tasks-1')
    expect((await getAll(queueGuard())).map((entry) => entry.itemUid)).toEqual(['task-1'])
  })

  it('keeps a collection and its queued work, through the failed-discovery path, when its key no longer matches its pin', async () => {
    const tasks = await pinnedTasks()
    let served = tasks.honest
    const { account } = fakeAccount({ ...existingPlan(), [TASKS]: async () => page([served]) })
    Object.assign(account, tasks.accountSurface)
    coreMock.getAccountFingerprint.mockReturnValue(tasks.fingerprint)
    await useEtebaseStore.getState().initialize()
    expect(visibleDomainState().tasks).toBe('loaded')
    const tasksUid = tasks.honest.uid
    await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: tasksUid, itemUid: 'task-1' }, queueGuard(tasks.fingerprint))

    served = tasks.otherKey
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(useEtebaseStore.getState().reconcileCollections()).rejects.toMatchObject({ name: 'CollectionKeyPinError' })
    } finally {
      errorSpy.mockRestore()
    }
    expect(useEtebaseStore.getState().collections.tasks.map((entry: any) => entry.uid)).toEqual([tasksUid])

    // A reload meets the same refusal: every domain failed, Retry available, local work kept.
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    await useEtebaseStore.getState().initialize()
    expect(visibleDomainState()).toEqual({ calendar: 'failed', tasks: 'failed', contacts: 'failed', notes: 'failed' })
    expect((await getAll(queueGuard(tasks.fingerprint))).map((entry) => entry.itemUid)).toEqual(['task-1'])
  })

  it('clears the failed domains, including Notes without a notebook, after a successful retry', async () => {
    let failTasks = true
    fakeAccount({
      ...existingPlan(),
      [TASKS]: async () => {
        if (failTasks) throw serverError()
        return page([collection('tasks-1')])
      },
    })
    await useEtebaseStore.getState().initialize()
    failTasks = false

    useSyncStore.getState().simulateSyncCycle()
    await waitFor(() => expect(useSyncStore.getState().syncStatus).not.toBe('syncing'))

    expect(useSyncStore.getState().syncStatus).toBe('synced')
    expect(useEtebaseStore.getState().collections.tasks.map((entry: any) => entry.uid)).toEqual(['tasks-1'])
    expect(visibleDomainState()).toEqual({ calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' })
    expect(useSyncStore.getState().partialLoad).toBe(false)
  })

  it('does not publish a stale discovery failure after the account boundary changes', async () => {
    let rejectTasks: (err: Error) => void = () => {}
    const { create } = fakeAccount({
      ...existingPlan(),
      [TASKS]: () => new Promise<ListPage>((_resolve, reject) => { rejectTasks = reject }),
    })
    const events: InitialDomainLoadEvent[] = []

    const pending = useEtebaseStore.getState().initialize({ onDomainLoaded: (event) => { events.push(event) } })
    await vi.waitFor(() => expect(coreMock.restoreSession).toHaveBeenCalled())
    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeTruthy())
    useEtebaseStore.getState().destroy()
    rejectTasks(serverError())
    await pending

    expect(visibleDomainState()).toEqual({ calendar: 'unknown', tasks: 'unknown', contacts: 'unknown', notes: 'unknown' })
    expect(events).toEqual([])
    expect(create).not.toHaveBeenCalled()
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('renders the existing retry banner and keeps cached domain data after restored discovery fails', async () => {
    fakeAccount({ ...existingPlan(), [CALENDAR]: async () => { throw serverError() } })
    useAuthStore.setState({ isAuthenticated: true })
    useTaskStore.setState({ tasks: [{ id: 'cached-task', title: 'Cached task', listId: 'tasks-1' } as any] })

    renderWithIntl(
      <SyncProvider>
        <PartialLoadBanner />
      </SyncProvider>,
    )
    await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
    await waitFor(() => expect(useSyncStore.getState().syncStatus).not.toBe('syncing'))

    expect(useTaskStore.getState().tasks.map((task) => task.id)).toContain('cached-task')
    expect(screen.queryByText(/couldn't be loaded just now/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /retry sync/i })).toBeEnabled()
    expect(screen.getByRole('link', { name: 'Report this problem' })).toHaveAttribute('href', '/settings/report?reason=domain&domains=calendar,contacts,tasks,notes')
    const owner = activityOwner()
    expect(owner).not.toBeNull()
    await waitFor(async () => {
      const { entries } = await accessActivityLog(owner!)
      expect(entries.map(row => row.code)).toEqual(expect.arrayContaining([
        'calendar_load_failed', 'contacts_load_failed', 'tasks_load_failed', 'notes_load_failed', 'sync_init_failed',
      ]))
      expect(JSON.stringify(entries)).not.toMatch(/cached-task|tasks-1|calendar-1|example\.com/)
    })
  })

  it('treats an offline discovery failure as failed domains without a toast and keeps local work', async () => {
    fakeAccount({ ...existingPlan(), [CALENDAR]: async () => { throw new TypeError('Failed to fetch') } })
    await enqueue({ type: 'update', collectionType: 'tasks', collectionUid: 'tasks-1', itemUid: 'task-1' }, queueGuard())
    useTaskStore.setState({ tasks: [{ id: 'cached-task', title: 'Cached task', listId: 'tasks-1' } as any] })
    const events: InitialDomainLoadEvent[] = []

    await useEtebaseStore.getState().initialize({ onDomainLoaded: (event) => { events.push(event) } })

    expect(useEtebaseStore.getState().restoreBlocked).toBe(false)
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect((await getAll(queueGuard())).map((entry) => entry.itemUid)).toEqual(['task-1'])
    expect(useTaskStore.getState().tasks.map((task) => task.id)).toEqual(['cached-task'])
    expect(visibleDomainState()).toEqual({ calendar: 'failed', tasks: 'failed', contacts: 'failed', notes: 'failed' })
    expect(events.map((event) => [event.type, event.status])).toEqual(VISIBLE.map((key) => [key, 'failed']))
  })

  it('fails a never-settling address-book discovery without partial membership or defaults, then recovers on Retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    try {
      let stall = true
      let releaseLate!: (value: ListPage) => void
      const { list, create } = fakeAccount({
        ...existingPlan(),
        [CONTACTS]: async () => {
          if (!stall) return page([collection('contacts-1')])
          return new Promise<ListPage>((resolve) => { releaseLate = resolve })
        },
      })
      const startup = useEtebaseStore.getState().initialize()
      // Discovery is one SDK listing for every type; its stalled page fails all of it.
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
      expect(list.mock.calls).toEqual([[[CALENDAR, TASKS, CONTACTS, NOTES]]])
      await vi.advanceTimersByTimeAsync(CONTACTS_REQUEST_TIMEOUT_MS)
      await startup
      expect(list).toHaveBeenCalledTimes(1)

      let state = useEtebaseStore.getState()
      expect(VISIBLE.map((domain) => state.domainLoadState[domain])).toEqual(['failed', 'failed', 'failed', 'failed'])
      expect(state.collections.contacts).toEqual([])
      expect(create).not.toHaveBeenCalled()
      expect(engineControl.instances).toHaveLength(0)

      // The late page is ignored: no membership is admitted and nothing is created.
      releaseLate(page([collection('late-book')]))
      await vi.advanceTimersByTimeAsync(0)
      expect(useEtebaseStore.getState().collections.contacts).toEqual([])
      expect(create).not.toHaveBeenCalled()

      stall = false
      await useEtebaseStore.getState().reconcileCollections()
      state = useEtebaseStore.getState()
      expect(state.collections.contacts.map((c: { uid: string }) => c.uid)).toEqual(['contacts-1'])
      expect(create).not.toHaveBeenCalled()
      expect(engineControl.instances).toHaveLength(1)
      expect(engineControl.instances[0].trackCollection.mock.calls.map((call: unknown[]) => call[1])).toContain('contacts-1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('starts the existing sync engine once when a retry discovers collections after a failed startup', async () => {
    let failTasks = true
    fakeAccount({
      ...existingPlan(),
      [TASKS]: async () => {
        if (failTasks) throw serverError()
        return page([collection('tasks-1')])
      },
    })
    await useEtebaseStore.getState().initialize()
    expect(engineControl.instances).toHaveLength(0)
    failTasks = false

    await Promise.all([
      useEtebaseStore.getState().reconcileCollections(),
      useEtebaseStore.getState().reconcileCollections(),
    ])

    expect(engineControl.instances).toHaveLength(1)
    const engine = engineControl.instances[0]
    expect(useEtebaseStore.getState().syncEngine).toBe(engine)
    expect(engine.start).toHaveBeenCalledTimes(1)
    expect(engine.trackCollection.mock.calls.map((call: unknown[]) => call[1])).toEqual(['calendar-1', 'tasks-1', 'contacts-1'])

    await useEtebaseStore.getState().reconcileCollections()
    expect(engineControl.instances).toHaveLength(1)
    expect(engine.start).toHaveBeenCalledTimes(1)
    expect(engine.trackCollection).toHaveBeenCalledTimes(3)
  })

  it('stops a retry-started engine whose start finishes after the account boundary changed', async () => {
    let failTasks = true
    fakeAccount({
      ...existingPlan(),
      [TASKS]: async () => {
        if (failTasks) throw serverError()
        return page([collection('tasks-1')])
      },
    })
    await useEtebaseStore.getState().initialize()
    failTasks = false
    let releaseStart = () => {}
    engineControl.startGate = new Promise<void>((resolve) => { releaseStart = resolve })

    const pending = useEtebaseStore.getState().reconcileCollections()
    await vi.waitFor(() => expect(engineControl.instances[0]?.start).toHaveBeenCalled())
    useEtebaseStore.getState().destroy()
    releaseStart()
    await pending

    expect(engineControl.instances).toHaveLength(1)
    expect(engineControl.instances[0].stop).toHaveBeenCalled()
    expect(useEtebaseStore.getState().syncEngine).toBeNull()
  })

  it('wires the provider change and status handlers to the engine started by a successful retry', async () => {
    let failCalendar = true
    fakeAccount({
      ...existingPlan(),
      [CALENDAR]: async () => {
        if (failCalendar) throw serverError()
        return page([collection('calendar-1')])
      },
    })
    useAuthStore.setState({ isAuthenticated: true })

    renderWithIntl(
      <SyncProvider>
        <PartialLoadBanner />
      </SyncProvider>,
    )
    await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
    await waitFor(() => expect(useSyncStore.getState().syncStatus).not.toBe('syncing'))
    failCalendar = false

    act(() => useSyncStore.getState().simulateSyncCycle())

    await waitFor(() => expect(screen.queryByText(/couldn't be loaded just now/i)).not.toBeInTheDocument())
    expect(engineControl.instances).toHaveLength(1)
    const engine = engineControl.instances[0]
    await waitFor(() => expect(engine.onChange).toHaveBeenCalledTimes(1))
    expect(engine.onStatusChange).toHaveBeenCalledTimes(1)
    const statusHandler = (engine.onStatusChange.mock.calls[0] as unknown[])[0] as (status: string) => void
    act(() => statusHandler('error'))
    expect(useSyncStore.getState().syncStatus).toBe('error')
  })

  describe('sync engine and provider lifecycle', () => {
    function gatedPlan(gated: string) {
      let release: (fail: boolean) => void = () => {}
      let failNext = false
      const gate = new Promise<void>((resolve) => {
        release = (fail) => {
          failNext = fail
          resolve()
        }
      })
      let gateOpen = false
      const plan: ListPlan = {
        ...existingPlan(),
        [gated]: async () => {
          if (!gateOpen) {
            await gate
            gateOpen = true
            if (failNext) throw serverError()
          }
          return page([collection(`${gated}-1`)])
        },
      }
      return { plan, release: (fail: boolean) => release(fail) }
    }

    async function settleProvider(status: 'synced' | 'error') {
      await waitFor(() => expect(useEtebaseStore.getState().isInitialized).toBe(true))
      await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe(status))
    }

    it('a provider disposed during a failing initial discovery registers no watcher and wires no retry engine', async () => {
      const { plan, release } = gatedPlan(CALENDAR)
      fakeAccount(plan)
      const realSubscribe = useEtebaseStore.subscribe
      const unsubscribes: Array<() => void> = []
      const subscribeSpy = vi.spyOn(useEtebaseStore, 'subscribe').mockImplementation((listener) => {
        const unsubscribe = vi.fn(realSubscribe(listener))
        unsubscribes.push(unsubscribe)
        return unsubscribe
      })
      try {
        const { unmount } = render(<SyncProvider><div /></SyncProvider>)
        await vi.waitFor(() => expect(coreMock.restoreSession).toHaveBeenCalled())
        // Only the sync store's queue-count account watcher may exist while the
        // provider is alive; the recovery watcher belongs to a failed discovery.
        const watchersWhileAlive = subscribeSpy.mock.calls.length
        expect(watchersWhileAlive).toBeLessThanOrEqual(1)
        unmount()
        expect(unsubscribes).toHaveLength(watchersWhileAlive)
        for (const unsubscribe of unsubscribes) expect(unsubscribe).toHaveBeenCalledTimes(1)
        release(true)
        await settleProvider('error')

        await useEtebaseStore.getState().reconcileCollections()

        expect(engineControl.instances).toHaveLength(1)
        expect(subscribeSpy).toHaveBeenCalledTimes(watchersWhileAlive)
        expect(engineControl.instances[0].onChange).not.toHaveBeenCalled()
        expect(engineControl.instances[0].onStatusChange).not.toHaveBeenCalled()
      } finally {
        subscribeSpy.mockRestore()
      }
    })

    it('a provider disposed during a successful initial discovery attaches no engine handlers', async () => {
      const { plan, release } = gatedPlan(CALENDAR)
      fakeAccount(plan)
      const { unmount } = render(<SyncProvider><div /></SyncProvider>)
      await vi.waitFor(() => expect(coreMock.restoreSession).toHaveBeenCalled())
      unmount()
      release(false)
      await settleProvider('synced')

      expect(engineControl.instances).toHaveLength(1)
      expect(useEtebaseStore.getState().syncEngine).toBe(engineControl.instances[0])
      expect(engineControl.instances[0].onChange).not.toHaveBeenCalled()
      expect(engineControl.instances[0].onStatusChange).not.toHaveBeenCalled()
    })

    it('a provider disposed while the retry engine start is pending releases its first-poll handlers', async () => {
      let failTasks = true
      fakeAccount({
        ...existingPlan(),
        [TASKS]: async () => {
          if (failTasks) throw serverError()
          return page([collection('tasks-1')])
        },
      })
      const { unmount } = render(<SyncProvider><div /></SyncProvider>)
      await settleProvider('error')
      failTasks = false
      let releaseStart = () => {}
      engineControl.startGate = new Promise<void>((resolve) => { releaseStart = resolve })

      const pending = useEtebaseStore.getState().reconcileCollections()
      await vi.waitFor(() => expect(engineControl.instances[0]?.start).toHaveBeenCalled())
      unmount()
      releaseStart()
      await pending

      expect(useEtebaseStore.getState().syncEngine).toBe(engineControl.instances[0])
      expect(engineControl.instances[0].onChange.mock.results[0].value).toHaveBeenCalledTimes(1)
      expect(engineControl.instances[0].onStatusChange.mock.results[0].value).toHaveBeenCalledTimes(1)
    })

    it('StrictMode replay wires a retry engine once and unmount releases both handlers', async () => {
      let failTasks = true
      fakeAccount({
        ...existingPlan(),
        [TASKS]: async () => {
          if (failTasks) throw serverError()
          return page([collection('tasks-1')])
        },
      })
      const { unmount } = render(<StrictMode><SyncProvider><div /></SyncProvider></StrictMode>)
      await settleProvider('error')
      failTasks = false

      await useEtebaseStore.getState().reconcileCollections()
      const engine = engineControl.instances[0]
      await waitFor(() => expect(engine.onChange).toHaveBeenCalledTimes(1))
      expect(engine.onStatusChange).toHaveBeenCalledTimes(1)
      unmount()
      unmount()

      expect(engine.onChange.mock.results[0].value).toHaveBeenCalledTimes(1)
      expect(engine.onStatusChange.mock.results[0].value).toHaveBeenCalledTimes(1)
    })

    it('StrictMode replay wires the startup engine once and unmount releases both handlers', async () => {
      fakeAccount(existingPlan())
      const { unmount } = render(<StrictMode><SyncProvider><div /></SyncProvider></StrictMode>)
      await settleProvider('synced')
      const engine = engineControl.instances[0]
      await waitFor(() => expect(engine.onChange).toHaveBeenCalledTimes(1))
      expect(engine.onStatusChange).toHaveBeenCalledTimes(1)

      unmount()

      expect(engine.onChange.mock.results[0].value).toHaveBeenCalledTimes(1)
      expect(engine.onStatusChange.mock.results[0].value).toHaveBeenCalledTimes(1)
    })

    it('stops an engine whose initial start throws', async () => {
      fakeAccount(existingPlan())
      engineControl.startError = new Error('engine start failed')
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await useEtebaseStore.getState().initialize()
      } finally {
        errorSpy.mockRestore()
      }

      expect(engineControl.instances).toHaveLength(1)
      expect(engineControl.instances[0].stop).toHaveBeenCalledTimes(1)
      expect(useEtebaseStore.getState().syncEngine).toBeNull()
    })

    it('stops a retry engine whose start throws and starts exactly one owned engine on the next retry', async () => {
      let failTasks = true
      fakeAccount({
        ...existingPlan(),
        [TASKS]: async () => {
          if (failTasks) throw serverError()
          return page([collection('tasks-1')])
        },
      })
      await useEtebaseStore.getState().initialize()
      failTasks = false
      engineControl.startError = new Error('engine start failed')
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await expect(useEtebaseStore.getState().reconcileCollections()).rejects.toThrow('engine start failed')
      } finally {
        errorSpy.mockRestore()
      }
      expect(engineControl.instances).toHaveLength(1)
      expect(engineControl.instances[0].stop).toHaveBeenCalledTimes(1)
      expect(useEtebaseStore.getState().syncEngine).toBeNull()

      engineControl.startError = null
      await useEtebaseStore.getState().reconcileCollections()

      expect(engineControl.instances).toHaveLength(2)
      expect(useEtebaseStore.getState().syncEngine).toBe(engineControl.instances[1])
      expect(engineControl.instances[1].start).toHaveBeenCalledTimes(1)
      expect(engineControl.instances[1].stop).not.toHaveBeenCalled()
    })
  })

  describe('sync engine publication after the account boundary changes', () => {
    // Microtask positions after engine.start resolves at which the boundary
    // changes; together they span the helper's last check and the caller's
    // publication.
    const POSITIONS = [0, 1, 2, 3, 4, 5, 6, 7]
    const replacementAccount = { getCollectionManager: () => ({}) }
    const boundaries: [string, () => void][] = [
      ['destroy', () => useEtebaseStore.getState().destroy()],
      ['same-name account replacement', () => {
        useEtebaseStore.getState().destroy()
        useEtebaseStore.setState({ account: replacementAccount as any, accountFingerprint: TEST_FINGERPRINT })
      }],
    ]

    function afterMicrotasks(count: number, fn: () => void) {
      let chain = Promise.resolve()
      for (let i = 0; i < count; i++) chain = chain.then(() => {})
      void chain.then(fn)
    }

    const drainMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

    function resetAccountState() {
      useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
      engineControl.instances.length = 0
      engineControl.onStarted = null
    }

    function failingTasksAccount() {
      const control = { failTasks: true }
      fakeAccount({
        ...existingPlan(),
        [TASKS]: async () => {
          if (control.failTasks) throw serverError()
          return page([collection('tasks-1')])
        },
      })
      return control
    }

    function expectNoStaleEngine(label: string, replaced: boolean) {
      const state = useEtebaseStore.getState()
      expect(engineControl.instances, label).toHaveLength(1)
      expect(state.syncEngine, label).toBeNull()
      expect(state.isInitialized, label).toBe(false)
      expect(state.account, label).toBe(replaced ? replacementAccount : null)
      expect(engineControl.instances[0].stop, label).toHaveBeenCalled()
    }

    for (const [name, changeBoundary] of boundaries) {
      it(`initial startup neither publishes nor leaks its engine after ${name}`, async () => {
        for (const position of POSITIONS) {
          resetAccountState()
          fakeAccount(existingPlan())
          engineControl.onStarted = () => afterMicrotasks(position, changeBoundary)

          await useEtebaseStore.getState().initialize()
          await drainMicrotasks()

          expectNoStaleEngine(`${name} at microtask ${position}`, name !== 'destroy')
        }
      })

      it(`retry recovery neither publishes nor leaks its engine after ${name}`, async () => {
        for (const position of POSITIONS) {
          resetAccountState()
          const control = failingTasksAccount()
          await useEtebaseStore.getState().initialize()
          control.failTasks = false
          engineControl.onStarted = () => afterMicrotasks(position, changeBoundary)

          await useEtebaseStore.getState().reconcileCollections()
          await drainMicrotasks()

          expectNoStaleEngine(`${name} at microtask ${position}`, name !== 'destroy')
        }
      })
    }

    it('publishes the engine for the unchanged account on startup and retry recovery', async () => {
      fakeAccount(existingPlan())
      engineControl.onStarted = () => afterMicrotasks(2, () => {})
      await useEtebaseStore.getState().initialize()
      await drainMicrotasks()
      expect(useEtebaseStore.getState().syncEngine).toBe(engineControl.instances[0])
      expect(useEtebaseStore.getState().isInitialized).toBe(true)
      expect(engineControl.instances[0].stop).not.toHaveBeenCalled()

      resetAccountState()
      const control = failingTasksAccount()
      await useEtebaseStore.getState().initialize()
      control.failTasks = false
      engineControl.onStarted = () => afterMicrotasks(2, () => {})
      await useEtebaseStore.getState().reconcileCollections()
      await drainMicrotasks()
      expect(useEtebaseStore.getState().syncEngine).toBe(engineControl.instances[0])
      expect(engineControl.instances[0].stop).not.toHaveBeenCalled()
    })
  })
})

describe('a collection listing sent before a create and answered after it', () => {
  const SHARED = 'nb-shared'

  /**
   * A fake server for the four visible types. A listing answers with the server's state when the
   * request reaches it; `holdNext` delays that answer, so a create can land in between, as on a
   * slow network.
   */
  function serverAccount(initial: Partial<Record<string, any[]>> = {}) {
    // Own arrays: a create's upload must not reach the store through a shared one.
    const server: Record<string, any[]> = Object.fromEntries([CALENDAR, TASKS, CONTACTS, NOTES].map((type) => [type, [...(initial[type] ?? [])]]))
    const toHold = new Map<string, number>()
    const held: { type: string; release: () => void; fail: () => void }[] = []
    let created = 0
    let uploadGate: { promise: Promise<void>; open: () => void } | null = null
    const list = vi.fn(async (type: string) => {
      const answer = page([...server[type]!])
      const count = toHold.get(type) ?? 0
      if (count > 0) {
        toHold.set(type, count - 1)
        await new Promise<void>((resolve, reject) => held.push({ type, release: resolve, fail: () => reject(new Error('offline')) }))
      }
      return answer
    })
    const upload = vi.fn(async (uploaded: any) => {
      if (uploadGate) await uploadGate.promise
      server[uploaded.fakeType]!.push(uploaded)
    })
    const manager = {
      list: combinedList(list),
      create: vi.fn(async (type: string, meta: { name: string }) => (
        { ...collection(`${type}-new-${++created}`, meta.name), accessLevel: 2, fakeType: type })),
      upload,
      fetch: vi.fn(async () => undefined),
      getItemManager: () => ({ list: vi.fn(async () => ({ data: [], stoken: null, done: true })) }),
    }
    const account = { getCollectionManager: () => manager }
    coreMock.restoreSession.mockResolvedValue(account)
    return {
      account,
      holdNext: (type: string) => { toHold.set(type, (toHold.get(type) ?? 0) + 1) },
      /** Resolves once a held listing of `type` has reached the server. */
      held: (type: string) => vi.waitFor(() => expect(held.some((entry) => entry.type === type)).toBe(true)),
      release: (type: string) => {
        const index = held.findIndex((entry) => entry.type === type)
        expect(index).toBeGreaterThanOrEqual(0)
        held.splice(index, 1)[0]!.release()
      },
      /** A held listing of `type` fails, as offline. */
      fail: (type: string) => {
        const index = held.findIndex((entry) => entry.type === type)
        expect(index).toBeGreaterThanOrEqual(0)
        held.splice(index, 1)[0]!.fail()
      },
      /** Holds the next create's upload until `releaseUpload`, and resolves once it reached the server. */
      holdUpload: () => {
        let open!: () => void
        uploadGate = { promise: new Promise<void>((resolve) => { open = resolve }), open }
      },
      uploadHeld: () => vi.waitFor(() => expect(upload).toHaveBeenCalled()),
      releaseUpload: () => {
        const gate = uploadGate!
        uploadGate = null
        gate.open()
      },
      /** The uids the nth listing of `type` answered with. */
      listed: async (type: string, nth = 0) => {
        const calls = list.mock.calls.flatMap((call, index) => call[0] === type ? [index] : [])
        return (await list.mock.results[calls[nth]!]!.value).data.map((entry: any) => entry.uid)
      },
      deleteElsewhere: (type: string, uid: string) => { server[type] = server[type]!.filter((entry) => entry.uid !== uid) },
    }
  }

  const shared = () => ({ ...collection(SHARED, 'Archive Team'), accessLevel: 2 })

  function signIn(account: object, collections: Partial<Record<string, any[]>>) {
    useEtebaseStore.setState({
      account: account as any,
      accountFingerprint: TEST_FINGERPRINT,
      collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [], ...collections },
    } as any)
  }

  /** An item of the collection in the store maps, its content-free edit queued, and a queued delete. */
  async function workIn(type: 'notes' | 'calendar', collectionUid: string, itemUid: string) {
    useEtebaseStore.setState((state) => ({
      itemCache: new Map([...state.itemCache, [itemUid, { uid: itemUid, isDeleted: false }]]),
      itemTypeMap: new Map([...state.itemTypeMap, [itemUid, type]]),
      itemCollectionMap: new Map([...state.itemCollectionMap, [itemUid, collectionUid]]),
    }) as any)
    await enqueue({ type: 'update', collectionType: type, collectionUid, itemUid }, queueGuard())
    await enqueue({ type: 'delete', collectionType: type, collectionUid, itemUid: `${itemUid}-deleted` }, queueGuard())
  }

  const queued = async () => (await getAll(queueGuard())).map((entry) => `${entry.type}:${entry.itemUid}`).sort()
  const notebooks = () => useNotebookStore.getState().lists.map((list) => list.id)
  const noteCollections = () => useEtebaseStore.getState().collections.notes.map((entry: any) => entry.uid)

  /**
   * Starts a notes reconcile whose listing reaches the server now and answers on `release`. The
   * running reconcile comes back wrapped: an async function returning it would wait for it.
   */
  async function heldNotesReconcile(control: ReturnType<typeof serverAccount>): Promise<{ done: Promise<void> }> {
    control.holdNext(NOTES)
    const done = useEtebaseStore.getState().reconcileCollections('notes')
    await control.held(NOTES)
    return { done }
  }

  beforeEach(async () => {
    // Each case is its own account session.
    bumpAccountEpoch()
    await resetRealOfflineQueue()
    // As in production: the queue refuses entries that carry content.
    _setEncryptedQueuePersistenceAvailableForTests(false)
    await resetDataCache()
    // The key set next is this account's, as after an earlier start.
    await ensureFingerprint(TEST_FINGERPRINT, getAccountEpoch())
    _setEnvelopeKeyForTests(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']))
    _setEncryptedCacheAvailableForTests(true)
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    useSyncStore.setState({ isOnline: true })
    useNotebookStore.setState(useNotebookStore.getInitialState(), true)
    useNoteStore.setState(useNoteStore.getInitialState(), true)
    useCalendarListStore.setState(useCalendarListStore.getInitialState(), true)
    useCalendarStore.setState(useCalendarStore.getInitialState(), true)
    coreMock.restoreSession.mockReset()
    coreMock.getAccountFingerprint.mockReset().mockReturnValue(TEST_FINGERPRINT)
    toastMock.showErrorToast.mockReset()
    engineControl.instances.length = 0
    engineControl.startGate = null
    engineControl.startError = null
    engineControl.onStarted = null
  })

  it('keeps a notebook created while a notes listing was out, set as default, with notes and queued delete', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const engine = new coreMock.SyncEngine()
    useEtebaseStore.setState({ syncEngine: engine } as any)
    useNotebookStore.getState().replaceListsFromRemote([{ id: SHARED, name: 'Archive Team', color: '#000', visible: true, accessLevel: 2 }])
    const { done: reconcile } = await heldNotesReconcile(control)

    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    expect(engine.trackCollection).toHaveBeenCalledWith(NOTES, uid)
    // The user chooses Set as default on it while the listing is still out.
    useNotebookStore.getState().setActiveList(uid)
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: uid } as any] })
    await workIn('notes', uid, 'note-1')
    control.release(NOTES)
    await reconcile

    // The listing reached the server before the create, so it omits the notebook.
    expect(await control.listed(NOTES)).toEqual([SHARED])
    expect(noteCollections()).toEqual([SHARED, uid])
    expect(notebooks()).toEqual([SHARED, uid])
    expect(useNotebookStore.getState().activeListId).toBe(uid)
    expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual(['note-1'])
    expect(useEtebaseStore.getState().itemCollectionMap.get('note-1')).toBe(uid)
    expect(await queued()).toEqual(['delete:note-1-deleted', 'update:note-1'])
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    // Still synced: never untracked, and not tracked again (that would reset its sync token).
    expect(engine.untrackCollection).not.toHaveBeenCalledWith(uid)
    expect(engine.trackCollection.mock.calls.filter((call: unknown[]) => call[1] === uid)).toHaveLength(1)
  })

  it('keeps a calendar created while a full listing was out, as the default, with its events and queued delete', async () => {
    const existing = { [CALENDAR]: [collection('calendar-1')], [TASKS]: [collection('tasks-1')], [CONTACTS]: [collection('contacts-1')] }
    const control = serverAccount(existing)
    signIn(control.account, { calendar: existing[CALENDAR], tasks: existing[TASKS], contacts: existing[CONTACTS] })
    const engine = new coreMock.SyncEngine()
    useEtebaseStore.setState({ syncEngine: engine } as any)
    control.holdNext(CALENDAR)
    const reconcile = useEtebaseStore.getState().reconcileCollections()
    await control.held(CALENDAR)

    const uid = (await useEtebaseStore.getState().createCollection('calendar', 'Work', '#222'))!
    useCalendarListStore.getState().setDefaultCalendar(uid)
    useCalendarStore.setState({ events: [{ id: 'event-1', calendarId: uid } as any] })
    await workIn('calendar', uid, 'event-1')
    control.release(CALENDAR)
    await reconcile

    expect(await control.listed(CALENDAR)).toEqual(['calendar-1'])
    expect(useEtebaseStore.getState().collections.calendar.map((entry: any) => entry.uid)).toEqual(['calendar-1', uid])
    expect(useCalendarListStore.getState().calendars.map((entry) => entry.id)).toEqual(['calendar-1', uid])
    expect(useCalendarListStore.getState().defaultCalendarId).toBe(uid)
    expect(useCalendarStore.getState().events.map((event) => event.id)).toEqual(['event-1'])
    expect(useEtebaseStore.getState().itemCollectionMap.get('event-1')).toBe(uid)
    expect(await queued()).toEqual(['delete:event-1-deleted', 'update:event-1'])
    expect(engine.untrackCollection).not.toHaveBeenCalledWith(uid)
    expect(engine.trackCollection.mock.calls.filter((call: unknown[]) => call[1] === uid)).toHaveLength(1)
  })

  it('lets a listing sent after the create remove the collection once it is deleted elsewhere', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const { done: early } = await heldNotesReconcile(control)
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    useNotebookStore.getState().setActiveList(uid)
    await workIn('notes', uid, 'note-1')
    control.release(NOTES)
    await early
    expect(noteCollections()).toEqual([SHARED, uid])
    expect(useEtebaseStore.getState().itemCollectionMap.get('note-1')).toBe(uid)
    expect(await queued()).toEqual(['delete:note-1-deleted', 'update:note-1'])

    control.deleteElsewhere(NOTES, uid)
    await useEtebaseStore.getState().reconcileCollections('notes')

    expect(await control.listed(NOTES, 1)).toEqual([SHARED])
    expect(noteCollections()).toEqual([SHARED])
    expect(notebooks()).toEqual([SHARED])
    expect(useNotebookStore.getState().activeListId).toBe('all')
    expect(useEtebaseStore.getState().itemCollectionMap.has('note-1')).toBe(false)
    expect(await queued()).not.toContain('delete:note-1-deleted')
  })

  it('keeps the collection when a listing older than the create answers after a newer one listed it', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const { done: early } = await heldNotesReconcile(control)
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    await workIn('notes', uid, 'note-1')

    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 1)).toEqual([SHARED, uid])
    control.release(NOTES)
    await early

    expect(await control.listed(NOTES, 0)).toEqual([SHARED])
    expect(noteCollections()).toEqual([SHARED, uid])
    expect(await queued()).toEqual(['delete:note-1-deleted', 'update:note-1'])
  })

  it('retires a mark once a later listing lists the collection and no older listing is out', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const { done: early } = await heldNotesReconcile(control)
    const first = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    expect(_createdCollectionMarksForTests()).toEqual([first])

    // A later listing lists it while the older one is out: the older one still needs the mark.
    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 1)).toEqual([SHARED, first])
    expect(_createdCollectionMarksForTests()).toEqual([first])
    control.release(NOTES)
    await early
    expect(_createdCollectionMarksForTests()).toEqual([])

    // A listing older than the create keeps it, and the mark stays until a later listing lists it.
    const { done: older } = await heldNotesReconcile(control)
    const second = (await useEtebaseStore.getState().createCollection('notes', 'Travel', '#333'))!
    control.release(NOTES)
    await older
    expect(await control.listed(NOTES, 2)).toEqual([SHARED, first])
    expect(noteCollections()).toEqual([SHARED, first, second])
    expect(_createdCollectionMarksForTests()).toEqual([second])
    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 3)).toEqual([SHARED, first, second])
    expect(_createdCollectionMarksForTests()).toEqual([])
  })

  it('lets a mark retire after a listing older than the create fails', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const { done: failing } = await heldNotesReconcile(control)
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    control.fail(NOTES)
    await expect(failing).rejects.toThrow('offline')
    expect(noteCollections()).toEqual([SHARED, uid])
    expect(_createdCollectionMarksForTests()).toEqual([uid])

    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 1)).toEqual([SHARED, uid])
    expect(_createdCollectionMarksForTests()).toEqual([])
  })

  it('does not hold a mark for a listing that began after the create', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    // Out while the mark retires: it reached the server after the create, so it lists the notebook.
    const { done: later } = await heldNotesReconcile(control)
    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 1)).toEqual([SHARED, uid])
    expect(_createdCollectionMarksForTests()).toEqual([])

    control.release(NOTES)
    await later
    expect(await control.listed(NOTES, 0)).toEqual([SHARED, uid])
    expect(noteCollections()).toEqual([SHARED, uid])
  })

  it('tracks a kept notebook on an engine that started after its create began', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    control.holdUpload()
    // No engine yet, so the create has none to track the notebook with.
    const creating = useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111')
    await control.uploadHeld()
    const engine = new coreMock.SyncEngine()
    useEtebaseStore.setState({ syncEngine: engine } as any)
    const { done: reconcile } = await heldNotesReconcile(control)
    control.releaseUpload()
    const uid = (await creating)!
    // The create ends with the engine published while its upload ran, and tracks the notebook with it.
    expect(engine.trackCollection.mock.calls.filter((call: unknown[]) => call[1] === uid)).toHaveLength(1)
    control.release(NOTES)
    await reconcile

    expect(await control.listed(NOTES)).toEqual([SHARED])
    expect(noteCollections()).toEqual([SHARED, uid])
    // The listing omits it and keeps it; the engine does not track it again, which would reset its sync token.
    expect(engine.trackCollection.mock.calls.filter((call: unknown[]) => call[1] === uid)).toHaveLength(1)
  })

  it('tracks a notebook a listing finds with the engine published while the listing was out', async () => {
    const other = { ...collection('nb-other', 'Shared with me'), accessLevel: 2 }
    const control = serverAccount({ [NOTES]: [shared(), other] })
    signIn(control.account, { notes: [shared()] })
    // No engine yet when the listing goes out.
    expect(useEtebaseStore.getState().syncEngine).toBeNull()
    const { done: reconcile } = await heldNotesReconcile(control)
    const engine = new coreMock.SyncEngine()
    useEtebaseStore.setState({ syncEngine: engine } as any)
    control.release(NOTES)
    await reconcile

    expect(await control.listed(NOTES)).toEqual([SHARED, 'nb-other'])
    expect(noteCollections()).toEqual([SHARED, 'nb-other'])
    expect(engine.trackCollection.mock.calls.filter((call: unknown[]) => call[1] === 'nb-other')).toHaveLength(1)
  })

  it('untracks a notebook a listing no longer shows from the engine published while the listing was out', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    const gone = { ...collection('nb-gone', 'Left elsewhere'), accessLevel: 2 }
    signIn(control.account, { notes: [shared(), gone] })
    expect(useEtebaseStore.getState().syncEngine).toBeNull()
    const { done: reconcile } = await heldNotesReconcile(control)
    // An engine is published while the listing is out.
    const engine = new coreMock.SyncEngine()
    useEtebaseStore.setState({ syncEngine: engine } as any)
    control.release(NOTES)
    await reconcile

    expect(noteCollections()).toEqual([SHARED])
    expect(engine.untrackCollection).toHaveBeenCalledWith('nb-gone')
  })

  it('lets a mark retire after the first discovery listing fails', async () => {
    const control = serverAccount({
      [CALENDAR]: [collection('calendar-1')], [TASKS]: [collection('tasks-1')], [CONTACTS]: [collection('contacts-1')], [NOTES]: [shared()],
    })
    control.holdNext(NOTES)
    const initialized = useEtebaseStore.getState().initialize()
    await control.held(NOTES)
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    control.fail(NOTES)
    await initialized
    expect(useEtebaseStore.getState().domainLoadState.notes).toBe('failed')
    expect(_createdCollectionMarksForTests()).toEqual([uid])

    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 1)).toEqual([SHARED, uid])
    expect(_createdCollectionMarksForTests()).toEqual([])
  })

  it('lets a mark retire after the first discovery fails while publishing', async () => {
    const control = serverAccount({
      [CALENDAR]: [collection('calendar-1')], [TASKS]: [collection('tasks-1')], [CONTACTS]: [collection('contacts-1')], [NOTES]: [shared()],
    })
    control.holdNext(NOTES)
    const initialized = useEtebaseStore.getState().initialize()
    await control.held(NOTES)
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    // A store subscriber that throws when discovery publishes its collections.
    let armed = true
    const unsubscribe = useEtebaseStore.subscribe((state, previous) => {
      if (armed && state.collections !== previous.collections) {
        armed = false
        throw new Error('subscriber failed')
      }
    })
    try {
      control.release(NOTES)
      await initialized
    } finally {
      unsubscribe()
    }
    expect(armed).toBe(false)
    expect(_createdCollectionMarksForTests()).toEqual([uid])

    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(await control.listed(NOTES, 1)).toEqual([SHARED, uid])
    expect(_createdCollectionMarksForTests()).toEqual([])
  })

  it('drops the marks when the account changes', async () => {
    const control = serverAccount({ [NOTES]: [shared()] })
    signIn(control.account, { notes: [shared()] })
    const first = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    expect(_createdCollectionMarksForTests()).toEqual([first])
    useEtebaseStore.getState().destroy()
    expect(_createdCollectionMarksForTests()).toEqual([])

    // A boundary moved without destroy (as sign-out does first): the next listing drops the old marks.
    signIn(control.account, { notes: [shared()] })
    const second = (await useEtebaseStore.getState().createCollection('notes', 'Travel', '#333'))!
    expect(_createdCollectionMarksForTests()).toEqual([second])
    bumpAccountEpoch()
    signIn(control.account, { notes: [shared()] })
    await useEtebaseStore.getState().reconcileCollections('notes')
    expect(_createdCollectionMarksForTests()).toEqual([])
  })

  it('keeps a notebook created while the first discovery listing was out', async () => {
    const control = serverAccount({
      [CALENDAR]: [collection('calendar-1')], [TASKS]: [collection('tasks-1')], [CONTACTS]: [collection('contacts-1')], [NOTES]: [shared()],
    })
    control.holdNext(NOTES)
    const initialized = useEtebaseStore.getState().initialize()
    await control.held(NOTES)
    // The account is published before discovery lists, so a create can run meanwhile.
    expect(useEtebaseStore.getState().account).toBe(control.account)
    const uid = (await useEtebaseStore.getState().createCollection('notes', 'Recipes', '#111'))!
    useNotebookStore.getState().setActiveList(uid)
    control.release(NOTES)
    await initialized

    expect(await control.listed(NOTES)).toEqual([SHARED])
    expect(noteCollections()).toEqual([SHARED, uid])
    expect(notebooks()).toEqual([SHARED, uid])
    expect(useNotebookStore.getState().activeListId).toBe(uid)
    expect(engineControl.instances).toHaveLength(1)
    expect(engineControl.instances[0].trackCollection.mock.calls.map((call: unknown[]) => call[1])).toContain(uid)
  })
})

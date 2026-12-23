// @vitest-environment node
// Session ends without Log out keep the account's pending changes sealed with
// its own Etebase key (#1267). Real auth store, Etebase store teardown, note
// store, offline queue, data cache, secure storage and kept-changes store on
// fake-indexeddb, with the real Etebase SDK and a saved synthetic account.
// Billing and the sync server's logout route are stubbed; every other request
// the SDK could make is recorded. All data is synthetic.
import { readFileSync } from 'node:fs'
import type * as Etebase from 'etebase'
import { resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Node's realm for bytes, encoders and crypto, as the pinned SDK and libsodium
 * require; a real jsdom supplies only the DOM names Node lacks (storage, cookies).
 * The SDK picks its transport when it loads, so a recording XMLHttpRequest goes
 * in before anything is imported: every request the SDK could make is seen.
 */
const harness = vi.hoisted(() => {
  const nodeProcess = (globalThis as any).process
  const { createRequire } = nodeProcess.getBuiltinModule('node:module')
  const path = nodeProcess.getBuiltinModule('node:path')
  const requireWeb = createRequire(path.resolve(__dirname, '../../../package.json'))
  requireWeb('fake-indexeddb/auto')
  const { JSDOM } = requireWeb('jsdom')
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const window = jsdom.window
  const replaced: [string, PropertyDescriptor | undefined][] = []
  const install = (name: string, value: unknown) => {
    replaced.push([name, Object.getOwnPropertyDescriptor(globalThis, name)])
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  install('window', window)
  for (const name of Object.getOwnPropertyNames(window)) {
    // DOM names only: never anything Node already provides.
    if (name in globalThis) continue
    const value = window[name]
    install(name, typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(window) : value)
  }
  const requests: string[] = []
  class RecordingXMLHttpRequest {
    open(method: string, url: string) { requests.push(`${method} ${url}`) }
    setRequestHeader() {}
    send() { requests.push('send') }
  }
  install('XMLHttpRequest', RecordingXMLHttpRequest)
  return {
    requests,
    restore() {
      for (const [name, descriptor] of replaced.reverse()) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
      }
      window.close()
    },
  }
})
const requests = harness.requests
/** Held note record puts into the offline queue; while set, IndexedDB refuses them, as a full disk does. */
const idbFaults = vi.hoisted(() => ({ failHeldNotePuts: false, heldNotePuts: 0, failKeptPuts: false }))
const buildMode = vi.hoisted(() => ({ selfHosted: false, android: false }))
const hooks = vi.hoisted(() => ({
  failSecureClear: false,
  failSecureRead: false,
  failKeptDelete: false,
  // While set, runs once after a read of the stored session.
  afterStoredRead: null as null | (() => Promise<void>),
  // While set, runs once after kept changes are deleted.
  afterKeptDelete: null as null | (() => Promise<void>),
  failKeep: false,
  // While set, the local data cache's owner cannot be read.
  failMetaRead: false,
  // While set, runs once after a seal of a queue payload resolves, before its caller goes on.
  afterSeal: null as (() => Promise<void>) | null,
  // While set, the stored session cannot be read: it reads as none, and the store's own check throws.
  failStoredSessionRead: false,
  // While set, the next hold of page-only note text waits for it; holdWaiting and holdReturned say where it is.
  holdGate: null as Promise<void> | null,
  // While set, the next stored-only read of the session comes back empty, as one that failed once.
  failNextStoredSessionRead: false,
  holdWaiting: false,
  holdReturned: false,
  // While set, a keep waits for it: the session end is under way.
  keepGate: null as Promise<void> | null,
  // While set, the time each storage step of a keep may take.
  storageStepMs: null as number | null,
  // While set, runs as a keep ends, before the session end goes on.
  afterKeep: null as null | (() => void),
  // While set, how long a session end waits for closing note saves before it holds what it read.
  holdWaitMs: null as number | null,
  // While set, the next read of the local data cache's owner fails.
  failNextMetaRead: false,
  // While set, runs once as the local data cache is cleared, before the clear.
  beforeCacheClear: null as null | (() => Promise<void>),
  // While set, runs once after the local data cache is cleared.
  afterCacheClear: null as null | (() => Promise<void>),
}))

vi.mock('@/app/lib/self-hosted', async importOriginal => {
  const real = await importOriginal<typeof import('@/app/lib/self-hosted')>()
  return { ...real, get isSelfHosted() { return buildMode.selfHosted } }
})
vi.mock('@/app/lib/android-bundle', async importOriginal => {
  const real = await importOriginal<typeof import('@/app/lib/android-bundle')>()
  return { ...real, get isAndroidBundle() { return buildMode.android } }
})
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), clearToasts: vi.fn() }))
vi.mock('@/app/lib/secure-storage', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/secure-storage')>()
  return {
    ...real,
    secureClear: async (...args: Parameters<typeof real.secureClear>) => {
      if (hooks.failSecureClear) throw new Error('synthetic storage failure')
      return real.secureClear(...args)
    },
    secureClearIfSession: async (...args: Parameters<typeof real.secureClearIfSession>) => {
      // Fails where storage would, after this tab's own copy and scope are gone.
      if (hooks.failSecureClear) return real.secureClearIfSession(async () => { throw new Error('synthetic storage failure') }, args[1])
      return real.secureClearIfSession(...args)
    },
    // A read that fails comes back empty, as secure storage reports one.
    secureGet: async (...args: Parameters<typeof real.secureGet>) => {
      if (hooks.failNextStoredSessionRead && args[1]?.storedOnly) {
        hooks.failNextStoredSessionRead = false
        return null
      }
      const value = hooks.failSecureRead || (hooks.failStoredSessionRead && args[1]?.storedOnly) ? null : await real.secureGet(...args)
      const after = args[1]?.storedOnly ? hooks.afterStoredRead : null
      if (after) {
        hooks.afterStoredRead = null
        await after()
      }
      return value
    },
    isStoredSessionRemoved: async (...args: Parameters<typeof real.isStoredSessionRemoved>) => {
      if (hooks.failStoredSessionRead) throw new Error('synthetic storage failure')
      return real.isStoredSessionRemoved(...args)
    },
  }
})
// The time each session end waits for a replay in another tab to let go of the queue.
const queueWaits = vi.hoisted(() => [] as number[])
// Each seal of a queue payload: the item it binds, and whether it may put the envelope key back;
// then, once it finished, whether it sealed.
const sealRequests = vi.hoisted(() => [] as Array<{ associatedData: string; putKeyBack: boolean }>)
const sealResults = vi.hoisted(() => [] as Array<{ associatedData: string; sealed: boolean }>)
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return {
    ...real,
    holdQueueForSessionEnd: (...args: Parameters<typeof real.holdQueueForSessionEnd>) => {
      queueWaits.push(args[1])
      return real.holdQueueForSessionEnd(...args)
    },
  }
})
vi.mock('@/app/lib/data-cache', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/data-cache')>()
  return {
    ...real,
    sealQueuePayload: async (...args: Parameters<typeof real.sealQueuePayload>) => {
      sealRequests.push({ associatedData: args[1], putKeyBack: typeof args[3]?.putKeyBack === 'function' })
      const sealed = await real.sealQueuePayload(...args)
      sealResults.push({ associatedData: args[1], sealed: sealed !== null })
      const after = hooks.afterSeal
      hooks.afterSeal = null
      if (after) await after()
      return sealed
    },
    readMeta: async () => {
      if (hooks.failNextMetaRead) {
        hooks.failNextMetaRead = false
        throw new Error('synthetic storage failure')
      }
      if (hooks.failMetaRead) throw new Error('synthetic storage failure')
      return real.readMeta()
    },
    clearAll: async (...args: Parameters<typeof real.clearAll>) => {
      const before = hooks.beforeCacheClear
      hooks.beforeCacheClear = null
      await before?.()
      try {
        return await real.clearAll(...args)
      } finally {
        // Also after a clear that stopped (it throws once its account boundary changed).
        const after = hooks.afterCacheClear
        hooks.afterCacheClear = null
        await after?.()
      }
    },
  }
})
vi.mock('@/app/stores/use-note-store', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/stores/use-note-store')>()
  return {
    ...real,
    holdNoteTextOnlyInPage: async (...args: Parameters<typeof real.holdNoteTextOnlyInPage>) => {
      const [read, timeoutMs] = args
      const wait = hooks.holdWaitMs ?? timeoutMs
      const gate = hooks.holdGate
      if (!gate) return real.holdNoteTextOnlyInPage(read, wait)
      hooks.holdGate = null
      hooks.holdWaiting = true
      await gate
      try {
        return await real.holdNoteTextOnlyInPage(read, wait)
      } finally {
        hooks.holdReturned = true
      }
    },
  }
})
vi.mock('@/app/lib/kept-changes', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/app/lib/kept-changes')>()
  return {
    ...real,
    deleteKeptChanges: async (...args: Parameters<typeof real.deleteKeptChanges>) => {
      if (hooks.failKeptDelete) throw new Error('synthetic storage failure')
      const deleted = await real.deleteKeptChanges(...args)
      const after = hooks.afterKeptDelete
      hooks.afterKeptDelete = null
      await after?.()
      return deleted
    },
    keepChanges: async (...args: Parameters<typeof real.keepChanges>) => {
      await hooks.keepGate
      if (hooks.failKeep) throw new Error('synthetic storage failure')
      const kept = await real.keepChanges(hooks.storageStepMs === null ? args[0] : { ...args[0], storageStepMs: hooks.storageStepMs })
      hooks.afterKeep?.()
      return kept
    },
  }
})
const etebaseLogIn = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/etebase-auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/etebase-auth')>(),
  etebaseLogIn,
  issueBillingLinkProof: vi.fn().mockResolvedValue('synthetic-proof'),
}))

const fetchMock = vi.fn()
const syncLogoutMock = vi.fn()
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/v1/authentication/logout/')) return syncLogoutMock(input, init)
  if (url.includes('/auth/') || url.endsWith('/subscription')) return fetchMock(input, init)
  requests.push(`fetch ${url}`)
  return realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)
{
  const proto = (globalThis as any).IDBObjectStore.prototype
  const realPut = proto.put
  proto.put = function (this: IDBObjectStore, value: any, ...rest: unknown[]) {
    if (this.name === 'mutations' && value?.type === 'sealed-update' && value?.collectionType === 'notes' && value?.held) {
      idbFaults.heldNotePuts += 1
      if (idbFaults.failHeldNotePuts) throw new DOMException('synthetic: storage is full', 'QuotaExceededError')
    }
    // A write that throws inside the account guard aborts its transaction with no error.
    if (this.name === 'changes' && this.transaction.db.name === 'silentsuite-kept-changes' && idbFaults.failKeptPuts) {
      throw new DOMException('synthetic: the write was refused', 'DataCloneError')
    }
    return realPut.call(this, value, ...rest)
  }
}

import { endSessionOnSyncRefusal } from '@/app/lib/sync-session-refusal'
import { CHANGES_NOT_KEPT_MESSAGE, endSessionAfterSyncRefusal, NOTE_TEXT_NOT_STORED_MESSAGE, refusedSessionWasReplaced, SERVER_SESSION_DELETE_WAIT_MS, useAuthStore, watchSignedOutElsewhere } from '../use-auth-store'
import { clearToasts, showErrorToast } from '@/app/stores/use-toast-store'
import { deleteHeldNoteRecord, openHeldNoteRecords, useEtebaseStore, writeHeldNoteRecord } from '../use-etebase-store'
import { useCalendarStore } from '../use-calendar-store'
import { useTaskStore } from '../use-task-store'
import { useContactStore } from '../use-contact-store'
import { useNotebookStore } from '../use-notebook-store'
import { useSyncStore } from '../use-sync-store'
import { beginClosingNoteSave, countNoteTextOnlyInPage, endClosingNoteSave, getHeldNoteDraft, holdNoteDraft, holdNoteTextOnlyInPage, isNoteSaveClosing, registerNoteEditor, resetNoteLifecycle, useNoteStore } from '../use-note-store'
import { bumpAccountEpoch, establishLogoutGeneration, getAccountEpoch, isCurrentAccountEpoch, LOGOUT_GENERATION_KEY, releaseLogoutGeneration } from '@/app/lib/account-epoch'
import { secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'
import { taskEditBinding, clearAll as clearQueue, clearExpiredSessionEnded, enqueue, getAll, getNoteTextQueuedAfterSessionEnd, hasSessionEnded, holdQueueForSessionEnd, holdReplayLock, putKeptEntries, reopenAfterSessionEnd, _resetForTests as resetQueue } from '@/app/lib/offline-queue'
import { clearAll as clearCache, ensureEncryptedEnvelope, ensureFingerprint, getMeta, openQueuePayload, sealedPayloadDigest, sealQueuePayload, _resetForTests as forgetCacheKeyInMemory } from '@/app/lib/data-cache'
import { deleteKeptChanges, deleteKeptChangesNow, keepChanges, readKeptChangesSummary, refreshKeptChanges, reportNotKept, restoreKeptChanges, useKeptChangesStore, type KeepingAccount } from '@/app/lib/kept-changes'
import { captureSignOutAccount, countLocalOnlyChanges } from '@/app/lib/local-only-changes'
import { browserCloses, stopTracking, trackConnections } from '@/app/lib/__tests__/closed-database'
import { installLocks } from '@/app/lib/__tests__/web-locks-test-utils'
import * as otherTabs from '@/app/lib/note-text-in-other-tabs'
import { getSessionScope, setSessionScope } from '@/app/lib/session-scope'

const fixture = JSON.parse(readFileSync(resolve(__dirname, '../../../../../packages/core/fixtures/note-contact-link-root-v1.json'), 'utf8'))
const userA = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false, onboardedAt: null }

let account: KeepingAccount
let fingerprint: string
let saved: string

/** Every database of this page that keeps a connection open. */
const DATABASES = ['silentsuite-data-cache', 'silentsuite-kept-changes', 'silentsuite-offline-queue', 'silentsuite-secure'] as const

beforeAll(async () => {
  trackConnections()
  const core = await import('@silentsuite/core')
  // The fixture's session has no token; a signed-in tab's has one, which proves a stored session is its own.
  const signedIn = await core.restoreSession('', fixture.savedSyntheticAccount)
  signedIn.authToken = 'synthetic-session-token'
  saved = await signedIn.save()
  account = await core.restoreSession('', saved) as unknown as KeepingAccount
  fingerprint = core.getAccountFingerprint(account as never)
})

afterAll(() => {
  stopTracking()
  vi.unstubAllGlobals()
  harness.restore()
})

// Web Locks, as every browser this app supports has them: without them nothing kept returns.
let uninstallLocks: () => void
afterEach(async () => {
  // Every session end lets go of the queue once it ends, whichever way it ended (#1267).
  const lock = await holdReplayLock('exclusive', 3000)
  lock?.()
  uninstallLocks()
  expect(lock).not.toBeNull()
})

/** Editors an earlier test left open, closed at its sign-out: a new page has none. */
const editorsClosedAtSignOut: (() => void)[] = []

beforeEach(async () => {
  uninstallLocks = installLocks()
  for (const forget of editorsClosedAtSignOut.splice(0)) forget()
  // Each test is a new page: refusals marked for an earlier account boundary do not carry over.
  bumpAccountEpoch()
  buildMode.selfHosted = false
  buildMode.android = false
  hooks.failSecureClear = false
  hooks.failSecureRead = false
  hooks.failKeptDelete = false
  hooks.afterKeptDelete = null
  hooks.afterStoredRead = null
  hooks.failKeep = false
  hooks.failMetaRead = false
  hooks.afterSeal = null
  hooks.failStoredSessionRead = false
  hooks.holdGate = null
  hooks.holdWaiting = false
  hooks.failNextStoredSessionRead = false
  hooks.holdReturned = false
  hooks.keepGate = null
  hooks.afterKeep = null
  hooks.holdWaitMs = null
  hooks.failNextMetaRead = false
  hooks.beforeCacheClear = null
  hooks.afterCacheClear = null
  queueWaits.length = 0
  sealRequests.length = 0
  sealResults.length = 0
  hooks.storageStepMs = null
  idbFaults.failHeldNotePuts = false
  idbFaults.failKeptPuts = false
  idbFaults.heldNotePuts = 0
  reportNotKept(null)
  vi.mocked(showErrorToast).mockClear()
  releaseLogoutGeneration()
  document.cookie = 'is_admin=; path=/; max-age=0'
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  syncLogoutMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  etebaseLogIn.mockReset()
  resetNoteLifecycle()
  localStorage.clear()
  sessionStorage.clear()
  setSessionScope(null)
  await resetQueue()
  await clearQueue()
  await clearCache()
  await secureClear()
  await deleteKeptChanges()
  useEtebaseStore.setState({ syncEngine: null, account: null, accountFingerprint: null })
  useNoteStore.setState({ notes: [] })
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: false, error: null, pendingSignup: null, subscriptionStatus: null, ...{ hostedAccess: null } } as Partial<ReturnType<typeof useAuthStore.getState>>)
  requests.length = 0
})

/** Signed in as the synthetic account, with one pending change only on this device. */
async function signInWithPendingChange() {
  await secureSet('etebase_session', saved, { persist: true, owner: userA.id })
  useAuthStore.setState({ user: userA, isAuthenticated: true })
  useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
  await ensureFingerprint(fingerprint, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-1' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
  expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
}

/** The keys of every record this browser stores, read without the app's own connections. */
async function storedKeys(): Promise<Record<string, IDBValidKey[]>> {
  const stores: Record<string, IDBValidKey[]> = {}
  // Opening a database that is gone would create it without its stores.
  const existing = new Set((await indexedDB.databases()).map((database) => database.name))
  for (const name of DATABASES.filter((database) => existing.has(database))) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    for (const store of Array.from(db.objectStoreNames)) {
      stores[`${name}/${store}`] = await new Promise((resolve, reject) => {
        const request = db.transaction(store, 'readonly').objectStore(store).getAllKeys()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }
    db.close()
  }
  return stores
}

/** The test account's session with the given token, as a sign-in would make it. */
async function sessionWithToken(token: string) {
  const core = await import('@silentsuite/core')
  const session = await core.restoreSession('', saved)
  session.authToken = token
  return session
}

/** A change another account kept on this device earlier. */
async function keepAnotherAccountsChange() {
  const other = 'another synthetic account'
  await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
    { accountEpoch: getAccountEpoch(), accountFingerprint: other })
  await keepChanges({ account, accountFingerprint: other, current: () => true })
  expect((await readKeptChangesSummary(other))?.count).toBe(1)
  return other
}

const TYPED = 'typed only in this page'

/** An open editor whose typing is in no record yet. */
async function openEditorWithPageOnlyText() {
  useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
  const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
  registerNoteEditor('note-1', {
    periodGen: () => 0,
    isClean: () => false,
    chainIdle: () => true,
    base: () => base,
    flushAndWait: async () => {},
    draft: () => ({ title: 'Synthetic', content: TYPED }),
  })
  expect((await getAll()).filter(record => record.collectionType === 'notes')).toEqual([])
}

/**
 * An open editor whose typing is in no record yet, closed when this page signs out, as
 * `ProtectedRoute` closes it. Its close does what the real editor's does (notes/page.tsx): its last
 * save starts and its registration goes; a microtask later that save is a closing save; when it ends
 * not accepted (offline, or the session refused), the text it carried is held in the page. That save
 * ends when `lastSave` resolves: by default on a timer turn, as a request does.
 */
function openEditorClosedAtSignOut(lastSave: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 20))) {
  useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
  const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
  const draft = { title: 'Synthetic', content: TYPED }
  const unregister = registerNoteEditor('note-1', {
    periodGen: () => 0,
    isClean: () => false,
    chainIdle: () => true,
    base: () => base,
    flushAndWait: async () => {},
    draft: () => draft,
  })
  let closed = false
  const forget = useAuthStore.subscribe((state) => {
    if (state.user !== null || closed) return
    closed = true
    forget()
    const accountEpoch = getAccountEpoch()
    const saving = lastSave()
    unregister()
    let closing = false
    queueMicrotask(() => {
      if (!isCurrentAccountEpoch(accountEpoch)) return
      closing = true
      beginClosingNoteSave('note-1')
    })
    void saving.then(() => {
      if (isCurrentAccountEpoch(accountEpoch)) holdNoteDraft('note-1', { draft, base, failed: 'error' })
      if (closing) endClosingNoteSave('note-1')
    })
  })
  editorsClosedAtSignOut.push(forget)
  expect(countNoteTextOnlyInPage()).toBe(1)
  return { closed: () => closed }
}

/** Another tab's queued change, put straight into the queue store. */
function queueInAnotherTab(entry: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-offline-queue')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('mutations', 'readwrite')
      tx.objectStore('mutations').put(entry)
      tx.oncomplete = () => { open.result.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  })
}

/**
 * The end of this account's session in another tab recorded in this browser that the hosted
 * session ended, as that end's clear writes it (clearPersistedAccountState in use-auth-store.ts).
 */
function recordHostedSessionEnded() {
  localStorage.setItem('silentsuite-hosted-auth-invalidated', String(Date.now()))
}

/** The same account signs in again: the note texts its kept changes give back. */
async function signInAgainAndReopenNoteText() {
  useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
  await ensureFingerprint(fingerprint, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
  await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
  const reopened = await openHeldNoteRecords()
  return reopened === 'not-ready' ? reopened : reopened.map(entry => entry.draft.content)
}

/**
 * Holds a write on the kept-changes store open, as storage that does not answer: every other
 * write there waits. Resolves to its release.
 */
async function holdKeptChangesStore(): Promise<() => Promise<void>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-kept-changes', 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  let holding = true
  const tx = db.transaction('changes', 'readwrite')
  const done = new Promise<void>((resolve) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => resolve()
  })
  const again = () => {
    if (holding) tx.objectStore('changes').get('synthetic-none').onsuccess = again
  }
  again()
  return async () => {
    holding = false
    await done
    db.close()
  }
}

function unauthorized(): Error {
  return Object.assign(new Error('synthetic refusal'), { name: 'UnauthorizedError' })
}

/** Billing's routes called so far, as method and path. */
function billingCalls(): string[] {
  return fetchMock.mock.calls.map(([input, init]) => `${init?.method ?? 'GET'} ${new URL(String(input instanceof Request ? input.url : input)).pathname}`)
}

describe('session end without Log out (#1267)', () => {
  it('control: the recorder sees a request the SDK makes', async () => {
    const manager = (account as unknown as { getCollectionManager(): { list(type: string): Promise<unknown> } }).getCollectionManager()
    void manager.list('silentsuite.kept-change.v1').catch(() => undefined)
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0))
  })

  it('a refused Billing session keeps the pending change sealed, with no request, then clears the rest', async () => {
    await signInWithPendingChange()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    // Sealing went to no server: only Billing's own routes were called.
    expect(requests).toEqual([])
    expect(billingCalls()).toEqual(['POST /auth/refresh', 'DELETE /auth/session'])
    // It must end, so it waits up to a minute for a replay in another tab before it gives up keeping.
    expect(queueWaits).toEqual([60_000])
  })

  it('a refused Billing session keeps the pending change after the browser closed every database', async () => {
    await signInWithPendingChange()
    await browserCloses(DATABASES)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(requests).toEqual([])
  })

  it.each(['edit', 'delete', 'delete after hold'])('opens a queued task %s after a session end replaces the display key', async action => {
    await signInWithPendingChange()
    const binding = taskEditBinding(fingerprint, 'task-2')
    const sealed = await sealQueuePayload('offline task text', binding, getAccountEpoch())
    expect(sealed).toBeTruthy()
    await enqueue({ type: 'sealed-update', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2',
      expectedEtag: 'rev-1', rev: 1, sealed: sealed! }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    if (action === 'delete after hold') {
      // An older tab can hold an unfamiliar encrypted task edit.
      const prior = (await getAll()).find(row => row.itemUid === 'task-2')!
      const { casStub } = await import('@/app/lib/offline-queue')
      expect(await casStub(prior.id, prior.rev, { held: 'unreadable' }, {
        accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint,
      })).toBe(true)
    }
    if (action !== 'edit') {
      await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' },
        { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    }
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const result = await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    expect(result.restored).toBe(2)
    const task = (await getAll()).find(row => row.itemUid === 'task-2')
    expect(task?.held).toBeUndefined()
    if (action !== 'edit') {
      expect(task).toMatchObject({ type: 'delete', expectedEtag: 'rev-1' })
      expect(task?.sealed).toBeUndefined()
      return
    }
    expect(await openQueuePayload(task!.sealed!, binding, getAccountEpoch())).toMatchObject({ kind: 'opened', plaintext: 'offline task text' })
  })

  it('keeps each change with the revision of its item the server last confirmed, which a return checks against the server', async () => {
    await signInWithPendingChange()
    // An item of the real SDK, as read from the server, then edited in this page: the edit, refused,
    // gave it a revision of its own, which the server never had.
    const collections = (account as unknown as Etebase.Account).getCollectionManager()
    const collection = await collections.create('etebase.vtodo', { name: 'Synthetic' }, '')
    const item = await collections.getItemManager(collection).create({ name: 'Synthetic' }, 'saved text')
    ;(item as unknown as { encryptedItem: { __markSaved(): void } }).encryptedItem.__markSaved()
    const onServer = item.etag
    await item.setContent('edited offline')
    expect(item.etag).not.toBe(onServer)
    useEtebaseStore.setState({ itemCache: new Map([['task-1', item]]) as never })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const input = { account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() }
    const asked: string[] = []
    const changed = await restoreKeptChanges({ ...input, itemRevision: async (record) => {
      asked.push(record.itemUid!)
      return 'rev-later'
    } })
    expect([asked, changed.restored, changed.changedIds.length]).toEqual([['task-1'], 0, 1])
    // Still kept: a start that finds the server's revision it was kept with sends it.
    expect((await restoreKeptChanges({ ...input, itemRevision: async () => onServer })).restored).toBe(1)
  })

  it('keeps no revision another account\'s items had in this page', async () => {
    await signInWithPendingChange()
    // This tab's store went to another account; the session end keeps with the stored session.
    useEtebaseStore.setState({ account: null, accountFingerprint: 'another synthetic account', itemCache: new Map([['task-1', { uid: 'task-1', etag: 'rev-other', encryptedItem: { lastEtag: 'rev-other' } }]]) as never })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    const itemRevision = vi.fn(async () => 'rev-other')
    expect((await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch(), itemRevision })).restored).toBe(1)
    expect(itemRevision).not.toHaveBeenCalled()
  })

  it('keeps note text that was only in the page', async () => {
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    registerNoteEditor('note-1', {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => base,
      flushAndWait: async () => {},
      draft: () => ({ title: 'Synthetic', content: 'typed only in this page' }),
    })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The queued change and the held note text.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await getAll()).toEqual([])
  })

  it('lets a closing note save finish while the session end waits for it', async () => {
    await signInWithPendingChange()
    expect(isCurrentAccountEpoch(getAccountEpoch())).toBe(true)
    // An editor the sign-out closed still saves; like a request, its save ends on a timer turn.
    beginClosingNoteSave('note-1')
    setTimeout(() => endClosingNoteSave('note-1'), 20)
    expect(isNoteSaveClosing('note-1')).toBe(true)

    const started = Date.now()
    await holdNoteTextOnlyInPage([], 1500)

    expect(isNoteSaveClosing('note-1')).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('keeps text refused because its notebook was deleted, and returns it held for that notebook', async () => {
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const draft = { title: 'Synthetic', content: 'refused: its notebook was deleted elsewhere' }
    holdNoteDraft('note-1', { draft, base: { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }, failed: 'notebook-deleted' })
    await vi.waitFor(async () => expect((await getAll()).filter(record => record.held === 'retry-exhausted')).toHaveLength(1))
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await getAll()).toEqual([])

    // The same account signs in again: the text comes back held for the notebook that is gone,
    // so the notice and the editor treat it as any text refused for a deleted notebook.
    useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    expect(await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })).toEqual({ restored: 2, unreadable: 0, unreadableIds: [], changedIds: [] })
    expect(await openHeldNoteRecords()).toEqual([expect.objectContaining({ itemUid: 'note-1', collectionUid: 'notebook-1', reason: 'retry-exhausted', draft })])
    expect(requests).toEqual([])
  })

  it('the Android app\'s bundle keeps the change the same way, leaving other accounts\' queue records', async () => {
    buildMode.android = true
    const other = 'another synthetic account'
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: other })
    await signInWithPendingChange()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // Before, the bundle kept the record in the queue but deleted the key its payload needs.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getAll()).map(record => record.id)).toEqual(['other-1'])
    expect(requests).toEqual([])
  })

  it('deletes this account\'s kept changes when its stored session cannot be deleted', async () => {
    const other = await keepAnotherAccountsChange()
    await signInWithPendingChange()
    hooks.failSecureClear = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The session that stayed would open them, and the sign-in page says they were deleted.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect((await readKeptChangesSummary(other))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
    expect(requests).toEqual([])
  })

  it('names nothing deleted when its stored session cannot be deleted and no change was kept', async () => {
    await secureSet('etebase_session', saved, { persist: true, owner: userA.id })
    useAuthStore.setState({ user: userA, isAuthenticated: true })
    useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
    await ensureFingerprint(fingerprint, getAccountEpoch())
    hooks.failSecureClear = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('still deletes them when the stored session can be neither deleted nor read', async () => {
    const other = await keepAnotherAccountsChange()
    await signInWithPendingChange()
    hooks.failSecureClear = true
    hooks.failSecureRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect((await readKeptChangesSummary(other))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a refusal that gives way to a newer sign-in is tried again at the next refusal', async () => {
    await signInWithPendingChange()

    expect(endSessionAfterSyncRefusal()).toBe(true)
    // The same account signs in again before that session end runs.
    useAuthStore.setState({ user: { ...userA } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()

    expect(endSessionAfterSyncRefusal()).toBe(true)

    // The end writes the summary inside the keep and signs out only after the keep resolves, so the
    // summary can be there while the user still is: wait for both.
    await vi.waitFor(async () => {
      expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
      expect(useAuthStore.getState().user).toBeNull()
    })
  })

  it('Log out deletes kept changes', async () => {
    await keepAnotherAccountsChange()
    await signInWithPendingChange()

    await useAuthStore.getState().logout()

    expect(await readKeptChangesSummary()).toBeNull()
    expect(await getAll()).toEqual([])
  })

  it('Log out deletes the stored sign-in, the cache, the queue and kept changes after the browser closed every database', async () => {
    await keepAnotherAccountsChange()
    await signInWithPendingChange()
    const before = await storedKeys()
    expect(before['silentsuite-secure/keyval']).toContain('etebase_session')
    expect(before['silentsuite-data-cache/crypto']).toHaveLength(1)
    expect(before['silentsuite-offline-queue/mutations']).toHaveLength(1)
    expect(before['silentsuite-kept-changes/changes']).toHaveLength(1)
    await browserCloses(DATABASES)

    await useAuthStore.getState().logout()

    expect(useAuthStore.getState().user).toBeNull()
    expect(Object.entries(await storedKeys()).filter(([, keys]) => keys.length > 0)).toEqual([])
  })

  it('Log out counts the kept changes of another account that it deletes', async () => {
    await signInWithPendingChange()
    // A tab of another account in this browser kept that account's change.
    await keepAnotherAccountsChange()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()

    expect(await countLocalOnlyChanges(captureSignOutAccount())).toBe(2)
    await useAuthStore.getState().logout()

    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a sign-in after a Log out that could not delete them deletes them first', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    expect((await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })).kept).toBe(1)
    hooks.failKeptDelete = true

    await useAuthStore.getState().logout()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    hooks.failKeptDelete = false
    etebaseLogIn.mockResolvedValue({ savedSession: saved, accountFingerprint: fingerprint })
    await useAuthStore.getState().login(userA.email, 'synthetic password', undefined, false)

    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a failed sign-in keeps the kept changes', async () => {
    await signInWithPendingChange()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await useAuthStore.getState().refreshSession()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    etebaseLogIn.mockResolvedValue({ savedSession: saved, accountFingerprint: fingerprint })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
    await useAuthStore.getState().login(userA.email, 'synthetic password', undefined, false)

    expect(useAuthStore.getState().isAuthenticated).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(requests).toEqual([])
  })

  it('a sync-server 401 on a self-hosted server ends the session, keeping the change, without Billing', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(requests).toEqual([])
    // It stays signed in when it cannot keep, so it waits no longer than a replay does.
    expect(queueWaits).toEqual([10_000])
  })

  it('a sync-server 401 ends the session when the session stored is this tab\'s own', async () => {
    await signInWithPendingChange()
    const own = await sessionWithToken('synthetic-own-token')
    useEtebaseStore.setState({ account: own as never })
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
  })

  it('a sync-server 401 in a tab whose stored session another sign-in replaced since leaves that session and the queue', async () => {
    await signInWithPendingChange()
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never })
    // Another tab signed in again: the session stored now holds another token.
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })

    // Not ended: each refused write shows its own error, as before.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
    // No session end was marked, so saves still queue.
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .resolves.toEqual(expect.any(String))
    expect(requests).toEqual([])
  })

  it("a sync-server 401 in a tab whose stored session is now another account's signs this tab out, in this tab only", async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    // Another tab signed in as another account: the session stored now is that account's. Only the
    // stored session shows it here: the cache names no account.
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never, accountFingerprint: 'synthetic tab account' })
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    await clearCache()
    const before = getAccountEpoch()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState()).toMatchObject({ account: null, accountFingerprint: null })
    // Writes made for this tab's account are refused from now on.
    expect(getAccountEpoch()).not.toBe(before)
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: before, accountFingerprint: 'synthetic tab account' }))
      .rejects.toBeDefined()
    // The other account's session and queue stay as they are, and nothing is kept for either.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
    // The text only in this page could not be kept: the sign-in page says so.
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect(requests).toEqual([])
  })

  it("a sync-server 401 in a tab whose stored session is now another account's empties this tab's items, names, sync time and toasts, and writes no shared storage", async () => {
    await signInWithPendingChange()
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never, accountFingerprint: 'synthetic tab account' })
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    await clearCache()
    // This tab's account's decrypted items and names, as a loaded tab holds them.
    useCalendarStore.setState({ events: [{ id: 'ev-a', title: 'Synthetic A appointment' }] } as never)
    useTaskStore.setState({ tasks: [{ id: 'task-a', title: 'Synthetic A task' }] } as never)
    useContactStore.setState({ contacts: [{ id: 'ct-a', fullName: 'Synthetic A contact' }] } as never)
    useNotebookStore.setState({ lists: [{ id: 'nb-a', name: 'Synthetic A notebook', color: '#f59e0b', visible: true, accessLevel: 1 }], activeListId: 'nb-a' })
    useSyncStore.setState({ lastSyncedAt: new Date(Date.now() - 5 * 60_000) })
    // The names and preferences the other sign-in saved on this device since.
    const newer = {
      'silentsuite-notebooks': '{"state":{"owner":"synthetic-account-B"},"version":0}',
      'silentsuite-preferences': '{"state":{"owner":"synthetic-account-B"},"version":2}',
    }
    for (const [key, value] of Object.entries(newer)) localStorage.setItem(key, value)
    vi.mocked(clearToasts).mockClear()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // A sign-up here next runs no reset of its own: the end clears this tab's messages and items.
    await vi.waitFor(() => expect(clearToasts).toHaveBeenCalledTimes(1))
    expect({
      events: useCalendarStore.getState().events.length,
      tasks: useTaskStore.getState().tasks.length,
      contacts: useContactStore.getState().contacts.length,
      notebookNames: useNotebookStore.getState().lists.map((list) => list.name),
      lastSyncedAt: useSyncStore.getState().lastSyncedAt,
    }).toEqual({ events: 0, tasks: 0, contacts: 0, notebookNames: ['Personal Notes'], lastSyncedAt: null })
    expect(Object.fromEntries(Object.keys(newer).map((key) => [key, localStorage.getItem(key)]))).toEqual(newer)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
  })

  it("a sync-server 401 in a tab whose local data cache is now another account's, with no session stored, signs this tab out, in this tab only", async () => {
    await signInWithPendingChange()
    // Another tab signed in as another account without storing its session: only the cache shows it.
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never, accountFingerprint: 'synthetic tab account' })
    await secureClear()
    const before = getAccountEpoch()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(getAccountEpoch()).not.toBe(before)
    // That account's queue and cache stay as they are, and nothing is kept for either.
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await readKeptChangesSummary()).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect(requests).toEqual([])
  })

  it("a sync-server 401 whose keep sees another account sign in here meanwhile keeps this account's changes and clears none of that account's", async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    // As this end begins, before it holds the page's note text and keeps, another account signs in in
    // another tab, without storing its session: its cache, and a change it queues.
    const other = 'another synthetic account'
    await ensureFingerprint(other, getAccountEpoch())
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: other })
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    openGate()
    // The session end lets go of the queue once it is done.
    const unlock = await holdReplayLock('exclusive', 5000)
    unlock!()

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // This account's change is kept for its next sign-in; that account's cache and queue stay. The
    // stored session is this account's, as when the end began, and goes: that sign-in stored none.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getAll()).map((record) => record.id)).toEqual(['other-1'])
    expect((await getMeta())?.accountFingerprint).toBe(other)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(requests).toEqual([])
  })

  it('a sync-server 401 whose re-check cannot read the stored session clears nothing: another sign-in is not ruled out', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    // From the keep on, after the end read the device and held the queue, the stored session cannot
    // be read: one stored since is not ruled out.
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    hooks.failStoredSessionRead = true
    openGate()
    const unlock = await holdReplayLock('exclusive', 5000)
    unlock!()
    hooks.failStoredSessionRead = false

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Signed out in this tab only: the cache and the stored session stay.
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(requests).toEqual([])
  })

  it('a Billing rejection whose re-check reads the stored session as none once still sees the session another sign-in stored since', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // Another tab signed in again after the end read the device; this end's next read of it fails once.
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    hooks.failNextStoredSessionRead = true
    openGate()

    expect(await ending).toBe(false)
    // The re-check met the failed read.
    expect(hooks.failNextStoredSessionRead).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Signed out in this tab only: the session the other tab stored, its Billing session and the cache stay.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(billingCalls()).toEqual(['POST /auth/refresh'])
  })

  it('a sync-server 401 in a tab whose local data cache cannot be read ends in this tab only: it keeps its changes, removes its own stored session and clears nothing another sign-in could own', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    // The session stored is this tab's own. Only the cache could show another sign-in, one that
    // stored none: a change that sign-in queued stays.
    const refused = await sessionWithToken('synthetic-refused-token')
    useEtebaseStore.setState({ account: refused as never })
    const own = await refused.save()
    await secureSet('etebase_session', own, { persist: true, owner: userA.id })
    const other = 'another synthetic account'
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: other }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: other })
    hooks.failMetaRead = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false }))
    const unlock = await holdReplayLock('exclusive', 5000)
    unlock!()
    hooks.failMetaRead = false

    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect((await getAll()).map((record) => record.id)).toEqual(['other-1'])
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(requests).toEqual([])
  })

  it('reads no stored session for a sync-server 401 in a tab with no one signed in', async () => {
    await signInWithPendingChange()
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never })
    await secureSet('etebase_session', await (await sessionWithToken('synthetic-later-token')).save(), { persist: true, owner: userA.id })
    useAuthStore.setState({ user: null, isAuthenticated: false })

    expect(await refusedSessionWasReplaced(getAccountEpoch())).toBe(false)
  })

  it('a sync-server 401 keeps note text that was only in the page', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    let heldAtSignOut = -1
    const stopWatching = useAuthStore.subscribe((state) => {
      if (state.user === null && heldAtSignOut < 0) heldAtSignOut = idbFaults.heldNotePuts
    })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    stopWatching()
    // The text went to its record before the page signed out.
    expect(heldAtSignOut).toBeGreaterThan(0)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(showErrorToast).not.toHaveBeenCalled()
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
    expect(requests).toEqual([])
  })

  /** Another tab's session end clears the data cache, its stored envelope key included; this tab's memory stays. */
  async function anotherTabClearedTheDataCache() {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('silentsuite-data-cache')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction(['items', 'meta', 'crypto'], 'readwrite')
        for (const store of ['items', 'meta', 'crypto']) tx.objectStore(store).clear()
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => reject(tx.error)
      }
    })
  }

  /**
   * Another tab of the account ends its session: it keeps the queue and clears it, then clears the
   * local data cache there, as its own end does, the stored envelope key included. This tab keeps its
   * envelope key in memory only, as a real second tab does.
   */
  async function anotherTabEndedTheSession(kept = 1) {
    const ended = await holdQueueForSessionEnd(fingerprint, 1000)
    await keepChanges({ account: account as never, accountFingerprint: fingerprint, current: () => true, hold: ended! })
    await clearQueue(undefined, true)
    ended!.release()
    await anotherTabClearedTheDataCache()
    // The trigger: no envelope key is stored, and this tab's is still ready in memory. While the
    // cache names no account, nothing is sealed with it.
    expect(await storedEnvelopeKeys()).toBe(0)
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    expect(await sealQueuePayload('synthetic payload', `${fingerprint}|notes|note-1`, getAccountEpoch())).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(kept)
    expect(await getAll()).toEqual([])
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .rejects.toThrow('The session of this account ended on this device')
  }

  /** How many envelope keys the data cache stores. */
  async function storedEnvelopeKeys(): Promise<number> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('silentsuite-data-cache')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const count = db.transaction('crypto', 'readonly').objectStore('crypto').count()
        count.onsuccess = () => { db.close(); resolve(count.result) }
        count.onerror = () => { db.close(); reject(count.error) }
      }
    })
  }

  it('a sync-server 401 in a second tab, after another tab of the account ended its session, stores the note text only in its page, keeps it and signs out', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    await anotherTabEndedTheSession()
    let heldAtSignOut = -1
    const stopWatching = useAuthStore.subscribe((state) => {
      if (state.user === null && heldAtSignOut < 0) heldAtSignOut = idbFaults.heldNotePuts
    })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    // The tab sealed its text with the key it holds in memory, put that key back, and its own end
    // kept the text with the rest before it signed out.
    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    stopWatching()
    expect(heldAtSignOut).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toBeNull()
    expect(showErrorToast).not.toHaveBeenCalled()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
    expect(requests).toEqual([])
  })

  it('a second tab whose held note text another tab\'s end kept stores its newer text in a new record, and both come back', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    const earlier = { title: 'Synthetic', content: 'held before the other tab ended the session' }
    holdNoteDraft('note-1', { draft: earlier, base, failed: 'changed' })
    const heldRecords = async () => (await getAll()).filter(record => record.collectionType === 'notes' && record.held === 'base-changed')
    await vi.waitFor(async () => expect(await heldRecords()).toHaveLength(1))
    const [kept] = await heldRecords()
    // The other tab's end keeps that record with the pending change and clears the queue.
    await anotherTabEndedTheSession(2)

    // Newer text of the note: the record this tab knows is gone, so it goes to a new one.
    const later = { title: 'Synthetic', content: 'held after the other tab ended the session' }
    holdNoteDraft('note-1', { draft: later, base, failed: 'changed' })
    await vi.waitFor(async () => expect(await heldRecords()).toHaveLength(1))
    expect((await heldRecords())[0].id).not.toBe(kept.id)

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
    expect(showErrorToast).not.toHaveBeenCalled()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(3)
    // Neither text is lost: both come back held, each in its own record.
    const reopened = await signInAgainAndReopenNoteText()
    expect(reopened === 'not-ready' ? reopened : [...reopened].sort()).toEqual([earlier.content, later.content].sort())
    expect(requests).toEqual([])
  })

  it('an ordinary note save in a second tab, after another tab of the account ended its session, is refused and puts no envelope key back; held text does', async () => {
    await signInWithPendingChange()
    await anotherTabEndedTheSession()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    const core = await import('@silentsuite/core')

    const outcome = await useEtebaseStore.getState().updateItem('notes', 'note-1', TYPED, {
      meta: core.noteToItemMeta({ title: 'Synthetic', updated_at: new Date() }),
      sealIntent: 'note',
      base,
      collectionUid: 'notebook-1',
      persistEncryptedOfflineContent: true,
    }).catch((err: unknown) => err)

    expect(outcome).not.toBe('queued')
    // The save reached the seal, each time without asking to put the key back.
    expect(sealRequests).not.toHaveLength(0)
    expect(sealRequests).toEqual(sealRequests.map(() => ({ associatedData: `${fingerprint}|notes|note-1`, putKeyBack: false })))
    expect(await storedEnvelopeKeys()).toBe(0)
    expect((await getAll()).filter(record => record.collectionType === 'notes')).toEqual([])
    // The control: held text of the same note, from the same tab, puts the key back and is stored.
    holdNoteDraft('note-1', { draft: { title: 'Synthetic', content: TYPED }, base, failed: 'changed' })
    await vi.waitFor(async () => expect((await getAll()).filter(record => record.collectionType === 'notes' && record.held === 'base-changed')).toHaveLength(1))
    expect(sealRequests.at(-1)).toEqual({ associatedData: `${fingerprint}|notes|note-1`, putKeyBack: true })
    expect(await storedEnvelopeKeys()).toBe(1)
    expect(requests).toEqual([])
  })

  it('held note text sealed after another tab\'s end is not stored when the record that the session ended goes before its insert', async () => {
    await signInWithPendingChange()
    await anotherTabEndedTheSession()
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    // The 30-day clear of that record lands between the seal and the insert: no text is left yet.
    hooks.afterSeal = () => clearExpiredSessionEnded(0, Date.now() + 1)

    expect(await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: TYPED }, base, undefined, undefined)).toBeNull()
    // Precondition: the seal put this tab's key back, so the record was there when it asked.
    expect(sealResults).toContainEqual({ associatedData: `${fingerprint}|notes|note-1`, sealed: true })
    expect(await storedEnvelopeKeys()).toBe(1)
    // Not stored as an ordinary record, which the sign-in page would not count and nothing would expire.
    expect((await getAll()).filter((record) => record.collectionType === 'notes')).toEqual([])

    // The control: with the record there, the same write is stored.
    await anotherTabEndedTheSession()
    expect(await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: TYPED }, base, undefined, undefined)).not.toBeNull()
    expect((await getAll()).filter((record) => record.collectionType === 'notes')).toHaveLength(1)
    expect(requests).toEqual([])
  })

  it('held note text sealed after another tab\'s end with a key already put back is not stored when the record goes before its insert', async () => {
    await signInWithPendingChange()
    await anotherTabEndedTheSession()
    // An earlier write of this tab put the key back; its text is gone since. Each write confirms the cache's account first.
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await sealQueuePayload('synthetic payload', `${fingerprint}|notes|note-9`, getAccountEpoch(), { putKeyBack: async () => true })).not.toBeNull()
    expect(await storedEnvelopeKeys()).toBe(1)
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    hooks.afterSeal = () => clearExpiredSessionEnded(0, Date.now() + 1)

    expect(await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: TYPED }, base, undefined, undefined)).toBeNull()
    expect(sealResults).toContainEqual({ associatedData: `${fingerprint}|notes|note-1`, sealed: true })
    expect((await getAll()).filter((record) => record.collectionType === 'notes')).toEqual([])
  })

  it('a record left from before another tab\'s end, as a keep and a clear that both failed leave it, takes no note text after that end', async () => {
    await signInWithPendingChange()
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    const before = await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: 'held before the end' }, base, undefined, undefined)
    if (!before || before === 'blocked') throw new Error('precondition: the text held before the end was not stored')
    // The end comes in a later millisecond than that record: one in the same millisecond counts as after it.
    const createdAt = (await getAll()).find((record) => record.id === before.id)!.createdAt
    while (Date.now() <= createdAt) await new Promise((resolve) => setTimeout(resolve, 1))
    // Another tab's end recorded that the session ended and deleted the key; its keep and its clear both failed.
    const ended = await holdQueueForSessionEnd(fingerprint, 1000)
    ended!.release()
    await anotherTabClearedTheDataCache()
    expect(await storedEnvelopeKeys()).toBe(0)
    // Precondition: that record does not count after the end.
    expect(await getNoteTextQueuedAfterSessionEnd()).toEqual([])
    const leftover = (await getAll()).find((record) => record.id === before.id)
    expect(leftover?.rev).toBe(before.rev)

    expect(await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: TYPED }, base, undefined, before)).toBe('blocked')
    expect(await storedEnvelopeKeys()).toBe(0)
    // That record is unchanged: no text from after the end goes where nothing counts it or deletes it.
    expect((await getAll()).find((record) => record.id === before.id)).toEqual(leftover)
    expect(await getNoteTextQueuedAfterSessionEnd()).toEqual([])

    // The control: once that record is gone, the same text is stored where it counts, and a later write updates it there.
    expect(await deleteHeldNoteRecord(before)).toBe(true)
    const after = await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: TYPED }, base, undefined, undefined)
    if (!after || after === 'blocked') throw new Error('control: the text after the end was not stored')
    expect(await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: `${TYPED} more` }, base, undefined, after)).toEqual({ id: after.id, rev: after.rev + 1, payload: expect.any(String) })
    expect((await getNoteTextQueuedAfterSessionEnd()).map((record) => record.id)).toEqual([after.id])
    expect(requests).toEqual([])
  })

  it('held note text after another tab\'s end still updates its record when a sign-in in another tab reopens the queue during the write', async () => {
    await signInWithPendingChange()
    await anotherTabEndedTheSession()
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    const stored = await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: TYPED }, base, undefined, undefined)
    if (!stored || stored === 'blocked') throw new Error('precondition: the text after the end was not stored')
    // The trigger: a same-account sign-in elsewhere reopens the queue just after this write sealed its text.
    hooks.afterSeal = async () => { await reopenAfterSessionEnd(fingerprint) }

    expect(await writeHeldNoteRecord('note-1', 'notebook-1', { title: 'Synthetic', content: `${TYPED} more` }, base, undefined, stored)).toEqual({ id: stored.id, rev: stored.rev + 1, payload: expect.any(String) })
    expect(hooks.afterSeal).toBeNull()
    expect(await getNoteTextQueuedAfterSessionEnd()).toEqual([])
    expect((await getAll()).filter((record) => record.collectionType === 'notes').map((record) => record.id)).toEqual([stored.id])
    expect(requests).toEqual([])
  })

  it('an end in another tab that recorded no session end here, as when it could not hold the queue, leaves the key deleted: held note text is not stored', async () => {
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    // That end kept nothing and wrote no record that the session ended; it cleared the data cache.
    await anotherTabClearedTheDataCache()
    expect(await storedEnvelopeKeys()).toBe(0)

    holdNoteDraft('note-1', { draft: { title: 'Synthetic', content: TYPED }, base, failed: 'changed' })
    // The held-text writer sealed, and was refused the put-back: no record says the session ended here.
    await vi.waitFor(() => expect(sealResults).toContainEqual({ associatedData: `${fingerprint}|notes|note-1`, sealed: false }))
    expect(sealRequests).toContainEqual({ associatedData: `${fingerprint}|notes|note-1`, putKeyBack: true })

    expect(await storedEnvelopeKeys()).toBe(0)
    expect((await getAll()).filter((record) => record.collectionType === 'notes')).toEqual([])
    expect(requests).toEqual([])
    // The control: this tab's key goes back once the record is there, so the record was all that was missing.
    expect(await sealQueuePayload('synthetic payload', `${fingerprint}|notes|note-1`, getAccountEpoch(), { putKeyBack: async () => true })).not.toBeNull()
    expect(await storedEnvelopeKeys()).toBe(1)
  })

  it('Delete now leaves a draft edited after the sign-in notice counted it', async () => {
    await signInWithPendingChange()
    await anotherTabEndedTheSession()
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    const draft = { title: 'Synthetic', content: TYPED }
    const first = await writeHeldNoteRecord('note-1', 'notebook-1', draft, base, undefined, undefined)
    if (!first || first === 'blocked') throw new Error('expected a stored draft')
    await refreshKeptChanges()
    const shown = useKeptChangesStore.getState().summary!
    expect(shown.storedAfterEnd?.count).toBe(1)
    const next = await writeHeldNoteRecord('note-1', 'notebook-1', { ...draft, content: TYPED + ' more' }, base, undefined, first)
    expect(next).toEqual({ id: first.id, rev: first.rev + 1, payload: expect.any(String) })
    expect(await deleteKeptChangesNow(shown.ids)).toBe(1)
    expect(await getNoteTextQueuedAfterSessionEnd()).toMatchObject([{ id: first.id, rev: first.rev + 1 }])
    await refreshKeptChanges()
    expect(await deleteKeptChangesNow(useKeptChangesStore.getState().summary!.ids)).toBe(1)
    expect(await getNoteTextQueuedAfterSessionEnd()).toEqual([])
  })

  it('note text a second tab stored after another tab ended the session is counted on the sign-in page once that tab is closed, and Delete now deletes it', async () => {
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    const base = { title: 'Synthetic', content: 'saved text', revision: 'rev-1' }
    await anotherTabEndedTheSession()
    holdNoteDraft('note-1', { draft: { title: 'Synthetic', content: TYPED }, base, failed: 'changed' })
    await vi.waitFor(async () => expect((await getAll()).filter(record => record.collectionType === 'notes' && record.held === 'base-changed')).toHaveLength(1))
    // The second tab closes before its own session ends: nothing of it stays in memory.
    useEtebaseStore.setState({ account: null, accountFingerprint: null })
    useAuthStore.setState({ user: null, isAuthenticated: false })
    await forgetCacheKeyInMemory()

    await refreshKeptChanges()
    const summary = useKeptChangesStore.getState().summary
    expect(summary).toMatchObject({ count: 1, storedAfterEnd: { count: 1 } })
    expect(await deleteKeptChangesNow(summary!.ids)).toBe(2)

    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary()).toBeNull()
    expect(await signInAgainAndReopenNoteText()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a Billing rejection in a second tab, after another tab of the account ended its session, keeps the note text only in its page and signs out', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    await anotherTabEndedTheSession()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
  })

  it('a Billing rejection in a second tab, after another tab of the account ended its session, still signs out and says the note text was not kept when storage refuses it', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    await anotherTabEndedTheSession()
    idbFaults.failHeldNotePuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await signInAgainAndReopenNoteText()).toEqual([])
  })

  it('a refresh in a second tab that finds the session ended in another tab keeps the note text only in its page, signs out, and asks nothing of Billing', async () => {
    await signInWithPendingChange()
    const stop = vi.fn()
    useEtebaseStore.setState({ syncEngine: { stop } as never })
    const editor = openEditorClosedAtSignOut()
    await anotherTabEndedTheSession()
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The editor closed as the page signed out, and its last save was not accepted.
    expect(editor.closed()).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // That end deleted the stored envelope key; the held text puts this tab's back, so the text is kept.
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(billingCalls()).toEqual([])
    expect(stop).toHaveBeenCalled()
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(requests).toEqual([])
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
  })

  it('a refresh in a second tab that finds the session ended in another tab signs out, says the note text only in its page was not kept when storage refuses it, and asks nothing of Billing', async () => {
    await signInWithPendingChange()
    const stop = vi.fn()
    useEtebaseStore.setState({ syncEngine: { stop } as never })
    const editor = openEditorClosedAtSignOut()
    await anotherTabEndedTheSession()
    recordHostedSessionEnded()
    idbFaults.failHeldNotePuts = true

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The editor closed as the page signed out, and its last save was not accepted.
    expect(editor.closed()).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // Storage refused the held text, so this tab could not store it: the sign-in page says so.
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // No Billing request: the shared cookie may already be a newer sign-in's.
    expect(billingCalls()).toEqual([])
    // This tab's account and sync end with the session, as at every other end.
    expect(stop).toHaveBeenCalled()
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(requests).toEqual([])
    expect(await signInAgainAndReopenNoteText()).toEqual([])
  })

  it('a refresh that finds the session ended keeps the note text only in its page when storage takes it, and gives it back at the next sign-in', async () => {
    await signInWithPendingChange()
    const editor = openEditorClosedAtSignOut()
    // The marker alone: this tab can still store its text (the end that wrote it left the stored envelope key).
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(editor.closed()).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    // The queued change and the note text, sealed with the account's key.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    expect(await getAll()).toEqual([])
    expect(billingCalls()).toEqual([])
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(requests).toEqual([])
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
  })

  it('a refresh that finds the session ended with no note text in the page keeps the queued change and names nothing', async () => {
    await signInWithPendingChange()
    expect(countNoteTextOnlyInPage()).toBe(0)
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended after a sync-server 401 kept the tab signed in keeps it signed in, with the text in its editor', async () => {
    await signInWithPendingChange()
    const editor = openEditorClosedAtSignOut()
    await anotherTabEndedTheSession()
    recordHostedSessionEnded()
    const marker = localStorage.getItem('silentsuite-hosted-auth-invalidated')
    // This tab's own save met the refused session first: storage refused its text, so it stayed.
    idbFaults.failHeldNotePuts = true
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(editor.closed()).toBe(false)

    // Then the refresh finds the session ended: the tab stays signed in until Log out, as that 401's message says.
    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(editor.closed()).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBe(marker)
    expect(billingCalls()).toEqual([])
    expect(useEtebaseStore.getState().account).not.toBeNull()
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended ends a tab whose refused session stayed only for a later sign-in of the account, once that sign-in ended too', async () => {
    await signInWithPendingChange()
    const editor = openEditorClosedAtSignOut()
    // Another tab signed in again as this account and stored its session: this tab's refused session stays, with no message.
    useEtebaseStore.setState({ account: await sessionWithToken('synthetic-refused-token') as never })
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(showErrorToast).not.toHaveBeenCalled()
    expect(useAuthStore.getState().user).toEqual(userA)
    // That sign-in's session ends later without Log out: its end clears the stored session and records it.
    await secureClear()
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(editor.closed()).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended after a sync-server 401 kept the tab signed in signs it out once a Log out in another tab ended it', async () => {
    await signInWithPendingChange()
    openEditorClosedAtSignOut()
    await anotherTabEndedTheSession()
    recordHostedSessionEnded()
    // Storage refused this tab's text, so the 401 kept it signed in.
    idbFaults.failHeldNotePuts = true
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    establishLogoutGeneration(localStorage.getItem(LOGOUT_GENERATION_KEY))
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'synthetic-logout-in-another-tab')

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The stay lasts until Log out, and that Log out ends this tab.
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended keeps the note text it read before signing out when the closed editor\'s last save outlasts the wait', async () => {
    await signInWithPendingChange()
    let endSave!: () => void
    const saveRuns = new Promise<void>((resolve) => { endSave = resolve })
    const editor = openEditorClosedAtSignOut(() => saveRuns)
    recordHostedSessionEnded()
    hooks.holdWaitMs = 200
    let closingAtKeep: boolean | null = null
    hooks.afterKeep = () => { closingAtKeep = isNoteSaveClosing('note-1') }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The closed editor's save still runs and holds nothing yet: only the text read before the
    // page signed out can be kept.
    expect(editor.closed()).toBe(true)
    expect(closingAtKeep).toBe(true)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    // The hold cannot tell what that save will leave, so the sign-in page still names the note text,
    // as at every end that meets a save still running.
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect(billingCalls()).toEqual([])
    endSave()
    expect(await signInAgainAndReopenNoteText()).toEqual([TYPED])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended ends in this tab only when a sign-in of the account in another tab removes the marker while it keeps its changes, and leaves that sign-in its queue', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // The same account signs in again in another tab, for that tab only: the marker goes, and nothing
    // stored on the device changes.
    localStorage.removeItem('silentsuite-hosted-auth-invalidated')
    openGate()

    expect(await ending).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Signed out in this tab only: the marker stays removed and the cache stays. The stored session is
    // still this tab's ended one, by its token, so it goes.
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBeNull()
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    // That sign-in's page may have opened the queue before this end held it: the record this end
    // wrote that the session ended is gone again, so that page can still queue its changes.
    await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    expect((await getAll()).map(record => record.itemUid)).toEqual(['task-2'])
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended ends in this tab only when another account signs in in another tab while it keeps its changes, and leaves this account\'s queue closed', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // Another account signs in in another tab, for that tab only: the marker goes and its page binds the cache.
    localStorage.removeItem('silentsuite-hosted-auth-invalidated')
    const other = 'another synthetic account'
    await ensureFingerprint(other, getAccountEpoch())
    openGate()

    expect(await ending).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getMeta())?.accountFingerprint).toBe(other)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    // This end leaves the record that this account's session ended as it was: the queue stays closed.
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .rejects.toThrow('The session of this account ended on this device')
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended stops clearing the device when a sign-in in another tab stores its session and removes the marker during the clear', async () => {
    await signInWithPendingChange()
    // A remembered sign-in: this tab reads and writes its session on the device.
    setSessionScope('device', userA.id)
    recordHostedSessionEnded()
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    hooks.beforeCacheClear = async () => {
      // A sign-in with "Keep me signed in" stores its session, then removes the marker, after this end's check.
      await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
      localStorage.removeItem('silentsuite-hosted-auth-invalidated')
    }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The clear had begun.
    expect(hooks.beforeCacheClear).toBeNull()
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // That sign-in's session, the cache it binds next and the marker's removal stay.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBeNull()
    // Signed out in this tab only, as after a Log out in another tab: it no longer reads that session.
    expect(getSessionScope()).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended leaves a session a sign-up in another tab stores during the clear, before it removes the marker', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    const marker = localStorage.getItem('silentsuite-hosted-auth-invalidated')
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    hooks.beforeCacheClear = async () => {
      // A sign-up stores its session at its Billing step and removes the marker only when it finishes.
      await secureSet('etebase_session', laterSaved, { persist: true, owner: 'synthetic-new-user' })
    }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The clear had begun.
    expect(hooks.beforeCacheClear).toBeNull()
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // That sign-up's session stays, and so does the marker it removes when it finishes.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBe(marker)
    // Signed out in this tab only: it no longer reads that session.
    expect(getSessionScope()).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended does not clear the device again after it stopped, when another end writes the marker later', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    hooks.beforeCacheClear = async () => {
      // A sign-in in another tab stores its session and removes the marker during the clear.
      await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
      localStorage.removeItem('silentsuite-hosted-auth-invalidated')
    }
    hooks.afterCacheClear = async () => {
      // That sign-in queues a change, then a third tab's end writes the marker again before this clear's next step.
      await queueInAnotherTab({ id: 'synthetic-later-write', type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-later', createdAt: Date.now(), retryCount: 0, status: 'pending', accountFingerprint: fingerprint })
      localStorage.setItem('silentsuite-hosted-auth-invalidated', 'synthetic later end')
    }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(hooks.afterCacheClear).toBeNull()
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // This end does not go on: that sign-in's queued change and session stay, and the later end's marker is as it wrote it.
    expect((await getAll()).map((entry) => entry.itemUid)).toContain('task-later')
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBe('synthetic later end')
    expect(getSessionScope()).toBeNull()
  })

  it('a refresh that finds the session ended deletes the kept changes its own stored session would open when that session cannot be deleted', async () => {
    const other = await keepAnotherAccountsChange()
    await signInWithPendingChange()
    const own = await sessionWithToken('synthetic-own-token')
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })
    useEtebaseStore.setState({ account: own as never, accountFingerprint: fingerprint })
    recordHostedSessionEnded()
    hooks.failSecureClear = true

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // As at the Billing answer's end: the session that stayed would open them, and the sign-in page says so.
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect((await readKeptChangesSummary(other))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
    expect(billingCalls()).toEqual([])
  })

  it('a refresh that finds the session ended says it deleted the kept changes its stored session would open, even when a sign-in in another tab removes the marker right after', async () => {
    await signInWithPendingChange()
    const own = await sessionWithToken('synthetic-own-token')
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })
    useEtebaseStore.setState({ account: own as never, accountFingerprint: fingerprint })
    recordHostedSessionEnded()
    hooks.failSecureClear = true
    hooks.afterKeptDelete = async () => { localStorage.removeItem('silentsuite-hosted-auth-invalidated') }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(hooks.afterKeptDelete).toBeNull()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a refresh that finds the session ended deletes only its own account\'s kept changes when its clear fails, though a sign-in in another tab stores its session meanwhile', async () => {
    // Kept earlier for the account a remembered sign-in in another tab stores its session for during this end.
    await putKeptEntries([{ id: 'other-1', type: 'delete', collectionType: 'tasks', itemUid: 'x', createdAt: 1, retryCount: 0, status: 'pending', accountFingerprint: fingerprint }],
      { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true })
    // This tab's account is another one.
    const mine = 'synthetic tab account'
    const own = await sessionWithToken('synthetic-own-token')
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })
    useAuthStore.setState({ user: userA, isAuthenticated: true })
    useEtebaseStore.setState({ account: own as never, accountFingerprint: mine })
    await ensureFingerprint(mine, getAccountEpoch())
    recordHostedSessionEnded()
    hooks.failSecureClear = true
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    // The sign-in stores its session right after the failed clear found this tab's own stored.
    hooks.beforeCacheClear = async () => {
      hooks.afterStoredRead = async () => { await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id }) }
    }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(hooks.afterStoredRead).toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(billingCalls()).toEqual([])
  })

  it('a refresh that finds the session ended deletes the kept changes a stored session could open when its clear fails and it cannot read that session', async () => {
    const other = await keepAnotherAccountsChange()
    await signInWithPendingChange()
    const own = await sessionWithToken('synthetic-own-token')
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })
    useEtebaseStore.setState({ account: own as never, accountFingerprint: fingerprint })
    recordHostedSessionEnded()
    hooks.beforeCacheClear = async () => { hooks.failNextStoredSessionRead = true }
    hooks.failSecureClear = true

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // Whose session stayed is not known, so the changes it may open go, as at the Billing answer's end.
    expect(hooks.failNextStoredSessionRead).toBe(false)
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect((await readKeptChangesSummary(other))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
    expect(billingCalls()).toEqual([])
  })

  it('a refresh that finds the session ended keeps its changes and stops when its clear fails while a sign-in in another tab has stored its session', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    const marker = localStorage.getItem('silentsuite-hosted-auth-invalidated')
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    hooks.beforeCacheClear = async () => {
      // A sign-in in another tab stores its session before it removes the marker.
      await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    }
    hooks.failSecureClear = true

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(hooks.beforeCacheClear).toBeNull()
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // That session is not this tab's: the changes kept for it stay, and the clear stops as when the check refuses it.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBe(marker)
    expect(getSessionScope()).toBeNull()
    expect(billingCalls()).toEqual([])
  })

  it('a refresh that finds the session ended resolves when its session end throws, as on a Billing answer', async () => {
    await signInWithPendingChange()
    useEtebaseStore.setState({ syncEngine: { stop: () => { throw new Error('synthetic stop failure') } } as never })
    recordHostedSessionEnded()

    await expect(useAuthStore.getState().refreshSession()).resolves.toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(billingCalls()).toEqual([])
  })

  it('a refresh that finds the session ended ends in this tab only when a newer session is stored on the device, as during a sign-up in another tab', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    // Another tab stored a new session and has not removed the marker yet (a sign-up stores its
    // session at its Billing step and removes the marker only when it finishes).
    const laterSaved = await (await sessionWithToken('synthetic-later-token')).save()
    await secureSet('etebase_session', laterSaved, { persist: true, owner: userA.id })
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // That session, the cache and the marker stay for the other tab.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(laterSaved)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).not.toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended ends in this tab only when the local data cache belongs to another account', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    // Another account's sign-in in another tab, for that tab only, bound the cache and has not removed the marker yet.
    const other = 'another synthetic account'
    await ensureFingerprint(other, getAccountEpoch())
    expect((await getMeta())?.accountFingerprint).toBe(other)

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // This tab's own stored session goes: only it has this tab's token.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    // That account's cache and the marker stay.
    expect((await getMeta())?.accountFingerprint).toBe(other)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).not.toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it.each([
    ['no token', async () => fixture.savedSyntheticAccount as string],
    ['an empty token', async () => (await sessionWithToken('')).save()],
  ])('a refresh that finds the session ended in a tab whose account has %s keeps its changes and clears nothing on the device', async (_form, tokenlessSession) => {
    await signInWithPendingChange()
    const core = await import('@silentsuite/core')
    const tokenlessSaved = await tokenlessSession()
    // Account.restore leaves the token as saved: this tab's account and the stored session alike.
    const tokenless = await core.restoreSession('', tokenlessSaved)
    expect(typeof tokenless.authToken === 'string' && tokenless.authToken !== '').toBe(false)
    await secureSet('etebase_session', tokenlessSaved, { persist: true, owner: userA.id })
    useEtebaseStore.setState({ account: tokenless as never, accountFingerprint: fingerprint })
    recordHostedSessionEnded()
    const marker = localStorage.getItem('silentsuite-hosted-auth-invalidated')

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // No token proves the stored session is this tab's: this tab signs out in this tab only.
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(tokenlessSaved)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(localStorage.getItem('silentsuite-hosted-auth-invalidated')).toBe(marker)
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended after a Log out in another tab keeps nothing and clears nothing: that Log out ends this tab', async () => {
    await signInWithPendingChange()
    establishLogoutGeneration(localStorage.getItem(LOGOUT_GENERATION_KEY))
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'synthetic-logout-in-another-tab')
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect(await getAll()).toHaveLength(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('clearing all site data signs the tab out where someone logged out before, and nothing of the account is stored again', async () => {
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'synthetic-earlier-logout')
    establishLogoutGeneration('synthetic-earlier-logout')
    await signInWithPendingChange()
    const stopWatching = watchSignedOutElsewhere()
    try {
      localStorage.clear()
      sessionStorage.clear()
      await browserCloses(DATABASES, { emptied: true })
      const core = await import('@silentsuite/core')

      const outcome = await useEtebaseStore.getState().updateItem('notes', 'note-1', TYPED, {
        meta: core.noteToItemMeta({ title: 'Synthetic', updated_at: new Date() }),
        sealIntent: 'note',
        base: { title: 'Synthetic', content: 'saved text', revision: 'rev-1' },
        collectionUid: 'notebook-1',
        persistEncryptedOfflineContent: true,
      }).catch((err: unknown) => err)

      expect(outcome).not.toBe('queued')
      await vi.waitFor(() => expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false }))
      await vi.waitFor(() => expect(useEtebaseStore.getState().account === null).toBe(true))
      expect(Object.entries(await storedKeys()).filter(([, keys]) => keys.length > 0)).toEqual([])
      expect(requests).toEqual([])
    } finally {
      stopWatching()
    }
  })

  it('a refresh in a tab already signed out that finds the session ended keeps nothing and clears nothing', async () => {
    await signInWithPendingChange()
    useAuthStore.setState({ user: null, isAuthenticated: false })
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect(await getAll()).toHaveLength(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh in a tab with no account open that finds the session ended keeps nothing and clears nothing', async () => {
    await signInWithPendingChange()
    // Signed in here, but no account is open in this tab, so no note text is in its page.
    useEtebaseStore.setState({ account: null, accountFingerprint: null })
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    // Nothing is sealed with a session stored on the device, which may be another sign-in's.
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    expect(await getAll()).toHaveLength(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    // Nothing recorded that this account's session ended: its changes can still be queued.
    await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    expect(await getAll()).toHaveLength(2)
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended removes this tab\'s session copy and names before it keeps its changes', async () => {
    await signInWithPendingChange()
    sessionStorage.setItem('silentsuite-tab-etebase-session', JSON.stringify({ generation: null, owner: userA.id, session: saved }))
    sessionStorage.setItem('silentsuite-notebooks', JSON.stringify({ synthetic: 'decrypted name' }))
    recordHostedSessionEnded()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // Gone while the keep still runs, as at a refresh that ends this tab only.
    expect(sessionStorage.getItem('silentsuite-tab-etebase-session')).toBeNull()
    expect(sessionStorage.getItem('silentsuite-notebooks')).toBeNull()
    openGate()

    expect(await ending).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
  })

  it('a refresh that finds the session ended, after that end removed the stored session, keeps the changes and clears the device', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    // The end in another tab removed the stored session, as every end without Log out does.
    await secureClear()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    // Nothing stored is another sign-in's: the cache goes too.
    expect(await getMeta()).toBeNull()
    expect(useEtebaseStore.getState().account).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended clears the device when the stored session is this tab\'s own, token and all', async () => {
    await signInWithPendingChange()
    // This tab's session as a sign-in makes it, with a token, stored and open here.
    const own = await sessionWithToken('synthetic-own-token')
    await secureSet('etebase_session', await own.save(), { persist: true, owner: userA.id })
    useEtebaseStore.setState({ account: own as never, accountFingerprint: fingerprint })
    recordHostedSessionEnded()

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(await getMeta()).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended ends in this tab only when its check cannot read whose the local data cache is, removing only its own stored session', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    // The keep's own reads succeed; the check after it cannot read the cache's owner.
    hooks.afterKeep = () => { hooks.failNextMetaRead = true }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(hooks.failNextMetaRead).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Nothing on the device is cleared for an owner it cannot tell, but this tab's own stored session, by its token.
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended ends in this tab only when its check cannot read the stored session, removing it once it reads as its own', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    // The keep's own reads succeed; the check after it reads no copy, though one is stored.
    hooks.afterKeep = () => { hooks.failNextStoredSessionRead = true }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(hooks.failNextStoredSessionRead).toBe(false)
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    // Read again with this tab's token, it is this tab's own: it goes.
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a refresh that finds the session ended leaves a stored session it can never read in place, with the changes it kept', async () => {
    await signInWithPendingChange()
    recordHostedSessionEnded()
    // The keep's own reads succeed; from the check after it on, no copy is read, though one is stored.
    hooks.afterKeep = () => { hooks.failStoredSessionRead = true }

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    hooks.failStoredSessionRead = false
    expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
    expect(useEtebaseStore.getState().account).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
    expect(billingCalls()).toEqual([])
    expect(requests).toEqual([])
  })

  it('a sync-server 401 in a second tab, after another tab of the account ended its session, stays signed in and says so when storage refuses the note text only in its page', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    await anotherTabEndedTheSession()
    idbFaults.failHeldNotePuts = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(useEtebaseStore.getState().account).not.toBeNull()
    expect(getHeldNoteDraft('note-1')?.draft.content).toBe(TYPED)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect((await getAll()).filter(record => record.collectionType === 'notes')).toEqual([])
    // A later refusal in this tab does not end the session again.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(requests).toEqual([])
  })

  it('a sync-server 401 keeps the session and its note text when storage refuses that text, and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    idbFaults.failHeldNotePuts = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    // The write was refused, and the page did not sign out: the text stays reachable in it.
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect(getHeldNoteDraft('note-1')?.draft.content).toBe(TYPED)
    expect(await readKeptChangesSummary()).toBeNull()
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    // Later refusals leave the session too, as before, so their callers show their usual errors.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(showErrorToast).toHaveBeenCalledTimes(1)
  })

  it('a sync-server 401 saves typing on a note with a queued edit into that edit, then keeps it', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    // An offline edit of note-1 is queued; its open editor holds newer typing on that edit's text.
    const QUEUED = 'queued offline'
    const binding = `${fingerprint}|notes|note-1`
    const queuedEdit = {
      v: 2,
      kind: 'note',
      body: { content: QUEUED, meta: { name: 'Synthetic', mtime: 1 } },
      base: { revision: 'rev-1', digest: await sealedPayloadDigest(['note', 'Synthetic', 'saved text']) },
      prior: [],
    }
    const sealed = await sealQueuePayload(JSON.stringify(queuedEdit), binding, getAccountEpoch())
    await enqueue({ type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1', sealed: sealed!, rev: 1 },
      { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: QUEUED, created_at: new Date(0), updated_at: new Date(0), revision: null } as never] })
    const base = { title: 'Synthetic', content: QUEUED, revision: null }
    let clean = false
    registerNoteEditor('note-1', {
      periodGen: () => 0,
      isClean: () => clean,
      chainIdle: () => true,
      base: () => base,
      // The editor's own save: on a note with queued work, it replaces that work on this device.
      flushAndWait: async () => {
        const core = await import('@silentsuite/core')
        const outcome = await useEtebaseStore.getState().updateItem('notes', 'note-1', TYPED, {
          meta: core.noteToItemMeta({ title: 'Synthetic', updated_at: new Date() }),
          sealIntent: 'note',
          base,
          collectionUid: 'notebook-1',
          persistEncryptedOfflineContent: true,
        })
        clean = outcome === 'queued'
      },
      draft: () => ({ title: 'Synthetic', content: TYPED }),
    })
    expect((await getAll()).filter(record => record.collectionType === 'notes')).toHaveLength(1)

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(useEtebaseStore.getState().account).toBeNull())
    expect(useAuthStore.getState().user).toBeNull()
    expect(clean).toBe(true)
    expect(idbFaults.heldNotePuts).toBe(0)
    expect(showErrorToast).not.toHaveBeenCalled()
    // The task change and the note's queued edit, which now holds the typing.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(2)
    useEtebaseStore.setState({ account: account as never, accountFingerprint: fingerprint })
    await ensureFingerprint(fingerprint, getAccountEpoch())
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    await restoreKeptChanges({ account, accountFingerprint: fingerprint, accountEpoch: getAccountEpoch() })
    const notes = (await getAll()).filter(record => record.collectionType === 'notes')
    expect(notes).toHaveLength(1)
    const opened = await openQueuePayload(notes[0]!.sealed!, binding)
    expect(opened.kind === 'opened' ? JSON.parse(opened.plaintext).body.content : opened.kind).toBe(TYPED)
    expect(requests).toEqual([])
  })

  it('a sync-server 401 keeps the session when storing its note text fails in any other way, and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    useNoteStore.setState({ notes: [{ id: 'note-1', notebookId: 'notebook-1', title: 'Synthetic', content: 'saved text', created_at: new Date(0), updated_at: new Date(0), revision: 'rev-1' } as never] })
    // The page text read at the start works; the store step then throws.
    let reads = 0
    registerNoteEditor('note-1', {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => ({ title: 'Synthetic', content: 'saved text', revision: 'rev-1' }),
      flushAndWait: async () => {},
      draft: () => {
        reads += 1
        if (reads > 2) throw new Error('synthetic: editor unavailable')
        return { title: 'Synthetic', content: TYPED }
      },
    })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(NOTE_TEXT_NOT_STORED_MESSAGE))
    expect(reads).toBeGreaterThan(2)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(false)
  })

  it('counts a closing save still running at the deadline as note text not stored', async () => {
    await signInWithPendingChange()
    beginClosingNoteSave('note-1')
    try {
      expect(await holdNoteTextOnlyInPage([], 50)).toBe(false)
    } finally {
      endClosingNoteSave('note-1')
    }
    expect(await holdNoteTextOnlyInPage([], 50)).toBe(true)
  })

  it('a sync-server 401 on the hosted server also ends the Billing session', async () => {
    await signInWithPendingChange()

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(fetchMock.mock.calls.map(([input, init]) => `${init?.method} ${String(input)}`)).toEqual([expect.stringMatching(/^DELETE .*\/auth\/session$/)])
  })

  it('a sync-server 401 whose changes cannot be kept leaves the session signed in, with each change and its key, and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    const sealed = await sealQueuePayload('synthetic payload', 'synthetic binding', getAccountEpoch())
    expect(sealed).not.toBeNull()
    hooks.failKeep = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    // As before #1267, nothing is cleared, and Log out still counts and deletes them. No queue is
    // left behind a signed-out page, where a failed sign-in would delete it.
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect(useEtebaseStore.getState().account).not.toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBeNull()
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect((await openQueuePayload(sealed!, 'synthetic binding')).kind).toBe('opened')
    expect(await readKeptChangesSummary()).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
    // Each later refusal shows its own write's error, as before.
    expect(endSessionAfterSyncRefusal()).toBe(false)
    // The session stays, so its saves queue again.
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .resolves.toEqual(expect.any(String))
    expect(requests).toEqual([])
  })

  it('a sync-server 401 keeps the changes before it signs out, with notes read-only and saves refused meanwhile', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(true))
    // Still signed in while it keeps: nothing has closed yet.
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    // The queue refuses saves only once the end has recorded that the session ended, which it does
    // after it holds the queue; a save that takes the queue before the hold is queued and kept with the rest.
    await vi.waitFor(async () => expect(await hasSessionEnded(fingerprint)).toBe(true))
    const save = enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
      .then(() => 'queued', (err: Error) => err.name)

    openGate()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    // A save made while it kept is not deleted with the queue: it was not queued, and its page says so.
    expect(['OfflineQueueRefusedError', 'AccountBoundaryChangedError']).toContain(await save)
    expect(await getAll()).toEqual([])
  })

  it('a Billing rejection after a sync-server 401 that stayed compares with what the device holds then, and clears as usual', async () => {
    await signInWithPendingChange()
    hooks.failKeep = true
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    hooks.failKeep = false
    // This tab saves its own session again (as an email change does): no other sign-in.
    const resaved = await sessionWithToken((useEtebaseStore.getState().account as { authToken: string }).authToken)
    const before = await secureGet('etebase_session', { storedOnly: true })
    await secureSet('etebase_session', await resaved.save(), { persist: true, owner: userA.id })
    expect(await secureGet('etebase_session', { storedOnly: true })).not.toBe(before)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual(['POST /auth/refresh', 'DELETE /auth/session'])
  })

  it('a Billing rejection that keeps while a sync-server 401 of the session turns out not to end compares with what the device held as the 401 began, and clears as usual', async () => {
    await signInWithPendingChange()
    let openHold!: () => void
    hooks.holdGate = new Promise<void>((resolve) => { openHold = resolve })
    let openKeep!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openKeep = resolve })

    // The 401 reads the device, then holds the page's note text.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(hooks.holdWaiting).toBe(true))
    // Meanwhile Billing refuses the session too: that end signs out and keeps, with the 401's reading.
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(queueWaits).toHaveLength(1))
    // The 401 goes on, finds the session already signed out, and leaves the end to Billing.
    openHold()
    await vi.waitFor(() => expect(hooks.holdReturned).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    openKeep()

    expect(await ending).toBe(false)
    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await getAll()).toEqual([])
    expect(await getMeta()).toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    expect(billingCalls()).toEqual(['POST /auth/refresh', 'DELETE /auth/session'])
  })

  it('a Billing rejection while the page has no account open yet (a restore) still deletes its own stored session when the cache cannot be read', async () => {
    await signInWithPendingChange()
    // As on a restore: the session is stored, and no account is open in this page yet.
    useEtebaseStore.setState({ account: null, accountFingerprint: null } as never)
    hooks.failMetaRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    hooks.failMetaRead = false

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    // Ended in this tab only: the cache stays, and the stored session, the account ending, goes.
    expect((await getMeta())?.accountFingerprint).toBe(fingerprint)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
  })

  it('an end that cannot read the cache leaves a stored session that opens as another account than the one ending', async () => {
    await signInWithPendingChange()
    // The page's account is another one than the stored session's: that session is not this end's.
    useEtebaseStore.setState({ accountFingerprint: 'another synthetic account' } as never)
    hooks.failMetaRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)
    hooks.failMetaRead = false

    expect(useAuthStore.getState().user).toBeNull()
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe(saved)
  })

  it('a sync-server 401 whose changes cannot be kept never signs out, so nothing closes and notes become editable again', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    hooks.failKeep = true
    const users: unknown[] = []
    const stop = useAuthStore.subscribe((state) => { users.push(state.user) })
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
      await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    } finally {
      stop()
    }
    // A running import, an open dialog or an editor would have closed with a sign-out.
    expect(users).not.toContain(null)
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
  })

  it('a sync-server 401 whose account boundary moves while it keeps stops there and lets go of the queue', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(true))
    // A sign-in lands meanwhile.
    bumpAccountEpoch()
    openGate()

    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    expect(useAuthStore.getState().user).toEqual(userA)
    // The queue is free again (checked after each test as well).
    const lock = await holdReplayLock('exclusive', 3000)
    lock?.()
    expect(lock).not.toBeNull()
  })

  it('a sync-server 401 whose account boundary moves just as its keep ends stops there, signed in', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    let keepEnded = false
    hooks.afterKeep = () => {
      bumpAccountEpoch()
      keepEnded = true
    }
    const users: unknown[] = []
    const stop = useAuthStore.subscribe((state) => { users.push(state.user) })
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
      await vi.waitFor(() => expect(keepEnded).toBe(true))
      await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    } finally {
      stop()
    }
    // Kept, but another account boundary began: that one decides who is signed in, not this end.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(users).not.toContain(null)
    expect(showErrorToast).not.toHaveBeenCalled()
  })

  it('a Billing rejection during a sync-server 401 keep joins it, and the queue stays held until the Billing end clears it', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(true))
    // Billing refuses the refresh meanwhile and ends the session too; its server-session delete waits.
    let finishDelete!: () => void
    const deleting = new Promise<void>((resolve) => { finishDelete = resolve })
    fetchMock.mockImplementation(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        await deleting
        return new Response(null, { status: 204 })
      }
      return new Response(null, { status: 401 })
    })
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())

    openGate()
    await vi.waitFor(() => expect(billingCalls()).toContain('DELETE /auth/session'))
    await vi.waitFor(() => expect(useNoteStore.getState().editingPaused).toBe(false))
    // The 401's end is done; the Billing end has not cleared the queue yet, so it still holds it.
    expect(await holdReplayLock('exclusive', 50)).toBeNull()

    finishDelete()
    expect(await ending).toBe(false)
    await vi.waitFor(async () => expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull())
    // One end of the session, so one delete of its server session.
    expect(billingCalls().filter((call) => call === 'DELETE /auth/session')).toHaveLength(1)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('a Billing rejection lets go of the queue when the server takes its session delete and never answers', async () => {
    await signInWithPendingChange()
    let deleteSignal: AbortSignal | undefined
    fetchMock.mockImplementation(async (_input: unknown, init?: RequestInit) => {
      if (init?.method !== 'DELETE') return new Response(null, { status: 401 })
      deleteSignal = init.signal ?? undefined
      // Only an abort ends this request.
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('The request was aborted', 'AbortError')))
      })
    })

    const ended = await Promise.race([
      useAuthStore.getState().refreshSession().then(() => 'ended'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), SERVER_SESSION_DELETE_WAIT_MS + 3_000)),
    ])
    expect(ended).toBe('ended')
    expect(deleteSignal?.aborted).toBe(true)
    // Kept and cleared, and the queue is free for every tab again.
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
    const lock = await holdReplayLock('exclusive', 1000)
    lock?.()
    expect(lock).not.toBeNull()
  }, 20_000)

  it('deletes kept changes and the record that the session ended 30 days on, at the next start', async () => {
    const longAgo = Date.now() - 30 * 24 * 60 * 60 * 1000 - 1_000
    const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    const task = (itemUid: string) => ({ type: 'delete' as const, collectionType: 'tasks' as const, collectionUid: 'list-1', itemUid })
    const storedKept = async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('silentsuite-kept-changes', 1)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        return await new Promise<number>((resolve, reject) => {
          const request = db.transaction('changes', 'readonly').objectStore('changes').count()
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      } finally {
        db.close()
      }
    }
    await enqueue(task('task-1'), guard())
    await keepChanges({ account, accountFingerprint: fingerprint, current: () => true, now: longAgo })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(longAgo)
    try {
      const ended = await holdQueueForSessionEnd(fingerprint, 1000)
      ended!.release()
    } finally {
      clock.mockRestore()
    }
    expect(await storedKept()).toBe(1)
    await expect(enqueue(task('task-2'), guard())).rejects.toThrow()
    buildMode.selfHosted = true

    await useAuthStore.getState().restoreSession()

    await vi.waitFor(async () => {
      expect(await storedKept()).toBe(0)
      await enqueue(task('task-2'), guard())
    })
    expect((await getAll()).map((queued) => queued.itemUid)).toEqual(['task-2'])
  })

  it('a Billing rejection whose account boundary moves while it keeps stops there and lets go of the queue', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())
    bumpAccountEpoch()
    openGate()

    expect(await ending).toBe(false)
    expect(billingCalls()).not.toContain('DELETE /auth/session')
    const lock = await holdReplayLock('exclusive', 3000)
    lock?.()
    expect(lock).not.toBeNull()
  })

  it('a sync-server 401 whose keep waits on storage that does not answer leaves the session signed in and says so', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    hooks.storageStepMs = 50
    const release = await holdKeptChangesStore()
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

      await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE), { timeout: 3000 })
      expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    } finally {
      // Once storage answers, the keep stops there: the change stays queued and nothing is kept.
      await release()
    }
    await vi.waitFor(async () => {
      const lock = await holdReplayLock('exclusive', 10)
      lock?.()
      expect(lock).not.toBeNull()
    })
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a sync-server 401 whose kept write throws, which aborts it like an account change, still leaves the session signed in', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    idbFaults.failKeptPuts = true

    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a Billing rejection stops this page\'s sync before it waits to keep the changes', async () => {
    await signInWithPendingChange()
    const stop = vi.fn()
    useEtebaseStore.setState({ syncEngine: { stop } as never })
    // A replay in another tab holds the queue, so the keep waits.
    const release = await holdReplayLock('shared')
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ended = useAuthStore.getState().refreshSession()

    await vi.waitFor(() => expect(stop).toHaveBeenCalled())
    expect(useAuthStore.getState().user).toBeNull()
    expect(await readKeptChangesSummary(fingerprint)).toBeNull()
    release?.()

    expect(await ended).toBe(false)
    await vi.waitFor(async () => expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1))
    expect(requests).toEqual([])
  })

  it('a Billing rejection whose kept write throws says on the sign-in page that changes were deleted', async () => {
    await signInWithPendingChange()
    idbFaults.failKeptPuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('in the Android app bundle, a keep that fails says on the sign-in page that changes were deleted, as the key and copies they need go', async () => {
    buildMode.android = true
    await signInWithPendingChange()
    idbFaults.failKeptPuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await getAll()).filter(record => record.accountFingerprint === fingerprint)).toHaveLength(1)
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a sync-server 401 whose keep fails part way leaves the session signed in, with Log out counting the kept and the queued', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    // A sealed note edit whose queue key cannot be read: it stays queued, while the delete, which
    // needs no key, is kept before the keep fails.
    const sealed = await sealQueuePayload('synthetic payload', `${fingerprint}|notes|note-1`, getAccountEpoch())
    await putKeptEntries([{
      id: 'record-note-1', type: 'sealed-update', collectionType: 'notes', collectionUid: 'notebook-1', itemUid: 'note-1',
      sealed: sealed!, rev: 1, held: 'retry-exhausted', createdAt: 100, retryCount: 0, status: 'pending', accountFingerprint: fingerprint,
    }], { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint })
    const get = IDBObjectStore.prototype.get
    const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['get']>) {
      if (this.transaction.db.name === 'silentsuite-data-cache' && this.name === 'crypto') throw new DOMException('synthetic failure', 'UnknownError')
      return get.apply(this, args)
    })
    try {
      expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
      await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    } finally {
      spy.mockRestore()
    }

    expect(useAuthStore.getState()).toMatchObject({ user: userA, isAuthenticated: true })
    // Nothing is deleted: one change is kept, returned at the next start, and one stays queued.
    expect((await getAll()).map(record => record.id)).toEqual(['record-note-1'])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(await countLocalOnlyChanges(captureSignOutAccount())).toBe(2)
  })

  it('a later session end tries again to keep what a refused session could not', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()
    hooks.failKeep = true
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)
    await vi.waitFor(() => expect(showErrorToast).toHaveBeenCalledWith(CHANGES_NOT_KEPT_MESSAGE))
    expect(useAuthStore.getState().user).toEqual(userA)

    // Storage takes them now; the session ends another way.
    hooks.failKeep = false
    buildMode.selfHosted = false
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('a Billing rejection tells the sign-in page that note text storage refused was not kept, and counts only what was', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    idbFaults.failHeldNotePuts = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toBeNull()
    // Said on the sign-in page, which counts the queued change only.
    expect(useKeptChangesStore.getState().notKept).toBe('note-text')
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('the sign-in page no longer says what was not kept once someone signs in', async () => {
    buildMode.selfHosted = true
    reportNotKept('changes')
    etebaseLogIn.mockResolvedValue({ savedSession: saved, accountFingerprint: fingerprint })

    await useAuthStore.getState().login(userA.email, 'synthetic password', undefined, false)

    expect(useAuthStore.getState().isAuthenticated).toBe(true)
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('a Billing rejection whose changes cannot be kept still deletes them', async () => {
    await signInWithPendingChange()
    hooks.failKeep = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('a Billing rejection whose keep fails after the note text was stored tells the sign-in page that changes were deleted', async () => {
    await signInWithPendingChange()
    await openEditorWithPageOnlyText()
    hooks.failKeep = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    // The text went to its held record, and the failed keep deleted that record with the rest.
    expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
    expect(useAuthStore.getState().user).toBeNull()
    expect(await getAll()).toEqual([])
    expect(await readKeptChangesSummary()).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it.each([
    ['could not keep tells the other tabs of this browser to read their held note text again', true, 1],
    ['kept tells them nothing', false, 0],
  ])('a Billing rejection whose changes it %s', async (_name, failKeep, told) => {
    const removed = vi.spyOn(otherTabs, 'postHeldRecordsRemoved')
    try {
      await signInWithPendingChange()
      await openEditorWithPageOnlyText()
      hooks.failKeep = failKeep
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

      expect(await useAuthStore.getState().refreshSession()).toBe(false)

      // The text went to its held record, which the clear then removed with the rest of the queue.
      expect(idbFaults.heldNotePuts).toBeGreaterThan(0)
      expect(await getAll()).toEqual([])
      expect((await readKeptChangesSummary())?.count ?? 0).toBe(failKeep ? 0 : 2)
      expect(removed).toHaveBeenCalledTimes(told)
    } finally {
      removed.mockRestore()
    }
  })

  it('a Billing rejection with changes queued and no key to seal them says they were deleted', async () => {
    await signInWithPendingChange()
    // No open account and no stored session: nothing can seal them.
    useEtebaseStore.setState({ account: null, accountFingerprint: null })
    hooks.failSecureRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(await getAll()).toEqual([])
    expect(useKeptChangesStore.getState().notKept).toBe('changes')
  })

  it('a session end with nothing queued and no key says nothing was lost', async () => {
    useAuthStore.setState({ user: userA, isAuthenticated: true })
    hooks.failSecureRead = true
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))

    expect(await useAuthStore.getState().refreshSession()).toBe(false)

    expect(useAuthStore.getState().user).toBeNull()
    expect(useKeptChangesStore.getState().notKept).toBeNull()
  })

  it('a 401 on a save made while a session end keeps the changes is part of that end, not an error', async () => {
    await signInWithPendingChange()
    let openGate!: () => void
    hooks.keepGate = new Promise<void>((resolve) => { openGate = resolve })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(useAuthStore.getState().user).toBeNull())

    // The closing save of an editor the sign-out closed is refused; the keep has not finished.
    expect(await endSessionOnSyncRefusal(unauthorized())).toBe(true)

    openGate()
    expect(await ending).toBe(false)
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)
  })

  it('an edit another tab queues between the keep and the clear is refused, never deleted with the queue', async () => {
    await signInWithPendingChange()
    let endServerSession!: () => void
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      // Billing's session delete comes after the keep and before the queue is cleared: it waits.
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        endServerSession = () => resolve(new Response(null, { status: 204 }))
      }))
    const ending = useAuthStore.getState().refreshSession()
    await vi.waitFor(() => expect(billingCalls()).toContain('DELETE /auth/session'))
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    // Another tab of this account, still signed in there, queues an edit now. Its account boundary
    // is its own, so it goes as far as it can before this tab's session end moves on.
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }
    const edit = enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-2' }, guard)
      .then(() => 'queued', (err: Error) => err.name)
    await Promise.race([edit, new Promise((resolve) => setTimeout(resolve, 100))])
    endServerSession()
    expect(await ending).toBe(false)

    // Its save failed, and says so, rather than landing in a queue about to be cleared.
    expect(await edit).toBe('OfflineQueueRefusedError')
    expect(await getAll()).toEqual([])
    expect((await readKeptChangesSummary(fingerprint))?.count).toBe(1)

    // Once a session of the account starts again here, its edits queue again.
    await reopenAfterSessionEnd(fingerprint)
    await expect(enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list-1', itemUid: 'task-3' }, { accountEpoch: getAccountEpoch(), accountFingerprint: fingerprint }))
      .resolves.toEqual(expect.any(String))
  })

  it('a 401 for a request made before a newer sign-in leaves that session alone', async () => {
    buildMode.selfHosted = true
    await signInWithPendingChange()

    const refusal = endSessionOnSyncRefusal(unauthorized())
    // A sign-in lands while the refusal is on its way to the auth store.
    bumpAccountEpoch()

    expect(await refusal).toBe(false)
    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await getAll()).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })

  it('any other sync failure leaves the session alone', async () => {
    await signInWithPendingChange()

    expect(await endSessionOnSyncRefusal(new TypeError('Failed to fetch'))).toBe(false)

    expect(useAuthStore.getState().user).toEqual(userA)
    expect(await getAll()).toHaveLength(1)
    expect(await readKeptChangesSummary()).toBeNull()
  })
})

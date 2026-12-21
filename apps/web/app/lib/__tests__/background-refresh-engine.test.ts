import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'

/**
 * Android Background refresh, B9 through the real `SyncEngine` and the real offline-copy chain
 * (`OfflineResume`): concurrent collection reads answer in a scripted order, and a terminal
 * failure must stop every later copy write at once, not after its siblings settle. The local auth
 * restore is real too. Only the transport (a fake SDK account), the copy's disk format and the
 * admission are stand-ins.
 */
const io = vi.hoisted(() => ({
  responses: new Map<string, { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  written: [] as string[],
  failWrite: undefined as unknown,
  calendars: ['home'],
  // The server's calendars when they differ from the copy's (a membership change before the poll).
  server: undefined as string[] | undefined,
  lists: ['list'],
  // B4: every SDK call that is not a read lands here (and throws).
  writes: [] as string[],
}))
function deferred(key: string) {
  let resolve!: (v: unknown) => void, reject!: (e: unknown) => void
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => {})
  io.responses.set(key, { promise, resolve, reject })
}

vi.mock('@/app/lib/android-bundle', async (original) => ({ ...await original<object>(), isAndroidBundle: true }))
vi.mock('../offline-resume', async (original) => {
  const real = await original<typeof import('../offline-resume')>()
  // The real chain over a stand-in admission; the copy's disk format is mocked below.
  const access = { profile: 'p', generation: 'synthetic-generation', current: () => true }
  return { ...real, resumeOfflineCopy: async () => new real.OfflineResume({} as never, access as never) }
})
vi.mock('../offline-copy', async (original) => ({
  ...await original<object>(),
  readOfflineSnapshot: async (_access: unknown, _account: unknown, domain: string) => ({
    revision: 'rev-0', snapshot: { syncedAt: 1, collections: (domain === 'etebase.vevent' ? io.calendars : io.lists)
      .map(uid => ({ collection: collection(uid), items: [], cursor: 'cursor' })) },
  }),
  prepareOfflineSnapshot: (_access: unknown, _account: unknown, domain: string, batch: { pages: { collection: { uid: string } }[] }) =>
    async () => {
      if (io.failWrite) throw io.failWrite
      // One entry per write: the stand-in disk records which listings each write committed together.
      io.written.push(batch.pages.map(p => domain + ':' + p.collection.uid).join('+'))
      return 'rev-' + io.written.length
    },
}))
vi.mock('@silentsuite/core', async (original) => {
  const core = await original<Record<string, unknown>>()
  // Every read waits for the response the test releases, so the order is the test's.
  // A transport that fails on any write: only the reads below exist; anything else asked of the
  // account or its managers is recorded and throws (B4).
  const reads = <T extends object>(name: string, allowed: T) => new Proxy(allowed, {
    get(target, key) {
      if (key in target || typeof key === 'symbol' || key === 'then') return (target as Record<string | symbol, unknown>)[key]
      return () => { io.writes.push(name + '.' + key); throw new Error('write attempted: ' + name + '.' + key) }
    },
  })
  const account = reads('account', {
    getCollectionManager: () => reads('collections', {
      fetch: (uid: string) => io.responses.get('fetch:' + uid)!.promise,
      getItemManager: (c: { uid: string }) => reads('items', { list: () => io.responses.get('list:' + c.uid)!.promise }),
    }),
  })
  const listCollections = async () => new Map([['etebase.vevent', (io.server ?? io.calendars).map(uid => ({ uid, accessLevel: 1 }))], ['etebase.vtodo', io.lists.map(uid => ({ uid, accessLevel: 1 }))]])
  return { ...core, restoreSession: async () => account, getAccountFingerprint: () => 'synthetic account', setCollectionKeyPinStore: () => {}, listCollections }
})

import { OFFLINE_GENERATION } from '../offline-generation'
import { createRefreshRun } from '../background-refresh'
import { runBackgroundRefresh, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'

function collection(uid: string) {
  return { uid, accessLevel: 1, stoken: 's-' + uid, isDeleted: false, getMeta: () => ({}) }
}

async function start(types: ('calendar' | 'tasks')[] = ['calendar', 'tasks']) {
  const run = createRefreshRun(types)
  const done = runBackgroundRefresh({
    session: 'synthetic session', offlineBinding: 'binding', types, maxPages: 5,
    // As the document passes it: a recorded failure ends the run (page.tsx).
    host: run.host, active: () => !run.halted(), committed: run.committed,
  }).then(started => { if (started) run.finish(started); return started })
  return { run, done }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

beforeEach(() => {
  io.responses.clear()
  io.written.length = 0
  io.failWrite = undefined
  io.calendars = ['home']
  io.server = undefined
  io.lists = ['list']
  io.writes.length = 0
  useEtebaseStore.setState({ account: null, accountFingerprint: null })
  // The real local auth restore, from a current remembered-device marker.
  useAuthStore.setState({ user: null, isAuthenticated: false })
  localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: 'synthetic-owner', validatedAt: Date.now(), rememberDevice: true }))
  localStorage.setItem(OFFLINE_GENERATION, 'synthetic-generation')
  for (const uid of ['home', 'work', 'list']) { deferred('fetch:' + uid); deferred('list:' + uid) }
})

it.each([
  ['session_expired', Object.assign(new Error('refused'), { name: 'UnauthorizedError' })],
  ['key_pin', Object.assign(new Error('pin'), { name: 'CollectionKeyPinError' })],
])('a %s on the first read stops a slower sibling that succeeds afterwards from writing', async (code, error) => {
  const { run, done } = await start()
  await settle()
  io.responses.get('fetch:home')!.reject(error)
  await settle()
  await vi.waitFor(() => expect(run.halted()).toBe(true), { timeout: 2000 })
  io.responses.get('fetch:list')!.resolve(collection('list'))
  io.responses.get('list:list')!.resolve({ data: [], stoken: 'next', done: true })
  await done
  expect(io.written).toEqual([])
  expect(run.result()).toMatchObject({ code, types: { calendar: { state: 'failed' }, tasks: { state: 'skipped' } } })
  expect(run.remindersReplaceable('tasks', 'install:1')).toBe(false)
})

it('a full disk on the copy chain records storage_full and the other type writes nothing after it', async () => {
  const { run, done } = await start()
  await settle()
  io.failWrite = Object.assign(new Error('full'), { name: 'QuotaExceededError' })
  io.responses.get('fetch:home')!.resolve(collection('home'))
  io.responses.get('list:home')!.resolve({ data: [], stoken: 'next', done: true })
  await settle()
  await vi.waitFor(() => expect(run.halted()).toBe(true), { timeout: 2000 })
  io.failWrite = undefined
  io.responses.get('fetch:list')!.resolve(collection('list'))
  io.responses.get('list:list')!.resolve({ data: [], stoken: 'next', done: true })
  await done
  expect(io.written).toEqual([])
  expect(run.result().code).toBe('storage_full')
})

it('with no failure both listings commit, in either order', async () => {
  const { run, done } = await start()
  await settle()
  io.responses.get('fetch:list')!.resolve(collection('list'))
  io.responses.get('list:list')!.resolve({ data: [], stoken: 'next', done: true })
  await settle()
  io.responses.get('fetch:home')!.resolve(collection('home'))
  io.responses.get('list:home')!.resolve({ data: [], stoken: 'next', done: true })
  await done
  expect(io.written.sort()).toEqual(['etebase.vevent:home', 'etebase.vtodo:list'])
  expect(run.result().code).toBe('ok')
})

const notFound = () => Object.assign(new Error('gone'), { name: 'NotFoundError' })
const list = (uid: string) => {
  io.responses.get('fetch:' + uid)!.resolve(collection(uid))
  io.responses.get('list:' + uid)!.resolve({ data: [], stoken: 'next', done: true })
}

it.each([
  ['the listed sibling first', ['home', 'work']],
  ['the missing sibling first', ['work', 'home']],
])('a calendar whose sibling returns 404 writes nothing for the type, with %s', async (_order, order) => {
  io.calendars = ['home', 'work']
  const { run, done } = await start()
  await settle()
  for (const uid of order) {
    if (uid === 'work') io.responses.get('fetch:work')!.reject(notFound())
    else list(uid)
    await settle()
  }
  list('list')
  await done
  // Only the other type reached the disk; the calendar copy is unchanged.
  expect(io.written).toEqual(['etebase.vtodo:list'])
  expect(run.result()).toMatchObject({ code: 'membership_changed', types: { calendar: { state: 'membership_changed' }, tasks: { state: 'ok' } } })
  expect(run.remindersReplaceable('calendar', 'install:1')).toBe(false)
})

it('records lost membership during item listing without committing the completed sibling', async () => {
  io.calendars = ['home', 'work']
  const { run, done } = await start(['calendar'])
  list('home')
  await settle()
  io.responses.get('fetch:work')!.resolve(collection('work'))
  io.responses.get('list:work')!.reject(Object.assign(new Error('Not found'), { name: 'NotFoundError' }))
  await done
  expect(io.written).toEqual([])
  expect(run.result()).toMatchObject({ code: 'membership_changed', types: { calendar: { state: 'membership_changed' } } })
})

it('a type with two collections commits both listings in one write once both listed', async () => {
  io.calendars = ['home', 'work']
  const { run, done } = await start()
  await settle()
  list('work')
  await settle()
  expect(io.written).toEqual([])
  list('home')
  list('list')
  await done
  expect(io.written.sort()).toEqual(['etebase.vevent:work+etebase.vevent:home', 'etebase.vtodo:list'])
  expect(run.result()).toMatchObject({ code: 'ok', types: { calendar: { state: 'ok', pages: 2 } } })
})

// The code the document reports (page.tsx) and the shape Android's run log keeps (SyncProbeLog CODE).
const reported = (run: ReturnType<typeof createRefreshRun>, started: unknown) =>
  JSON.parse(JSON.stringify(run.result(started ? undefined : run.unstarted()))) as { code: string }

it('a single type whose membership changed before the poll reports membership_changed, not not_eligible', async () => {
  io.server = ['home', 'new']
  const { run, done } = await start(['calendar'])
  const started = await done
  expect(started).toBeNull()
  expect(io.written).toEqual([])
  const { code } = reported(run, started)
  expect(code).toBe('membership_changed')
  expect(code).toMatch(/^[a-z_]{1,24}$/)
})

it('mixed types: one membership change and one complete listing report membership_changed', async () => {
  io.server = ['home', 'new']
  const { run, done } = await start()
  await settle()
  list('list')
  const started = await done
  expect(io.written).toEqual(['etebase.vtodo:list'])
  expect(reported(run, started)).toMatchObject({ code: 'membership_changed', types: { calendar: { state: 'membership_changed' }, tasks: { state: 'ok' } } })
})

it('a run that started nothing and recorded nothing is not_eligible', () => {
  const run = createRefreshRun(['calendar'])
  expect(reported(run, null).code).toBe('not_eligible')
})

function rawQueue(): Promise<string> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-offline-queue')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('mutations')) { db.close(); return resolve('no store') }
      const request = db.transaction('mutations', 'readonly').objectStore('mutations').getAll()
      request.onsuccess = () => { db.close(); resolve(JSON.stringify(request.result)) }
    }
  })
}

it('B4: an empty account writes nothing to the server and creates no collection', async () => {
  io.calendars = []
  io.lists = []
  const { run, done } = await start()
  await done
  expect(io.writes).toEqual([])
  expect(io.written).toEqual([])
  expect(run.halted()).toBe(false)
})

it('B4: pending and held queue entries, legacy rows of two accounts included, stay byte-identical and nothing is uploaded', async () => {
  const row = (id: string, extra: object) => ({ id, accountFingerprint: 'synthetic account', type: 'update', collectionType: 'calendar',
    collectionUid: 'home', itemUid: 'e-' + id, status: 'pending', retries: 0, createdAt: 1, ...extra })
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('silentsuite-offline-queue', 1)
    open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains('mutations')) open.result.createObjectStore('mutations', { keyPath: 'id' }) }
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('mutations', 'readwrite')
      const store = tx.objectStore('mutations')
      store.put(row('pending', {}))
      store.put(row('create', { type: 'create', itemUid: undefined, tempId: 'draft', sealed: { iv: [], ct: [] } }))
      store.put(row('held', { collectionType: 'tasks', collectionUid: 'list', held: 'retry-exhausted', status: 'failed', retries: 9 }))
      // Legacy plaintext rows the open app would purge, of this account and another one.
      store.put(row('legacy-a', { content: 'BEGIN:VCALENDAR' }))
      store.put(row('legacy-b', { accountFingerprint: 'other account', content: 'BEGIN:VCALENDAR' }))
      tx.oncomplete = () => { open.result.close(); resolve() }
    }
  })
  const before = await rawQueue()
  const { done } = await start()
  await settle()
  list('home')
  list('list')
  await done
  expect(io.writes).toEqual([])
  expect(await rawQueue()).toBe(before)
})

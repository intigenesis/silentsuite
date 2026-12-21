// @vitest-environment node
import 'fake-indexeddb/auto'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  admitCollections, getAccountFingerprint, setCollectionKeyPinStore, COLLECTION_TYPE_CONTACTS,
  COLLECTION_TYPE_PREFERENCES, COLLECTION_TYPE_NOTES,
} from '@silentsuite/core'
import { collectionKeyPinStore, ensureFingerprint } from '../data-cache'
import { isDisplayOnlyNotebook, notebookListedFromCopy } from '../display-only-notebooks'
import type { OfflineAccess } from '../offline-admission'
import { commitOfflineSnapshot, readOfflineSnapshot, type AcceptedSnapshot } from '../offline-copy'
import { offlineDatabase, wipeOfflineGeneration } from '../offline-generation'

const requireSDK = createRequire(new URL('../../../../../packages/core/package.json', import.meta.url))
const sdk = requireSDK('etebase')
const encoder = new TextEncoder()
const domain = COLLECTION_TYPE_NOTES

async function fixture() {
  await sdk.ready
  const secret = new Uint8Array(32).fill(4)
  const raw = new sdk.Account(secret, sdk.CURRENT_VERSION)
  raw.user = {
    username: 'test', email: 'test@example.invalid', pubkey: new Uint8Array(32).fill(2),
    encryptedContent: sdk.getMainCryptoManager(secret, sdk.CURRENT_VERSION).encrypt(new Uint8Array(64).fill(17)),
  }
  raw.serverUrl = 'https://test.invalid/'
  raw.authToken = 'synthetic'
  const account = await sdk.Account.restore(await raw.save())
  const profile = getAccountFingerprint(account)
  await ensureFingerprint(profile)
  setCollectionKeyPinStore(collectionKeyPinStore)
  const manager = account.getCollectionManager()
  async function create(type: string, pin = true) {
    const collection = await manager.create(type, { name: 'private notebook' }, 'metadata body')
    Object.assign(collection.encryptedCollection, { stoken: 'discovery-only', accessLevel: 1 })
    collection.item.encryptedItem.__markSaved()
    if (pin) await admitCollections(account, [collection])
    return collection
  }
  const collection = await create(domain)
  const items = manager.getItemManager(collection)
  const note = await items.create({ name: 'private.md', mtime: 123, custom: 'note metadata' }, 'private text')
  note.encryptedItem.__markSaved()
  const generation = crypto.randomUUID()
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const access: OfflineAccess = {
    profile, generation, current: () => true,
    async seal(id, bytes) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      return { iv, ct: await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(id) }, key, bytes) }
    },
    async open(id, { iv, ct }) {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(id) }, key, ct))
    },
  }
  const page = { collection, items: [note], previous: null, next: 'item-list-1', done: true }
  const full = { kind: 'full', applied: true, pages: [page], expectedCollectionUids: [collection.uid] } as const
  const commit = (rev: string | null, batch: AcceptedSnapshot = full) => commitOfflineSnapshot(access, account, domain, rev, batch)
  const delta = (rev: string, changes: typeof note[], next = 'item-list-2', previous = page.next) =>
    commit(rev, { kind: 'delta', applied: true, pages: [{ ...page, items: changes, previous, next }] })
  const read = () => readOfflineSnapshot(access, account, domain)
  return { access, manager, account, create, items, collection, note, page, full, commit, delta, read }
}

let f: Awaited<ReturnType<typeof fixture>>
beforeEach(async () => { f = await fixture() })
afterEach(async () => {
  vi.restoreAllMocks()
  setCollectionKeyPinStore(null)
  await wipeOfflineGeneration(f.access.generation)
})

it('round trips the pinned SDK with immutable Note bytes, access and the exact item-list cursor', async () => {
  expect(requireSDK('etebase/package.json').version).toBe('0.43.1')
  const committing = f.commit(null)
  await f.note.setContent('later edit')
  const revision = await committing
  const saved = await f.read()
  expect(saved.revision).toBe(revision)
  const restored = saved.snapshot!.collections[0]!
  expect(restored.cursor).toBe('item-list-1')
  expect(restored.collection.accessLevel).toBe(1)
  expect(restored.collection.getMeta()).toMatchObject({ name: 'private notebook' })
  expect(await restored.collection.getContent(1)).toBe('metadata body')
  expect(restored.items[0]!.getMeta()).toMatchObject({ custom: 'note metadata' })
  expect(await restored.items[0]!.getContent(1)).toBe('private text')
})

it.each([COLLECTION_TYPE_CONTACTS, COLLECTION_TYPE_PREFERENCES])('retains all content chunks of %s', async type => {
  const collection = await f.create(type)
  const content = new Uint8Array(256 * 1024)
  for (let i = 0; i < content.length; i += 65536) crypto.getRandomValues(content.subarray(i, i + 65536))
  const item = await f.manager.getItemManager(collection).create({ name: 'synthetic' }, content)
  item.encryptedItem.__markSaved()
  expect(item.encryptedItem.serialize().content.chunks.length).toBeGreaterThan(1)
  await commitOfflineSnapshot(f.access, f.account, type, null, {
    ...f.full, expectedCollectionUids: [collection.uid], pages: [{ ...f.page, collection, items: [item] }],
  })
  const restored = (await readOfflineSnapshot(f.access, f.account, type)).snapshot!.collections[0]!
  expect(Buffer.from(await restored.items[0]!.getContent()).equals(content)).toBe(true)
})

it('atomically applies updates, creates, tombstones and empty cursor advances', async () => {
  const first = await f.commit(null)
  await f.note.setContent('updated')
  f.note.encryptedItem.__markSaved()
  const added = await f.items.create({}, 'added')
  added.encryptedItem.__markSaved()
  const second = await f.delta(first, [f.note, added])
  expect((await f.read()).snapshot!.collections[0]!.items).toHaveLength(2)
  added.delete()
  added.encryptedItem.__markSaved()
  const third = await f.delta(second, [added], '3', 'item-list-2')
  await f.delta(third, [], '4', '3')
  const restored = (await f.read()).snapshot!.collections[0]!
  expect(restored.cursor).toBe('4')
  expect(restored.items).toHaveLength(1)
  expect(await restored.items[0]!.getContent(1)).toBe('updated')
})

it('rejects a partial group, a failed apply, duplicate rows, missing content, unsaved edits and an absent cursor', async () => {
  const rev = await f.commit(null)
  const partial = f.items.cacheLoad(f.items.cacheSave(f.note, { saveContent: false }))
  for (const change of [{ done: false }, { next: null }, { items: [partial] }, { items: [f.note, f.note] }]) {
    await expect(f.commit(rev, { ...f.full, pages: [{ ...f.page, ...change }] })).rejects.toThrow()
  }
  await expect(f.commit(rev, { ...f.full, applied: false })).rejects.toThrow()
  await expect(f.commit(rev, { ...f.full, expectedCollectionUids: [f.collection.uid, 'missing'] })).rejects.toThrow()
  await f.note.setContent('local edit')
  await expect(f.commit(rev)).rejects.toThrow()
  expect((await f.read()).revision).toBe(rev)
})

it('refuses to create a missing pin from cached bytes', async () => {
  const collection = await f.create(domain, false)
  await expect(f.commit(null, { ...f.full, expectedCollectionUids: [collection.uid], pages: [
    { ...f.page, collection, items: [] },
  ] })).rejects.toThrow(/pin/)
})

it('rejects stale cursors and admits one competing writer for the same revision', async () => {
  const rev = await f.commit(null)
  await expect(f.delta(rev, [], 'other', 'discovery-only')).rejects.toThrow()
  const attempts = await Promise.allSettled([f.delta(rev, [], 'one'), f.delta(rev, [], 'two')])
  expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  await expect(f.commit(rev)).rejects.toThrow()
  expect(['one', 'two']).toContain((await f.read()).snapshot!.collections[0]!.cursor)
})

async function inspect(mutate?: (store: IDBObjectStore, rows: Map<IDBValidKey, any>) => void) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(offlineDatabase(f.access.generation))
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
  })
  try {
    return await new Promise<Map<IDBValidKey, any>>((resolve, reject) => {
      const tx = db.transaction('records', 'readwrite')
      const store = tx.objectStore('records')
      const keys = store.getAllKeys()
      const values = store.getAll()
      const rows = new Map<IDBValidKey, any>()
      values.onsuccess = () => {
        keys.result.forEach((key, index) => rows.set(key, values.result[index]))
        mutate?.(store, rows)
      }
      tx.oncomplete = () => resolve(rows)
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

it('keeps names, membership, metadata and cursors sealed and collects replaced rows', async () => {
  const rev = await f.commit(null)
  const rows = await inspect()
  const clear = JSON.stringify([...rows])
  for (const marker of [domain, 'private', f.collection.uid, f.note.uid, f.note.etag, 'item-list-1', 'discovery-only']) {
    expect(clear).not.toContain(marker)
  }
  expect([...rows.keys()].filter(Array.isArray)).toHaveLength(2)
  await f.commit(rev, { ...f.full, expectedCollectionUids: [], pages: [] })
  expect([...((await inspect()).keys())].filter(Array.isArray)).toHaveLength(0)
  expect((await f.read()).snapshot?.collections).toEqual([])
})

it.each(['swapped', 'missing', 'damaged', 'manifest', 'unknown format', 'null cursor with items'])('refuses %s data without publishing partial coverage', async fault => {
  const rev = await f.commit(null)
  const rows = await inspect()
  const headKey = [...rows.keys()].find(key => typeof key === 'string' && key !== 'generation')!
  const head = rows.get(headKey)
  const [a, b] = [...rows.keys()].filter(Array.isArray)
  if (fault === 'unknown format' || fault === 'null cursor with items') {
    const bytes = await f.access.open('manifest/' + rev, head.sealed)
    const decoded = JSON.parse(new TextDecoder().decode(bytes))
    if (fault === 'unknown format') decoded.format = 'future'
    else decoded.collections[0].cursor = null
    head.sealed = await f.access.seal('manifest/' + rev, encoder.encode(JSON.stringify(decoded)))
  }
  await inspect(store => {
    if (fault === 'missing') store.delete(a!)
    if (fault === 'swapped') {
      store.put(rows.get(a!), b!)
      store.put(rows.get(b!), a!)
    }
    if (fault === 'damaged') {
      const row = rows.get(a!)
      new Uint8Array(row.ct)[0] ^= 1
      store.put(row, a!)
    }
    if (fault === 'manifest') head.sealed.iv[0] ^= 1
    store.put(head, headKey)
  })
  expect(await f.read()).toEqual({ revision: rev, snapshot: null })
  await f.commit(rev)
  expect((await f.read()).snapshot).toBeTruthy()
})

it('rejects stale deltas after eviction and requires a full replacement', async () => {
  const rev = await f.commit(null)
  await wipeOfflineGeneration(f.access.generation)
  await expect(f.delta(rev, [])).rejects.toThrow()
  expect(await f.read()).toEqual({ revision: null, snapshot: null })
  await f.commit(null)
  expect((await f.read()).snapshot).toBeTruthy()
})

it('checks the database generation independently of the live page', async () => {
  const rev = await f.commit(null)
  await inspect(store => { store.put('different generation', 'generation') })
  await expect(f.commit(rev)).rejects.toThrow()
  await expect(f.read()).rejects.toThrow()
})

it.each(['staging', 'records', 'pointer', 'logout'])('keeps the previous complete generation on interruption at %s', async fault => {
  const rev = await f.commit(null)
  let valid = true
  f.access.current = () => valid
  if (fault === 'staging') vi.spyOn(f.access, 'seal').mockRejectedValueOnce(new Error('interrupted'))
  if (fault === 'records') {
    const add = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      const result = add.call(this, value, key)
      if (this.name === 'records') result.onsuccess = () => this.transaction.abort()
      return result
    })
  }
  if (fault === 'pointer' || fault === 'logout') {
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      const result = put.call(this, value, key)
      if (this.name === 'records') result.onsuccess = () => {
        if (fault === 'pointer') this.transaction.abort()
        else valid = false
      }
      return result
    })
  }
  await expect(f.delta(rev, [], 'lost')).rejects.toThrow()
  valid = true
  const restored = await f.read()
  expect(restored.revision).toBe(rev)
  expect(restored.snapshot!.collections[0]!.cursor).toBe('item-list-1')
})

it('withdraws a restore that lost its session during decryption', async () => {
  await f.commit(null)
  const open = f.access.open
  vi.spyOn(f.access, 'open').mockImplementationOnce(async (...args) => {
    f.access.current = () => false
    return open(...args)
  })
  await expect(f.read()).rejects.toThrow(/boundary/i)
})

it('rolls back a quota failure during full replacement and leaves other domains and pins alone', async () => {
  const rev = await f.commit(null)
  const type = COLLECTION_TYPE_PREFERENCES
  const preferences = await f.create(type)
  const prefsRev = await commitOfflineSnapshot(f.access, f.account, type, null, {
    ...f.full, expectedCollectionUids: [preferences.uid], pages: [{ ...f.page, collection: preferences, items: [] }],
  })
  const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  await expect(f.commit(rev)).rejects.toThrow()
  expect(add).toHaveBeenCalledOnce()
  add.mockRestore()
  expect((await f.read()).snapshot!.collections[0]!.cursor).toBe('item-list-1')
  await f.commit(rev, { ...f.full, expectedCollectionUids: [], pages: [] })
  const other = await readOfflineSnapshot(f.access, f.account, type)
  expect(other.revision).toBe(prefsRev)
  expect(other.snapshot!.collections[0]!.collection.uid).toBe(preferences.uid)
})

it('commits an empty sibling with a null item cursor and accepts its first delta', async () => {
  const second = await f.create(domain)
  const group = {
    ...f.full, expectedCollectionUids: [f.collection.uid, second.uid],
    pages: [f.page, { ...f.page, collection: second, items: [], next: null }],
  }
  const first = await f.commit(null, group)
  const empty = (await f.read()).snapshot!.collections[1]!
  expect(empty.collection.stoken).toBe('discovery-only')
  expect(empty.cursor).toBeNull()
  expect(empty.items).toEqual([])
  const secondRev = await f.delta(first, [])
  expect((await f.read()).snapshot!.collections.map(c => c.cursor)).toEqual(['item-list-2', null])

  const item = await f.manager.getItemManager(second).create({}, 'first item')
  item.encryptedItem.__markSaved()
  const page = { collection: second, items: [item], previous: null, next: 'first-cursor', done: true }
  const batch = { kind: 'delta', applied: true, pages: [page] } as const
  await expect(f.commit(secondRev, { ...batch, pages: [{ ...page, previous: second.stoken }] })).rejects.toThrow()
  const rev = await f.commit(secondRev, batch)
  const restored = (await f.read()).snapshot!.collections
  expect(restored.map(c => c.cursor)).toEqual(['item-list-2', 'first-cursor'])
  expect(await restored[1]!.items[0]!.getContent(1)).toBe('first item')
  await expect(f.commit(rev, batch)).rejects.toThrow()
  await expect(f.commit(rev, { ...group, pages: [f.page] })).rejects.toThrow()
  expect((await f.read()).revision).toBe(rev)
  await f.commit(rev)
  expect((await f.read()).snapshot!.collections.map(c => c.collection.uid)).toEqual([f.collection.uid])
})

it('rejects unfinished empty lists, blank cursors and a null reset of an existing cursor', async () => {
  const rev = await f.commit(null)
  const empty = { ...f.page, items: [], next: null }
  await expect(f.commit(rev, { ...f.full, pages: [{ ...empty, done: false }] })).rejects.toThrow()
  await expect(f.commit(rev, { ...f.full, pages: [{ ...empty, next: ' ' }] })).rejects.toThrow()
  await expect(f.commit(rev, {
    kind: 'delta', applied: true, pages: [{ ...empty, previous: f.page.next }],
  })).rejects.toThrow()
  expect((await f.read()).snapshot!.collections[0]!.cursor).toBe(f.page.next)
})

it.each(['sync', 'queued edit', 'conflicting edit', 'already saved', 'replay during refill'])('resumes through initialization and real polling with SDK objects (%s)', async scenario => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('', { url: 'https://app.example.invalid/' })
  for (const name of ['window', 'document', 'localStorage', 'sessionStorage', 'Event', 'location'] as const) {
    vi.stubGlobal(name, dom.window[name])
  }
  const { useEtebaseStore } = await import('../../stores/use-etebase-store')
  const { useAuthStore } = await import('../../stores/use-auth-store')
  const { useExperimentalStore } = await import('../../stores/use-experimental-store')
  const { establishLogoutGeneration, getAccountEpoch } = await import('../account-epoch')
  const { sealQueuePayload } = await import('../data-cache')
  const queue = await import('../offline-queue')
  const { useSyncStore } = await import('../../stores/use-sync-store')
  const { secureSet, secureClear } = await import('../secure-storage')
  const { admitOfflineCopy } = await import('../offline-admission')
  const core = await import('@silentsuite/core')
  const { manager, account, collection, note } = f
  const groups = new Map([
    [domain, [collection]],
    ...await Promise.all(['etebase.vevent', 'etebase.vcard', 'etebase.vtodo'].map(async type => [type, [await f.create(type)]] as const)),
  ])
  const calls: (string | undefined)[] = []
  let offline = false
  let change = false
  let deleted = false
  let rejectToken = false
  let duringRefill: (() => Promise<void>) | undefined
  const original = manager.getItemManager.bind(manager)
  vi.spyOn(account, 'getCollectionManager').mockReturnValue(manager)
  vi.spyOn(manager, 'list').mockImplementation(async (request: string | string[]) => {
    const types = Array.isArray(request) ? request : [request]
    if (offline && types.includes('etebase.vcard')) throw new TypeError('offline')
    return { data: types.flatMap(type => groups.get(type) ?? []), done: true }
  })
  vi.spyOn(manager, 'fetch').mockImplementation(async (uid: string) => [...groups.values()].flat().find(c => c.uid === uid))
  vi.spyOn(manager, 'getItemManager').mockImplementation((owner: any) => {
    const items = original(owner)
    items.list = async ({ stoken }: { stoken?: string }) => {
      if (owner.uid !== collection.uid) return { data: [], done: true, stoken: null }
      calls.push(stoken)
      if (rejectToken && stoken) {
        rejectToken = false
        throw new Error('stoken rejected')
      }
      if (duringRefill && !stoken) {
        const run = duringRefill
        duringRefill = undefined
        const stale = note._clone()
        await run()
        return { data: [stale], done: true, stoken: 'before-second-write' }
      }
      const cursor = deleted ? 'deleted' : change ? 'changed' : 'first'
      if (!stoken && !change) return { data: [note], stoken: 'more', done: false }
      return { data: stoken === cursor || stoken === 'more' ? [] : [note], done: true, stoken: cursor }
    }
    return items
  })
  const profile = f.access.profile
  const events: string[] = []
  const start = () => useEtebaseStore.getState().initialize({
    firstDomain: 'notes', onEngineReady: () => {},
    onDomainLoaded: event => {
      events.push((event.local ? 'local-' : 'remote-') + event.type)
      return event.status === 'loaded'
    },
  })
  try {
    localStorage.setItem('silentsuite-server-url', account.serverUrl)
    await secureSet('etebase_session', await account.save(), {
      persist: true, identity: { id: 1, loginVersion: 1, username: account.user.username },
    })
    vi.spyOn(core, 'restoreSession').mockResolvedValue(account)
    establishLogoutGeneration(null)
    useAuthStore.setState({ user: { id: 'self-hosted' } as any, isAuthenticated: true })
    useExperimentalStore.setState({ hydrated: true, notesAccounts: [profile] })
    useEtebaseStore.setState({ account, accountFingerprint: profile })
    const access = (await admitOfflineCopy(true))!
    expect(access).toBeTruthy()
    useEtebaseStore.getState().destroy()
    const disk = async () => {
      const current = (await admitOfflineCopy())!
      return (await readOfflineSnapshot(current, account, domain)).snapshot
    }
    await start()
    expect(calls).toEqual([undefined, 'more', 'first'])
    await vi.waitFor(async () => expect((await disk())?.collections[0]?.cursor).toBe('first'))
    useEtebaseStore.getState().destroy()
    events.length = calls.length = 0
    await start()
    expect(events[0]).toBe('local-notes')
    expect(calls).toEqual(['first'])
    const originalRevision = note.etag
    const queueEdit = async (content: string) => {
      const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: profile }
      const sealed = await sealQueuePayload(JSON.stringify({
        v: 1, kind: 'note', body: { content, meta: { name: 'unsent.md', mtime: 123 } },
        base: { revision: note.etag, digest: '0'.repeat(64) }, prior: [],
      }), profile + '|notes|' + note.uid, guard.accountEpoch)
      expect(sealed).toBeTruthy()
      await queue.enqueue({ type: 'sealed-update', collectionType: 'notes', itemUid: note.uid,
        collectionUid: collection.uid, rev: 1, sealed: sealed! }, guard)
      expect(JSON.stringify(await queue.getAll(guard))).not.toContain(content)
    }
    if (scenario !== 'sync') await queueEdit('unsent text')
    useEtebaseStore.getState().destroy()
    events.length = calls.length = 0
    const kept = await import('../kept-changes')
    const restore = vi.spyOn(kept, 'restoreKeptChanges').mockImplementationOnce(async input => {
      input.onDeferredRevision?.()
      return { restored: 0, unreadable: 0, unreadableIds: [], changedIds: [] }
    })
    offline = true
    await start()
    expect(restore).toHaveBeenCalledOnce()
    expect(restore.mock.calls[0]![0].itemRevision).toBeUndefined()
    expect(events[0]).toBe('local-notes')
    expect(calls).toEqual([])
    const local = useEtebaseStore.getState()
    expect(local.offlineReplayBlocked).toBe(true)
    expect(local.collections.notes[0].accessLevel).toBe(0)
    // Listed for display only: no Notes screen reads that level as its owner making it read-only.
    expect(isDisplayOnlyNotebook(local.collections.notes[0])).toBe(true)
    expect(notebookListedFromCopy(local.collections.notes[0].uid)).toBe(true)
    expect(local.itemCache.get(note.uid).etag).toBe(note.etag)
    expect(local.itemTypeMap.get(note.uid)).toBe('notes')
    expect(local.itemCollectionMap.get(note.uid)).toBe(collection.uid)
    expect(local.domainLoadState.notes).toBe('loaded')
    if (scenario !== 'sync') {
      const epoch = getAccountEpoch()
      expect(await local.fetchAllItems('notes', epoch, true)).toMatchObject([
        { content: 'unsent text', meta: { name: 'unsent.md' }, revision: null },
      ])
      expect(await local.fetchAllItems('notes', epoch)).toMatchObject([{ content: 'private text', revision: originalRevision }])
      expect(await local.deleteItemsInCollection('notes', collection.uid)).toBe(0)
      expect(await useSyncStore.getState().replayOfflineQueue()).toBe(0)
      if (scenario === 'already saved') {
        await note.setMeta({ name: 'unsent.md', mtime: 123 })
        await note.setContent('unsent text')
        note.encryptedItem.__markSaved()
        change = true
      } else if (scenario === 'conflicting edit') {
        await note.setContent('edited elsewhere')
        note.encryptedItem.__markSaved()
        change = true
      }
    }
    offline = false
    await local.reconcileCollections()
    expect(restore.mock.calls[1]![0].itemRevision).toBeTypeOf('function')
    expect(calls).toEqual(['first'])
    const live = useEtebaseStore.getState()
    expect(live.offlineReplayBlocked).toBe(false)
    expect(live.collections.notes[0].accessLevel).toBe(1)
    // The server's notebook replaces the copy's, and so does the notebook list built from it.
    expect(isDisplayOnlyNotebook(live.collections.notes[0])).toBe(false)
    expect(notebookListedFromCopy(live.collections.notes[0].uid)).toBe(false)
    const engine = live.syncEngine!
    if (scenario !== 'sync') {
      const write = vi.spyOn(core, 'updateItemIfUnchanged').mockResolvedValue({ kind: 'saved', item: note, etag: 'saved' })
      const replay = () => useSyncStore.getState().replayOfflineQueue()
      if (scenario === 'replay during refill') {
        expect(await replay()).toBe(1)
        await note.setContent('unsent text')
        note.encryptedItem.__markSaved()
        change = true
        await queueEdit('second edit')
        const { OfflineResume } = await import('../offline-resume')
        const accepted = vi.spyOn(OfflineResume.prototype, 'accepted')
        duringRefill = async () => {
          await replay()
          await note.setContent('second edit')
          note.encryptedItem.__markSaved()
        }
        await engine.syncNow()
        expect(duringRefill).toBeUndefined()
        expect(write).toHaveBeenCalledTimes(2)
        expect(await queue.getAll()).toEqual([])
        expect(accepted.mock.calls.some(([type]) => type === domain)).toBe(false)
        expect(await disk()).toBeNull()
        await engine.syncNow()
        await vi.waitFor(async () => expect((await disk())?.collections[0]?.cursor).toBe('changed'))
        const saved = (await disk())!.collections[0]!.items[0]!
        expect(new TextDecoder().decode(await saved.getContent())).toBe('second edit')
      } else if (scenario === 'already saved') {
        expect(await replay()).toBe(1)
        expect(write).not.toHaveBeenCalled()
        expect(await queue.getAll()).toEqual([])
      } else if (scenario === 'conflicting edit') {
        expect(await replay()).toBe(0)
        expect(write).not.toHaveBeenCalled()
        expect(await queue.getAll()).toMatchObject([{ held: 'base-changed' }])
        expect(await live.fetchAllItems('notes', getAccountEpoch(), true)).toMatchObject([{ content: 'edited elsewhere' }])
      } else {
        write.mockRejectedValueOnce(new TypeError('connection lost'))
        expect(await replay()).toBe(0)
        expect((await disk())?.collections[0]?.cursor).toBe('first')
        expect(await live.fetchAllItems('notes', getAccountEpoch(), true)).toMatchObject([{ content: 'unsent text' }])
        expect(await replay()).toBe(1)
        expect(await disk()).toBeNull()
        expect(await queue.getAll()).toEqual([])
        expect(await replay()).toBe(0)
        expect(write).toHaveBeenCalledTimes(2)
        change = true
        await note.setContent('unsent text')
        note.encryptedItem.__markSaved()
        await engine.syncNow()
        await vi.waitFor(async () => expect((await disk())?.collections[0]?.cursor).toBe('changed'))
        expect(calls.at(-1)).toBeUndefined()
      }
      return
    }
    change = true
    await note.setContent('updated')
    note.encryptedItem.__markSaved()
    await engine.syncNow()
    await vi.waitFor(async () => expect((await disk())?.collections[0]?.cursor).toBe('changed'))
    rejectToken = true
    await engine.syncNow()
    expect(calls.slice(-2)).toEqual(['changed', undefined])
    deleted = true
    note.delete()
    note.encryptedItem.__markSaved()
    await engine.syncNow()
    await vi.waitFor(async () => expect((await disk())?.collections[0]?.items).toEqual([]))
    await engine.refreshSnapshots()
    expect(calls.at(-1)).toBeUndefined()
    groups.set(domain, [])
    await live.reconcileCollections()
    expect(useEtebaseStore.getState().collections.notes).toEqual([])
    await vi.waitFor(async () => expect((await disk())?.collections).toEqual([]))

    const added = await f.create(domain)
    groups.set(domain, [added])
    vi.spyOn(core, 'createCollection').mockResolvedValueOnce(added)
    expect(await live.createCollection('notes', 'New')).toBe(added.uid)
    await engine.syncNow()
    await vi.waitFor(async () => expect((await disk())?.collections.map(c => c.collection.uid)).toEqual([added.uid]))
  } finally {
    useEtebaseStore.getState().destroy()
    await queue.clearAll()
    await secureClear()
    vi.unstubAllGlobals()
    dom.window.close()
  }
}, 15000)

it('retries a transient pin read once and stops persistence after a missing write', async () => {
  const { OfflineResume } = await import('../offline-resume')
  const cache = await import('../data-cache')
  const { useExperimentalStore } = await import('../../stores/use-experimental-store')
  useExperimentalStore.setState({ hydrated: true, notesAccounts: [f.access.profile] })
  const rev = await f.commit(null)
  const pin = vi.spyOn(cache, 'requireStoredPins').mockRejectedValueOnce(new Error('temporarily unavailable'))
  const resume = new OfflineResume(f.account, f.access)
  expect((await resume.read(domain))?.collections[0]?.cursor).toBe(f.page.next)
  expect(pin).toHaveBeenCalledTimes(2)
  const seal = vi.spyOn(f.access, 'seal').mockRejectedValueOnce(new DOMException('Full', 'QuotaExceededError'))
  const page = { ...f.page, done: true as const, items: [], previous: f.page.next, next: 'skipped', snapshot: false }
  resume.accepted(domain, [page])
  resume.accepted(domain, [{ ...page, previous: 'skipped', next: 'later' }])
  await vi.waitFor(() => expect(seal).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(resume.prepare(domain, [page])).toBeUndefined())
  expect((await f.read()).revision).toBe(rev)
  useExperimentalStore.setState({ notesAccounts: [] })
  expect(await resume.read(domain)).toBeUndefined()
})

it('replaces all rows of just the collection whose item cursor was rejected', async () => {
  const rev = await f.commit(null)
  await f.commit(rev, { kind: 'delta', applied: true, pages: [
    { ...f.page, previous: f.page.next, next: null, snapshot: true, items: [] },
  ] })
  expect((await f.read()).snapshot?.collections[0]).toMatchObject({ items: [], cursor: null })
})

it.each(['stale', 'missing'])('purges revoked data even with a %s local chain', async state => {
  const { OfflineResume } = await import('../offline-resume')
  const { useExperimentalStore } = await import('../../stores/use-experimental-store')
  useExperimentalStore.setState({ hydrated: true, notesAccounts: [f.access.profile] })
  const resume = new OfflineResume(f.account, f.access)
  const rev = await f.commit(null)
  if (state === 'stale') expect(await resume.read(domain)).toBeTruthy()
  await f.delta(rev, []) // Another tab advanced the head and closed.
  await resume.invalidate(domain)
  expect(await f.read()).toEqual({ revision: null, snapshot: null })
})

it('rejects a stale first fill after replay, and cancels an erase when the session ends mid-write', async () => {
  const { OfflineResume } = await import('../offline-resume')
  const { prepareOfflineSnapshot } = await import('../offline-copy')
  vi.stubGlobal('localStorage', { getItem: () => f.access.generation })
  try {
    const resume = new OfflineResume(f.account, f.access)
    const stale = prepareOfflineSnapshot(f.access, f.account, domain, f.full)
    await resume.replayed(domain, () => true)
    await expect(stale(null)).rejects.toThrow()
    const { revision, snapshot } = await f.read()
    expect(snapshot).toBeNull()
    const next = await f.commit(revision)
    let active = true
    const put = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const result = put.apply(this, args)
      if (this.name === 'records') active = false
      return result
    })
    await expect(resume.replayed(domain, () => active)).rejects.toThrow()
    expect(active).toBe(false)
    expect((await f.read()).revision).toBe(next)
  } finally {
    vi.unstubAllGlobals()
  }
})

// SS_MEASURE_OFFLINE=1 selects the 5,000-item fixture. SDK cache bytes approximate
// payload size, excluding HTTP framing. Only the opt-in measurement prints totals.
it('fills on opt-in, resumes unchanged, refills after replay and removes only the offline copy', async () => {
  const measure = process.env.SS_MEASURE_OFFLINE === '1'
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('', { url: 'https://app.example.invalid/' })
  for (const name of ['window', 'document', 'localStorage', 'sessionStorage', 'Event', 'location'] as const) {
    vi.stubGlobal(name, dom.window[name])
  }
  const { account, manager, access: { profile } } = f
  const { useEtebaseStore: store } = await import('../../stores/use-etebase-store')
  const { useAuthStore } = await import('../../stores/use-auth-store')
  const { useExperimentalStore } = await import('../../stores/use-experimental-store')
  const { establishLogoutGeneration, getAccountEpoch } = await import('../account-epoch')
  const { secureSet, secureClear, secureGet, REPLICA_KEY } = await import('../secure-storage')
  const { enqueue, getAll, clearAll } = await import('../offline-queue')
  const core = await import('@silentsuite/core')
  const types = ['etebase.vevent', 'etebase.vtodo', 'etebase.vcard', domain]
  const counts = measure ? [2501, 999, 1000, 500] : [3, 2, 1, 1]
  const originals = manager.getItemManager.bind(manager)
  const collections = await Promise.all(types.map(type => f.create(type)))
  const rows = new Map<string, any[]>()
  const sizes = new Map<string, number>()
  for (const [index, owner] of collections.entries()) {
    const items = originals(owner)
    const group = []
    sizes.set(owner.uid, manager.cacheSave(owner, { saveContent: true }).length)
    for (let i = 0; i < counts[index]!; i++) {
      const fields = [
        ['VCALENDAR', 'BEGIN:VEVENT', 'UID:e' + i, 'DTSTART:20260601T120000Z', 'SUMMARY:Meeting', 'END:VEVENT'],
        ['VCALENDAR', 'BEGIN:VTODO', 'UID:t' + i, 'SUMMARY:Task', 'END:VTODO'],
        ['VCARD', 'VERSION:3.0', 'FN:Contact ' + i],
      ][index]
      const text = fields ? ['BEGIN:' + fields[0], ...fields.slice(1), 'END:' + fields[0]].join('\r\n') : 'Note'
      const size = 2048 + (index === 2 && i % 10 === 0 ? 32768 : 0)
      const item = await items.create({ name: i + '.md', mtime: 123 }, text.padEnd(size))
      item.encryptedItem.__markSaved()
      sizes.set(item.uid, items.cacheSave(item, { saveContent: true }).length)
      group.push(item)
    }
    rows.set(owner.uid, group)
  }

  let requests = 0, bytes = 0, bodies = 0, started = 0
  let offline = false
  let first: object | undefined
  const sample = () => ({ requests, bytes, bodies, ms: Math.round(performance.now() - started) })
  const begin = () => { requests = bytes = bodies = 0; started = performance.now(); first = undefined }
  const report = (stage: string) => { if (measure) console.info(stage, { first, total: sample() }) }
  const record = (data: any[], items = false) => {
    requests++
    if (offline) throw new TypeError('offline')
    if (items) bodies += data.length
    for (const row of data) bytes += sizes.get(row.uid)!
  }
  vi.spyOn(account, 'getCollectionManager').mockReturnValue(manager)
  const list = vi.spyOn(manager, 'list').mockImplementation(async (request: string | string[]) => {
    const requested = Array.isArray(request) ? request : [request]
    const data = collections.filter(collection => requested.includes(collection.getCollectionType()))
    record(data)
    return { data, done: true }
  })
  vi.spyOn(manager, 'fetch').mockImplementation(async (uid: string) => {
    const owner = collections.find(c => c.uid === uid)
    record([owner])
    return owner
  })
  vi.spyOn(manager, 'getItemManager').mockImplementation((owner: any) => {
    const items = originals(owner)
    items.list = async ({ stoken, limit = 50 }: { stoken?: string; limit?: number }) => {
      const group = rows.get(owner.uid)!
      const start = Number(stoken ?? 0)
      const data = group.slice(start, start + limit)
      record(data, true)
      return { data, stoken: String(start + data.length), done: start + data.length === group.length }
    }
    return items
  })
  const open = () => store.getState().initialize({
    onEngineReady: () => {},
    onDomainLoaded: async event => {
      if (event.status !== 'loaded') return false
      const shown = await store.getState().fetchAllItems(event.type, getAccountEpoch(), true)
      if (shown.length) first ??= sample()
      return true
    },
  })
  try {
    localStorage.setItem('silentsuite-server-url', account.serverUrl)
    await secureSet('etebase_session', await account.save(), {
      persist: true, identity: { id: 1, loginVersion: 1, username: account.user.username },
    })
    vi.spyOn(core, 'restoreSession').mockResolvedValue(account)
    establishLogoutGeneration(null)
    useAuthStore.setState({ user: { id: 'self-hosted' } as any, isAuthenticated: true })
    useExperimentalStore.setState({ hydrated: true, notesAccounts: [profile] })
    begin()
    await open()
    report('cold')
    expect(list.mock.calls).toEqual([[types]])
    expect(store.getState().offlineCopy).toBeNull()
    const before = [...store.getState().itemCache.keys()].sort()
    expect(before.length).toBe(counts.reduce((sum, n) => sum + n))
    begin()
    expect(await store.getState().setOfflineCopy(true)).toBe(true)
    report('fill')
    const copy = store.getState().offlineCopy!
    expect(types.every(type => !!copy.saved[type])).toBe(true)
    if (measure) {
      const db = await new Promise<IDBDatabase>(resolve => {
        const request = indexedDB.open(offlineDatabase(copy.generation))
        request.onsuccess = () => resolve(request.result)
      })
      const all = db.transaction('records').objectStore('records').getAll()
      await new Promise<void>(resolve => { all.onsuccess = () => resolve() })
      db.close()
      console.info('sealed bytes', all.result.reduce((sum, entry) => sum + ((entry.sealed ?? entry).ct?.byteLength ?? 0), 0))
    }
    for (offline of [true, false]) {
      store.getState().destroy()
      begin()
      await open()
      report(offline ? 'offline' : 'unchanged')
      expect(first).toMatchObject({ requests: 0 })
      expect(bodies).toBe(0)
      expect([...store.getState().itemCache.keys()].sort()).toEqual(before)
    }
    const guard = { accountEpoch: getAccountEpoch(), accountFingerprint: profile }
    const live = store.getState()
    const owner = collections[3]
    const notes = originals(owner)
    const added = await notes.create({ name: 'new.md', mtime: 456 }, 'New text')
    added.encryptedItem.__markSaved()
    sizes.set(added.uid, notes.cacheSave(added, { saveContent: true }).length)
    rows.get(owner.uid)!.push(added)
    begin()
    await live.syncEngine.syncNow()
    report('one note added')
    expect(bodies).toBe(1)
    const afterDelta = [...store.getState().itemCache.values()].map(item => item.uid + item.etag).sort()
    begin()
    await live.retireOfflineBase('calendar', guard)
    await live.syncEngine.syncNow()
    await vi.waitFor(() => expect(store.getState().offlineCopy?.saved[types[0]!]).toBeTruthy(), { timeout: 60000 })
    report('calendar refill')
    expect(bodies).toBe(counts[0])
    await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: collections[1].uid, itemUid: 'queued' }, guard)
    expect(await live.setOfflineCopy(false)).toBe(true)
    expect(store.getState().offlineCopy).toBeNull()
    expect(await secureGet(REPLICA_KEY)).toBeNull()
    expect((await indexedDB.databases()).some(db => db.name === offlineDatabase(copy.generation))).toBe(false)
    expect(await getAll(guard)).toMatchObject([{ itemUid: 'queued' }])
    store.getState().destroy()
    begin()
    await open()
    expect([...store.getState().itemCache.values()].map(item => item.uid + item.etag).sort()).toEqual(afterDelta)
    expect(await getAll()).toMatchObject([{ itemUid: 'queued' }])
  } finally {
    store.getState().destroy()
    await clearAll()
    await secureClear()
    vi.unstubAllGlobals()
    dom.window.close()
  }
}, process.env.SS_MEASURE_OFFLINE === '1' ? 240000 : 15000)

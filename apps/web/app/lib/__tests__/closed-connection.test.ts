// A browser can close the page's IndexedDB connections while the page is open: when site data is
// cleared, or when the process that holds the databases ends. Each store then opens its database
// again on the next call. The browser's close is simulated on the store's own connection
// (closed-database.ts); every test loads fresh modules, as a page load does.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  anotherTabSignsIn, browserCloses, nextOpenThrows, openCount, removeDatabases, stopTracking, storedCacheItems, trackConnections, whenNextOpens,
} from './closed-database'

const DATABASES = ['silentsuite-data-cache', 'silentsuite-kept-changes', 'silentsuite-offline-queue', 'silentsuite-secure'] as const

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  sessionStorage.clear()
  trackConnections()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await removeDatabases(DATABASES)
  stopTracking()
})

/** The browser reports an old connection as closed once more, after the store opened a new one. */
const reportClosedAgain = (connection: IDBDatabase) => connection.onclose?.call(connection, new Event('close'))

describe('the stored sign-in', () => {
  const DATABASE = 'silentsuite-secure'
  const KEY = 'etebase_session'
  const SESSION = 'SYNTHETIC-SAVED-SESSION'
  const load = async () => ({ ...await import('../secure-storage'), ...await import('../account-epoch') })
  const always = () => true

  it('is read, checked and cleared after the browser closed the connection', async () => {
    const { secureSet, secureGet, secureClear, isStoredSessionRemoved } = await load()
    await secureSet(KEY, SESSION, { persist: true })
    expect(await secureGet(KEY)).toBe(SESSION)

    await browserCloses(DATABASE)
    expect(await secureGet(KEY)).toBe(SESSION)

    await browserCloses(DATABASE)
    expect(await isStoredSessionRemoved(always)).toBe(false)

    await browserCloses(DATABASE)
    await secureClear(always)
    expect(await isStoredSessionRemoved(always)).toBe(true)
  })

  it('keeps the newer connection when the old one is reported closed again', async () => {
    const { secureSet, secureGet } = await load()
    await secureSet(KEY, SESSION, { persist: true })
    const [first] = await browserCloses(DATABASE)
    expect(await secureGet(KEY)).toBe(SESSION)
    const opened = openCount(DATABASE)
    reportClosedAgain(first!)
    expect(await secureGet(KEY)).toBe(SESSION)
    expect(openCount(DATABASE)).toBe(opened)
  })

  it('is read on the next call after an open that threw', async () => {
    const { isStoredSessionRemoved } = await load()
    nextOpenThrows(DATABASE)
    await expect(isStoredSessionRemoved(always)).rejects.toMatchObject({ name: 'UnknownError' })
    expect(await isStoredSessionRemoved(always)).toBe(true)
    expect(openCount(DATABASE)).toBe(2)
  })

  it('is not stored when a log out happens while the database opens again', async () => {
    const { secureGet, secureSet, isStoredSessionRemoved, writeLogoutGeneration } = await load()
    expect(await isStoredSessionRemoved(always)).toBe(true)
    await browserCloses(DATABASE)
    const logOut = vi.fn(() => { writeLogoutGeneration() })
    whenNextOpens(DATABASE, logOut)
    await secureSet(KEY, SESSION, { persist: true })
    expect(logOut).toHaveBeenCalledTimes(1)
    expect(await secureGet(KEY)).toBeNull()
    expect(await isStoredSessionRemoved(always)).toBe(true)
  })
})

describe('kept changes', () => {
  const DATABASE = 'silentsuite-kept-changes'
  const load = async () => ({ ...await import('../kept-changes'), ...await import('../account-epoch') })
  const change = (id: string, accountFingerprint = 'account-a') => ({ id, accountFingerprint, keptAt: Date.now(), size: 1, sealed: new Uint8Array([1]) })

  /** Stores kept changes as this browser holds them, next to the module's own connection. */
  async function store(...changes: ReturnType<typeof change>[]) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DATABASE)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('changes', 'readwrite')
      for (const entry of changes) tx.objectStore('changes').put(entry)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()
  }

  // Keeping changes after a close needs a restored account: kept-changes.test.ts.
  it('are read and deleted after the browser closed the connection', async () => {
    const { readKeptChangeIds, deleteKeptChanges } = await load()
    expect(await readKeptChangeIds()).toEqual([])
    await store(change('one'), change('two', 'account-b'))

    await browserCloses(DATABASE)
    expect(await readKeptChangeIds()).toEqual(['one', 'two'])

    await browserCloses(DATABASE)
    expect(await deleteKeptChanges(undefined, 'account-a')).toBe(1)
    expect(await readKeptChangeIds()).toEqual(['two'])
  })

  it('keep the newer connection when the old one is reported closed again', async () => {
    const { readKeptChangeIds } = await load()
    await readKeptChangeIds()
    const [first] = await browserCloses(DATABASE)
    expect(await readKeptChangeIds()).toEqual([])
    const opened = openCount(DATABASE)
    reportClosedAgain(first!)
    expect(await readKeptChangeIds()).toEqual([])
    expect(openCount(DATABASE)).toBe(opened)
  })

  it('are read on the next call after an open that threw', async () => {
    const { readKeptChangeIds } = await load()
    nextOpenThrows(DATABASE)
    await expect(readKeptChangeIds()).rejects.toMatchObject({ name: 'UnknownError' })
    expect(await readKeptChangeIds()).toEqual([])
    expect(openCount(DATABASE)).toBe(2)
  })

  it('stay when the account changes while the database opens again for a delete', async () => {
    const { readKeptChangeIds, deleteKeptChanges, bumpAccountEpoch, getAccountEpoch } = await load()
    await readKeptChangeIds()
    await store(change('of-the-next-account', 'account-b'))
    await browserCloses(DATABASE)
    const epoch = getAccountEpoch()
    const changeAccount = vi.fn(() => { bumpAccountEpoch() })
    whenNextOpens(DATABASE, changeAccount)
    await expect(deleteKeptChanges(() => getAccountEpoch() === epoch)).rejects.toMatchObject({ name: 'AccountBoundaryChangedError' })
    expect(changeAccount).toHaveBeenCalledTimes(1)
    expect(await readKeptChangeIds()).toEqual(['of-the-next-account'])
  })
})

describe('the local cache', () => {
  const DATABASE = 'silentsuite-data-cache'
  const ACCOUNT = 'account-a'
  const load = async () => ({ ...await import('../data-cache'), ...await import('../account-epoch') })
  const item = (content: string, itemUid = 'item-1') => ({ itemUid, collectionType: 'calendar' as const, collectionUid: 'calendar-1', content, lastModified: 1 })

  /** As a signed-in start leaves it: the cache names the account and its key is ready. */
  async function start() {
    const cache = await load()
    const epoch = cache.getAccountEpoch()
    await cache.ensureFingerprint(ACCOUNT, epoch)
    expect(await cache.ensureEncryptedEnvelope(epoch)).toBe(true)
    const contents = async () => (await cache.getItemsByType('calendar')).map((cached) => cached.content)
    return { ...cache, epoch, contents }
  }

  /** Reads the cache as the next page load does, with the stored key only. */
  async function contentsAfterReload() {
    vi.resetModules()
    const cache = await start()
    return cache.contents()
  }

  it('seals note text for the queue after the browser closed the connection', async () => {
    const { sealQueuePayload, openQueuePayload, epoch } = await start()
    const binding = `${ACCOUNT}|notes|note-1`
    await browserCloses(DATABASE)
    const sealed = await sealQueuePayload('text', binding, epoch)
    expect(sealed).not.toBeNull()
    expect(await openQueuePayload(sealed!, binding, epoch)).toEqual({ kind: 'opened', plaintext: 'text', resealed: null })
  })

  it('stores and reads items after the browser closed the connection', async () => {
    const { putItem, contents, epoch } = await start()
    await putItem(item('before'), epoch)
    await browserCloses(DATABASE)
    expect(await contents()).toEqual(['before'])
    await browserCloses(DATABASE)
    await putItem(item('after'), epoch)
    expect(await contents()).toEqual(['after'])
    expect(await contentsAfterReload()).toEqual(['after'])
  })

  it('keeps the newer connection when the old one is reported closed again', async () => {
    const { getItemsByType, readMeta } = await start()
    const [first] = await browserCloses(DATABASE)
    expect(await readMeta()).toMatchObject({ accountFingerprint: ACCOUNT })
    const opened = openCount(DATABASE)
    reportClosedAgain(first!)
    expect(await readMeta()).toMatchObject({ accountFingerprint: ACCOUNT })
    expect(await getItemsByType('calendar')).toEqual([])
    expect(openCount(DATABASE)).toBe(opened)
  })

  it('opens on the next call after an open that threw', async () => {
    const { readMeta } = await load()
    nextOpenThrows(DATABASE)
    await expect(readMeta()).rejects.toMatchObject({ name: 'UnknownError' })
    expect(await readMeta()).toBeNull()
    expect(openCount(DATABASE)).toBe(2)
  })

  it('takes no item while the emptied database names no account, and collections still load', async () => {
    const { putItem, readMeta, collectionKeyPinStore, _resetForTests, epoch } = await start()
    await browserCloses(DATABASE, { emptied: true })
    // Refused as an account change, or logged and left out: never stored.
    await putItem(item('no owner given'), epoch).catch(() => undefined)
    await putItem(item('owner given'), epoch, ACCOUNT).catch(() => undefined)
    let admitted = 0
    await collectionKeyPinStore.update(ACCOUNT, () => { admitted += 1; return new Map([['calendar-1', 'key-1']]) })
    expect(admitted).toBe(1)
    await _resetForTests()
    expect(await readMeta()).toBeNull()
    expect(await contentsAfterReload()).toEqual([])
  })

  it('stores a new key in an emptied database, so an item stored there opens after a reload', async () => {
    const { ensureFingerprint, ensureEncryptedEnvelope, putItem, contents, epoch } = await start()
    await browserCloses(DATABASE, { emptied: true })
    await ensureFingerprint(ACCOUNT, epoch)
    expect(await ensureEncryptedEnvelope(epoch)).toBe(true)
    await putItem(item('after'), epoch)
    expect(await contents()).toEqual(['after'])
    expect(await contentsAfterReload()).toEqual(['after'])
  })

  it.each([
    ['with the account epoch', true],
    ['without one', false],
  ])('never stores an item sealed with a key the emptied database does not hold, saved %s', async (_name, withEpoch) => {
    const { ensureFingerprint, ensureEncryptedEnvelope, putItem, contents, epoch } = await start()
    const saveEpoch = withEpoch ? epoch : undefined
    // The database is closed, emptied and used again while this item is being sealed.
    const encrypt = globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle)
    const meanwhile = vi.fn(async () => {
      await browserCloses(DATABASE, { emptied: true })
      await ensureFingerprint(ACCOUNT, epoch)
      expect(await ensureEncryptedEnvelope(epoch)).toBe(true)
    })
    vi.spyOn(globalThis.crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      const sealed = await encrypt(...args)
      await meanwhile()
      return sealed
    })
    await putItem(item('sealed with the old key'), saveEpoch)
    expect(meanwhile).toHaveBeenCalledTimes(1)
    expect(await storedCacheItems()).toEqual([])
    await putItem(item('sealed with the new key'), saveEpoch)
    expect(await contents()).toEqual(['sealed with the new key'])
  })

  it('stores no item in the cache of another account that another tab made after the database was emptied', async () => {
    const { putItem, epoch } = await start()
    await browserCloses(DATABASE, { emptied: true })
    vi.resetModules()
    const otherTab = await load()
    await otherTab.ensureFingerprint('account-b', otherTab.getAccountEpoch())
    expect(await otherTab.ensureEncryptedEnvelope(otherTab.getAccountEpoch())).toBe(true)
    await expect(putItem(item('of account a'), epoch)).rejects.toMatchObject({ name: 'AccountBoundaryChangedError' })
    expect(await storedCacheItems()).toEqual([])
  })

  it.each([
    'before the key is read',
    'after an item is encrypted',
  ] as const)('stores no returned change in the cache of another account that another tab signed in to %s', async (when) => {
    const { putKeptItems, epoch } = await start()
    await browserCloses(DATABASE)
    const expectSignedIn = await anotherTabSignsIn('account-b', when)
    // As when the cache was another account's before: this tab's account goes on, and the change stays kept.
    await expect(putKeptItems([item('of account a')], epoch, ACCOUNT)).rejects.toThrow('The local cache belongs to another account')
    expectSignedIn()
    expect(await storedCacheItems()).toEqual([])
  })

  it('stores no returned change when this tab\'s account ends meanwhile, and says it ended', async () => {
    const { putKeptItems, bumpAccountEpoch, epoch } = await start()
    const encrypt = globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle)
    vi.spyOn(globalThis.crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      const sealed = await encrypt(...args)
      bumpAccountEpoch()
      return sealed
    })
    await expect(putKeptItems([item('of account a')], epoch, ACCOUNT)).rejects.toMatchObject({ name: 'AccountBoundaryChangedError' })
    expect(await storedCacheItems()).toEqual([])
  })

  /** Core's check, on `cache`'s pins: refuses a key that is not the pinned one, or that another collection holds. */
  const keyCheck = (cache: Awaited<ReturnType<typeof load>>) => (fingerprint: string, collectionUid = 'calendar-1') => (
    cache.collectionKeyPinStore.update(ACCOUNT, (pins) => {
      const pinned = pins.get(collectionUid)
      if (pinned !== undefined && pinned !== fingerprint) throw new Error('changed key')
      if (pinned === undefined && [...pins.values()].includes(fingerprint)) throw new Error('shared key')
      return new Map(pinned === undefined ? [[collectionUid, fingerprint]] : [])
    })
  )

  /** Signed in, in a page that has not looked at the collection key an earlier page load pinned. */
  async function startWithStoredPin() {
    await keyCheck(await start())('key-1')
    vi.resetModules()
    const cache = await start()
    return { ...cache, admitKey: keyCheck(cache) }
  }

  it.each([
    ['', false],
    [' and the account signed out and in again', true],
  ])('refuses a changed collection key that an earlier page load pinned, after the connection was closed%s', async (_state, signsInAgain) => {
    const { clearAll, ensureFingerprint, bumpAccountEpoch, getAccountEpoch, admitKey } = await startWithStoredPin()
    await browserCloses(DATABASE)
    if (signsInAgain) {
      await clearAll()
      bumpAccountEpoch()
      await ensureFingerprint(ACCOUNT, getAccountEpoch())
    }
    await expect(admitKey('key-2')).rejects.toThrow('changed key')
    await admitKey('key-1')
  })

  /** The browser aborts the transaction that runs when it closes the connection. */
  function nextTransactionAborts() {
    const { transaction } = IDBDatabase.prototype
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(function (this: IDBDatabase, ...args) {
      const tx = transaction.apply(this, args)
      tx.abort()
      return tx
    })
  }

  it.each([
    ['ran while the connection was closed', async () => { nextTransactionAborts() }, async () => { await browserCloses(DATABASE) }],
    ['could not open the database again', async () => { await browserCloses(DATABASE); nextOpenThrows(DATABASE) }, async () => undefined],
  ])('checks collection keys against the stored pins again after a check that %s', async (_state, before, after) => {
    const { admitKey } = await startWithStoredPin()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await before()
    // This check has only the page's own pins, so collections still load.
    await admitKey('key-of-calendar-2', 'calendar-2')
    expect(warn).toHaveBeenCalledTimes(1)
    await after()
    await expect(admitKey('key-2')).rejects.toThrow('changed key')
    await expect(admitKey('another-key', 'calendar-2')).rejects.toThrow('changed key')
    await admitKey('key-1')
  })

  it('goes on refusing a key that two collections share after the stored pins are read again', async () => {
    const { admitKey } = await startWithStoredPin()
    await browserCloses(DATABASE)
    nextOpenThrows(DATABASE)
    // The stored pin of calendar-1 cannot be read, so calendar-2 is the first to show its key.
    await admitKey('key-1', 'calendar-2')
    await expect(admitKey('key-1')).rejects.toThrow('shared key')
    await admitKey('key-3', 'calendar-3')
    await expect(admitKey('key-1')).rejects.toThrow('changed key')
    await expect(admitKey('key-1', 'calendar-2')).rejects.toThrow('shared key')
    await expect(admitKey('key-2')).rejects.toThrow('changed key')
  })

  it('takes no offline copy whose collection key differs from the one this page has seen', async () => {
    const { ensureFingerprint, requireStoredPins, epoch, ...cache } = await start()
    await keyCheck({ ensureFingerprint, requireStoredPins, ...cache })('key-1')
    await browserCloses(DATABASE, { emptied: true })
    vi.resetModules()
    const otherTab = await start()
    await keyCheck(otherTab)('key-2')
    await expect(requireStoredPins(ACCOUNT, new Map([['calendar-1', 'key-2']]))).rejects.toThrow('changed collection pin')
    await expect(otherTab.requireStoredPins(ACCOUNT, new Map([['calendar-1', 'key-2']]))).resolves.toBeUndefined()
  })

  it('refuses a changed collection key after the database that held its pin was emptied', async () => {
    const { ensureFingerprint, epoch, ...cache } = await start()
    const admitKey = keyCheck({ ensureFingerprint, ...cache })
    await admitKey('key-1')
    await browserCloses(DATABASE, { emptied: true })
    await ensureFingerprint(ACCOUNT, epoch)
    await expect(admitKey('key-2')).rejects.toThrow('changed key')
    await admitKey('key-1')
  })

  it('keeps the key in memory when the stored one cannot be read after a close', async () => {
    const { ensureEncryptedEnvelope, putItem, contents, epoch } = await start()
    await putItem(item('before'), epoch)
    await browserCloses(DATABASE)
    nextOpenThrows(DATABASE)
    expect(await ensureEncryptedEnvelope(epoch, ACCOUNT)).toBe(false)
    expect(await contents()).toEqual(['before'])
    expect(await ensureEncryptedEnvelope(epoch, ACCOUNT)).toBe(true)
    await putItem(item('after'), epoch)
    expect(await contentsAfterReload()).toEqual(['after'])
  })

  it('is not claimed for the old account when the account changes while the database opens again', async () => {
    const { ensureFingerprint, putItem, readMeta, bumpAccountEpoch, epoch } = await start()
    await browserCloses(DATABASE, { emptied: true })
    const changeAccount = vi.fn(() => { bumpAccountEpoch() })
    whenNextOpens(DATABASE, changeAccount)
    await expect(ensureFingerprint(ACCOUNT, epoch)).rejects.toMatchObject({ name: 'AccountBoundaryChangedError' })
    expect(changeAccount).toHaveBeenCalledTimes(1)
    await expect(putItem(item('of the old account'), epoch, ACCOUNT)).rejects.toMatchObject({ name: 'AccountBoundaryChangedError' })
    expect(await readMeta()).toBeNull()
  })
})

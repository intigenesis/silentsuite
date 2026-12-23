/**
 * Closes a page's IndexedDB connections as a browser does while the page is open: when site data is
 * cleared, or when the process that holds the databases ends. The connection is closed first, so
 * later transactions on it throw, and then told so by its `close` event.
 */
import { forceCloseDatabase } from 'fake-indexeddb'
import { expect, vi } from 'vitest'

export type StoreDatabase =
  | 'silentsuite-data-cache'
  | 'silentsuite-kept-changes'
  | 'silentsuite-offline-queue'
  | 'silentsuite-secure'

interface TrackedConnection {
  name: string
  db: IDBDatabase
  open: boolean
}

let connections: TrackedConnection[] = []
let opens: string[] = []
let beforeNextOpen: { name: string; run: () => void } | null = null
let failingOpen: string | null = null
let untrack: (() => void) | null = null

/** Records every connection opened from now on. Call it before each test, and `stopTracking` after it. */
export function trackConnections(): void {
  stopTracking()
  const factory = Object.getPrototypeOf(indexedDB) as IDBFactory
  const realOpen = factory.open
  factory.open = function open(this: IDBFactory, name: string, version?: number) {
    opens.push(name)
    if (failingOpen === name) {
      failingOpen = null
      throw new DOMException('The open failed', 'UnknownError')
    }
    const request = realOpen.call(this, name, version)
    request.addEventListener('success', () => {
      const db = request.result
      const connection: TrackedConnection = { name, db, open: true }
      const close = db.close.bind(db)
      db.close = () => { connection.open = false; close() }
      connections.push(connection)
      if (beforeNextOpen?.name !== name) return
      const { run } = beforeNextOpen
      beforeNextOpen = null
      run()
    })
    return request
  }
  untrack = () => { factory.open = realOpen }
}

export function stopTracking(): void {
  untrack?.()
  untrack = null
  connections = []
  opens = []
  beforeNextOpen = null
  failingOpen = null
}

/** How many times this database was opened, or its opening tried, since `trackConnections`. */
export function openCount(name: StoreDatabase): number {
  return opens.filter((opened) => opened === name).length
}

/** Runs `run` when the next connection to `name` opens, before the module that asked for it sees it. */
export function whenNextOpens(name: StoreDatabase, run: () => void): void {
  beforeNextOpen = { name, run }
}

/** The next `indexedDB.open` of `name` throws, as a browser whose database process is gone may. */
export function nextOpenThrows(name: StoreDatabase): void {
  failingOpen = name
}

const openConnections = (name: string) => connections.filter((connection) => connection.name === name && connection.open)

function forceClose(connection: TrackedConnection): void {
  connection.open = false
  // The published type names the constructor; the function takes a connection.
  forceCloseDatabase(connection.db as unknown as typeof IDBDatabase)
}

function deleteDatabase(name: StoreDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
    // Work the page left running opened it again meanwhile: the browser closes that connection too.
    request.onblocked = () => { for (const connection of openConnections(name)) forceClose(connection) }
  })
}

/**
 * The browser closes the page's connections to each named database, and with `emptied` deletes the
 * database as clearing site data does. Resolves the closed connections once each `close` event ran.
 * Throws when a database has no open connection, so no test passes without the close it is about.
 */
export async function browserCloses(names: StoreDatabase | readonly StoreDatabase[], { emptied = false } = {}): Promise<IDBDatabase[]> {
  const closed: IDBDatabase[] = []
  for (const name of typeof names === 'string' ? [names] : names) {
    const open = openConnections(name)
    if (open.length === 0) throw new Error(`${name} has no open connection to close`)
    for (const connection of open) {
      await new Promise<void>((resolve) => {
        connection.db.addEventListener('close', () => resolve())
        forceClose(connection)
      })
      closed.push(connection.db)
    }
    if (emptied) await deleteDatabase(name)
  }
  return closed
}

function openLocalCache(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('silentsuite-data-cache')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** The local cache's records as stored, opened with no key. */
async function storedCacheRows(store: 'items' | 'meta' | 'crypto' | 'collections'): Promise<unknown[]> {
  const db = await openLocalCache()
  const rows = await new Promise<unknown[]>((resolve, reject) => {
    const request = db.transaction(store).objectStore(store).getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  db.close()
  return rows
}

export const storedCacheItems = () => storedCacheRows('items')

/**
 * `account` signed in in another tab before this tab saves: the local cache, which must exist, holds
 * its item, key and list key fingerprint. Resolves a check that they are all still there.
 */
export async function anotherAccountOwnsCache(account: string): Promise<() => Promise<void>> {
  const algorithm = { name: 'AES-GCM', iv: crypto.getRandomValues(new Uint8Array(12)) }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const sealed = await crypto.subtle.encrypt(algorithm, key, new TextEncoder().encode('their text'))
  const item = { itemUid: 'their-item', collectionType: 'calendar', collectionUid: 'their-list', iv: [1], ct: [2], lastModified: 3 }
  const meta = { accountFingerprint: account, cacheSchemaVersion: 5, lastInvalidatedAt: null }
  const pin = { collectionUid: 'their-list', account, fingerprint: 'their-pin' }
  const db = await openLocalCache()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['items', 'meta', 'crypto', 'collections'], 'readwrite')
    for (const store of Array.from(tx.objectStoreNames)) tx.objectStore(store).clear()
    tx.objectStore('items').put(item)
    tx.objectStore('meta').put(meta, 'singleton')
    tx.objectStore('crypto').put(key, 'envelope-key')
    tx.objectStore('collections').put(pin)
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
  })
  db.close()
  return async () => {
    expect(await storedCacheRows('items')).toEqual([item])
    expect(await storedCacheRows('meta')).toEqual([meta])
    expect(await storedCacheRows('collections')).toEqual([pin])
    const keys = await storedCacheRows('crypto') as CryptoKey[]
    expect(keys).toHaveLength(1)
    expect(new TextDecoder().decode(await crypto.subtle.decrypt(algorithm, keys[0]!, sealed))).toBe('their text')
  }
}

/**
 * Another tab signs in to `account` while this tab saves: just before this tab next reads the local
 * cache's key, or once it has encrypted an item for it. The cache is that account's then, with its
 * own key. Resolves a check that it happened.
 */
export async function anotherTabSignsIn(account: string, when: 'before the key is read' | 'after an item is encrypted'): Promise<() => void> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const otherTab = await openLocalCache()
  const { transaction } = IDBDatabase.prototype
  // Its transaction is created at that moment, so whatever this tab asks for next waits for it.
  const signIn = vi.fn(() => {
    const tx = transaction.call(otherTab, ['items', 'meta', 'crypto'], 'readwrite')
    tx.objectStore('items').clear()
    tx.objectStore('meta').put({ accountFingerprint: account, cacheSchemaVersion: 5, lastInvalidatedAt: null }, 'singleton')
    tx.objectStore('crypto').put(key, 'envelope-key')
    otherTab.close()
  })
  if (when === 'before the key is read') {
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, ...args) {
      if (args[1] === 'readonly' && [args[0]].flat().includes('crypto')) {
        spy.mockRestore()
        signIn()
      }
      return transaction.apply(this, args)
    })
  } else {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
      const sealed = await encrypt(...args)
      signIn()
      return sealed
    })
  }
  return () => expect(signIn).toHaveBeenCalledTimes(1)
}

/** Closes what a test left open, without a `close` event, and deletes the databases. */
export async function removeDatabases(names: readonly StoreDatabase[]): Promise<void> {
  for (const connection of connections) if (connection.open) connection.db.close()
  for (const name of names) await deleteDatabase(name)
}

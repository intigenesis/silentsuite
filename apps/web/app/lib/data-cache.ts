/**
 * Encrypted local storage for offline edits — IndexedDB-backed values.
 *
 * Holds the browser-local AES-GCM envelope key, the account fingerprint meta
 * record, the sealed offline-queue payload helpers, and the encrypted replay
 * payloads of content-free queued updates (the `items` store). Item content is
 * decrypted at the public call boundary but encrypted before it reaches
 * IndexedDB; PIM content is never stored as raw iCal/vCard/vTodo text.
 *
 * SCOPE: This module follows the same raw-IDB pattern as `secure-storage.ts`
 * and `offline-queue.ts` — no `idb` / Dexie dependency.
 *
 * AT-REST ENCRYPTION: item content writes are skipped until the encrypted
 * envelope is ready.
 *
 * The `collections` store holds collection key pins (see
 * `collectionKeyPinStore`): one fingerprint of each collection's key, keyed by
 * collection UID and tagged with the account. It is read on every collection
 * listing and fetch, so it must not be removed as unused. Unlike the rest of
 * this database, pins survive logout; another account's pins, and rows that
 * older builds left there, are removed when `ensureFingerprint` runs.
 */
import { logger } from '@/app/lib/logger'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { updateWebSyncRows, type Observed, type WebSyncRow } from './web-sync-context'
import { withAccountStorageGuard } from '@/app/lib/account-storage-guard'
import { updateActivityRecord, type ActivityCode, type ActivityLog } from './activity-log'
import { DISPLAY_VERSION, MS_PER_HOUR } from './constants'
import type { CollectionKeyPinStore } from '@silentsuite/core'

export type CollectionTypeKey = 'calendar' | 'tasks' | 'contacts' | 'notes' | 'preferences'

export interface CachedItem {
  itemUid: string
  collectionType: CollectionTypeKey
  collectionUid: string
  /** Already-decrypted iCal / vCard / vTodo string */
  content: string
  /** Last time we wrote this record to the cache (ms epoch) */
  lastModified: number
}

interface StoredItem {
  itemUid: string
  collectionType: CollectionTypeKey
  collectionUid: string
  /** AES-GCM IV bytes */
  iv: number[]
  /** AES-GCM ciphertext bytes */
  ct: number[]
  lastModified: number
}

export interface CacheMeta {
  /** Hash or username of the Etebase account this cache belongs to */
  accountFingerprint: string | null
  /** Schema version of the cache; bumped when shapes change to force re-sync */
  cacheSchemaVersion: number
  /** Last time the cache was wholesale invalidated (logout, schema bump) */
  lastInvalidatedAt: number | null
}

interface StoredCollectionKeyPin {
  collectionUid: string
  /** The `CacheMeta.accountFingerprint` of the account that pinned it. */
  account: string
  fingerprint: string
}

/** Bumped on shape changes to the cached records. */
export const CACHE_SCHEMA_VERSION = 5

const DB_NAME = 'silentsuite-data-cache'
const DB_VERSION = 5
const STORE_ITEMS = 'items'
const STORE_COLLECTIONS = 'collections'
const STORE_META = 'meta'
const STORE_CRYPTO = 'crypto'

const META_KEY = 'singleton'
const ENVELOPE_KEY = 'envelope-key'

let dbPromise: Promise<IDBDatabase> | null = null
let encryptedCacheAvailableForTests: boolean | null = null
let envelopeKey: CryptoKey | null = null
let envelopeReady = false
/**
 * The account the in-memory envelope key belongs to, as the cache's meta named it in the transaction
 * that read or stored the key; null when that is not known. Only that account's key is put back
 * (restoreEnvelopeKey), and a note writer loads its own account's key instead of another's.
 */
let envelopeOwner: string | null = null
/**
 * The account this tab last confirmed the cache belongs to (ensureFingerprint), and the account
 * epoch it did so in. A seal falls back to the in-memory envelope key only for that account, in
 * that epoch (restoreEnvelopeKey).
 */
let cacheOwner: { accountFingerprint: string; accountEpoch: number } | null = null
/** How many connections the browser closed in this page. */
let closedConnections = 0
/**
 * `closedConnections` as it was before the in-memory envelope key was last read from the database or
 * stored in it. Once they differ, the database may be a new one that does not hold that key.
 */
let envelopeCheckedAt = 0

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function hasWebCrypto(): boolean {
  return Boolean(globalThis.crypto?.subtle && globalThis.crypto?.getRandomValues)
}

function hasEncryptedCacheEnvelope(): boolean {
  if (encryptedCacheAvailableForTests !== null) {
    return encryptedCacheAvailableForTests && envelopeKey !== null
  }
  return hasWebCrypto() && envelopeReady && envelopeKey !== null
}

/** Whether the database still is the one the in-memory envelope key was read from or stored in. */
function envelopeChecked(): boolean {
  return envelopeCheckedAt === closedConnections
}

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  // As in offline-queue.ts: a connection that did not open, or that the browser closed (site data
  // cleared, or its database process ended), is not kept, so the next call opens a new one.
  const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = (event) => {
      const db = request.result
      // v5 stores item content as ciphertext and reintroduces the crypto key
      // store after the v4 rollback. Wipe earlier local-cache schemas rather
      // than trying to reinterpret plaintext/v3 crypto records.
      if (event.oldVersion > 0 && event.oldVersion < 5) {
        for (const storeName of [STORE_ITEMS, STORE_COLLECTIONS, STORE_META, STORE_CRYPTO]) {
          if (db.objectStoreNames.contains(storeName)) db.deleteObjectStore(storeName)
        }
      }
      if (!db.objectStoreNames.contains(STORE_ITEMS)) {
        const items = db.createObjectStore(STORE_ITEMS, { keyPath: 'itemUid' })
        items.createIndex('byCollectionType', 'collectionType', { unique: false })
        items.createIndex('byCollectionUid', 'collectionUid', { unique: false })
      }
      if (!db.objectStoreNames.contains(STORE_COLLECTIONS)) {
        db.createObjectStore(STORE_COLLECTIONS, { keyPath: 'collectionUid' })
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META)
      }
      if (!db.objectStoreNames.contains(STORE_CRYPTO)) {
        db.createObjectStore(STORE_CRYPTO)
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onclose = () => {
        if (dbPromise !== opening) return
        dbPromise = null
        // The database may have been emptied too: its key is looked up again before the next write
        // (envelopeChecked).
        closedConnections += 1
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
  })
  dbPromise = opening
  opening.catch(() => { if (dbPromise === opening) dbPromise = null })
  return opening
}

function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDB().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName, mode)
        const store = tx.objectStore(storeName)
        const req = fn(store)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      }),
  )
}

/** An envelope key and the account it belongs to, null when that is not known. */
interface OwnedEnvelopeKey<Key = CryptoKey> { key: Key; owner: string | null }

/** The stored envelope key and the account the cache's meta names, read in one transaction. */
async function readStoredEnvelope(): Promise<OwnedEnvelopeKey<CryptoKey | null>> {
  try {
    const db = await openDB()
    return await new Promise<OwnedEnvelopeKey<CryptoKey | null>>((resolve, reject) => {
      const tx = db.transaction([STORE_CRYPTO, STORE_META], 'readonly')
      const keyReq = tx.objectStore(STORE_CRYPTO).get(ENVELOPE_KEY)
      const metaReq = tx.objectStore(STORE_META).get(META_KEY)
      keyReq.onerror = () => reject(keyReq.error)
      metaReq.onerror = () => reject(metaReq.error)
      metaReq.onsuccess = () => resolve({
        key: (keyReq.result as CryptoKey | undefined) ?? null,
        owner: (metaReq.result as CacheMeta | undefined)?.accountFingerprint ?? null,
      })
    })
  } catch (err) {
    logger.warn('[data-cache] encrypted envelope key read failed', err)
    throw err
  }
}

/** The stored envelope key; with `owner`, null unless the cache belongs to that account. */
async function getStoredEnvelopeKey(owner?: string | null): Promise<CryptoKey | null> {
  const stored = await readStoredEnvelope()
  return owner && stored.owner !== owner ? null : stored.key
}

/**
 * The account whose note text `associatedData` binds (`<fingerprint>|notes|<itemUid>`), null for any
 * other binding. Note text is sealed and opened with that account's stored key only: another tab may
 * have signed in to another account since, whose key is in the store now.
 */
function noteOwner(associatedData: string): string | null {
  return /^([^|]+)\|notes\|/.exec(associatedData)?.[1] ?? null
}

/** Stores `key` unless one is stored; resolves the stored one, and the account it belongs to. */
async function putStoredEnvelopeKey(key: CryptoKey, accountEpoch?: number, owner?: string): Promise<OwnedEnvelopeKey> {
  if (accountEpoch === undefined) {
    const db = await openDB()
    return new Promise<OwnedEnvelopeKey>((resolve, reject) => {
      const tx = db.transaction(STORE_CRYPTO, 'readwrite')
      const store = tx.objectStore(STORE_CRYPTO)
      const getReq = store.get(ENVELOPE_KEY)
      let adopted = key
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        reject(error)
      }
      getReq.onsuccess = () => {
        const existing = getReq.result as CryptoKey | undefined
        if (existing) adopted = existing
        else store.put(key, ENVELOPE_KEY)
      }
      getReq.onerror = () => fail(getReq.error)
      tx.oncomplete = () => {
        if (settled) return
        settled = true
        resolve({ key: adopted, owner: null })
      }
      tx.onerror = () => fail(tx.error)
      tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
    })
  }
  const expectedFingerprint = owner ?? (await getMeta())?.accountFingerprint
  assertCurrentAccountEpoch(accountEpoch)
  if (!expectedFingerprint) throw new AccountBoundaryChangedError()
  const db = await openDB()
  assertCurrentAccountEpoch(accountEpoch)
  return new Promise<OwnedEnvelopeKey>((resolve, reject) => {
    const tx = db.transaction([STORE_CRYPTO, STORE_META], 'readwrite')
    const cryptoStore = tx.objectStore(STORE_CRYPTO)
    const metaStore = tx.objectStore(STORE_META)
    const metaReq = metaStore.get(META_KEY)
    let settled = false
    let adopted = key
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const abortForBoundary = () => {
      fail(new AccountBoundaryChangedError())
      try { tx.abort() } catch { /* transaction already finished */ }
    }
    metaReq.onsuccess = () => {
      if ((metaReq.result as CacheMeta | undefined)?.accountFingerprint !== expectedFingerprint) {
        abortForBoundary()
        return
      }
      const existingReq = cryptoStore.get(ENVELOPE_KEY)
      existingReq.onsuccess = () => {
        const existing = existingReq.result as CryptoKey | undefined
        if (existing) adopted = existing
        else cryptoStore.put(key, ENVELOPE_KEY)
        const commitGuard = metaStore.get(META_KEY)
        commitGuard.onsuccess = () => {
          try { assertCurrentAccountEpoch(accountEpoch) } catch { abortForBoundary() }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      existingReq.onerror = () => fail(existingReq.error)
    }
    metaReq.onerror = () => fail(metaReq.error)
    tx.oncomplete = () => {
      if (settled) return
      settled = true
      resolve({ key: adopted, owner: expectedFingerprint })
    }
    tx.onerror = () => fail(tx.error)
    tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
  })
}

/**
 * Ensure the encrypted cache envelope is ready for this browser session.
 * Returns false instead of throwing so cache enablement always fails closed.
 * With `owner`, only that account's key is ready: another account's is neither used nor adopted, and
 * none is stored in another account's cache (AccountBoundaryChangedError).
 * After the browser closed the database, the stored key is looked up again, and a new one is made
 * when it is gone: nothing is written under a key that a reload would not find.
 */
export async function ensureEncryptedEnvelope(accountEpoch?: number, owner?: string): Promise<boolean> {
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  if (!hasWebCrypto()) {
    envelopeKey = null
    envelopeReady = false
    envelopeOwner = null
    return false
  }

  const inMemory = envelopeKey !== null && envelopeReady && (!owner || envelopeOwner === owner)
  if (inMemory && envelopeChecked()) return true

  const checkedAt = closedConnections
  try {
    const stored = await readStoredEnvelope()
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    if (stored.key && (!owner || stored.owner === owner)) {
      envelopeKey = stored.key
      envelopeReady = true
      envelopeOwner = accountEpoch === undefined ? null : stored.owner
      envelopeCheckedAt = checkedAt
      return true
    }

    const generated = await globalThis.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    )
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    const adopted = await putStoredEnvelopeKey(generated, accountEpoch, owner)
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    envelopeKey = adopted.key
    envelopeReady = true
    envelopeOwner = adopted.owner
    envelopeCheckedAt = checkedAt
    return true
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) throw err
    logger.warn('[data-cache] encrypted envelope unavailable', err)
    // After a close the key in memory still opens what this page stored; the next call looks again.
    if (inMemory) return false
    envelopeKey = null
    envelopeReady = false
    envelopeOwner = null
    return false
  }
}

/**
 * Read-only access for the Android Background refresh: use the envelope key already stored for
 * `accountFingerprint`'s cache. It never generates, stores or adopts a key and never seeds the
 * cache's account record; false when there is no key or the cache belongs to another account.
 */
export async function openStoredEnvelope(accountFingerprint: string, accountEpoch: number): Promise<boolean> {
  assertCurrentAccountEpoch(accountEpoch)
  if (!hasWebCrypto()) return false
  const checkedAt = closedConnections
  try {
    const meta = await readMeta()
    const key = meta?.accountFingerprint === accountFingerprint ? await getStoredEnvelopeKey() : null
    assertCurrentAccountEpoch(accountEpoch)
    if (!key) return false
    envelopeKey = key
    envelopeReady = true
    envelopeCheckedAt = checkedAt
    return true
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) throw err
    return false
  }
}

async function encryptContent(content: string): Promise<{ iv: number[]; ct: number[] }> {
  if (!envelopeKey) throw new Error('Encrypted cache envelope is unavailable')
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(iv)
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    envelopeKey,
    encoder.encode(content),
  )
  return {
    iv: Array.from(iv),
    ct: Array.from(new Uint8Array(encrypted)),
  }
}

/**
 * Puts this tab's in-memory envelope key back when the stored one is gone, as
 * another tab's session end deletes it while this tab is still signed in, and
 * resolves the key to seal with: the stored one, when another tab put one back
 * first. Only for the caller's account epoch, in which this tab confirmed the
 * cache's account, only for a key this tab loaded or made for that account (a
 * tab signed out and signed in as another account keeps the first account's key
 * in memory), and only while the cache's meta still names that account;
 * the check and the put share one transaction, which aborts when the epoch
 * moves before it commits. Only for that account's note text, and only when the
 * caller asks (sealQueuePayload's `putKeyBack`): the held-text writer does, while
 * that account's session-ended record says its session ended here, as held note
 * text is the one write an ended session's queue still takes; an ordinary note
 * save, which that queue refuses, does not. Null when no key may be
 * put back, as a seal with no stored key answers; putStoredEnvelopeKey throws
 * there instead, as a new key's setup must.
 */
async function restoreEnvelopeKey(accountEpoch: number | undefined, associatedData: string): Promise<CryptoKey | null> {
  const key = envelopeKey
  const owner = cacheOwner
  if (accountEpoch === undefined || !key || !envelopeReady || owner?.accountEpoch !== accountEpoch) return null
  if (envelopeOwner !== owner.accountFingerprint) return null
  if (!associatedData.startsWith(`${owner.accountFingerprint}|notes|`)) return null
  const db = await openDB()
  return new Promise<CryptoKey | null>((resolve, reject) => {
    const tx = db.transaction([STORE_CRYPTO, STORE_META], 'readwrite')
    const cryptoStore = tx.objectStore(STORE_CRYPTO)
    const metaStore = tx.objectStore(STORE_META)
    const metaReq = metaStore.get(META_KEY)
    let settled = false
    let adopted: CryptoKey | null = null
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    metaReq.onsuccess = () => {
      // The cache is another account's now, or no account's: this tab's key is not put there.
      if ((metaReq.result as CacheMeta | undefined)?.accountFingerprint !== owner.accountFingerprint) return
      const existingReq = cryptoStore.get(ENVELOPE_KEY)
      existingReq.onsuccess = () => {
        const existing = existingReq.result as CryptoKey | undefined
        adopted = existing ?? key
        if (!existing) cryptoStore.put(key, ENVELOPE_KEY)
        const commitGuard = metaStore.get(META_KEY)
        commitGuard.onsuccess = () => {
          try {
            assertCurrentAccountEpoch(accountEpoch)
          } catch {
            fail(new AccountBoundaryChangedError())
            try { tx.abort() } catch { /* transaction already finished */ }
          }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      existingReq.onerror = () => fail(existingReq.error)
    }
    metaReq.onerror = () => fail(metaReq.error)
    tx.oncomplete = () => {
      if (settled) return
      settled = true
      resolve(adopted)
    }
    tx.onerror = () => fail(tx.error)
    tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
  })
}

/**
 * Seal offline-queue custody (#744 K4) under the freshly re-read stored
 * envelope key, with the record identity as AES-GCM associated data. When no
 * stored key exists, it returns null, unless the caller passes `putKeyBack`, as
 * only the held note-text writer does, and it resolves true: then it seals note
 * text with this tab's in-memory key and puts that key back, as
 * restoreEnvelopeKey allows. It is asked only when no key is stored, after the
 * end that deleted the key wrote its session-ended record. A key-read error
 * throws to the caller. Note text is sealed only while the cache belongs to the
 * account it is bound to (noteOwner); null otherwise, as when no key is stored.
 */
export async function sealQueuePayload(
  plaintext: string,
  associatedData: string,
  accountEpoch?: number,
  options?: { putKeyBack?: () => Promise<boolean> },
): Promise<{ iv: number[]; ct: number[] } | null> {
  if (!hasWebCrypto()) return null
  const stored = await getStoredEnvelopeKey(noteOwner(associatedData))
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  const putKeyBack = !stored && options?.putKeyBack ? await options.putKeyBack() : false
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  const key = stored ?? (putKeyBack ? await restoreEnvelopeKey(accountEpoch, associatedData) : null)
  if (!key) return null
  const iv = new Uint8Array(12)
  globalThis.crypto.getRandomValues(iv)
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(associatedData) },
    key,
    encoder.encode(plaintext),
  )
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  return { iv: Array.from(iv), ct: Array.from(new Uint8Array(encrypted)) }
}

export type OpenedQueuePayload =
  | { kind: 'opened'; plaintext: string; resealed: { iv: number[]; ct: number[] } | null }
  | { kind: 'not-ready' }
  | { kind: 'unreadable' }

async function tryOpen(key: CryptoKey, iv: number[], ct: number[], associatedData: string): Promise<string | null> {
  try {
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Uint8Array.from(iv), additionalData: encoder.encode(associatedData) },
      key,
      Uint8Array.from(ct),
    )
    return decoder.decode(plain)
  } catch {
    return null
  }
}

/**
 * Open offline-queue custody (#744 K3) with a freshly re-read stored key and
 * the in-memory key. When only an old in-memory key opens it, the identical
 * plaintext is re-sealed under the stored key for the caller to CAS back.
 * No usable key is `not-ready` (keep pending); keys that all fail are
 * `unreadable` (hold the ciphertext, never drop it). Another account's key,
 * stored or in memory, neither opens nor re-seals note text (noteOwner): it is
 * no usable key, so the text stays pending instead of being held as unreadable.
 */
export async function openQueuePayload(
  sealed: { iv: unknown; ct: unknown } | undefined,
  associatedData: string,
  accountEpoch?: number,
): Promise<OpenedQueuePayload> {
  if (!hasWebCrypto()) return { kind: 'not-ready' }
  if (!sealed || !Array.isArray(sealed.iv) || !Array.isArray(sealed.ct)) return { kind: 'unreadable' }
  const iv = sealed.iv as number[]
  const ct = sealed.ct as number[]
  const owner = noteOwner(associatedData)
  const inMemory = owner && envelopeOwner && envelopeOwner !== owner ? null : envelopeKey
  let stored: CryptoKey | null
  try {
    stored = await getStoredEnvelopeKey(owner)
  } catch {
    return { kind: 'not-ready' }
  }
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  if (!inMemory && !stored) return { kind: 'not-ready' }
  if (stored) {
    const plaintext = await tryOpen(stored, iv, ct, associatedData)
    if (plaintext !== null) return { kind: 'opened', plaintext, resealed: null }
  }
  if (inMemory) {
    const plaintext = await tryOpen(inMemory, iv, ct, associatedData)
    if (plaintext !== null) {
      if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
      const resealed = stored ? await sealQueuePayload(plaintext, associatedData, accountEpoch) : null
      return { kind: 'opened', plaintext, resealed }
    }
  }
  return { kind: 'unreadable' }
}

/**
 * Whether the stored envelope key opens offline-queue custody sealed under
 * `associatedData`. One sealed with a key that a session end deleted since does
 * not: queued after that end, it would open nowhere once the tab that sealed it
 * is gone. Only the answer leaves this function.
 */
export async function storedEnvelopeKeyOpens(sealed: { iv: number[]; ct: number[] }, associatedData: string): Promise<boolean> {
  if (!hasWebCrypto()) return false
  const stored = await getStoredEnvelopeKey(noteOwner(associatedData))
  return stored !== null && await tryOpen(stored, sealed.iv, sealed.ct, associatedData) !== null
}

/** Lowercase-hex SHA-256 of a JSON canonical form. Keep content digests inside sealed payloads. */
export async function sealedPayloadDigest(parts: readonly unknown[]): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts)))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function decryptStoredItem(item: StoredItem): Promise<CachedItem> {
  if (!envelopeKey) throw new Error('Encrypted cache envelope is unavailable')
  if (!Array.isArray(item.iv) || !Array.isArray(item.ct)) {
    throw new Error('Encrypted cache record is malformed')
  }
  const decrypted = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Uint8Array.from(item.iv) },
    envelopeKey,
    Uint8Array.from(item.ct),
  )
  return {
    itemUid: item.itemUid,
    collectionType: item.collectionType,
    collectionUid: item.collectionUid,
    content: decoder.decode(decrypted),
    lastModified: item.lastModified,
  }
}

async function toStoredItem(item: CachedItem): Promise<StoredItem> {
  const encrypted = await encryptContent(item.content)
  return {
    itemUid: item.itemUid,
    collectionType: item.collectionType,
    collectionUid: item.collectionUid,
    iv: encrypted.iv,
    ct: encrypted.ct,
    lastModified: item.lastModified,
  }
}

// ── Items ──

/**
 * Read all cached items for a collection type.
 * Returns an empty array if the cache is empty, unavailable, or undecryptable.
 */
export async function getItemsByType(type: CollectionTypeKey): Promise<CachedItem[]> {
  if (!hasEncryptedCacheEnvelope()) return []
  try {
    const db = await openDB()
    const records = await new Promise<StoredItem[]>((resolve, reject) => {
      const tx = db.transaction(STORE_ITEMS, 'readonly')
      const idx = tx.objectStore(STORE_ITEMS).index('byCollectionType')
      const req = idx.getAll(type)
      req.onsuccess = () => resolve((req.result as StoredItem[]) ?? [])
      req.onerror = () => reject(req.error)
    })

    const items: CachedItem[] = []
    for (const record of records) {
      try {
        items.push(await decryptStoredItem(record))
      } catch (err) {
        logger.warn('[data-cache] cached item decrypt failed', { name: err instanceof Error ? err.name : 'Error' })
      }
    }
    return items
  } catch (err) {
    logger.warn('[data-cache] getItemsByType failed', err)
    return []
  }
}

/** `keyCheckedAt` is `envelopeCheckedAt` as it was when the item was sealed. */
async function commitItemPut(item: StoredItem, keyCheckedAt: number, accountEpoch: number | undefined, rethrow = false, owner?: string): Promise<void> {
  // The database was closed since the item's key was read from it, so it may not hold that key.
  const assertSameDatabase = () => {
    if (keyCheckedAt !== closedConnections) throw new Error('The local cache was closed while an item was being stored')
  }
  try {
    if (accountEpoch === undefined) {
      const db = await openDB()
      assertSameDatabase()
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_ITEMS, 'readwrite')
        tx.objectStore(STORE_ITEMS).put(item)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      return
    }

    const expectedFingerprint = owner ?? (await getMeta())?.accountFingerprint
    assertCurrentAccountEpoch(accountEpoch)
    if (!expectedFingerprint) throw new AccountBoundaryChangedError()
    const db = await openDB()
    assertCurrentAccountEpoch(accountEpoch)
    assertSameDatabase()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ITEMS, STORE_META], 'readwrite')
      const itemStore = tx.objectStore(STORE_ITEMS)
      const metaReq = tx.objectStore(STORE_META).get(META_KEY)
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        reject(error)
      }
      const abortForBoundary = () => {
        fail(new AccountBoundaryChangedError())
        try { tx.abort() } catch { /* transaction already finished */ }
      }
      metaReq.onsuccess = () => {
        const currentFingerprint = (metaReq.result as CacheMeta | undefined)?.accountFingerprint
        if (currentFingerprint !== expectedFingerprint) {
          abortForBoundary()
          return
        }
        itemStore.put(item)
        const commitGuard = itemStore.get('__account-epoch-commit-guard__')
        commitGuard.onsuccess = () => {
          try {
            assertCurrentAccountEpoch(accountEpoch)
          } catch {
            abortForBoundary()
          }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      metaReq.onerror = () => fail(metaReq.error)
      tx.oncomplete = () => {
        if (settled) return
        settled = true
        resolve()
      }
      tx.onerror = () => fail(tx.error)
      tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
    })
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError || rethrow) throw err
    logger.warn('[data-cache] putItem failed', err)
  }
}

/**
 * The display copies of `itemUids`, opened with the stored envelope key (or the
 * in-memory one when none is stored), for keeping at a session end (#1267).
 * Never generates a key; a copy that does not open is left out, and so is every
 * copy while the cache belongs to another account. Null when the cache's
 * account could not be read, or the stored key could not be read, even a
 * second time, and none is in memory.
 */
export async function readItemsForKeeping(itemUids: ReadonlySet<string>, accountFingerprint: string): Promise<CachedItem[] | null> {
  if (itemUids.size === 0 || !hasWebCrypto()) return []
  // A copy cached for another account, even of an item both can open, is never kept for this one.
  const readOwner = () => withStore(STORE_META, 'readonly', (store) => store.get(META_KEY)).then((meta) => ({ meta: meta as CacheMeta | undefined }), () => null)
  const owner = await readOwner()
  if (!owner) return null
  if (owner.meta?.accountFingerprint !== accountFingerprint) return []
  const readStoredKey = () => getStoredEnvelopeKey().then((stored) => ({ stored }), () => null)
  const read = await readStoredKey() ?? await readStoredKey()
  const key = read?.stored ?? envelopeKey
  if (!key) return read ? [] : null
  const records = await withStore<StoredItem[]>(STORE_ITEMS, 'readonly', (store) => store.getAll())
  const items: CachedItem[] = []
  for (const record of records ?? []) {
    if (!itemUids.has(record.itemUid) || !Array.isArray(record.iv) || !Array.isArray(record.ct)) continue
    try {
      const plain = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(record.iv) }, key, Uint8Array.from(record.ct))
      items.push({
        itemUid: record.itemUid,
        collectionType: record.collectionType,
        collectionUid: record.collectionUid,
        content: decoder.decode(plain),
        lastModified: record.lastModified,
      })
    } catch {
      // Not readable with this key: nothing of it can be kept.
    }
  }
  return items
}

/**
 * Stores display copies returned from changes kept at a session end (#1267)
 * under this account's envelope. Unlike putItem, it throws when a copy could
 * not be stored, so the caller keeps the change it came from, and while the
 * cache belongs to another account, whose copies readItemsForKeeping leaves out.
 */
export async function putKeptItems(items: readonly CachedItem[], accountEpoch: number, accountFingerprint: string): Promise<void> {
  if (items.length === 0) return
  const meta = await withStore<CacheMeta | undefined>(STORE_META, 'readonly', (store) => store.get(META_KEY))
  assertCurrentAccountEpoch(accountEpoch)
  if (meta?.accountFingerprint !== accountFingerprint) throw new Error('The local cache belongs to another account')
  try {
    if (!await ensureEncryptedEnvelope(accountEpoch, accountFingerprint)) throw new Error('Encrypted cache envelope is unavailable')
    for (const item of items) {
      const keyCheckedAt = envelopeCheckedAt
      const stored = await toStoredItem(item)
      assertCurrentAccountEpoch(accountEpoch)
      await commitItemPut(stored, keyCheckedAt, accountEpoch, true, accountFingerprint)
    }
  } catch (err) {
    // Another tab signed in to another account since the check above. This tab's account goes on.
    if (err instanceof AccountBoundaryChangedError && isCurrentAccountEpoch(accountEpoch)) {
      throw new Error('The local cache belongs to another account')
    }
    throw err
  }
}

/**
 * Insert/update a single item. Skipped while the encrypted envelope is not
 * ready; other failures are logged and swallowed.
 */
export async function putItem(item: CachedItem, accountEpoch?: number, owner?: string): Promise<void> {
  if (!hasEncryptedCacheEnvelope()) return
  if (owner && envelopeOwner && envelopeOwner !== owner) throw new AccountBoundaryChangedError()
  try {
    // After a close, only the key of the account the one in memory belongs to is taken from the database.
    if (!envelopeChecked() && !await ensureEncryptedEnvelope(accountEpoch, owner ?? envelopeOwner ?? undefined)) return
    const keyCheckedAt = envelopeCheckedAt
    const stored = await toStoredItem(item)
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    await commitItemPut(stored, keyCheckedAt, accountEpoch, false, owner)
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) throw err
    logger.warn('[data-cache] putItem failed', err)
  }
}

// ── Meta ──

/** The meta, or null when there is none; throws when it cannot be read, which getMeta reads as none. */
export async function readMeta(): Promise<CacheMeta | null> {
  const value = await withStore(STORE_META, 'readonly', (store) => store.get(META_KEY))
  return (value as CacheMeta | undefined) ?? null
}

export async function getMeta(): Promise<CacheMeta | null> {
  try {
    return await readMeta()
  } catch (err) {
    logger.warn('[data-cache] getMeta failed', err)
    return null
  }
}

export async function putMeta(meta: CacheMeta): Promise<void> {
  try {
    await withStore(STORE_META, 'readwrite', (store) => store.put(meta, META_KEY))
  } catch (err) {
    logger.warn('[data-cache] putMeta failed', err)
  }
}

export interface ActivityOwner {
  fingerprint: string
  generation: string | null
  isCurrent: () => boolean
}

interface ReportActivity {
  log: ActivityLog
  history: WebSyncRow[]
  clearedAt: number
  asOfHour: number
}

export async function accessActivityLog(owner: ActivityOwner, action?: ActivityCode | 'clear'): Promise<ActivityLog> {
  return (await accessReportActivity(owner, action)).log
}

/** Owner checks, both rings and the clear watermark share one transaction. */
export async function accessReportActivity(owner: ActivityOwner, action?: ActivityCode | 'clear' | Observed): Promise<ReportActivity> {
  const startedAt = typeof action === 'object' ? action.startedAt : Date.now()
  const db = await openDB()
  const activityKey = 'activity-log-v1'
  const contextKey = 'sync-context-v1'
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_META, 'readwrite')
    const store = tx.objectStore(STORE_META)
    const meta = store.get(META_KEY)
    const legacy = store.get(activityKey)
    const context = store.get(contextKey)
    let activity: ReportActivity = { log: { version: 1, entries: [] }, history: [], clearedAt: 0, asOfHour: Math.floor(Date.now() / MS_PER_HOUR) }
    context.onsuccess = () => {
      if (!owner.isCurrent() || meta.result?.accountFingerprint !== owner.fingerprint) {
        tx.abort()
        return
      }
      try {
        withAccountStorageGuard(store, owner.isCurrent, () => {
          const rawContext = context.result
          const sameOwner = rawContext?.version === 1 && rawContext.generation === owner.generation
          const clearedAt = sameOwner && Number.isSafeInteger(rawContext.clearedAt) ? rawContext.clearedAt : 0
          if (action === 'clear') {
            activity.clearedAt = Math.max(clearedAt, Date.now())
            store.delete(activityKey)
            store.put({ version: 1, generation: owner.generation, entries: [], clearedAt: activity.clearedAt }, contextKey)
            return
          }
          const now = Date.now()
          const currentAction = startedAt > clearedAt ? action : undefined
          const updated = updateActivityRecord(legacy.result, owner.generation, now, DISPLAY_VERSION,
            typeof currentAction === 'string' ? currentAction : undefined)
          const detailed = updateWebSyncRows(sameOwner ? rawContext.entries : undefined, now,
            typeof currentAction === 'object' ? currentAction : undefined)
          activity = { log: updated.log, history: detailed.history, clearedAt, asOfHour: Math.floor(now / MS_PER_HOUR) }
          if (updated.log.entries.length) {
            if (typeof currentAction === 'string' || updated.log.entries.length !== legacy.result?.entries?.length) {
              store.put(updated.record, activityKey)
            }
          } else if (legacy.result !== undefined) store.delete(activityKey)
          if (detailed.entries.length || clearedAt) {
            if (!sameOwner || detailed.changed) {
              store.put({ version: 1, generation: owner.generation, entries: detailed.entries, clearedAt }, contextKey)
            }
          } else if (rawContext !== undefined) store.delete(contextKey)
        })
      } catch {
        tx.abort()
      }
    }
    tx.oncomplete = () => owner.isCurrent() ? resolve(activity) : reject(new AccountBoundaryChangedError())
    tx.onabort = () => reject(tx.error ?? new AccountBoundaryChangedError())
    tx.onerror = () => reject(tx.error)
  })
}

// ── Whole-cache operations ──

/**
 * Wipe items, meta, and the crypto envelope. Called on logout, password
 * change, account fingerprint mismatch, or schema bump.
 *
 * Collection key pins are deliberately kept: they hold no collection content,
 * and wiping them on every logout would make the next login trust whatever
 * keys the server presents. `ensureFingerprint` removes them when a different
 * account takes over this cache.
 */
export async function clearAll(current?: () => boolean): Promise<void> {
  if (current && !current()) throw new AccountBoundaryChangedError()
  envelopeKey = null
  envelopeReady = false
  envelopeOwner = null
  cacheOwner = null
  try {
    const db = await openDB()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_ITEMS, STORE_META, STORE_CRYPTO], 'readwrite')
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
      withAccountStorageGuard(tx.objectStore(STORE_META), current, () => {
        tx.objectStore(STORE_ITEMS).clear()
        tx.objectStore(STORE_META).clear()
        tx.objectStore(STORE_CRYPTO).clear()
      })
    })
  } catch (err) {
    if (current) throw err
    logger.warn('[data-cache] clearAll failed', err)
  }
}

/**
 * Verify the cache belongs to the expected account and is on the current
 * schema version. If not, wipe and reseed the meta record. Returns true if
 * the cache survived the check (callers can use it), false if it was wiped.
 *
 * With `takeOver: false`, another account's cache, key and pins stay and this throws
 * AccountBoundaryChangedError: an edit saved in a tab left open must not replace the account that
 * signed in since in another tab, whose unsynced edits only that key opens. A cache that names no
 * account is still seeded, and any pins left there are kept for the next sign-in to check.
 */
export async function ensureFingerprint(
  accountFingerprint: string,
  accountEpoch?: number,
  pendingSignOutCurrent?: () => boolean,
  { takeOver = true }: { takeOver?: boolean } = {},
): Promise<boolean> {
  const assertCurrent = () => {
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    if (pendingSignOutCurrent && !pendingSignOutCurrent()) throw new AccountBoundaryChangedError()
  }
  assertCurrent()
  const db = await openDB()
  assertCurrent()

  const result = await new Promise<{ survived: boolean; invalidated: boolean; eraseEnvelope: boolean }>((resolve, reject) => {
    const tx = db.transaction([STORE_ITEMS, STORE_COLLECTIONS, STORE_META, STORE_CRYPTO], 'readwrite')
    const metaStore = tx.objectStore(STORE_META)
    const metaReq = metaStore.get(META_KEY)
    let settled = false
    let survived = true
    let invalidated = false
    let eraseEnvelope = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const abortForBoundary = () => {
      fail(new AccountBoundaryChangedError())
      try { tx.abort() } catch { /* transaction already finished */ }
    }

    metaReq.onsuccess = () => {
      try {
        assertCurrent()
      } catch {
        abortForBoundary()
        return
      }
      const meta = metaReq.result as CacheMeta | undefined
      const fingerprintMismatch = Boolean(meta?.accountFingerprint && meta.accountFingerprint !== accountFingerprint)
      if (fingerprintMismatch && !takeOver) {
        abortForBoundary()
        return
      }
      const schemaMismatch = Boolean(meta && meta.cacheSchemaVersion !== CACHE_SCHEMA_VERSION)
      // Pending logout cannot retain an envelope whose account is unknown.
      eraseEnvelope = fingerprintMismatch || Boolean(pendingSignOutCurrent && !meta?.accountFingerprint)
      invalidated = eraseEnvelope || schemaMismatch
      survived = !invalidated
      const current: CacheMeta = {
        accountFingerprint,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        lastInvalidatedAt: invalidated ? Date.now() : (meta?.lastInvalidatedAt ?? null),
      }

      if (invalidated) {
        tx.objectStore(STORE_ITEMS).clear()
        metaStore.clear()
        if (eraseEnvelope) tx.objectStore(STORE_CRYPTO).clear()
      }
      if (!meta || invalidated || meta.accountFingerprint === null) metaStore.put(current, META_KEY)

      // Collection key pins outlive logout and schema changes (see clearAll).
      // Only another account's pins, and rows older builds left, go here.
      const pinStore = tx.objectStore(STORE_COLLECTIONS)
      const pinsReq = pinStore.getAll()
      pinsReq.onsuccess = () => {
        for (const row of pinsReq.result as Partial<StoredCollectionKeyPin>[]) {
          if (takeOver && row.account !== accountFingerprint && row.collectionUid !== undefined) pinStore.delete(row.collectionUid)
        }
        const commitGuard = metaStore.get(META_KEY)
        commitGuard.onsuccess = () => {
          try {
            assertCurrent()
          } catch {
            abortForBoundary()
          }
        }
        commitGuard.onerror = () => fail(commitGuard.error)
      }
      pinsReq.onerror = () => fail(pinsReq.error)
    }
    metaReq.onerror = () => fail(metaReq.error)
    tx.oncomplete = () => {
      if (settled) return
      settled = true
      resolve({ survived, invalidated, eraseEnvelope })
    }
    tx.onerror = () => fail(tx.error)
    tx.onabort = () => fail(tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
  })

  if (result.eraseEnvelope && (!pendingSignOutCurrent || pendingSignOutCurrent())) {
    envelopeKey = null
    envelopeReady = false
    envelopeOwner = null
  }
  // The cache's meta names this account now, as this tab confirmed in this epoch.
  if (accountEpoch !== undefined) cacheOwner = { accountFingerprint, accountEpoch }
  if (result.invalidated) {
    logger.warn('[data-cache] fingerprint or schema mismatch, clearing cache')
  }
  return result.survived
}

// ── Collection key pins ──

type PinAdmit = Parameters<CollectionKeyPinStore['update']>[1]

/**
 * Pins in IndexedDB. Reads and writes happen in one transaction, so two
 * listings racing (in this tab or another) cannot both pin the same key under
 * different collections. A pin is written only while the cache meta belongs
 * to the account that produced it, and is never replaced.
 */
async function updateStoredPins(accountFingerprint: string, admit: PinAdmit): Promise<void> {
  const db = await openDB()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_COLLECTIONS, STORE_META], 'readwrite')
    let failure: unknown
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(failure ?? tx.error)
    tx.onabort = () => reject(failure ?? tx.error ?? new DOMException('Transaction aborted', 'AbortError'))
    const pinStore = tx.objectStore(STORE_COLLECTIONS)
    const metaReq = tx.objectStore(STORE_META).get(META_KEY)
    const pinsReq = pinStore.getAll()
    pinsReq.onsuccess = () => {
      try {
        if ((metaReq.result as CacheMeta | undefined)?.accountFingerprint !== accountFingerprint) {
          throw new Error('Local cache does not belong to this account')
        }
        const pins = new Map<string, string>()
        for (const row of pinsReq.result as Partial<StoredCollectionKeyPin>[]) {
          if (row.account === accountFingerprint && typeof row.fingerprint === 'string' && row.collectionUid !== undefined) {
            pins.set(row.collectionUid, row.fingerprint)
          }
        }
        for (const [collectionUid, fingerprint] of admit(pins)) {
          if (pins.has(collectionUid)) continue
          const pin: StoredCollectionKeyPin = { collectionUid, account: accountFingerprint, fingerprint }
          pinStore.put(pin)
        }
      } catch (error) {
        failure = error
        tx.abort()
      }
    }
  })
}

/**
 * An offline snapshot cannot establish trust or fall back to page-only pins. Each key has to match its
 * collection's stored pin, and this page's where it has one; two collections with one key are not looked for.
 */
export async function requireStoredPins(accountFingerprint: string, expected: ReadonlyMap<string, string>) {
  await updateStoredPins(accountFingerprint, pins => {
    const own = pagePins.get(accountFingerprint)
    for (const [uid, fingerprint] of expected) {
      if (pins.get(uid) !== fingerprint || (own?.get(uid) ?? fingerprint) !== fingerprint) throw new Error('Missing or changed collection pin')
    }
    return new Map()
  })
}

/** This page's copy of every pin it has seen, per account. Pins are only ever added. */
let pagePins = new Map<string, Map<string, string>>()
let pagePinsWarned = false

function remember(accountFingerprint: string, pins: ReadonlyMap<string, string>): Map<string, string> {
  const own = pagePins.get(accountFingerprint) ?? new Map<string, string>()
  const held = new Set(own.values())
  for (const [collectionUid, fingerprint] of pins) {
    // A stored pin whose key this page saw on another collection first: no key matches it in this page.
    if (!own.has(collectionUid)) own.set(collectionUid, held.has(fingerprint) ? '' : fingerprint)
  }
  pagePins.set(accountFingerprint, own)
  return own
}

/**
 * Core's collection key pin store.
 *
 * Pins persist in IndexedDB when it works. If IndexedDB cannot be used (no
 * IndexedDB, a failed open or transaction, or a cache the fingerprint check
 * did not claim for this account), only the pins in this page's memory are
 * checked and added to, so collections still load as they did before pins
 * existed. That still refuses two collections sharing a key and a key changing
 * within this page; keys seen on earlier visits count again with the next
 * update that can read them. A refusal from `admit` itself always propagates
 * and never switches to memory.
 *
 * The browser can close the database while the page is open, and empty it, so
 * a key has to match this page's pins as well as the stored ones.
 */
export const collectionKeyPinStore: CollectionKeyPinStore = {
  async update(accountFingerprint, admit) {
    const own = remember(accountFingerprint, new Map())
    let refused = false
    try {
      await updateStoredPins(accountFingerprint, (pins) => {
        let added: ReadonlyMap<string, string>
        try {
          admit(new Map(own))
          added = admit(pins)
        } catch (error) {
          refused = true
          throw error
        }
        // Mirrored before commit: a later failure falls back to a superset of what was stored.
        remember(accountFingerprint, pins)
        remember(accountFingerprint, added)
        return added
      })
      return
    } catch (error) {
      if (refused) throw error
      if (!pagePinsWarned) logger.warn('[data-cache] Collection key pins cannot be stored on this device; keeping them for this page only')
      pagePinsWarned = true
    }
    remember(accountFingerprint, admit(new Map(own)))
  },
}

// ── Test helpers ──

/** Reset the module-level DB promise — for tests only. */
export async function _resetForTests(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise
      db.close()
    } catch {
      // ignore
    }
  }
  dbPromise = null
  encryptedCacheAvailableForTests = null
  envelopeKey = null
  envelopeReady = false
  envelopeOwner = null
  cacheOwner = null
  closedConnections = 0
  envelopeCheckedAt = 0
  pagePins = new Map()
  pagePinsWarned = false
}

/** Test-only hook that simulates encrypted cache availability. */
export function _setEncryptedCacheAvailableForTests(value: boolean | null): void {
  encryptedCacheAvailableForTests = value
}

/** Test-only hook that injects a real WebCrypto key without relying on IDB CryptoKey cloning. */
export function _setEnvelopeKeyForTests(key: CryptoKey | null): void {
  envelopeKey = key
  envelopeReady = key !== null
  envelopeOwner = key ? cacheOwner?.accountFingerprint ?? null : null
  envelopeCheckedAt = closedConnections
}

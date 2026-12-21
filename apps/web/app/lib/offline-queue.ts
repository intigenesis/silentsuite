/**
 * Offline mutation queue backed by IndexedDB.
 * Catches failed Etebase mutations when offline, persists them,
 * and replays them in FIFO order when connectivity returns.
 */
import { isConnectedId } from './connected-calendar-id'
import { logger } from '@/app/lib/logger'
import { AccountBoundaryChangedError, assertCurrentAccountEpoch, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { withAccountStorageGuard } from '@/app/lib/account-storage-guard'
import { captureAndroidNotesAccess } from '@/app/lib/android-presentation'
import { sealQueuePayload, storedEnvelopeKeyOpens } from '@/app/lib/data-cache'
import { postHeldRecordsRemoved } from '@/app/lib/note-text-in-other-tabs'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { isAndroidBundle } from '@/app/lib/android-bundle'

type CollectionTypeKey = 'calendar' | 'tasks' | 'contacts' | 'notes' | 'preferences'
type MutationType = 'create' | 'update' | 'delete' | 'move' | 'sealed-update' | 'replica-intent'

export interface QueueEntry {
  id: string
  type: MutationType
  collectionType: CollectionTypeKey
  collectionUid?: string
  targetCollectionUid?: string
  content?: string
  itemUid?: string
  tempId?: string
  createdAt: number
  retryCount: number
  status: 'pending' | 'failed'
  accountFingerprint?: string
  /** Durable, non-plaintext replay progress. Older records omit these fields. */
  replayPhase?: 'target-confirmed'
  confirmedTargetUid?: string
  /** #744 sealed custody: AES-GCM payload under the envelope key, never plaintext. */
  sealed?: { iv: number[]; ct: number[] }
  /** #744 sealed custody record version for compare-and-set. */
  rev?: number
  /** #744 conditional delete: the revision the delete was authorized at. Replay deletes only at it. */
  expectedEtag?: string
  /** #744 sealed custody that replay must not send until the user acts. */
  held?: 'retry-exhausted' | 'target-missing' | 'unreadable' | 'base-changed'
  /**
   * #1267: the kept change this record was returned from. Replay deletes that copy before sending,
   * so a return cut short (a tab closed between queueing the record and deleting its copy) never
   * sends it twice.
   */
  keptId?: string
}

export function calendarCreateBinding(fingerprint: string, collectionUid: string, tempId: string) {
  return JSON.stringify([fingerprint, 'calendar-create', collectionUid, tempId])
}

export interface OfflineQueueAccountGuard {
  accountEpoch: number
  accountFingerprint: string
  notesAccess?: () => boolean
}

export interface ReplayResult {
  entry: QueueEntry
  success: boolean
  /** For create replays, the real UID returned by Etebase */
  itemUid?: string
  error?: string
}

/** A replay executor may acknowledge an entry only after the remote mutation succeeded. */
export interface ConfirmedRemoteMutation {
  remoteMutationConfirmed: true
  itemUid?: string
  /** Sealed custody (#744): the record revision the confirmed write was proved for. */
  acknowledgeRev?: number
  beforeAcknowledgement?: () => Promise<void>
  /** Sealed custody (#744): runs only once this exact record was acknowledged. */
  onAcknowledged?: () => void
}

export type ReplayCheckpoint = (progress: Pick<QueueEntry, 'replayPhase' | 'confirmedTargetUid'> & { status?: 'failed' }) => Promise<void>

/** The remote mutation was not attempted or could not be affirmatively confirmed. */
export class ReplayNotConfirmedError extends Error {
  constructor(message: string, readonly reason?: 'note-limit') {
    super(message)
    this.name = 'ReplayNotConfirmedError'
  }
}

/**
 * The queue itself refused the entry (plaintext content without encrypted
 * persistence, or a full queue). Nothing was queued, so this is a save failure,
 * never a connectivity failure.
 */
export class OfflineQueueRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OfflineQueueRefusedError'
  }
}

const DB_NAME = 'silentsuite-offline-queue'
const DB_VERSION = 1
const STORE_NAME = 'mutations'
const MAX_RETRIES = 3

/** Maximum number of entries allowed in the queue before warning the user */
export const MAX_QUEUE_SIZE = 100

/** Entries older than this threshold (ms) are considered stale (24 hours) */
export const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000

type CountListener = (count: number) => void

let dbPromise: Promise<IDBDatabase> | null = null
const listeners = new Set<CountListener>()
let encryptedQueuePersistenceAvailableForTests = false

function isEncryptedQueuePersistenceAvailable(): boolean {
  // Production has no encrypted offline-queue content store yet. Keep content
  // persistence fail-closed until a real encrypted queue envelope exists.
  return encryptedQueuePersistenceAvailableForTests
}

function hasPersistedPlaintextContent(entry: Pick<QueueEntry, 'content'>): boolean {
  return typeof entry.content === 'string'
}

function assertCanPersistEntry(
  entry: Pick<QueueEntry, 'type' | 'collectionType' | 'content'>,
): void {
  if (!hasPersistedPlaintextContent(entry)) return
  if (isEncryptedQueuePersistenceAvailable()) return
  throw new OfflineQueueRefusedError(
    `Offline queue refuses to persist plaintext ${entry.collectionType} ${entry.type} content without encrypted local persistence.`,
  )
}

function assertGuard(guard?: OfflineQueueAccountGuard): void {
  if (!guard) return
  if (!guard.accountFingerprint || guard.notesAccess?.() === false) throw new AccountBoundaryChangedError()
  assertCurrentAccountEpoch(guard.accountEpoch)
}

/**
 * Rejects a queue transaction's promise when the transaction fails, and
 * returns the abort a request handler calls with the error it caught.
 *
 * Only an abort with no error is an account change: the account guards abort
 * that way. Storage that refuses the transaction (a full disk, an I/O failure,
 * a connection the browser closed, which aborts with AbortError) aborts it with
 * its own error, and a failed request reaches the transaction before `tx.error`
 * is set, so each rejects with that error rather than reading as an account
 * change or as null. A request that fails only because the transaction is
 * aborting (AbortError) leaves the answer to the abort event.
 */
function failOnStorageError(
  tx: IDBTransaction,
  reject: (reason: unknown) => void,
  noError: () => unknown = () => new AccountBoundaryChangedError(),
): (caught: unknown) => void {
  let cause: unknown
  tx.onerror = (event) => {
    const source = event.target as IDBRequest | IDBTransaction | null
    // Requests still pending when the transaction aborts fail with AbortError; onabort follows.
    if (source?.error?.name === 'AbortError') return
    reject(source?.error ?? tx.error ?? new DOMException('The offline queue could not be written.', 'UnknownError'))
  }
  tx.onabort = () => reject(tx.error ?? cause ?? noError())
  return (caught) => {
    cause = caught
    tx.abort()
  }
}

function queueCommitGuard(store: IDBObjectStore, tx: IDBTransaction, guard?: OfflineQueueAccountGuard, current?: () => boolean): void {
  if (!guard && !current) return
  const request = store.get('__account_boundary_commit_guard__')
  request.onsuccess = () => {
    try {
      assertGuard(guard)
      if (current && !current()) tx.abort()
    } catch { tx.abort() }
  }
}

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  // A connection that did not open, or that the browser closed (site data cleared while the page
  // was open), is not kept: the next queue call opens a new one, so trying again can work.
  const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onclose = () => { if (dbPromise === opening) dbPromise = null }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
  })
  dbPromise = opening
  opening.catch(() => { if (dbPromise === opening) dbPromise = null })
  return opening
}

/**
 * The record that marks an account whose session ended on this device (#1267). It is no queue
 * record: getAll never returns it. Record ids are made by generateId and never start with this.
 */
const SESSION_ENDED_PREFIX = 'session-ended:'

function sessionEndedId(accountFingerprint: string): string {
  return `${SESSION_ENDED_PREFIX}${accountFingerprint}`
}

function isSessionEndedRecord(value: { id?: unknown }): boolean {
  return typeof value.id === 'string' && value.id.startsWith(SESSION_ENDED_PREFIX)
}

/** Note text held in a sealed record (#1113 D1): the one write an ended session's queue still takes. */
function isHeldNoteText<T extends Pick<QueueEntry, 'type' | 'collectionType' | 'held'>>(record: T | undefined): record is T {
  return record?.type === 'sealed-update' && record.collectionType === 'notes'
    && (record.held === 'base-changed' || record.held === 'retry-exhausted')
}

/** A note's sealed text, held or not. */
function isSealedNoteText(record: Pick<QueueEntry, 'type' | 'collectionType'>): boolean {
  return record.type === 'sealed-update' && record.collectionType === 'notes'
}

/**
 * Of `values`, all of the queue's records: note text queued after its account's session ended on this
 * device and before a session of it started again (#1267), which a tab still signed in to the account
 * stored held (asQueueWriter takes nothing else then). A Retry in that tab since (casStub), or a
 * replay that found the note gone, leaves it that text, held otherwise or not at all. Records left
 * from before that end, as a clear that failed leaves them, are not among them.
 */
function noteTextQueuedAfterSessionEnd(values: readonly unknown[]): QueueEntry[] {
  const endedAt = new Map<string, number>()
  for (const value of values as Array<{ id?: unknown; accountFingerprint?: unknown; endedAt?: unknown }>) {
    if (isSessionEndedRecord(value) && typeof value.accountFingerprint === 'string' && typeof value.endedAt === 'number') {
      endedAt.set(value.accountFingerprint, value.endedAt)
    }
  }
  return (values as QueueEntry[]).filter((record) => {
    if (isSessionEndedRecord(record) || !isSealedNoteText(record) || typeof record.accountFingerprint !== 'string') return false
    const ended = endedAt.get(record.accountFingerprint)
    return ended !== undefined && typeof record.createdAt === 'number' && record.createdAt >= ended
  })
}

/**
 * Note text queued after its account's session ended on this device (#1267). Kept changes
 * hold the rest of that session; the sign-in page counts this text with them (kept-changes.ts).
 */
export async function getNoteTextQueuedAfterSessionEnd(): Promise<QueueEntry[]> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll()
    request.onsuccess = () => resolve(noteTextQueuedAfterSessionEnd(request.result as unknown[]))
    request.onerror = () => reject(request.error)
  })
}

/**
 * Deletes the note text queued after a session end that `which` selects (#1267), in one
 * transaction that reads the queue first: text whose account started a session again meanwhile is
 * that session's, and stays. With `current`, nothing is deleted once it turns false, checked in that
 * transaction after the read and again before it commits (AccountBoundaryChangedError). The tab that
 * stored the text may still be open and count it as kept: the other tabs are told. Resolves how
 * many records it deleted.
 */
export async function deleteNoteTextQueuedAfterSessionEnd(which: (record: QueueEntry) => boolean, current?: () => boolean): Promise<number> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    // Only `current` aborts it on purpose: its commit check aborts with no error, as clearAll's does.
    // Without `current`, an abort with no error is storage's.
    const abort = failOnStorageError(tx, reject, () => (current ? new AccountBoundaryChangedError() : new DOMException('Transaction aborted', 'AbortError')))
    const request = store.getAll()
    let deleted = 0
    request.onsuccess = () => {
      if (current && !current()) {
        abort(new AccountBoundaryChangedError())
        return
      }
      for (const record of noteTextQueuedAfterSessionEnd(request.result as unknown[])) {
        if (!which(record)) continue
        store.delete(record.id)
        deleted += 1
      }
      queueCommitGuard(store, tx, undefined, current)
    }
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => {
      if (deleted > 0) {
        notifyListeners()
        postHeldRecordsRemoved()
      }
      resolve(deleted)
    }
  })
}

/**
 * Whether this account's session ended on this device and no session of it has started since (#1267).
 * The held note-text writer asks it before it puts the envelope key back (data-cache sealQueuePayload).
 */
export async function hasSessionEnded(accountFingerprint: string, restoringKey = false): Promise<boolean> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME)
    if (restoringKey) {
      // Restoring the shared key would also unlock sealed records left by a failed session cleanup.
      const all = store.getAll()
      all.onerror = () => reject(all.error)
      all.onsuccess = () => {
        const records = all.result as QueueEntry[]
        const ended = records.some(record => record.id === sessionEndedId(accountFingerprint))
        const counted = new Set(noteTextQueuedAfterSessionEnd(records))
        resolve(ended && !records.some(record => record.accountFingerprint === accountFingerprint && record.sealed && !counted.has(record)))
      }
      return
    }
    const request = store.getKey(sessionEndedId(accountFingerprint))
    request.onsuccess = () => resolve(request.result !== undefined)
    request.onerror = () => reject(request.error)
  })
}

/**
 * Runs one write that adds to the queue (#1267) under the shared replay lock, and only while the
 * account's session has not ended on this device: a session end holds the exclusive lock from
 * reading the records it keeps until it clears the queue, so a write runs wholly before it or sees
 * that the session ended. Without the lock in time, or once it ended, nothing is written.
 *
 * One write passes once the session ended: `record`, note text held in a sealed record (#1113 D1),
 * from a tab still signed in to the account, that is, while its guard's account epoch is current.
 * Another tab's session end leaves that text only in this tab's page; a later end of this tab
 * keeps it with the rest, and the account's next start returns it. A tab whose account boundary
 * moved on while its write waited, as the ending tab's own does, is refused here as before. So is
 * text that the stored envelope key does not open: sealed before the end deleted that key, it would
 * open nowhere once this tab is gone. It stays in the page, and a later write seals it again.
 */
async function asQueueWriter<T>(
  guard: OfflineQueueAccountGuard,
  write: () => Promise<T>,
  record?: Pick<QueueEntry, 'type' | 'collectionType' | 'held' | 'itemUid' | 'sealed'>,
): Promise<T> {
  const release = await holdReplayLock('shared', REPLAY_LOCK_WAIT_MS)
  if (!release) throw new OfflineQueueRefusedError('The offline queue did not answer in time.')
  try {
    if (await hasSessionEnded(guard.accountFingerprint)) {
      const heldNoteText = isHeldNoteText(record)
      const signedInHere = isCurrentAccountEpoch(guard.accountEpoch) && guard.notesAccess?.() !== false
      if (!heldNoteText || !signedInHere || !record.sealed || !record.itemUid
        || !await storedEnvelopeKeyOpens(record.sealed, `${guard.accountFingerprint}|notes|${record.itemUid}`)) {
        throw new OfflineQueueRefusedError('The session of this account ended on this device: sign in again to save changes.')
      }
    }
    return await write()
  } finally {
    release()
  }
}

let counter = 0
function generateId(): string {
  return `${Date.now()}-${++counter}-${Math.random().toString(36).slice(2, 9)}`
}

function notifyListeners(guard?: OfflineQueueAccountGuard): void {
  // Snapshot subscribers at commit notification time so listeners registered
  // later cannot observe an earlier account transaction.
  const subscribers = [...listeners]
  const entriesPromise = guard ? getAll(guard) : getAll()
  entriesPromise.then((entries) => entries.filter(isReplayEligible).length).then((count) => {
    for (const fn of subscribers) {
      try { fn(count) } catch (err) { logger.warn('OfflineQueue', 'Listener callback failed', err) }
    }
  }).catch((err) => {
    if (err instanceof AccountBoundaryChangedError) return
    logger.warn('OfflineQueue', 'Listener count refresh failed', {
      errorName: err instanceof Error ? err.name : 'UnknownError',
    })
  })
}

// --- Public API ---

/**
 * Compact the queue by merging or cancelling redundant entries.
 * Called automatically before each enqueue.
 *
 * Rules:
 * - create + update (same tempId) → merge: update content in the create entry
 * - create + delete (same tempId) → cancel both: remove from queue
 * - update + update (same itemUid) → merge: keep latest content
 * - update + delete (same itemUid) → replace update with delete
 * - update + move / move + update (same itemUid) → merge into move with latest content
 *   (unless the update returns to the source collection, then revert to update)
 * - move + delete (same itemUid) → replace move with source delete
 *
 * Returns the id of a compacted entry if the new entry was absorbed, or null.
 */
async function compact(
  incoming: Omit<QueueEntry, 'id' | 'createdAt' | 'retryCount' | 'status'>,
  guard?: OfflineQueueAccountGuard,
): Promise<string | null> {
  // An edit to a draft is sealed below. An unmatched edit still fails the
  // plaintext check at insertion, as does every update at updateEntry.
  if (!(incoming.collectionType === 'calendar' && incoming.type === 'update' && incoming.tempId)) {
    assertCanPersistEntry(incoming)
  }
  assertGuard(guard)
  const entries = await getAll(guard)
  assertGuard(guard)
  const pending = entries.filter((e) => e.status === 'pending' && (!guard || e.accountFingerprint === guard.accountFingerprint))

  // Match by tempId (for items created offline that haven't synced yet)
  if (incoming.tempId) {
    const existing = pending.find(
      (e) => e.tempId === incoming.tempId && e.collectionType === incoming.collectionType,
    )
    if (existing) {
      if (existing.type === 'create' && existing.collectionType === 'calendar' && existing.sealed &&
        (incoming.type === 'update' || incoming.type === 'create')) {
        const collectionUid = incoming.collectionUid ?? existing.collectionUid
        if (!collectionUid || !guard) throw new OfflineQueueRefusedError('Missing draft calendar')
        const sealed = incoming.sealed ?? (incoming.content && await sealQueuePayload(incoming.content,
          calendarCreateBinding(guard.accountFingerprint, collectionUid, incoming.tempId), guard.accountEpoch))
        assertGuard(guard)
        if (!sealed) throw new OfflineQueueRefusedError('Cannot encrypt draft event')
        await updateEntry({ ...existing, collectionUid, sealed, rev: (existing.rev ?? 0) + 1 }, guard)
        return existing.id
      }
      if (existing.type === 'create' && incoming.type === 'update') {
        // Merge: update content and target collection in the existing create entry.
        await updateEntry({ ...existing, collectionUid: incoming.collectionUid ?? existing.collectionUid, content: incoming.content }, guard)
        return existing.id
      }
      if (existing.type === 'create' && incoming.type === 'create') {
        // Merge duplicate creates for the same optimistic item, keeping latest content.
        await updateEntry({ ...existing, collectionUid: incoming.collectionUid ?? existing.collectionUid, content: incoming.content }, guard)
        return existing.id
      }
      if (existing.type === 'create' && incoming.type === 'delete') {
        // Cancel both: the item was created and deleted offline
        await remove(existing.id, guard)
        return 'cancelled'
      }
    }
  }

  // Match by itemUid (for items that already exist on server)
  if (incoming.itemUid) {
    const moveRelated = pending.find(
      (e) => e.itemUid === incoming.itemUid && e.collectionType === incoming.collectionType && (e.type === 'move' || incoming.type === 'move'),
    )
    if (moveRelated) {
      if (moveRelated.type === 'update' && incoming.type === 'move') {
        await updateEntry({
          ...moveRelated,
          type: 'move',
          collectionUid: incoming.collectionUid ?? moveRelated.collectionUid,
          targetCollectionUid: incoming.targetCollectionUid,
          content: incoming.content,
        }, guard)
        return moveRelated.id
      }
      if (moveRelated.type === 'move' && incoming.type === 'update') {
        if (incoming.collectionUid && incoming.collectionUid === moveRelated.collectionUid) {
          await updateEntry({ ...moveRelated, type: 'update', targetCollectionUid: undefined, content: incoming.content }, guard)
          return moveRelated.id
        }
        await updateEntry({ ...moveRelated, content: incoming.content ?? moveRelated.content }, guard)
        return moveRelated.id
      }
      if (moveRelated.type === 'move' && incoming.type === 'move') {
        await updateEntry({
          ...moveRelated,
          collectionUid: incoming.collectionUid ?? moveRelated.collectionUid,
          targetCollectionUid: incoming.targetCollectionUid ?? moveRelated.targetCollectionUid,
          content: incoming.content ?? moveRelated.content,
        }, guard)
        return moveRelated.id
      }
      if (moveRelated.type === 'move' && incoming.type === 'delete') {
        await updateEntry({ ...moveRelated, type: 'delete', targetCollectionUid: undefined, content: undefined }, guard)
        return moveRelated.id
      }
    }

    const existing = pending.find(
      (e) => e.itemUid === incoming.itemUid && e.collectionType === incoming.collectionType && e.collectionUid === incoming.collectionUid,
    )
    if (existing) {
      if (existing.type === 'update' && incoming.type === 'update') {
        // Merge: keep latest content
        await updateEntry({ ...existing, content: incoming.content }, guard)
        return existing.id
      }
      if (existing.type === 'update' && incoming.type === 'delete') {
        // Replace update with delete
        await updateEntry({ ...existing, type: 'delete', content: undefined }, guard)
        return existing.id
      }
    }
  }

  return null
}

async function enqueueInternal(
  entry: Omit<QueueEntry, 'id' | 'createdAt' | 'retryCount' | 'status'>,
  guard: OfflineQueueAccountGuard,
): Promise<string> {
  assertGuard(guard)
  if (entry.collectionType === 'calendar' && [entry.collectionUid, entry.targetCollectionUid, entry.itemUid, entry.tempId].some(isConnectedId)) {
    throw new OfflineQueueRefusedError('Connected calendars require an encrypted provider operation.')
  }
  // Try compaction first
  const compactedId = await compact(entry, guard)
  assertGuard(guard)
  if (compactedId) return compactedId

  // Enforce queue size limit (count only pending entries)
  if (await isQueueFull(guard)) {
    throw new OfflineQueueRefusedError(`Offline queue is full (max ${MAX_QUEUE_SIZE} pending entries). Connect to the internet to sync your changes.`)
  }
  assertGuard(guard)

  const db = await openDB()
  assertGuard(guard)
  const record: QueueEntry = {
    ...entry,
    id: generateId(),
    createdAt: Date.now(),
    retryCount: 0,
    status: 'pending',
    accountFingerprint: guard.accountFingerprint,
  }
  assertCanPersistEntry(record)
  return new Promise<string>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    failOnStorageError(tx, reject)
    store.put(record)
    queueCommitGuard(store, tx, guard)
    tx.oncomplete = () => {
      notifyListeners(guard)
      notifyEnqueueListeners(record)
      resolve(record.id)
    }
  })
}

/** Account-scoped production enqueue. A valid owner is mandatory by type. */
export function enqueue(
  entry: Omit<QueueEntry, 'id' | 'createdAt' | 'retryCount' | 'status'>,
  guard: OfflineQueueAccountGuard,
): Promise<string> {
  // TypeScript cannot protect this runtime boundary from JavaScript callers,
  // `any`, or stale bundles. Reject before compact/openDB can touch IndexedDB.
  if (!guard) return Promise.reject(new AccountBoundaryChangedError())
  return asQueueWriter(guard, () => enqueueInternal(entry, guard))
}

/**
 * Insert one custody record (#744) only if the item has no outstanding queue
 * work in this account. The check and the put share one readwrite transaction
 * under the account commit guard. Resolves false when something is outstanding.
 */
export async function insertIfNoOutstanding(
  entry: Omit<QueueEntry, 'id' | 'createdAt' | 'retryCount' | 'status' | 'accountFingerprint'>,
  guard: OfflineQueueAccountGuard,
  /** Synchronous admission check, evaluated inside the transaction just before the put. */
  admit?: () => boolean,
  /**
   * Note text sealed with the envelope key put back after this account's session end (#1267): put
   * only while that end's record is still there and the text counts after it, read in the same
   * transaction, so the sign-in page counts it and it expires with the kept changes. The record's
   * 30-day clear shares that store. Note text put while that end's record is there goes in only when
   * it counts after it, asked or not.
   */
  afterSessionEnd = false,
): Promise<boolean> {
  if (!guard) throw new AccountBoundaryChangedError()
  assertGuard(guard)
  if (!entry.itemUid) return false
  return asQueueWriter(guard, () => insertIfNoOutstandingNow(entry, guard, admit, afterSessionEnd), entry)
}

async function insertIfNoOutstandingNow(
  entry: Omit<QueueEntry, 'id' | 'createdAt' | 'retryCount' | 'status' | 'accountFingerprint'>,
  guard: OfflineQueueAccountGuard,
  admit?: () => boolean,
  afterSessionEnd = false,
): Promise<boolean> {
  const db = await openDB()
  assertGuard(guard)
  const record: QueueEntry = {
    ...entry,
    id: generateId(),
    createdAt: Date.now(),
    retryCount: 0,
    status: 'pending',
    accountFingerprint: guard.accountFingerprint,
  }
  assertCanPersistEntry(record)
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    const request = store.getAll()
    let inserted = false
    request.onsuccess = () => {
      try {
        assertGuard(guard)
        const outstanding = (request.result as QueueEntry[]).some((existing) => (
          existing.accountFingerprint === guard.accountFingerprint
          && existing.collectionType === entry.collectionType
          && (existing.itemUid === entry.itemUid || existing.tempId === entry.itemUid)
        ))
        if (outstanding) return
        const endedHere = (request.result as Array<{ id?: unknown }>).some((value) => value.id === sessionEndedId(guard.accountFingerprint))
        if ((afterSessionEnd || (endedHere && isSealedNoteText(record)))
          && !noteTextQueuedAfterSessionEnd([...(request.result as unknown[]), record]).includes(record)) return
        if (admit && !admit()) return
        store.put(record)
        inserted = true
        queueCommitGuard(store, tx, guard)
      } catch (err) {
        abort(err)
      }
    }
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => {
      if (inserted) {
        notifyListeners(guard)
        notifyEnqueueListeners(record)
      }
      resolve(inserted)
    }
  })
}

function isOutstandingFor(
  entry: QueueEntry,
  key: { collectionType: CollectionTypeKey; itemUid: string },
  guard: OfflineQueueAccountGuard,
): boolean {
  return entry.accountFingerprint === guard.accountFingerprint
    && entry.collectionType === key.collectionType
    && (entry.itemUid === key.itemUid || entry.tempId === key.itemUid)
}

class QueueReadAbort extends DOMException {}

/**
 * Every queue record that is outstanding custody for one item in this account
 * (#744): sealed records, legacy entries, and pending or failed work.
 */
export async function readOutstanding(
  key: { collectionType: CollectionTypeKey; itemUid: string },
  guard: OfflineQueueAccountGuard,
): Promise<QueueEntry[]> {
  if (!guard) throw new AccountBoundaryChangedError()
  const entries = await getAll(guard).catch(error => {
    // At this boundary an abort is a local read failure, never a cancelled fetch.
    if (error?.name === 'AbortError') throw new QueueReadAbort('Queue read interrupted', 'AbortError')
    throw error
  })
  assertGuard(guard)
  return entries.filter((entry) => isOutstandingFor(entry, key, guard))
}

/**
 * Replace a sealed custody record (#744) only if it is the item's single
 * outstanding record and still at `rev`. Content-blind: the caller builds the
 * replacement from the payload it opened at `rev`. Keeps id and createdAt,
 * bumps rev, clears held and resets retries. Resolves false otherwise.
 */
export async function replaceStub(
  key: { collectionType: CollectionTypeKey; itemUid: string },
  expected: { id: string; rev: number | undefined },
  sealed: { iv: number[]; ct: number[] },
  guard: OfflineQueueAccountGuard,
): Promise<boolean> {
  if (!guard) throw new AccountBoundaryChangedError()
  assertGuard(guard)
  if (typeof expected.rev !== 'number') return false
  const rev = expected.rev
  return asQueueWriter(guard, () => replaceStubNow(key, { id: expected.id, rev }, sealed, guard))
}

async function replaceStubNow(
  key: { collectionType: CollectionTypeKey; itemUid: string },
  expected: { id: string; rev: number },
  sealed: { iv: number[]; ct: number[] },
  guard: OfflineQueueAccountGuard,
): Promise<boolean> {
  const rev = expected.rev
  const db = await openDB()
  assertGuard(guard)
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    const request = store.getAll()
    let replaced = false
    request.onsuccess = () => {
      try {
        assertGuard(guard)
        const outstanding = (request.result as QueueEntry[]).filter((entry) => isOutstandingFor(entry, key, guard))
        const current = outstanding[0]
        if (outstanding.length !== 1 || !current?.sealed || current.id !== expected.id || current.rev !== rev) return
        const next: QueueEntry = { ...current, sealed, rev: rev + 1, retryCount: 0, status: 'pending' }
        delete next.held
        store.put(next)
        replaced = true
        queueCommitGuard(store, tx, guard)
      } catch (err) {
        abort(err)
      }
    }
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => {
      if (replaced) notifyListeners(guard)
      resolve(replaced)
    }
  })
}

/**
 * Compare-and-set on one sealed custody record (#744). Applies only when the
 * record still belongs to this account and is at `rev`; a patch bumps `rev`.
 * Resolves false, changing nothing, when the record moved on or is gone.
 */
export async function casStub(
  id: string,
  rev: number | undefined,
  change: Partial<Pick<QueueEntry, 'held' | 'retryCount' | 'sealed'>> | 'delete',
  guard: OfflineQueueAccountGuard,
  /**
   * `newNoteText`: the change writes new note text (#1267). While this account's session-ended record
   * is there, read in the same transaction, it goes only into a record counted after that end, so the
   * sign-in page counts it and it expires with the kept changes; a record left from before the end, as
   * a keep and a clear that both failed leave it, takes none.
   */
  options?: { newNoteText?: boolean },
): Promise<boolean> {
  if (!guard) throw new AccountBoundaryChangedError()
  assertGuard(guard)
  if (typeof rev !== 'number') return false
  const db = await openDB()
  assertGuard(guard)
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    const lookup = store.get(id)
    const ended = options?.newNoteText && change !== 'delete' ? store.get(sessionEndedId(guard.accountFingerprint)) : null
    let applied = false
    const apply = () => {
      try {
        assertGuard(guard)
        const current = lookup.result as QueueEntry | undefined
        if (!current?.sealed || current.accountFingerprint !== guard.accountFingerprint || current.rev !== rev) return
        if (ended && ended.result !== undefined && !noteTextQueuedAfterSessionEnd([ended.result, current]).includes(current)) return
        if (change === 'delete') store.delete(id)
        else store.put({ ...current, ...change, rev: rev + 1 })
        applied = true
        queueCommitGuard(store, tx, guard)
      } catch (err) {
        abort(err)
      }
    }
    // A transaction's requests succeed in order: the session-ended read comes after the lookup.
    if (ended) {
      ended.onsuccess = apply
      ended.onerror = () => reject(ended.error)
    } else {
      lookup.onsuccess = apply
    }
    lookup.onerror = () => reject(lookup.error)
    tx.oncomplete = () => {
      if (applied) notifyListeners(guard)
      resolve(applied)
    }
  })
}

export async function getAll(guard?: OfflineQueueAccountGuard): Promise<QueueEntry[]> {
  assertGuard(guard)
  const db = await openDB()
  assertGuard(guard)
  return new Promise((resolve, reject) => {
    // Use a readwrite transaction so legacy plaintext records can be purged
    // atomically before callers observe the queue.
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    failOnStorageError(tx, reject)
    const request = store.getAll()
    let safeEntries: QueueEntry[] = []
    request.onsuccess = () => {
      const allEntries = (request.result as QueueEntry[]).filter((entry) => !isSessionEndedRecord(entry)).sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      )
      if (!isEncryptedQueuePersistenceAvailable()) {
        const safeAllEntries = allEntries.filter((entry) => !hasPersistedPlaintextContent(entry))
        for (const entry of allEntries) {
          if (hasPersistedPlaintextContent(entry)) store.delete(entry.id)
        }
        safeEntries = safeAllEntries.filter((entry) => !guard || entry.accountFingerprint === guard.accountFingerprint)
        return
      }
      safeEntries = allEntries.filter((entry) => !guard || entry.accountFingerprint === guard.accountFingerprint)
    }
    request.onerror = () => reject(request.error)
    queueCommitGuard(store, tx, guard)
    tx.oncomplete = () => resolve(safeEntries)
  })
}

/**
 * The queue as the Android Background refresh document sees it: one read-only transaction that
 * neither purges nor migrates anything, so the open app later finds the store exactly as it left
 * it. Legacy plaintext rows that `getAll` would purge are returned unchanged; to the page consumer
 * they are pending work, so the rows they name stay protected.
 */
export async function readQueueProjection(guard: OfflineQueueAccountGuard): Promise<QueueEntry[]> {
  assertGuard(guard)
  const db = await openDB()
  assertGuard(guard)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    failOnStorageError(tx, reject)
    const request = tx.objectStore(STORE_NAME).getAll()
    let entries: QueueEntry[] = []
    request.onsuccess = () => {
      entries = (request.result as QueueEntry[])
        .filter((entry) => !isSessionEndedRecord(entry) && entry.accountFingerprint === guard.accountFingerprint)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    }
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => resolve(entries)
  })
}

/**
 * A legacy content-free note or contact update (#744 §12). Its body exists only in
 * the display cache, so it cannot be verified: it is never sent automatically, it
 * pauses writes to its item, and only an explicit Dismiss removes it. Creates,
 * deletes, sealed records and calendar or task work are never legacy.
 */
export function isLegacyEntry(entry: QueueEntry): boolean {
  return entry.type === 'update'
    && !entry.sealed
    && typeof entry.content !== 'string'
    && (entry.collectionType === 'notes' || entry.collectionType === 'contacts')
}

/** Ordinary pending work or an un-held sealed record (#744); held custody and legacy entries wait for the user. */
function isReplayEligible(entry: QueueEntry): boolean {
  return entry.status === 'pending' && !entry.held && !isLegacyEntry(entry)
}

/** Removes one legacy entry at the user's explicit Dismiss, only within its own account (#744 §12). */
export async function dismissLegacy(id: string, guard: OfflineQueueAccountGuard): Promise<boolean> {
  if (!guard) throw new AccountBoundaryChangedError()
  assertGuard(guard)
  const db = await openDB()
  assertGuard(guard)
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    const lookup = store.get(id)
    let removed = false
    lookup.onsuccess = () => {
      try {
        assertGuard(guard)
        const current = lookup.result as QueueEntry | undefined
        if (!current || current.accountFingerprint !== guard.accountFingerprint || !isLegacyEntry(current)) return
        store.delete(id)
        removed = true
        queueCommitGuard(store, tx, guard)
      } catch (err) {
        abort(err)
      }
    }
    lookup.onerror = () => reject(lookup.error)
    tx.oncomplete = () => {
      if (removed) notifyListeners(guard)
      resolve(removed)
    }
  })
}

export function queueCounts(entries: QueueEntry[]) {
  return {
    pendingQueueCount: entries.filter(isReplayEligible).length,
    failedQueueCount: entries.filter(isOrdinaryFailed).length,
    heldQueueCount: entries.filter(entry => (entry.sealed && entry.held) || isLegacyEntry(entry)).length,
  }
}

/** Held sealed custody and legacy entries (#744): kept on this device until the user acts. */
export async function getHeldCount(guard: OfflineQueueAccountGuard): Promise<number> {
  const entries = await getAll(guard)
  assertGuard(guard)
  return entries.filter((entry) => (entry.sealed && entry.held) || isLegacyEntry(entry)).length
}

export async function getPendingCount(guard: OfflineQueueAccountGuard): Promise<number> {
  const entries = await getAll(guard)
  assertGuard(guard)
  return entries.filter(isReplayEligible).length
}

export async function remove(id: string, guard?: OfflineQueueAccountGuard): Promise<void> {
  assertGuard(guard)
  const db = await openDB()
  assertGuard(guard)
  let released: QueueEntry | undefined
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    if (guard) {
      const lookup = store.get(id)
      lookup.onsuccess = () => {
        try {
          assertGuard(guard)
          const entry = lookup.result as QueueEntry | undefined
          if (entry?.accountFingerprint === guard.accountFingerprint) {
            released = entry
            store.delete(id)
          }
          queueCommitGuard(store, tx, guard)
        } catch (err) { abort(err) }
      }
      lookup.onerror = () => reject(lookup.error)
    } else {
      store.delete(id)
    }
    tx.oncomplete = () => {
      notifyListeners(guard)
      resolve()
    }
  })
  if (guard && released?.type === 'update' && released.collectionType === 'calendar' &&
      released.itemUid && released.collectionUid) {
    const { restoreReleasedEvent } = await import('./sync-page-consumer')
    await restoreReleasedEvent(released.itemUid, released.collectionUid, guard)
  }
}

/**
 * Remove every pending or failed mutation for one logical item. Successful
 * online mutations use this to supersede stale offline work before a later
 * replay can overwrite or resurrect newer server state.
 */
export async function removeItemMutations(
  collectionType: CollectionTypeKey,
  itemUid: string,
  guard: OfflineQueueAccountGuard,
): Promise<number> {
  assertGuard(guard)
  const db = await openDB()
  assertGuard(guard)
  return new Promise<number>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    const request = store.getAll()
    let removed = 0
    request.onsuccess = () => {
      try {
        assertGuard(guard)
        for (const entry of request.result as QueueEntry[]) {
          if (
            entry.accountFingerprint === guard.accountFingerprint
            && entry.collectionType === collectionType
            && (entry.itemUid === itemUid || entry.tempId === itemUid)
            // Sealed custody (#744) leaves only by a revision-checked acknowledgement,
            // a legacy entry only by an explicit Dismiss.
            && !entry.sealed
            && !isLegacyEntry(entry)
          ) {
            store.delete(entry.id)
            removed++
          }
        }
        queueCommitGuard(store, tx, guard)
      } catch (err) {
        abort(err)
      }
    }
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => {
      notifyListeners(guard)
      resolve(removed)
    }
  })
}

async function updateEntry(entry: QueueEntry, guard?: OfflineQueueAccountGuard): Promise<void> {
  assertCanPersistEntry(entry)
  assertGuard(guard)
  if (guard && entry.accountFingerprint !== guard.accountFingerprint) throw new AccountBoundaryChangedError()
  const db = await openDB()
  assertGuard(guard)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    failOnStorageError(tx, reject)
    store.put(entry)
    queueCommitGuard(store, tx, guard)
    tx.oncomplete = () => {
      notifyListeners(guard)
      resolve()
    }
  })
}

/**
 * Puts records kept at a session end (#1267) back as they were: the same id and
 * fields, for this account only. Nothing is compacted or renumbered, so a
 * record returned twice is written over itself. With `current`, the write
 * commits only while it holds.
 */
export async function putKeptEntries(entries: readonly QueueEntry[], guard: OfflineQueueAccountGuard, current?: () => boolean): Promise<void> {
  if (entries.length === 0) return
  for (const entry of entries) {
    assertCanPersistEntry(entry)
    if (entry.accountFingerprint !== guard.accountFingerprint || typeof entry.id !== 'string' || !entry.id) {
      throw new AccountBoundaryChangedError()
    }
  }
  assertGuard(guard)
  const db = await openDB()
  assertGuard(guard)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    // The commit guard aborts with no error when the account changed. Storage that did not take
    // the records is not that: a full disk aborts the commit with QuotaExceededError.
    failOnStorageError(tx, reject)
    for (const entry of entries) store.put(entry)
    queueCommitGuard(store, tx, guard, current)
    tx.oncomplete = () => {
      notifyListeners(guard)
      resolve()
    }
  })
}

/** What became of records kept at a session end when they were removed from the queue. */
export interface KeptEntriesRemoval {
  /** Ids no longer queued: finished or discarded after they were read. */
  missing: string[]
  /** Records that changed after they were read, as they are now; they stay queued. */
  changed: QueueEntry[]
}

/**
 * Removes records just kept at a session end (#1267), each only while it is
 * still exactly the record that was kept, in one transaction. Reports the
 * records that finished or changed meanwhile, so the caller can drop or renew
 * their kept copies.
 */
export async function removeKeptEntries(entries: readonly QueueEntry[], current?: () => boolean): Promise<KeptEntriesRemoval> {
  if (entries.length === 0) return { missing: [], changed: [] }
  const kept = new Map(entries.map((entry) => [entry.id, JSON.stringify(entry)]))
  const db = await openDB()
  if (current && !current()) throw new AccountBoundaryChangedError()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const missing = new Set(kept.keys())
    const changed: QueueEntry[] = []
    tx.oncomplete = () => {
      if (!current || current()) notifyListeners()
      resolve({ missing: Array.from(missing), changed })
    }
    failOnStorageError(tx, reject)
    withAccountStorageGuard(store, current, () => {
      const request = store.getAll()
      request.onsuccess = () => {
        for (const entry of request.result as QueueEntry[]) {
          const json = kept.get(entry.id)
          if (json === undefined) continue
          missing.delete(entry.id)
          if (json === JSON.stringify(entry)) store.delete(entry.id)
          else changed.push(entry)
        }
      }
    })
  })
}

/** The Web Lock a replay holds per record while a session end keeps records or a sign-in returns them (#1267). */
const REPLAY_LOCK = 'silentsuite-offline-queue-replay'

/**
 * How long a replay waits for the replay lock before each record, and keeping
 * or returning changes waits for replays in this browser's tabs to finish the
 * record each is sending (#1267).
 */
export const REPLAY_LOCK_WAIT_MS = 10_000

/** Whether this browser has Web Locks, so the replay lock holds anything (#1267). */
export function hasReplayLock(): boolean {
  const locks: LockManager | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks
  return !!locks && typeof locks.request === 'function'
}

/**
 * Holds the queue's replay lock across this browser's tabs: shared while a
 * replay runs one record, exclusive while records are kept at a session end or
 * returned at sign-in (#1267). Resolves to its release, or null when it was not
 * granted within `waitMs`. Where Web Locks are missing it holds nothing.
 */
export async function holdReplayLock(mode: 'shared' | 'exclusive', waitMs?: number): Promise<(() => void) | null> {
  const locks: LockManager | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks
  if (!locks || typeof locks.request !== 'function') return () => {}
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const controller = waitMs === undefined ? undefined : new AbortController()
  const timer = controller ? setTimeout(() => controller.abort(), waitMs) : undefined
  try {
    await new Promise<void>((granted, refused) => {
      locks.request(REPLAY_LOCK, { mode, signal: controller?.signal }, () => {
        granted()
        return held
      }).catch(refused)
    })
    return release
  } catch (err) {
    if (controller?.signal.aborted) return null
    throw err
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** A session end's hold on the queue (#1267); see holdQueueForSessionEnd. */
export interface SessionEndHold {
  /** Keeps the hold until `work` settles too, even past release. */
  track(work: Promise<unknown>): void
  /** Removes the record that the session ended: the session stays after all. */
  reopen(): Promise<void>
  /** Lets go of the queue once tracked work has settled. Only the first call counts. */
  release(): void
}

async function writeSessionEnded(accountFingerprint: string, ended: boolean): Promise<void> {
  const db = await openDB()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    failOnStorageError(tx, reject, () => new DOMException('Transaction aborted', 'AbortError'))
    if (ended) store.put({ id: sessionEndedId(accountFingerprint), accountFingerprint, endedAt: Date.now() })
    else store.delete(sessionEndedId(accountFingerprint))
    tx.oncomplete = () => resolve()
  })
}

/**
 * A session end without Log out holds the queue from keeping the account's records until it
 * clears the queue (#1267): it takes the exclusive replay lock, so no replay sends a record and no
 * sign-in returns kept changes meanwhile, then records that the account's session ended, so a write
 * from any tab that waited for it is refused instead of landing in a queue about to be cleared.
 * That record outlives the clear (clearAll with `keepSessionEnded`) until a session of the account
 * starts again (reopenAfterSessionEnd), or reopen() when the session stays after all.
 * Null when the lock was not granted within `waitMs`, and where Web Locks are missing: no change is
 * kept there.
 */
export async function holdQueueForSessionEnd(accountFingerprint: string, waitMs: number): Promise<SessionEndHold | null> {
  if (!accountFingerprint || !hasReplayLock()) return null
  const unlock = await holdReplayLock('exclusive', waitMs)
  if (!unlock) return null
  const tracked: Promise<unknown>[] = []
  let released = false
  const release = () => {
    if (released) return
    released = true
    void Promise.allSettled(tracked).then(() => unlock())
  }
  try {
    await writeSessionEnded(accountFingerprint, true)
  } catch (err) {
    release()
    throw err
  }
  return {
    track: (work) => { tracked.push(work) },
    reopen: () => writeSessionEnded(accountFingerprint, false),
    release,
  }
}

/**
 * A session of this account starts (#1267): writes may add to the queue again. The record that
 * its last session ended goes under the exclusive replay lock, so never inside another tab's
 * session end; when that lock is not granted in time it goes without it, as a session that just
 * started must be able to save. With `keptForMs`, the account's note text queued after that end
 * goes first once it is that old, as kept changes do: without the record it would be ordinary held
 * text again, kept with no end. A failed delete leaves the text and still reopens.
 */
export async function reopenAfterSessionEnd(accountFingerprint: string, keptForMs?: number, now = Date.now()): Promise<void> {
  if (!accountFingerprint || !await hasSessionEnded(accountFingerprint)) return
  const unlock = await holdReplayLock('exclusive', REPLAY_LOCK_WAIT_MS)
  if (!unlock) logger.warn('OfflineQueue', 'The queue reopens without the replay lock')
  try {
    if (keptForMs !== undefined) {
      try {
        await deleteNoteTextQueuedAfterSessionEnd((record) => record.accountFingerprint === accountFingerprint && !(record.createdAt + keptForMs > now))
      } catch (err) {
        logger.warn('OfflineQueue', 'Expired note text stored after a session end could not be deleted', getSafeErrorDetails(err))
      }
    }
    await writeSessionEnded(accountFingerprint, false)
  } finally {
    unlock?.()
  }
}

/**
 * Deletes the records that a session ended once they are `maxAgeMs` old (#1267), as kept changes are:
 * no tab still waits on one by then, and each names an account and when its session ended here. One
 * stays while note text queued after it is left: that text counts with the kept changes until it goes
 * itself (kept-changes.ts), and without this record it would be an ordinary queue record again.
 */
export async function clearExpiredSessionEnded(maxAgeMs: number, now = Date.now()): Promise<void> {
  const db = await openDB()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const request = store.getAll()
    request.onsuccess = () => {
      const values = request.result as Array<{ id?: unknown; accountFingerprint?: unknown; endedAt?: unknown }>
      const textLeft = new Set(noteTextQueuedAfterSessionEnd(values).map((record) => record.accountFingerprint))
      for (const value of values) {
        if (!isSessionEndedRecord(value) || (typeof value.endedAt === 'number' && value.endedAt + maxAgeMs > now)) continue
        if (typeof value.accountFingerprint === 'string' && textLeft.has(value.accountFingerprint)) continue
        store.delete(value.id as string)
      }
    }
    tx.oncomplete = () => resolve()
    failOnStorageError(tx, reject, () => new DOMException('Transaction aborted', 'AbortError'))
  })
}

/** Whether this account's record is still queued; a session end may have kept it meanwhile (#1267). */
const replayingCalendarCreates = new Set<string>()

async function isStillQueued(id: string, guard: OfflineQueueAccountGuard, rev?: number): Promise<boolean> {
  const db = await openDB()
  assertGuard(guard)
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(id)
    request.onsuccess = () => {
      const current = request.result as QueueEntry | undefined
      resolve(current?.accountFingerprint === guard.accountFingerprint && (rev === undefined || current.rev === rev))
    }
    request.onerror = () => reject(request.error)
  })
}

/** Ordinary failed work; a failed legacy entry (#744 §12) leaves only by its own Dismiss. */
function isOrdinaryFailed(entry: QueueEntry): boolean {
  return entry.status === 'failed' && !isLegacyEntry(entry)
}

export async function getFailedCount(guard: OfflineQueueAccountGuard): Promise<number> {
  const entries = await getAll(guard)
  assertGuard(guard)
  return entries.filter(isOrdinaryFailed).length
}

/**
 * Clears the queue. A session end without Log out keeps the records that mark sessions ended on
 * this device (`keepSessionEnded`, #1267), so a write waiting for it is refused afterwards.
 */
export async function clearAll(current?: () => boolean, keepSessionEnded = false): Promise<void> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    // A session end's keep took what it kept out of the queue: note text still there is deleted here,
    // such as another account's, or all of it when the keep failed.
    let noteTextRemoved = !keepSessionEnded
    tx.oncomplete = () => {
      if (!current || current()) notifyListeners()
      // A tab still signed in to the account that text belongs to may count it as kept.
      if (noteTextRemoved) postHeldRecordsRemoved()
      resolve()
    }
    // Its boundary check (withAccountStorageGuard) is what aborts with no error: an account change, never a full disk.
    failOnStorageError(tx, reject, () => (current ? new AccountBoundaryChangedError() : new DOMException('Transaction aborted', 'AbortError')))
    const store = tx.objectStore(STORE_NAME)
    withAccountStorageGuard(store, current, () => {
      if (!keepSessionEnded) {
        store.clear()
        return
      }
      const request = store.openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const entry = cursor.value as QueueEntry
        if (!isSessionEndedRecord(entry)) {
          cursor.delete()
          if (isSealedNoteText(entry)) noteTextRemoved = true
        }
        cursor.continue()
      }
    })
  })
}

/**
 * Sign-in boundary: keep only the work owned by the account that just proved
 * its credentials, and remove every other account's records (and records with
 * no owner) in one transaction. Re-signing in to the same account, for example
 * after a Billing outage signed this tab out, must not erase its pending
 * changes. An empty fingerprint keeps nothing.
 */
export async function clearOtherAccounts(accountFingerprint: string, guard?: OfflineQueueAccountGuard, current?: () => boolean): Promise<void> {
  await clearMatchingEntries((entry) => !accountFingerprint || entry.accountFingerprint !== accountFingerprint, guard, current)
}

/** Android Log out removes only changes the signed-in account owns. */
export async function clearAccount(accountFingerprint: string | null, current?: () => boolean): Promise<void> {
  if (!accountFingerprint) return
  const guard = { accountEpoch: getAccountEpoch(), accountFingerprint }
  await clearMatchingEntries((entry) => entry.accountFingerprint === accountFingerprint, guard, current)
}

async function clearMatchingEntries(matches: (entry: QueueEntry) => boolean, guard?: OfflineQueueAccountGuard, current?: () => boolean): Promise<void> {
  const assertCurrent = () => {
    assertGuard(guard)
    if (current && !current()) throw new AccountBoundaryChangedError()
  }
  const db = await openDB()
  assertCurrent()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const abort = failOnStorageError(tx, reject)
    const request = store.openCursor()
    let noteTextRemoved = false
    request.onsuccess = () => {
      try { assertCurrent() } catch (err) {
        abort(err)
        return
      }
      const cursor = request.result
      if (!cursor) {
        queueCommitGuard(store, tx, guard, current)
        return
      }
      const entry = cursor.value as QueueEntry
      if (matches(entry)) {
        cursor.delete()
        if (isSealedNoteText(entry)) noteTextRemoved = true
      }
      cursor.continue()
    }
    tx.oncomplete = () => {
      if (!current || current()) notifyListeners(guard)
      // A tab still signed in to the account that text belongs to may count it as kept.
      if (noteTextRemoved) postHeldRecordsRemoved()
      resolve()
    }
  })
}

export async function clearFailed(guard: OfflineQueueAccountGuard): Promise<void> {
  const notesAccess = guard ? captureAndroidNotesAccess('notes', guard.accountFingerprint) : () => !isAndroidBundle
  const entries = await getAll(guard)
  assertGuard(guard)
  for (const entry of entries) {
    if (!isOrdinaryFailed(entry)) continue
    if (entry.collectionType === 'notes' && !notesAccess()) continue
    const entryGuard = guard && entry.collectionType === 'notes' ? { ...guard, notesAccess } : guard
    await remove(entry.id, entryGuard)
    assertGuard(entryGuard)
  }
}

/** Reset failed entries back to pending so they can be retried */
export async function retryFailed(guard: OfflineQueueAccountGuard): Promise<void> {
  const notesAccess = guard ? captureAndroidNotesAccess('notes', guard.accountFingerprint) : () => !isAndroidBundle
  const entries = await getAll(guard)
  assertGuard(guard)
  for (const entry of entries) {
    if (isOrdinaryFailed(entry)) {
      if (entry.collectionType === 'notes' && !notesAccess()) continue
      const entryGuard = guard && entry.collectionType === 'notes' ? { ...guard, notesAccess } : guard
      await updateEntry({ ...entry, status: 'pending', retryCount: 0 }, entryGuard)
      assertGuard(entryGuard)
    }
  }
}

/**
 * Replay all pending entries in FIFO order.
 * A null result defers the entry without any retry or acknowledgement.
 * On failure, increments retryCount;
 * after MAX_RETRIES, marks as 'failed'.
 * A record whose queue read fails is not sent and spends no retry. When another
 * tab keeps or returns records (#1267) past `lockWaitMs`, the replay stops
 * without sending; a later one tries again.
 */
export async function replay(
  executeMutation: (entry: QueueEntry, checkpoint: ReplayCheckpoint) => Promise<ConfirmedRemoteMutation | null>,
  guard: OfflineQueueAccountGuard,
  lockWaitMs = REPLAY_LOCK_WAIT_MS,
): Promise<ReplayResult[]> {
  // Match enqueue's runtime boundary: JavaScript callers, `any`, and stale
  // bundles must fail before getAll/openDB or any remote executor can run.
  if (!guard) throw new AccountBoundaryChangedError()
  try {
  assertGuard(guard)
  const entries = await getAll(guard)
  assertGuard(guard)
  // Held sealed custody and legacy entries (#744) wait for an explicit user action.
  const pending = entries.filter(isReplayEligible)
  const results: ReplayResult[] = []

  for (const entry of pending) {
    let currentEntry = entry
    let remoteMutationConfirmed = false
    let remoteProgressConfirmed = false
    // A session end keeps records, and a sign-in returns them, under the exclusive lock (#1267):
    // recheck each record after taking the lock before sending it.
    // Only one replay may look up a new event's UID and then create it. Web Locks
    // cover other tabs. The set also covers overlapping retries without Web Locks.
    const draft = entry.collectionType === 'calendar' && entry.type === 'create' && !!entry.sealed
    const release = await holdReplayLock(draft ? 'exclusive' : 'shared', lockWaitMs)
    if (!release) break
    if (draft && replayingCalendarCreates.has(entry.id)) {
      release()
      continue
    }
    if (draft) replayingCalendarCreates.add(entry.id)
    try {
      assertGuard(guard)
      let queued: boolean
      try {
        queued = await isStillQueued(entry.id, guard, draft ? entry.rev : undefined)
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError) throw err
        // Unknown whether it is still queued: nothing was sent, so no retry is spent.
        results.push({ entry, success: false, error: err instanceof Error ? err.message : String(err) })
        continue
      }
      if (!queued) continue
      assertGuard(guard)
      const checkpoint: ReplayCheckpoint = async (progress) => {
        // target-confirmed is emitted only after a remote item was found or
        // created. Record that before the local transaction so an IndexedDB
        // checkpoint failure cannot consume the remote retry budget.
        if (progress.replayPhase === 'target-confirmed' && progress.confirmedTargetUid) {
          remoteProgressConfirmed = true
        }
        const updated = { ...currentEntry, ...progress }
        await updateEntry(updated, guard)
        currentEntry = updated
      }
      const result = await executeMutation(currentEntry, checkpoint)
      assertGuard(guard)
      if (result === null) continue
      if (!result || result.remoteMutationConfirmed !== true) {
        throw new ReplayNotConfirmedError('Replay mutation did not receive affirmative remote confirmation')
      }
      remoteMutationConfirmed = true
      if (result.beforeAcknowledgement) {
        await result.beforeAcknowledgement()
        assertGuard(guard)
      }
      if (currentEntry.sealed) {
        // Acknowledge only the record version the write was proved for. A
        // successor that replaced it meanwhile stays queued with its bytes.
        const acknowledged = await casStub(entry.id, result.acknowledgeRev ?? currentEntry.rev, 'delete', guard)
        assertGuard(guard)
        if (!acknowledged) {
          results.push({ entry, success: false, error: 'Replaced before acknowledgement; the successor stays queued' })
          continue
        }
        result.onAcknowledged?.()
      } else {
        await remove(entry.id, guard)
      }
      assertGuard(guard)
      results.push({ entry, success: true, itemUid: result.itemUid })
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError) return []
      assertGuard(guard)
      if (remoteMutationConfirmed || remoteProgressConfirmed) {
        // The server mutation is complete. A local checkpoint/removal failure
        // must not consume the remote retry budget or mark completed work failed.
        results.push({ entry, success: false, error: err instanceof Error ? err.message : String(err) })
        continue
      }
      if (err instanceof QueueReadAbort || isStorageError(err)) {
        // This device's storage failed before the server confirmed anything: not a refusal by the
        // server, so no retry is counted, and the rest waits for storage that works.
        results.push({ entry, success: false, error: err instanceof Error ? err.message : String(err) })
        break
      }
      // Etebase drops the structured 403 code. A plan limit can clear after
      // an upgrade or deletion, so the original edit must remain pending.
      const planLimit = err instanceof Error && err.name === 'PermissionDeniedError'
        && err.message === 'This action exceeds your hosted plan.'
      if (planLimit || err instanceof ReplayNotConfirmedError || isOfflineError(err)) {
        results.push({
          entry,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        })
        if (isOfflineError(err)) break
        continue
      }
      const retryCount = currentEntry.retryCount + 1
      if (currentEntry.sealed) {
        // Sealed custody is held, never failed or dropped, once retries run out.
        await casStub(
          currentEntry.id,
          currentEntry.rev,
          retryCount >= MAX_RETRIES ? { retryCount, held: 'retry-exhausted' } : { retryCount },
          guard,
        )
      } else {
        const status = retryCount >= MAX_RETRIES ? 'failed' : 'pending'
        await updateEntry({ ...currentEntry, retryCount, status }, guard)
      }
      assertGuard(guard)
      results.push({
        entry,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      })
      // If we've hit a network error, stop trying remaining entries
      if (!navigator.onLine) break
    } finally {
      if (draft) replayingCalendarCreates.delete(entry.id)
      release()
    }
  }

  assertGuard(guard)
  return results
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) return []
    throw err
  }
}

export function onCountChange(fn: CountListener): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Returns true if pending entries have reached or exceeded MAX_QUEUE_SIZE */
export async function isQueueFull(guard?: OfflineQueueAccountGuard): Promise<boolean> {
  const entries = await getAll(guard)
  assertGuard(guard)
  return entries.filter(isReplayEligible).length >= MAX_QUEUE_SIZE
}

/** Returns pending entries older than the given threshold (defaults to 24h) */
export async function getStaleEntries(guard: OfflineQueueAccountGuard, thresholdMs: number = STALE_THRESHOLD_MS): Promise<QueueEntry[]> {
  const entries = await getAll(guard)
  assertGuard(guard)
  const cutoff = Date.now() - thresholdMs
  return entries.filter((e) => e.status === 'pending' && e.createdAt < cutoff)
}

/** What enqueue listeners learn of a new entry: the kind of change and its item, never its content. */
export type EnqueuedEntry = Pick<QueueEntry, 'type' | 'collectionType' | 'itemUid'>

type EnqueueListener = (entry: EnqueuedEntry) => void
const enqueueListeners = new Set<EnqueueListener>()

/** Subscribe to enqueue events (fired each time a new entry is added) */
export function onEnqueue(fn: EnqueueListener): () => void {
  enqueueListeners.add(fn)
  return () => { enqueueListeners.delete(fn) }
}

function notifyEnqueueListeners(record: QueueEntry): void {
  const entry: EnqueuedEntry = { type: record.type, collectionType: record.collectionType, itemUid: record.itemUid }
  for (const fn of enqueueListeners) {
    try { fn({ ...entry }) } catch (err) { logger.warn('OfflineQueue', 'Enqueue listener failed', err) }
  }
}

/**
 * The errors IndexedDB itself reports. AbortError is not among them: a fetch
 * that was cancelled reports it too.
 */
const STORAGE_ERROR_NAMES = new Set([
  'QuotaExceededError',
  'UnknownError',
  'ConstraintError',
  'DataError',
  'DataCloneError',
  'InvalidStateError',
  'TransactionInactiveError',
  'ReadOnlyError',
  'VersionError',
])

/**
 * Whether IndexedDB refused the work (a full disk, an I/O failure), by name:
 * the DOMException may come from another realm (a worker, a test's IndexedDB).
 */
export function isStorageError(err: unknown): boolean {
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined
  return typeof name === 'string' && STORAGE_ERROR_NAMES.has(name)
}

/**
 * Whether a queue function's rejection is storage that failed rather than an
 * account change: an IndexedDB refusal, or AbortError, which from the queue
 * means the browser closed the connection (site data cleared while the page was
 * open). Only for errors of this device's IndexedDB work (the queue, the local
 * data cache), never for one a fetch can raise: a cancelled fetch is AbortError too.
 */
export function isQueueStorageFailure(err: unknown): boolean {
  if (isStorageError(err)) return true
  const name = typeof err === 'object' && err !== null ? (err as { name?: unknown }).name : undefined
  return name === 'AbortError'
}

/** Helper: returns true if an error looks like a network/offline error */
export function isOfflineError(err: unknown): boolean {
  // A queue refusal is never "offline": treating it so would hide a failed save.
  if (err instanceof OfflineQueueRefusedError) return false
  // Neither is storage that refused a write (a full disk): while offline it would otherwise read
  // as "offline", and the change it lost would be taken for queued.
  if (isStorageError(err)) return false
  if (!navigator.onLine) return true
  if (err instanceof TypeError && err.message.includes('fetch')) return true
  if (err instanceof DOMException && err.name === 'NetworkError') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /network|offline|failed to fetch|net::ERR_/i.test(msg)
}

/** Reset module state — for testing only */
export async function _resetForTests(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise
      db.close()
    } catch (err) { logger.warn('OfflineQueue', 'Failed to close DB during test reset', err) }
  }
  dbPromise = null
  listeners.clear()
  enqueueListeners.clear()
  counter = 0
  encryptedQueuePersistenceAvailableForTests = false
}

export function _setEncryptedQueuePersistenceAvailableForTests(available: boolean): void {
  encryptedQueuePersistenceAvailableForTests = available
}

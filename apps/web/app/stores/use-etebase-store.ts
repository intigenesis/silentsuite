'use client'

import { collectionPaused, currentUsage, FREE_NOTES, ownNotes, restoreFreeChoices } from '@/app/lib/hosted-plan'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { getSessionScope, readTabSessionOwner } from '@/app/lib/session-scope'
import { isConnectedId } from '@/app/lib/connected-calendar-id'
import { resetHostedEvents } from './hosted-events'
import { resetConnectedCalendars } from './connected-calendars'
import { recordSyncOutcome, recordWebSyncStep } from '@/app/lib/sync-activity'
import { endSessionOnSyncRefusal, isSyncSessionRefusal } from '@/app/lib/sync-session-refusal'
import { KEPT_CHANGES_MS, readKeptRecordPayload, type KeepingAccount } from '@/app/lib/kept-changes'
import type { ImportFacts } from '@/app/lib/import-report'
import { create } from 'zustand'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { normalizeServerUrl } from '@/app/lib/server-url'
import { canDeleteCollection, canWriteCollection } from '@/app/lib/collection-access'
import { requestBirthdayReconcile } from '@/app/lib/birthday-calendar/trigger'
import { noteContactLinkMoveCommitted, requestNoteContactLinkRefresh, resetNoteContactLinks } from '@/app/lib/note-contact-links/trigger'
import {
  isBirthdayProjectionReady,
  projectBirthdayMarkers,
  resetBirthdayMarkers,
  selectManagedBirthdayCalendarIds,
  selectRetiredBirthdayCalendarIds,
  useBirthdayMarkerStore,
} from '@/app/lib/birthday-calendar/markers'
import type {
  CollectionAccessLevel,
  CollectionType,
  ItemMeta,
  SyncChangeEvent,
  ScopedCalendarItems,
} from '@silentsuite/core'
import {
  calendarCreateBinding,
  enqueue,
  casStub,
  getAll as getQueuedMutations,
  insertIfNoOutstanding,
  isLegacyEntry,
  isOfflineError,
  isQueueStorageFailure,
  readOutstanding,
  queueTaskEdit,
  taskEditBinding,
  reopenAfterSessionEnd,
  hasSessionEnded,
  replaceStub,
  remove as removeQueuedMutation,
  removeItemMutations as removeQueuedItemMutations,
  type ConfirmedRemoteMutation,
  type OfflineQueueAccountGuard,
  type QueueEntry,
  type ReplayCheckpoint,
  ReplayNotConfirmedError,
} from '@/app/lib/offline-queue'
import type { OfflineResume } from '@/app/lib/offline-resume'
import type { AcceptedCollection, VerifiedItems } from '@/app/lib/offline-copy'
import { offlineGeneration } from '@/app/lib/offline-generation'
import { quietOfflineToastForDelete } from '@/app/lib/offline-save-notice'
import { secureGet } from '@/app/lib/secure-storage'
import { bindSessionAccount, installSessionRenewal } from '@/app/lib/session-renewal'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { androidDomainVisible, assertAndroidNotesAccess, captureAndroidNotesAccess, publishAndroidOfflineBinding, publishAndroidPresentation, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import type { PageConsumerHost } from '@/app/lib/sync-page-consumer'
import { logger } from '@/app/lib/logger'
import { parseVCard, splitVCardFile } from '@silentsuite/core/utils/vcard-parser'
import {
  collectionKeyPinStore,
  ensureEncryptedEnvelope as cacheEnsureEncryptedEnvelope,
  openStoredEnvelope as cacheOpenStoredEnvelope,
  ensureFingerprint as cacheEnsureFingerprint,
  putItem as cachePutItem,
  getItemsByType as cacheGetItemsByType,
  openQueuePayload as cacheOpenQueuePayload,
  sealQueuePayload as cacheSealQueuePayload,
  sealedPayloadDigest as cacheSealedPayloadDigest,
} from '@/app/lib/data-cache'
import { contactSource } from '@/app/lib/contact-source'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { markDisplayOnlyNotebook, recordNotebookListSource } from '@/app/lib/display-only-notebooks'
import { RestoreDiagnosticsRecorder, classifySessionPersistence } from '@/app/lib/sync-restore-diagnostics'
import {
  AccountBoundaryChangedError,
  assertCurrentAccountEpoch,
  boundLogoutGeneration,
  bumpAccountEpoch,
  captureSessionBoundary,
  establishLogoutGeneration,
  getAccountEpoch,
  isCurrentAccountEpoch,
  readLogoutGeneration,
  releaseLogoutGeneration,
} from '@/app/lib/account-epoch'
import { assertOfflineQueueAccountGuard, captureOfflineQueueAccountGuard, isOfflineQueueBoundaryCancellation } from '@/app/lib/offline-queue-account'

/**
 * Holds live Etebase SDK objects (Account, Collections, Items, SyncEngine).
 * These are non-serializable and must NOT go through Zustand persist.
 * This store is the bridge between the Etebase SDK and the UI data stores.
 */

// We dynamically import Etebase types to avoid SSR issues with the etebase WASM module.
// The actual Etebase SDK objects are stored as `any` in the store and typed at usage sites.

const DEFAULT_ETEBASE_SERVER_URL = ETEBASE_SERVER_URL

function isValidServerUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export { normalizeServerUrl }

/** Read the user's custom server URL from localStorage, falling back to the env default. */
function getServerUrl(): string {
  if (typeof window !== 'undefined') {
    const custom = localStorage.getItem('silentsuite-server-url')
    if (custom && custom.trim()) {
      const normalized = normalizeServerUrl(custom)
      if (isValidServerUrl(normalized)) return normalized
    }
  }
  return DEFAULT_ETEBASE_SERVER_URL
}

const COLLECTION_TYPE_CALENDAR = 'etebase.vevent'
const COLLECTION_TYPE_TASKS = 'etebase.vtodo'
const COLLECTION_TYPE_CONTACTS = 'etebase.vcard'
const COLLECTION_TYPE_NOTES = 'etebase.md.note'

type CollectionTypeKey = 'calendar' | 'tasks' | 'contacts' | 'notes' | 'preferences'
type VisibleCollectionTypeKey = Exclude<CollectionTypeKey, 'preferences'>
type DomainLoadStatus = 'unknown' | 'loaded' | 'failed'
type DomainLoadState = Record<CollectionTypeKey, DomainLoadStatus>
type CollectionMetaUpdates = { name?: string; description?: string; color?: string; mtime?: number }
type EtebaseCore = typeof import('@silentsuite/core')

/** `revision` is paired from the same SDK item as `content` by core `savedRevisionOf` (#744); null when unknown. */
type CachedContentItem = { uid: string; content: string; collectionUid: string; meta?: ItemMeta; revision: string | null }

interface ScopedCalendarRequest {
  masterUid: string
  tempUid?: string
  baseRevision: string
  sourceCalendarUid: string
  targetCalendarUid: string
  masterContent: string
  copyContent: string
  intent: string
}

type ScopedCalendarResult =
  | { kind: 'saved'; master: CachedContentItem; copy: CachedContentItem; moveUnconfirmed: boolean; previousIntent?: true }
  | { kind: 'retry-online' | 'conflict' | 'failed' | 'unconfirmed' }

interface ScopedCalendarProgress {
  busy: boolean
  pending?: { prepared: ScopedCalendarItems; request: ScopedCalendarRequest }
  completedRevision?: string
}

const scopedCalendarProgress = new WeakMap<object, { epoch: number; items: Map<string, ScopedCalendarProgress> }>()


/** One visible domain reaching a terminal state during initial restore. */
export type InitialVisibleDomainKey = VisibleCollectionTypeKey
export type InitialDomainLoadStatus = 'loaded' | 'failed'

/**
 * Privacy-safe notification emitted after a single visible domain finishes its
 * initial server enumeration. Carries only aggregate counts and coarse status
 * -- never item UIDs, collection UIDs, or decrypted content.
 */
export interface InitialDomainLoadEvent {
  type: InitialVisibleDomainKey
  status: InitialDomainLoadStatus
  itemCount: number
  pageCount: number
  collectionCount: number
  local?: { syncedAt: number; current: () => boolean }
}

export type ReadLocalItems = () => Promise<CachedContentItem[]>

export interface InitializeOptions {
  firstDomain?: InitialVisibleDomainKey
  isActive?: () => boolean
  onEngineReady?: (engine: InstanceType<EtebaseCore['SyncEngine']>) => void
  /**
   * Called after each visible domain reaches a terminal ('loaded'/'failed')
   * state and the store's maps + domainLoadState have been published. Lets a
   * fast domain (calendar) paint before slower domains finish enumerating.
   */
  onDomainLoaded?: (event: InitialDomainLoadEvent, readLocalItems?: ReadLocalItems) => boolean | void | Promise<boolean | void>
  onSuccessfulPoll?: () => void
}

const UNKNOWN_DOMAIN_LOAD_STATE: DomainLoadState = {
  calendar: 'unknown',
  tasks: 'unknown',
  contacts: 'unknown',
  notes: 'unknown',
  preferences: 'unknown',
}

function unknownDomainLoadState(): DomainLoadState {
  return { ...UNKNOWN_DOMAIN_LOAD_STATE }
}

function itemMetaOf(item: { getMeta?: () => ItemMeta } | null | undefined): ItemMeta | undefined {
  return typeof item?.getMeta === 'function' ? item.getMeta() : undefined
}

function incompleteLoadMessage(): string {
  return "This data hasn't finished loading yet. Retry sync, then try again."
}

const COLLECTION_DEFINITIONS: [VisibleCollectionTypeKey, string, string][] = [
  ['calendar', COLLECTION_TYPE_CALENDAR, 'Personal Calendar'],
  ['tasks', COLLECTION_TYPE_TASKS, 'Personal Tasks'],
  ['contacts', COLLECTION_TYPE_CONTACTS, 'Personal Contacts'],
  ['notes', COLLECTION_TYPE_NOTES, 'Personal Notes'],
]

function keyToCollectionType(type: CollectionTypeKey): string {
  if (type === 'calendar') return COLLECTION_TYPE_CALENDAR
  if (type === 'tasks') return COLLECTION_TYPE_TASKS
  if (type === 'contacts') return COLLECTION_TYPE_CONTACTS
  if (type === 'notes') return COLLECTION_TYPE_NOTES
  return 'silentsuite.preferences'
}

async function ensureCollectionsForAccount(
  account: any,
  core: EtebaseCore,
  accountEpoch?: number,
): Promise<Record<CollectionTypeKey, any[]>> {
  const collections: Record<CollectionTypeKey, any[]> = {
    calendar: [],
    tasks: [],
    contacts: [],
    notes: [],
    preferences: [],
  }

  // List every type before creating anything: a default is admitted only when
  // the whole discovery completed, never from a partial or failed listing.
  // Address books share this listing, so a stalled page fails the whole
  // discovery: no partial membership and no defaults.
  const listed = await core.listCollections(
    account, COLLECTION_DEFINITIONS.map(([, type]) => type), { pageTimeoutMs: CONTACTS_REQUEST_TIMEOUT_MS },
  )
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  for (const [key, colType] of COLLECTION_DEFINITIONS) {
    collections[key] = listed.get(colType)!
  }

  const desktopAuth = isDesktopBundle ? (await import('@/app/stores/use-auth-store')).useAuthStore : null
  for (const [key, colType, defaultName] of COLLECTION_DEFINITIONS) {
    const existing = collections[key]
    if (existing.length > 0) {
      logger.debug(`[etebase-store] Found ${existing.length} existing ${key} collection(s)`)
    } else if (key !== 'notes' && androidDomainVisible(key) && (!desktopAuth || desktopAuth.getState().canWrite())) {
      if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
      const created = await runAndroidDomainWrite(key, null, async () => {
        if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
        return core.createCollection(account, colType, { name: defaultName, mtime: Date.now() })
      })
      if (!created) continue
      if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
      collections[key] = [created]
      logger.debug(`[etebase-store] Created ${key} collection: ${created.uid}`)
    }
  }

  return collections
}

/** destroy() failed after invalidating the account boundary; `epoch` is the token it produced. */
export class EtebaseTeardownError extends Error {
  constructor(readonly epoch: number, readonly teardownError: unknown) {
    super('Etebase teardown failed after account invalidation')
    this.name = 'EtebaseTeardownError'
  }
}

/**
 * Account epoch whose initial collection discovery failed before the
 * SyncEngine was started. A later successful reconcile for the same epoch
 * starts that engine once; any other epoch ignores it.
 */
let pendingSyncEngineStart: { accountEpoch: number; onSuccessfulPoll?: () => void } | null = null
let syncSession: {
  epoch: number
  onEngineReady: NonNullable<InitializeOptions['onEngineReady']>
  isActive?: () => boolean
  seeds: Map<string, string | null>
  offline?: OfflineResume
  checkKept?: () => Promise<void>
  /** Android Background refresh only: the consumer's host parts and the per-listing page cap. */
  host?: PageConsumerHost
  maxListPages?: number
} | undefined

// Report only committed coverage. A successful poll alone cannot tell
// whether storage had room for the encrypted snapshot.
function attachOfflineCopy(session: NonNullable<typeof syncSession>, offline: OfflineResume) {
  session.offline = offline
  offline.onSaved = (domain, time) => {
    if (syncSession !== session || session.offline !== offline || !offline.current()) return
    const copy = useEtebaseStore.getState().offlineCopy
    if (copy?.generation !== offline.generation) return
    useEtebaseStore.setState({ offlineCopy: { ...copy, saved: { ...copy.saved, [domain]: time } } })
  }
  useEtebaseStore.setState({ offlineCopy: { generation: offline.generation, saved: {} } })
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.ready) {
    void navigator.serviceWorker.ready.then(registration => {
      if (offline.current()) registration.active?.postMessage({ type: 'PREPARE_OFFLINE_SHELL' })
    }).catch(() => {})
  }
}

/**
 * Construct, track, and start the SyncEngine for discovered collections.
 * Returns null (after stopping the engine) when the account boundary changed
 * while starting.
 */
async function startSyncEngine(
  core: EtebaseCore,
  account: any,
  serverUrl: string,
  collections: Record<CollectionTypeKey, any[]>,
  accountEpoch: number,
  diagnostics?: RestoreDiagnosticsRecorder,
  onSuccessfulPoll?: () => void,
): Promise<any | null> {
  const session = syncSession?.epoch === accountEpoch ? syncSession : undefined
  const consumer = session ? (await import('../lib/sync-page-consumer')).createWebPageConsumer(core, account, accountEpoch, () => syncSession === session && (session.isActive?.() ?? true), session, session.host) : undefined
  assertCurrentAccountEpoch(accountEpoch)
  const engine = new core.SyncEngine({
    serverUrl: isDesktopBundle ? account.serverUrl : serverUrl,
    pollIntervalMs: 30_000,
    // Contacts metadata and list requests share the startup/refresh bound; a timeout fails the poll into its backoff.
    readTimeoutsMs: { 'etebase.vcard': CONTACTS_REQUEST_TIMEOUT_MS },
    ...(session?.maxListPages && { maxListPages: session.maxListPages }),
  }, success => {
    recordSyncOutcome(accountEpoch, success ? 'success' : 'sync_failed')
    requestNoteContactLinkRefresh(accountEpoch)
    if (success && isCurrentAccountEpoch(accountEpoch)) onSuccessfulPoll?.()
  }, consumer)

  try {
    return await trackAndStartSyncEngine(engine, account, collections, accountEpoch, diagnostics)
  } catch (err) {
    // A partially started engine may already hold a poll or reconnect timer.
    engine.stop()
    throw err
  }
}

async function trackAndStartSyncEngine(
  engine: any,
  account: any,
  collections: Record<CollectionTypeKey, any[]>,
  accountEpoch: number,
  diagnostics?: RestoreDiagnosticsRecorder,
): Promise<any | null> {
  // Track all collections
  diagnostics?.startPhase('syncEngineTrackCollections')
  for (const [key, colType] of COLLECTION_DEFINITIONS) {
    for (const collection of collections[key]) {
      trackCollectionWithSyncEngine(engine, key, colType, collection.uid, accountEpoch)
      assertCurrentAccountEpoch(accountEpoch)
    }
  }
  diagnostics?.completePhase('syncEngineTrackCollections', {
    collectionCount: COLLECTION_DEFINITIONS.reduce((count, [key]) => count + collections[key].length, 0),
  })

  if (syncSession?.epoch === accountEpoch) {
    for (const [uid, token] of syncSession.seeds) engine.setStoken(uid, token)
    syncSession.seeds.clear()
    syncSession.onEngineReady(engine)
  }
  diagnostics?.startPhase('syncEngineStart')
  await engine.start(account, diagnostics ? (success: boolean) => {
    if (!success) recordSyncOutcome(accountEpoch, 'sync_init_failed')
  } : undefined)
  if (!isCurrentAccountEpoch(accountEpoch)) {
    engine.stop()
    return null
  }
  diagnostics?.completePhase('syncEngineStart')
  return engine
}

/** Far above any real collection; a listing that reaches it is treated as broken. */
const MAX_ITEM_LIST_PAGES = 10_000

/**
 * One per listing. Called for each page the server marks not done, it returns the
 * cursor for the next page, or throws when that cursor is missing or repeats or the
 * listing runs past `maxPages`, so a misbehaving server cannot keep a loop paging
 * forever or restart it from the first page.
 */
export function nextItemPageStoken(maxPages = MAX_ITEM_LIST_PAGES) {
  const seen = new Set<string>()
  return (page: { stoken?: string | null; done: boolean }): string => {
    if (seen.size + 1 >= maxPages) throw new Error(`Item listing has more than ${maxPages} pages`)
    if (!page.stoken) throw new Error('Item listing is not done but returned no stoken')
    if (seen.has(page.stoken)) throw new Error('Item listing returned a repeated stoken')
    seen.add(page.stoken)
    return page.stoken
  }
}

/**
 * A contacts request that never settles would keep the domain loading forever at
 * startup, or hold every later retry of a refresh. Each request is bounded on its
 * own, so a large address book that keeps making progress is not cut off. A late
 * response is ignored: nothing awaits it any more.
 */
export const CONTACTS_REQUEST_TIMEOUT_MS = 30_000

export class DownloadStalledError extends Error {
  constructor() {
    super('Download stalled')
    this.name = 'DownloadStalledError'
  }
}

function boundDownloadRequest<T>(type: CollectionTypeKey, request: Promise<T>): Promise<T> {
  return type === 'contacts' ? withRequestTimeout(request, CONTACTS_REQUEST_TIMEOUT_MS, new DownloadStalledError()) : request
}

/**
 * List every item for a single visible domain into the shared cache maps.
 * Paginates each concrete collection to completion and skips tombstones.
 * Returns privacy-safe aggregate counts only (no UIDs, no content).
 */
async function loadInitialDomainItems(
  core: EtebaseCore,
  account: any,
  key: VisibleCollectionTypeKey,
  typedCollections: any[],
  maps: {
    itemCache: Map<string, any>
    itemTypeMap: Map<string, CollectionTypeKey>
    itemCollectionMap: Map<string, string>
  },
  accountEpoch: number,
  notesAccess: () => boolean,
  capture?: AcceptedCollection[],
): Promise<{ itemCount: number; pageCount: number; seeds: Map<string, string | null> }> {
  const seeds = new Map<string, string | null>()
  let itemCount = 0
  let pageCount = 0

  for (const collection of typedCollections) {
    let stoken: string | null = null
    let done = false
    const nextStoken = nextItemPageStoken()
    const raw = capture ? [] as any[] : undefined

    while (!done) {
      if (!notesAccess() || !androidDomainVisible(key)) return { itemCount, pageCount, seeds }
      // Double the server default on cold opens. Photo-heavy pages can be large at the 500-item cap.
      const response = await boundDownloadRequest(key, core.listItems(account, collection, stoken, 100))
      assertCurrentAccountEpoch(accountEpoch)
      if (!notesAccess()) return { itemCount, pageCount, seeds }
      pageCount += 1
      for (const item of response.items) {
        raw?.push(item)
        assertCurrentAccountEpoch(accountEpoch)
        if (item.isDeleted) continue
        if (key === 'notes') {
          let meta: ItemMeta | undefined
          try {
            meta = itemMetaOf(item)
          } catch (err) {
            // Metadata that does not decode here skips this note alone; it never fails the
            // other notes.
            logger.warn('[etebase-store] Skipped a note whose metadata does not decode', getSafeErrorDetails(err))
            continue
          }
          // Etebase notes spec: only items with an empty `type` are notes.
          if (!core.isMarkdownNoteItem(meta)) continue
        }
        maps.itemCache.set(item.uid, item)
        maps.itemTypeMap.set(item.uid, key)
        maps.itemCollectionMap.set(item.uid, collection.uid)
        itemCount += 1
      }
      done = response.done
      if (done && (response.stoken || capture)) seeds.set(collection.uid, response.stoken ?? null)
      if (done && raw) capture!.push({ collection, items: raw, previous: null, next: response.stoken ?? null, done })
      if (!done) stoken = nextStoken(response)
    }
  }

  return { itemCount, pageCount, seeds }
}

function buildInitialDomainPublish(
  state: EtebaseState,
  key: VisibleCollectionTypeKey,
  loadedMaps: {
    itemCache: Map<string, any>
    itemTypeMap: Map<string, CollectionTypeKey>
    itemCollectionMap: Map<string, string>
  },
  domainLoadState: DomainLoadState,
  status: InitialDomainLoadStatus,
): Partial<EtebaseState> {
  const itemCache = new Map(state.itemCache)
  const itemTypeMap = new Map(state.itemTypeMap)
  const itemCollectionMap = new Map(state.itemCollectionMap)

  // Early-paint domains can be interacted with while slower domains are still
  // enumerating. Publish only the domain that just reached a terminal state;
  // otherwise a later tasks/contacts publish can overwrite calendar mutations
  // made against the live store with an older local snapshot.
  if (status === 'loaded') {
    for (const [uid, type] of itemTypeMap.entries()) {
      if (type !== key) continue
      itemCache.delete(uid)
      itemTypeMap.delete(uid)
      itemCollectionMap.delete(uid)
    }
    for (const [uid, item] of loadedMaps.itemCache.entries()) {
      itemCache.set(uid, item)
    }
    for (const [uid, type] of loadedMaps.itemTypeMap.entries()) {
      itemTypeMap.set(uid, type)
    }
    for (const [uid, collectionUid] of loadedMaps.itemCollectionMap.entries()) {
      itemCollectionMap.set(uid, collectionUid)
    }
  }

  return {
    itemCache,
    itemTypeMap,
    itemCollectionMap,
    domainLoadState: { ...state.domainLoadState, ...domainLoadState },
  }
}

/** The collections each engine tracks here: tracking one again would reset its sync token. */
const engineTrackedCollections = new WeakMap<object, Set<string>>()

function trackCollectionWithSyncEngine(
  syncEngine: any | null,
  type: CollectionTypeKey,
  collectionType: string,
  collectionUid: string,
  accountEpoch?: number,
): boolean {
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  if (!syncEngine || !androidDomainVisible(type)) return false
  const tracked = engineTrackedCollections.get(syncEngine) ?? new Set<string>()
  if (tracked.has(collectionUid)) return true
  tracked.add(collectionUid)
  engineTrackedCollections.set(syncEngine, tracked)
  syncEngine.trackCollection(collectionType as CollectionType, collectionUid)
  return true
}

function untrackCollectionWithSyncEngine(syncEngine: any | null, collectionUid: string): void {
  if (!syncEngine) return
  engineTrackedCollections.get(syncEngine)?.delete(collectionUid)
  syncEngine.untrackCollection(collectionUid)
}

/**
 * The store publishes an engine only after its first poll, and the engine tracks the collections
 * it was started with. A collection the store listed meanwhile (a create, a discovery) found no
 * engine to track it, and discovery skips a collection the store already lists, so no poll would
 * ever read it; one the store dropped meanwhile (a delete, a discovery) found none to untrack it.
 * Right before the publish, the engine untracks what the store no longer lists (`listed`) and
 * tracks every listed collection of a visible type; the ones it already tracks are left as they are.
 * The engine is started and not yet published, so no teardown can reach it. Both callers check the
 * account epoch right before this synchronous call, so no run is known to throw here; the stop is
 * defensive, as `startSyncEngine` stops an engine whose start fails.
 */
function trackListedCollections(syncEngine: any, listed: Record<CollectionTypeKey, any[]>, accountEpoch: number): void {
  try {
    const listedUids = new Set(Object.values(listed).flatMap((collections) => collections.map((collection) => collection.uid)))
    for (const uid of [...(engineTrackedCollections.get(syncEngine) ?? [])]) {
      if (!listedUids.has(uid)) untrackCollectionWithSyncEngine(syncEngine, uid)
    }
    for (const [key, colType] of COLLECTION_DEFINITIONS) {
      for (const collection of listed[key]) trackCollectionWithSyncEngine(syncEngine, key, colType, collection.uid, accountEpoch)
    }
  } catch (err) {
    syncEngine.stop()
    throw err
  }
}

/**
 * Cached content for most types is the raw item content. Notes also carry
 * their title and mtime in item metadata, so their cache record is the
 * core `serializeNote` envelope holding both.
 */
async function toCacheContent(
  type: CollectionTypeKey,
  itemUid: string,
  collectionUid: string,
  content: string,
  meta?: ItemMeta,
): Promise<string> {
  if (type !== 'notes') return content
  const core = await import('@silentsuite/core')
  return core.serializeNote(core.noteFromEtebaseItem(itemUid, content, meta, collectionUid))
}

export type SealIntent = 'note' | 'favorite'

/**
 * The Save as a copy prepared for refused note text (#1113 D1): the copy's UID,
 * its revision, the SDK's cacheSave of the item, base64, and every revision of
 * the copy sent so far, oldest first (`revision` last). The cacheSave bytes are
 * Etebase ciphertext under the notebook's keys, never plaintext; revisions are
 * random IDs the server already holds for a copy that landed.
 */
export interface SealedNoteCopy {
  uid: string
  item: string
  revision: string
  sent: string[]
}

/** The most revisions one copy is sent with; newer text after that goes onto the copy once it is confirmed. */
export const MAX_NOTE_COPY_REVISIONS = 32

/**
 * v1: queued note custody (#744). v2: the same, written for note text whose save
 * was refused (held 'base-changed') or failed (held 'retry-exhausted') (#1113 D1),
 * with an optional prepared copy. Replay of
 * v2 ignores `copy`; a build that knows only v1 holds a v2 record as 'unreadable'.
 */
interface SealedNotePayload {
  v: 1 | 2
  kind: 'note'
  body: { content: string; meta: { name: string; mtime: number } }
  base: { revision: string | null; digest: string }
  prior: string[]
  copy?: SealedNoteCopy
}

const SEALED_DIGEST = /^[0-9a-f]{64}$/
const SEALED_COPY_ITEM = /^[A-Za-z0-9+/]+={0,2}$/

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const own = Object.keys(value)
  return own.length === keys.length && keys.every((key) => own.includes(key))
}

/** Exact validation of an opened sealed note payload (#744 §2); anything else is unreadable. */
function parseSealedNotePayload(plaintext: string): SealedNotePayload | null {
  let value: unknown
  try {
    value = JSON.parse(plaintext)
  } catch {
    return null
  }
  const v1Keys = ['v', 'kind', 'body', 'base', 'prior']
  if (!hasExactKeys(value, v1Keys) && !hasExactKeys(value, [...v1Keys, 'copy'])) return null
  if (value.kind !== 'note') return null
  if (value.v === 1) {
    if ('copy' in value) return null
  } else if (value.v === 2) {
    if ('copy' in value) {
      const copy = value.copy
      if (!hasExactKeys(copy, ['uid', 'item', 'revision', 'sent'])) return null
      if (typeof copy.uid !== 'string' || copy.uid.length === 0) return null
      if (typeof copy.revision !== 'string' || copy.revision.length === 0) return null
      if (typeof copy.item !== 'string' || !SEALED_COPY_ITEM.test(copy.item)) return null
      const { sent } = copy
      if (!Array.isArray(sent) || sent.length === 0 || sent.length > MAX_NOTE_COPY_REVISIONS) return null
      if (!sent.every((revision: unknown) => typeof revision === 'string' && revision.length > 0)) return null
      if (sent[sent.length - 1] !== copy.revision) return null
    }
  } else {
    return null
  }
  const { body, base, prior } = value
  if (!hasExactKeys(body, ['content', 'meta']) || typeof body.content !== 'string') return null
  if (!hasExactKeys(body.meta, ['name', 'mtime']) || typeof body.meta.name !== 'string') return null
  if (typeof body.meta.mtime !== 'number' || !Number.isFinite(body.meta.mtime)) return null
  if (!hasExactKeys(base, ['revision', 'digest'])) return null
  if (base.revision !== null && !(typeof base.revision === 'string' && base.revision.length > 0)) return null
  if (typeof base.digest !== 'string' || !SEALED_DIGEST.test(base.digest)) return null
  if (!Array.isArray(prior) || prior.length > 32) return null
  if (!prior.every((digest: unknown) => typeof digest === 'string' && SEALED_DIGEST.test(digest))) return null
  return value as SealedNotePayload
}

/** The text an edit was typed on, with the server revision it was read at (null if unknown). */
export interface SealedEditingBase {
  title: string
  content: string
  revision: string | null
  /**
   * Set on a base reopened from a held note record (#1113 D1), which keeps only
   * the base text's digest: `title` and `content` are then not the base text, no
   * text comparison can prove this base, and only its revision can.
   */
  digestOnly?: string
  /**
   * With `digestOnly`: that record's `prior`, the digests of the texts this text replaced on that base. One of
   * them may have reached the server with its answer lost, so a live note that holds exactly that text is this
   * device's own earlier text, and a save over it is proved (noteHoldsPrior), as replay proves a queued edit.
   */
  prior?: string[]
}

function knownRevision(revision: unknown): revision is string {
  return typeof revision === 'string' && revision.length > 0
}

/** Live note equality with the editing base, after the producer title normalization. */
async function noteMatchesBase(
  core: EtebaseCore,
  item: any,
  itemUid: string,
  base: SealedEditingBase,
  assertGuard: () => void,
): Promise<boolean> {
  if (!item || item.isDeleted) return false
  // A digest-only base has no text to compare: never proved by text.
  if (base.digestOnly !== undefined) return false
  const raw = await item.getContent()
  assertGuard()
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
  const title = core.noteFromEtebaseItem(itemUid, '', item.getMeta()).title
  return title === core.noteFromEtebaseItem(itemUid, '', { name: base.title }).title && text === base.content
}

/** The digest a sealed note record names a text by, in `base` and `prior`: its title as notes show it, and its content. */
async function noteTextDigest(itemUid: string, meta: { name?: string }, content: string): Promise<string> {
  const core = await import('@silentsuite/core')
  return cacheSealedPayloadDigest(['note', core.noteFromEtebaseItem(itemUid, '', meta).title, content])
}

/** Whether the live note holds exactly one of the texts the text on this base replaced (SealedEditingBase.prior). */
async function noteHoldsPrior(
  item: any,
  itemUid: string,
  base: SealedEditingBase,
  assertGuard: () => void,
): Promise<boolean> {
  if (!item || item.isDeleted || !base.prior?.length) return false
  const raw = await item.getContent()
  assertGuard()
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
  const digest = await noteTextDigest(itemUid, item.getMeta(), text)
  assertGuard()
  return base.prior.includes(digest)
}

/**
 * Stub succession (#744 §4, §7 step 2). The new text may replace the note's
 * sealed record only if that record is its single outstanding custody, opens
 * and validates, and is the text this edit was typed on. The replacement
 * keeps the original base proof and appends the replaced body's digest to
 * `prior`; it never takes a cached or fetched server revision. Anything else
 * resolves false and leaves the accepted bytes untouched.
 */
async function replaceNoteStubWithDescendant(
  outstanding: QueueEntry[],
  itemUid: string,
  content: string,
  meta: ItemMeta | undefined,
  base: SealedEditingBase,
  offlineQueueGuard: OfflineQueueAccountGuard,
  accountEpoch: number,
  getState: () => EtebaseState,
): Promise<boolean> {
  const assertGuard = () => assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  const stub = outstanding[0]
  if (outstanding.length !== 1 || !stub || stub.type !== 'sealed-update' || !stub.sealed || typeof stub.rev !== 'number') return false
  if (typeof meta?.name !== 'string' || typeof meta.mtime !== 'number' || !Number.isFinite(meta.mtime)) return false
  // A digest-only base cannot show that this edit was typed on the stub's text.
  if (base.digestOnly !== undefined) return false
  const associatedData = `${offlineQueueGuard.accountFingerprint}|notes|${itemUid}`
  const opened = await cacheOpenQueuePayload(stub.sealed, associatedData, accountEpoch)
  assertGuard()
  if (opened.kind !== 'opened') return false
  const payload = parseSealedNotePayload(opened.plaintext)
  if (!payload) return false
  const core = await import('@silentsuite/core')
  assertGuard()
  const normTitle = (name: string) => core.noteFromEtebaseItem(itemUid, '', { name }).title
  // The declared causal relation: this edit was typed on the stub's own text.
  if (normTitle(payload.body.meta.name) !== normTitle(base.title) || payload.body.content !== base.content) return false
  const replacedDigest = await cacheSealedPayloadDigest(['note', normTitle(payload.body.meta.name), payload.body.content])
  assertGuard()
  // A v2 stub keeps its version and prepared copy (#1113 D1), so the copy id outlives the replacement.
  const successor: SealedNotePayload = {
    v: payload.v,
    kind: 'note',
    body: { content, meta: { name: meta.name, mtime: meta.mtime } },
    base: payload.base,
    prior: [...payload.prior, replacedDigest].slice(-32),
    ...(payload.copy ? { copy: payload.copy } : {}),
  }
  const sealed = await cacheSealQueuePayload(JSON.stringify(successor), associatedData, accountEpoch)
  assertGuard()
  if (!sealed) return false
  const replaced = await replaceStub({ collectionType: 'notes', itemUid }, { id: stub.id, rev: stub.rev }, sealed, offlineQueueGuard)
  assertGuard()
  if (!replaced) return false
  // The replacement is no longer held (replaceStub): replay sends it again, as after the banner's
  // Retry. Set before the save says it is queued, so the next poll finds it owed.
  if (stub.held) {
    await import('@/app/stores/use-sync-store')
      .then(({ heldEditRetried }) => heldEditRetried('notes', accountEpoch))
      .catch(() => {})
  }
  // Custody is durable; a failed display write does not revoke acceptance.
  try {
    const collectionUid = stub.collectionUid ?? ''
    const cacheContent = await toCacheContent('notes', itemUid, collectionUid, content, meta)
    assertGuard()
    await cachePutItem({ itemUid, collectionType: 'notes', collectionUid, content: cacheContent, lastModified: Date.now() }, accountEpoch, offlineQueueGuard.accountFingerprint)
  } catch (displayErr) {
    // Only a boundary this tab crossed revokes it; a display record another tab cleared does not.
    if (displayErr instanceof AccountBoundaryChangedError && !isCurrentAccountEpoch(accountEpoch)) throw displayErr
    logger.warn('[etebase-store] Display write after sealed succession failed', getSafeErrorDetails(displayErr))
  }
  assertGuard()
  return true
}

/**
 * How a note's held page text record is held (#1113 D1): 'base-changed' for text
 * whose save was refused, 'retry-exhausted' for text whose save failed otherwise.
 * Both are existing held reasons; replay never sends either until the user retries.
 */
export type HeldTextReason = 'base-changed' | 'retry-exhausted'

/**
 * Asked by a note save that may send text a held record holds (#1113 D1). `readAgain` reads that record
 * again before each write, and once the queue did not take an offline save. `wanted` is asked with nothing awaited
 * after it, as the write goes out or the edit enters the queue as a record of its own; a save that replaces the
 * queued record its text was typed on (replaceNoteStubWithDescendant) does not ask it. Once it says no (a Discard,
 * or newer text another tab stored there), nothing is sent or queued, and the save resolves false without a refusal.
 * `countedInRecord` is whether the page counts a record as holding the text, or possibly holding it.
 */
export interface HeldTextCheck {
  readAgain: () => Promise<unknown>
  wanted: () => boolean
  countedInRecord: () => boolean
}

function isHeldTextReason(held: QueueEntry['held']): held is HeldTextReason {
  return held === 'base-changed' || held === 'retry-exhausted'
}

/**
 * Whether a note's outstanding custody is exactly its own held text (#1113 D1):
 * one sealed v2 note record held as 'base-changed' or 'retry-exhausted' that opens
 * and validates in this account. Anything else, including an unreadable record, is not.
 */
async function isHeldRefusedTextRecord(
  outstanding: QueueEntry[],
  itemUid: string,
  guard: OfflineQueueAccountGuard,
  accountEpoch: number,
): Promise<boolean> {
  return await openHeldRefusedTextRecord(outstanding, itemUid, guard, accountEpoch) !== null
}

/**
 * The plaintext of a note's own held text record (isHeldRefusedTextRecord); null for anything else.
 * With `targetMissing`, a v2 note record replay held as 'target-missing' opens too (the held-record
 * writer's in-place fallback only).
 */
async function openHeldRefusedTextRecord(
  outstanding: QueueEntry[],
  itemUid: string,
  guard: OfflineQueueAccountGuard,
  accountEpoch: number,
  { targetMissing = false }: { targetMissing?: boolean } = {},
): Promise<string | null> {
  const record = outstanding[0]
  if (outstanding.length !== 1 || !record || record.type !== 'sealed-update' || !record.sealed) return null
  const held = isHeldTextReason(record.held) || (targetMissing && record.held === 'target-missing')
  if (!held || typeof record.rev !== 'number' || record.itemUid !== itemUid) return null
  const opened = await cacheOpenQueuePayload(record.sealed, `${guard.accountFingerprint}|notes|${itemUid}`, accountEpoch)
  if (opened.kind !== 'opened') return null
  return parseSealedNotePayload(opened.plaintext)?.v === 2 ? opened.plaintext : null
}

/**
 * The token a page compares a held record's payload by: the SHA-256 of the title, text, base and
 * copy it holds. Not of when it was written, nor of the digests of text it replaced (`prior`): the
 * same text stored again by another tab, or taken over from a queued edit, is still the same text.
 * In memory only, with the ref; never stored or sent.
 */
function heldRecordPayloadDigest(plaintext: string): Promise<string> {
  const payload = parseSealedNotePayload(plaintext)
  if (!payload) return cacheSealedPayloadDigest(['held-note-record', plaintext])
  const { body, base, copy } = payload
  return cacheSealedPayloadDigest(['held-note-record', JSON.stringify([body.meta.name, body.content, base.revision, base.digest, copy ?? null])])
}

/** A digest of a held note text's title and content, as sealed (HeldNoteRecordRef.unconfirmed). In memory only. */
function heldTextDigest(payload: SealedNotePayload): Promise<string> {
  return cacheSealedPayloadDigest(['held-note-unconfirmed', JSON.stringify([payload.body.meta.name, payload.body.content])])
}

/**
 * A held note record this page wrote or reopened: the queue record's id at its revision,
 * and the digest of the exact plaintext this page last sealed into it or opened from it.
 */
export interface HeldNoteRecordRef {
  id: string
  rev: number
  payload: string
  /**
   * Set when this page's write found the record held as not confirmed ('base-changed', as for a copy that
   * may have landed) with exactly the text it wrote: a digest of that text's title and content. While the
   * page writes that same text, the record stays held as not confirmed.
   */
  unconfirmed?: string
  /**
   * Set once this page's write found the queued text its own was typed on in the record: a digest of that
   * queued text, and the record's own base and the texts replaced on it, which the write kept. This page's
   * later writes of text typed on that same queued text keep them too.
   */
  queued?: { digest: string } & Pick<SealedNotePayload, 'base' | 'prior'>
}

/** A refused note text reopened from its held record (#1113 D1). */
export interface ReopenedHeldNote {
  ref: HeldNoteRecordRef
  itemUid: string
  collectionUid: string
  draft: { title: string; content: string }
  mtime: number
  /** Only the base's revision and digest are stored; its text is not. */
  base: { revision: string | null; digest: string }
  /** The digests of the texts the draft replaced on that base, and the draft's own. */
  prior: string[]
  digest: string
  /**
   * Refused, or failed otherwise; 'target-missing' when replay found its note or notebook gone
   * (after a Retry, or for an offline edit): a page takes that text in as refused.
   */
  reason: HeldTextReason | 'target-missing'
  copy?: SealedNoteCopy
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * Writes held note text as a sealed v2 record held for `reason` (#1113 D1):
 * an update of `known` at its revision when given, else a new record, inserted only
 * while the note has no outstanding custody. The record keeps the draft, the base
 * revision and digest, and the prepared copy, all inside the AES-GCM payload bound
 * to `<fingerprint>|notes|<itemUid>`. Replay never sends it until the user retries
 * it, and no display record is written. Resolves the record now holding this text;
 * null when nothing was written and `known`, if given, is gone; 'gone' when it stored
 * the text in a new record that a read right after no longer finds (another tab
 * discarded it, or stored its own text there, before this page learned its ID);
 * 'other-tab' when `known` now holds what another tab of this browser stored there,
 * which is never replaced; 'blocked' when `known` still exists but could not be updated,
 * or nothing could be sealed, so it may hold older text or copy.
 */
export async function writeHeldNoteRecord(
  itemUid: string,
  collectionUid: string,
  draft: { title: string; content: string },
  base: SealedEditingBase,
  copy: SealedNoteCopy | undefined,
  known: HeldNoteRecordRef | undefined,
  reason: HeldTextReason = 'base-changed',
): Promise<HeldNoteRecordRef | null | 'blocked' | 'other-tab' | 'gone'> {
  const accountEpoch = getAccountEpoch()
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return null
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  // Never another account's cache: one signed in to in another tab since keeps its own, and this text stays in the page.
  await cacheEnsureFingerprint(guard.accountFingerprint, accountEpoch, undefined, { takeOver: false })
  assertGuard()
  // Without the envelope nothing is sealed or written: a record this page knows stays known ('blocked').
  if (!await cacheEnsureEncryptedEnvelope(accountEpoch, guard.accountFingerprint)) return known ? 'blocked' : null
  assertGuard()
  const core = await import('@silentsuite/core')
  assertGuard()
  const meta = core.noteToItemMeta({ title: draft.title, updated_at: new Date() })
  const digest = base.digestOnly ?? await cacheSealedPayloadDigest([
    'note',
    core.noteFromEtebaseItem(itemUid, '', { name: base.title }).title,
    base.content,
  ])
  assertGuard()
  const revision = knownRevision(base.revision) ? base.revision : null
  // Typed on the queued text an earlier write of this page found in the record: the record keeps its own base.
  const queued = known?.queued
  const typedOnQueued = revision === null && queued?.digest === digest ? queued : undefined
  const payload: SealedNotePayload = {
    v: 2,
    kind: 'note',
    body: { content: draft.content, meta: { name: String(meta.name), mtime: Number(meta.mtime) } },
    base: typedOnQueued?.base ?? { revision, digest },
    prior: typedOnQueued?.prior ?? base.prior ?? [],
    ...(copy ? { copy } : {}),
  }
  const plaintext = JSON.stringify(payload)
  const written = await heldRecordPayloadDigest(plaintext)
  assertGuard()
  // Text another tab held as not confirmed (a copy of it may have landed) stays so while this page writes
  // exactly that text: held as failed, it would save itself once it reopens.
  const unconfirmed = await heldTextDigest(payload)
  assertGuard()
  const stillUnconfirmed = known?.unconfirmed !== undefined && known.unconfirmed === unconfirmed
  const held: HeldTextReason = stillUnconfirmed ? 'base-changed' : reason
  const mark = { ...(stillUnconfirmed ? { unconfirmed } : {}), ...(queued ? { queued } : {}) }
  // After this account's session ended here, the text is stored only while that end's record is still
  // there (insertIfNoOutstanding), so it counts with the kept changes and expires with them.
  const afterSessionEnd = await hasSessionEnded(guard.accountFingerprint)
  assertGuard()
  const seal = (text: string) => cacheSealQueuePayload(text, `${guard.accountFingerprint}|notes|${itemUid}`, accountEpoch, { putKeyBack: () => hasSessionEnded(guard.accountFingerprint, true) })
  const sealed = await seal(plaintext)
  assertGuard()
  if (!sealed) return known ? 'blocked' : null
  // In place, the text goes only into a record that counts after this account's session end, while
  // that end's record is there (casStub's `newNoteText`): one left from before the end takes none.
  if (known) {
    // A record held as 'target-missing' keeps that mark on every write, as in the fallback below.
    // The write applies only at the revision read here, so the mark read is the one it replaces.
    const atKnown = (await readOutstanding({ collectionType: 'notes', itemUid }, guard)).find((entry) => entry.id === known.id && entry.rev === known.rev)
    assertGuard()
    const nextHeld = atKnown?.held === 'target-missing' ? 'target-missing' : held
    const updated = await casStub(known.id, known.rev, { sealed, held: nextHeld }, guard, { newNoteText: true })
    assertGuard()
    if (updated) return { id: known.id, rev: known.rev + 1, payload: written, ...mark }
    // The record moved on. The banner's Retry and replay holding it again change only how it is
    // held, so a record of this note that still opens to exactly what this page last wrote or
    // opened is updated at its current revision, also when replay held it again as 'target-missing'
    // (its note or notebook gone after a Retry). One that opens to anything else was written by
    // another tab of this browser since, with its own text or its own copy: it is never replaced
    // ('other-tab'). A record that is gone gets a new one below; one that still exists in any
    // other state, or cannot be compared, blocks the write.
    const current = (await readOutstanding({ collectionType: 'notes', itemUid }, guard)).find((entry) => entry.id === known.id)
    assertGuard()
    if (current) {
      const opened = (isHeldTextReason(current.held) || current.held === 'target-missing') && typeof current.rev === 'number'
        ? await openHeldRefusedTextRecord([current], itemUid, guard, accountEpoch, { targetMissing: true })
        : null
      assertGuard()
      if (opened === null) return 'blocked'
      let holds: string
      try {
        holds = await heldRecordPayloadDigest(opened)
      } catch {
        return 'blocked'
      }
      assertGuard()
      if (holds !== known.payload) return 'other-tab'
      // Held as not confirmed there (another tab's copy of it may have landed) with exactly the text written
      // now: it stays so, here and in this page's later writes of that text. Held otherwise (a Retry since),
      // the record's state decides.
      const parsed = current.held === 'base-changed' ? parseSealedNotePayload(opened) : null
      const keep = parsed !== null && await heldTextDigest(parsed) === unconfirmed
      assertGuard()
      // A write landing since the read moves the revision on, so this update fails.
      const nextHeld = current.held === 'target-missing' ? 'target-missing' : keep ? 'base-changed' : reason
      if (!await casStub(current.id, current.rev, { sealed, held: nextHeld }, guard, { newNoteText: true })) return 'blocked'
      assertGuard()
      return { id: current.id, rev: (current.rev as number) + 1, payload: written, ...(keep ? { unconfirmed } : {}), ...(queued ? { queued } : {}) }
    }
  }
  // This page knows no record, and the text was typed on queued text (no server revision): the
  // note's one record may be that queued text, held and then converted into note text by another tab
  // of this browser (openHeldNoteRecords) before this page's save went on as it. A record of the
  // note's own held text that opens to exactly that text, with no prepared copy, is updated in place
  // at the revision read, as a save replaces the queued text it was typed on, so the newer text is
  // not left only in this page; a 'target-missing' mark stays. The record keeps its own base: the version
  // the queued text was typed on, which a later save can prove, and which this page's base does not name.
  // The queued text joins the texts replaced on that base, as in a save that replaces it: it may be on the server.
  // One that opens to any other text, or carries a copy, was stored by another tab: it is never replaced,
  // and the insert below takes none.
  if (!known && base.digestOnly === undefined && base.revision === null) {
    const outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, guard)
    assertGuard()
    const opened = await openHeldRefusedTextRecord(outstanding, itemUid, guard, accountEpoch, { targetMissing: true })
    assertGuard()
    const typedOn = opened === null ? null : parseSealedNotePayload(opened)
    const record = outstanding[0]
    const normTitle = (name: string) => core.noteFromEtebaseItem(itemUid, '', { name }).title
    if (typedOn?.v === 2 && !typedOn.copy && record && typeof record.rev === 'number'
      && normTitle(typedOn.body.meta.name) === normTitle(base.title) && typedOn.body.content === base.content) {
      const held = record.held === 'target-missing' ? 'target-missing' : reason
      const kept = { base: typedOn.base, prior: [...typedOn.prior, digest].slice(-32) }
      const onRecordBase = JSON.stringify({ ...payload, ...kept })
      const resealed = await seal(onRecordBase)
      assertGuard()
      // Of the text sealed here, so this page's next write knows the record as its own. Taken before the write:
      // nothing may run between it and the page knowing the record.
      const holds = await heldRecordPayloadDigest(onRecordBase)
      assertGuard()
      const updated = resealed !== null && await casStub(record.id, record.rev, { sealed: resealed, held }, guard, { newNoteText: true })
      assertGuard()
      if (updated) return { id: record.id, rev: record.rev + 1, payload: holds, queued: { digest, ...kept } }
    }
  }
  const inserted = await insertIfNoOutstanding(
    { type: 'sealed-update', collectionType: 'notes', collectionUid, itemUid, sealed, rev: 1, held },
    guard,
    undefined,
    afterSessionEnd,
  )
  assertGuard()
  if (!inserted) return null
  // The record just inserted is found by its own random IV. A read that fails or misses it is made once
  // more: a page that never learns the record's ID cannot let go of its text when it is discarded. That
  // read, made without failing, finds every record of the note in this account: when it misses the
  // record, the record no longer holds this text ('gone'), so the page lets go of it as a Discard would.
  const findOurs = async () => {
    const outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, guard)
    assertGuard()
    return outstanding.find((entry) => (
      entry.sealed && typeof entry.rev === 'number'
      && entry.sealed.iv.length === sealed.iv.length && entry.sealed.iv.every((byte, i) => byte === sealed.iv[i])
    ))
  }
  const ours = await findOurs().catch((err: unknown) => {
    if (err instanceof AccountBoundaryChangedError) throw err
    return undefined
  }) ?? await findOurs()
  return ours && typeof ours.rev === 'number' ? { id: ours.id, rev: ours.rev, payload: written, ...mark } : 'gone'
}

/**
 * Whether this device still keeps exactly the text this page last wrote to a held note record or opened
 * from it (#1113 D1): in the record, whose revision a Retry and replay move on too, or in the copy a
 * session end kept of it (#1267). False when neither can be read in this account.
 */
export async function heldNoteTextStillKept(itemUid: string, known: HeldNoteRecordRef): Promise<boolean> {
  return await heldNoteTextKeptState(itemUid, known) === 'kept'
}

/**
 * heldNoteTextStillKept, telling a record that is gone or holds other text ('gone': neither the
 * queue nor a copy a session end kept holds that text) from one that cannot be read ('unknown').
 */
export async function heldNoteTextKeptState(itemUid: string, known: HeldNoteRecordRef): Promise<'kept' | 'gone' | 'unknown'> {
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return 'unknown'
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const current = (await readOutstanding({ collectionType: 'notes', itemUid }, guard)).find((entry) => entry.id === known.id)
  assertGuard()
  if (current?.rev === known.rev) return 'kept'
  let plaintext: string | null = null
  if (!current) {
    plaintext = await readKeptRecordPayload(account as unknown as KeepingAccount, guard.accountFingerprint, known.id)
    assertGuard()
    if (plaintext === null) return 'gone'
  } else {
    if (!current.sealed) return 'unknown'
    const opened = await cacheOpenQueuePayload(current.sealed, `${guard.accountFingerprint}|notes|${itemUid}`, guard.accountEpoch)
    assertGuard()
    if (opened.kind !== 'opened') return 'unknown'
    plaintext = opened.plaintext
  }
  return await heldRecordPayloadDigest(plaintext) === known.payload ? 'kept' : 'gone'
}

/**
 * Whether this browser keeps a held text record of the note that holds `text` without `copy` (#1113 D1),
 * read afresh from the queue: true when a record of the note held as refused or failed text opens to
 * exactly this title and body with no copy or another one (another UID, or this UID at another revision),
 * or does not open to its own text (it may hold this one); false when the note has no such record, its
 * record holds other text (another tab's held text or refused offline edit), or it holds this text with
 * this copy, which a reload re-sends;
 * 'unknown' when this account's queue cannot be read. The record is opened in this page only; nothing is sent.
 */
export async function heldRecordHoldsTextWithoutCopy(
  itemUid: string,
  text: { title: string; content: string },
  copy: Pick<SealedNoteCopy, 'uid' | 'revision'> | undefined,
): Promise<boolean | 'unknown'> {
  const accountEpoch = getAccountEpoch()
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return 'unknown'
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  let outstanding: QueueEntry[]
  try {
    outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, guard)
  } catch (err) {
    if (isOfflineQueueBoundaryCancellation(err)) throw err
    return 'unknown'
  }
  assertGuard()
  // A missing note can still reopen its held text after reload, just like a refused edit.
  if (!outstanding.some((entry) => isHeldTextReason(entry.held) || entry.held === 'target-missing')) return false
  // Read as v1 or v2: an offline edit whose replay was refused stays held 'base-changed' with its v1
  // payload, which holds its own text and no copy, so it is compared like the page's own record.
  const record = outstanding.length === 1 ? outstanding[0] : undefined
  let payload: SealedNotePayload | null = null
  if (record && record.type === 'sealed-update' && record.sealed
    && typeof record.rev === 'number' && record.itemUid === itemUid) {
    try {
      const opened = await cacheOpenQueuePayload(record.sealed, `${guard.accountFingerprint}|notes|${itemUid}`, accountEpoch)
      payload = opened.kind === 'opened' ? parseSealedNotePayload(opened.plaintext) : null
    } catch (err) {
      if (isOfflineQueueBoundaryCancellation(err)) throw err
    }
  }
  assertGuard()
  if (!payload) return true
  if (payload.body.meta.name !== text.title || payload.body.content !== text.content) return false
  return !copy || payload.copy?.uid !== copy.uid || payload.copy.revision !== copy.revision
}

/**
 * Deletes a held note record at its revision (#1113 D1); false when it moved on or is gone. With the note's
 * ID, a record that moved on is read once more: the banner's Retry, replay holding it again, or another tab
 * storing the same text again move its revision on without changing its text. When it still opens to exactly
 * what `known` names, it is deleted at its current revision. One extra try; anything else stays.
 */
export async function deleteHeldNoteRecord(known: HeldNoteRecordRef, itemUid?: string): Promise<boolean> {
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return false
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const deleted = await casStub(known.id, known.rev, 'delete', guard)
  assertGuard()
  if (deleted || itemUid === undefined) return deleted
  const current = (await readOutstanding({ collectionType: 'notes', itemUid }, guard)).find((entry) => entry.id === known.id)
  assertGuard()
  if (!current || typeof current.rev !== 'number') return false
  const opened = await openHeldRefusedTextRecord([current], itemUid, guard, guard.accountEpoch)
  assertGuard()
  if (opened === null) return false
  let holds: string
  try {
    holds = await heldRecordPayloadDigest(opened)
  } catch {
    return false
  }
  assertGuard()
  if (holds !== known.payload) return false
  const again = await casStub(current.id, current.rev, 'delete', guard)
  assertGuard()
  return again
}

/**
 * Changes kept when the account's last session ended return to the queue after the
 * account is published (#1267): a reopen of held note text waits for them, or it
 * would miss the text among them until the next load.
 */
let keptChangesReturn: { accountEpoch: number; returned: Promise<void>; settle: () => void } | null = null

function startKeptChangesReturn(accountEpoch: number): void {
  keptChangesReturn?.settle()
  let settle!: () => void
  const returned = new Promise<void>((resolve) => { settle = resolve })
  keptChangesReturn = { accountEpoch, returned, settle }
}

function settleKeptChangesReturn(accountEpoch: number): void {
  if (keptChangesReturn?.accountEpoch !== accountEpoch) return
  keptChangesReturn.settle()
  keptChangesReturn = null
}

/**
 * Opens this account's held refused-text records (#1113 D1): sealed v2 note records
 * held as 'base-changed' or 'retry-exhausted', and those replay held as 'target-missing' (a
 * Retry after the note or its notebook was deleted). An offline edit (v1) held as 'target-missing'
 * (by main's replay) or 'base-changed' (by any replay) is first converted to v2 note text.
 * Only records of the current account fingerprint are read,
 * and each opens only under its own `<fingerprint>|notes|<itemUid>` binding. Each is
 * decoded on its own; one that does not open or validate is left as it is. Resolves
 * 'not-ready' when the key is not available yet, so nothing can be known. Reads the
 * queue only once changes kept at the last session end are back in it. With `only`,
 * opens that record alone, and only while it is at that revision when one is given.
 */
export async function openHeldNoteRecords(only?: { id: string; rev?: number }): Promise<ReopenedHeldNote[] | 'not-ready'> {
  const accountEpoch = getAccountEpoch()
  // One record named by `only` is not among the kept changes still returning, so it does not wait
  // for them: a replay asks for it while it holds the replay lock their return needs.
  const returning = !only && keptChangesReturn?.accountEpoch === accountEpoch ? keptChangesReturn.returned : null
  if (returning) {
    await returning
    if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
  }
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return 'not-ready'
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const entries = await getQueuedMutations(guard)
  assertGuard()
  const reopened: ReopenedHeldNote[] = []
  for (const entry of entries) {
    if (only && (entry.id !== only.id || (only.rev !== undefined && entry.rev !== only.rev))) continue
    if (entry.accountFingerprint !== guard.accountFingerprint) continue
    if (entry.type !== 'sealed-update' || entry.collectionType !== 'notes') continue
    if (!isHeldTextReason(entry.held) && entry.held !== 'target-missing') continue
    const reason = entry.held
    if (!entry.sealed || typeof entry.rev !== 'number' || !entry.itemUid || !entry.collectionUid) continue
    const opened = await cacheOpenQueuePayload(entry.sealed, `${guard.accountFingerprint}|notes|${entry.itemUid}`, accountEpoch)
    assertGuard()
    if (opened.kind === 'not-ready') return 'not-ready'
    if (opened.kind !== 'opened') continue
    const payload = parseSealedNotePayload(opened.plaintext)
    if (!payload) continue
    let plaintext = opened.plaintext
    let rev = entry.rev
    if (payload.v === 1) {
      // An offline edit replay held because the note changed elsewhere (replay keeps it an offline
      // edit, so the same editor's next save still goes into it), or because its note or notebook
      // was gone before replay held such edits as note text: converted as replay converts the
      // latter (holdNoteEdit), at its revision. A record that moved on, or does not seal, is left
      // as it is.
      if (reason !== 'target-missing' && reason !== 'base-changed') continue
      const text: SealedNotePayload = { v: 2, kind: 'note', body: payload.body, base: payload.base, prior: payload.prior }
      plaintext = JSON.stringify(text)
      const sealed = await cacheSealQueuePayload(plaintext, `${guard.accountFingerprint}|notes|${entry.itemUid}`, accountEpoch)
      assertGuard()
      if (!sealed || !await casStub(entry.id, rev, { sealed }, guard)) continue
      assertGuard()
      rev += 1
    } else if (opened.resealed) {
      // Opened with the previous key only: store the identical plaintext under the current key.
      if (!await casStub(entry.id, rev, { sealed: opened.resealed }, guard)) continue
      assertGuard()
      rev += 1
    }
    // Of the plaintext the record now holds, which a reseal stores unchanged.
    const digest = await heldRecordPayloadDigest(plaintext)
    // Held as not confirmed: this page's writes of exactly that text keep it so (HeldNoteRecordRef.unconfirmed).
    const unconfirmed = reason === 'base-changed' ? { unconfirmed: await heldTextDigest(payload) } : {}
    const textDigest = await noteTextDigest(entry.itemUid, payload.body.meta, payload.body.content)
    assertGuard()
    reopened.push({
      ref: { id: entry.id, rev, payload: digest, ...unconfirmed },
      itemUid: entry.itemUid,
      collectionUid: entry.collectionUid,
      draft: { title: payload.body.meta.name, content: payload.body.content },
      mtime: payload.body.meta.mtime,
      base: payload.base,
      prior: payload.prior,
      digest: textDigest,
      reason,
      ...(payload.copy ? { copy: payload.copy } : {}),
    })
  }
  return reopened
}

/**
 * The prepared copy as stored with its held text: the SDK's cacheSave, base64, with
 * the revisions sent so far, ending with this item's (#1113 D1).
 */
export function storeNoteCopyItem(collectionUid: string, item: any, sent: string[]): SealedNoteCopy | null {
  const { account, collections } = useEtebaseStore.getState()
  if (!account || !item?.uid || !item.etag) return null
  if (sent.length === 0 || sent.length > MAX_NOTE_COPY_REVISIONS || sent[sent.length - 1] !== item.etag) return null
  const collection = resolveCollection(collections, 'notes', collectionUid)
  if (!collection) return null
  const saved = account.getCollectionManager().getItemManager(collection).cacheSave(item)
  return { uid: item.uid, item: bytesToBase64(saved), revision: item.etag, sent: [...sent] }
}

/**
 * Loads a stored prepared copy (#1113 D1), with the title and text of its revision
 * decrypted locally. Null when it does not load as the same UID at the same revision
 * or cannot be decrypted; nothing is sent.
 */
export async function loadNoteCopyItem(
  collectionUid: string,
  copy: SealedNoteCopy,
): Promise<{ item: any; title: string; content: string; mtime: number | null } | null> {
  const { account, collections } = useEtebaseStore.getState()
  if (!account) return null
  const collection = resolveCollection(collections, 'notes', collectionUid)
  if (!collection) return null
  try {
    const item = account.getCollectionManager().getItemManager(collection).cacheLoad(base64ToBytes(copy.item))
    if (item.uid !== copy.uid || item.etag !== copy.revision) return null
    const meta = item.getMeta()
    const raw = await item.getContent()
    const content = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
    const mtime = typeof meta?.mtime === 'number' && Number.isFinite(meta.mtime) ? meta.mtime : null
    return { item, title: typeof meta?.name === 'string' ? meta.name : '', content, mtime }
  } catch {
    return null
  }
}

/**
 * Whether a stored prepared copy (#1113 D1) loads as its own UID at its own revision, whichever
 * notebook it was made for. Its title and text are not decrypted, and nothing is sent.
 */
export function isOwnNoteCopyItem(collectionUid: string, copy: SealedNoteCopy): boolean {
  const { account, collections } = useEtebaseStore.getState()
  if (!account) return false
  const collection = resolveCollection(collections, 'notes', collectionUid)
  if (!collection) return false
  try {
    const item = account.getCollectionManager().getItemManager(collection).cacheLoad(base64ToBytes(copy.item))
    return item.uid === copy.uid && item.etag === copy.revision
  } catch {
    return false
  }
}

type UpdateItemOptions = NonNullable<Parameters<EtebaseActions['updateItem']>[3]>

/**
 * Why a note save was refused, when known: the note moved on, or its notebook was
 * deleted elsewhere or can no longer be read by this account (no longer shared), or
 * this account can still read its notebook but no longer edit it (made read-only).
 */
export type NoteSaveRefusal = 'changed' | 'notebook-deleted' | 'read-only'

/**
 * Notes notebooks a fresh read found deleted on the server, or no longer readable by
 * this account, each with the account epoch it was read in. The server still accepts
 * item writes into a deleted notebook, which then leave the list with it, so Save as a
 * copy never goes there.
 */
const deletedNotebooks = new Map<string, { accountEpoch: number; mark: number }>()
// Orders marks against listings: a listing that began before a mark does not clear it. Collection
// creates take their marks from it too (`collectionCreated`).
let deletedNotebookMarks = 0

/** Whether a fresh read in this account found the notes notebook deleted or unreadable. */
export function isNotebookKnownDeleted(collectionUid: string): boolean {
  const found = deletedNotebooks.get(collectionUid)
  if (!found) return false
  if (isCurrentAccountEpoch(found.accountEpoch)) return true
  deletedNotebooks.delete(collectionUid)
  return false
}

function notebookFoundDeleted(collectionUid: string, accountEpoch: number): void {
  if (!isCurrentAccountEpoch(accountEpoch)) return
  // Marks from an earlier account are dropped rather than kept until looked up.
  for (const [uid, found] of deletedNotebooks) if (!isCurrentAccountEpoch(found.accountEpoch)) deletedNotebooks.delete(uid)
  deletedNotebooks.set(collectionUid, { accountEpoch, mark: ++deletedNotebookMarks })
}

/** Where a notebook listing starts, for `notebooksListedLive`. */
function deletedNotebookListingStart(): number {
  return deletedNotebookMarks
}

/** Where a fresh read of a notes notebook (the sync poll's or a write's) starts, for `notebookReadLive`. */
export function notebookReadStart(): number {
  return deletedNotebookListingStart()
}

/**
 * A fresh read (the sync poll's, or a save's, new note's, copy's or move's) found a notes
 * notebook live, shared again or after a one-off 404: a mark made before that read began is
 * dropped, so the notebook takes saves and copies again; a later one stays.
 */
export function notebookReadLive(collectionUid: string, readStart: number, accountEpoch: number): void {
  notebooksListedLive([collectionUid], readStart, accountEpoch)
}

/** A notes listing that began after a notebook was marked lists it again: the mark is dropped. */
function notebooksListedLive(collectionUids: Iterable<string>, listingStart: number, accountEpoch: number): void {
  if (!isCurrentAccountEpoch(accountEpoch)) return
  for (const uid of collectionUids) {
    const found = deletedNotebooks.get(uid)
    if (found && found.accountEpoch === accountEpoch && found.mark <= listingStart) deletedNotebooks.delete(uid)
  }
}

/**
 * Collections of any type this tab created, each with a mark from the counter the listings read.
 * A collection listing that reached the server before a create can answer after it: one that omits
 * a collection created after it began keeps that collection, its items and its queued work, instead
 * of taking it for deleted elsewhere. A listing that began at or after the mark decides alone. A
 * mark retires once a later listing has listed or removed its collection and no listing that began
 * before the mark is still out, and with its account.
 */
const createdCollections = new Map<string, {
  type: CollectionTypeKey
  accountEpoch: number
  mark: number
  settled: boolean
  /** The sync engine the create tracked it with, if any. */
  trackedBy: object | null
}>()

type CollectionListing = { start: number; accountEpoch: number }

/** The types a full listing (initial discovery, a reconcile of every type) lists. */
const LISTED_COLLECTION_TYPES: readonly CollectionTypeKey[] = COLLECTION_DEFINITIONS.map(([type]) => type)

/** Collection listings still out: a mark outlives every one that began before it. */
const runningCollectionListings = new Set<CollectionListing>()

/** Marks and listings of an earlier account go. */
function dropOtherAccountCreates(): void {
  for (const [uid, created] of createdCollections) if (!isCurrentAccountEpoch(created.accountEpoch)) createdCollections.delete(uid)
  for (const listing of runningCollectionListings) if (!isCurrentAccountEpoch(listing.accountEpoch)) runningCollectionListings.delete(listing)
}

/** A create the server confirmed: listings that began before now may not list it. */
function collectionCreated(type: CollectionTypeKey, collectionUid: string, accountEpoch: number, trackedBy: object | null): void {
  // No listing here covers another type (preferences), so its mark would never retire.
  if (!isCurrentAccountEpoch(accountEpoch) || !LISTED_COLLECTION_TYPES.includes(type)) return
  dropOtherAccountCreates()
  createdCollections.set(collectionUid, { type, accountEpoch, mark: ++deletedNotebookMarks, settled: false, trackedBy })
}

/** Whether `syncEngine` has tracked this collection since its create here. */
function trackedSinceCreate(collectionUid: string, syncEngine: object | null): boolean {
  return syncEngine !== null && createdCollections.get(collectionUid)?.trackedBy === syncEngine
}

/** Starts a collection listing, before its first request; end it with `endCollectionListing`. */
function beginCollectionListing(accountEpoch: number): CollectionListing {
  dropOtherAccountCreates()
  const listing = { start: deletedNotebookListingStart(), accountEpoch }
  runningCollectionListings.add(listing)
  return listing
}

/**
 * Adds to `listed` (a listing's fresh result, changed in place) each collection of `types` that
 * `held` (the store's collections now) has and the listing omits, when it was created after the
 * listing began. Returns the uids kept.
 */
function keepCreatedSinceListing(
  listed: Record<CollectionTypeKey, any[]>,
  held: Record<CollectionTypeKey, any[]>,
  listing: CollectionListing,
  types: readonly CollectionTypeKey[],
): Set<string> {
  const kept = new Set<string>()
  for (const type of types) {
    const listedUids = new Set(listed[type].map((collection) => collection.uid))
    const missing = held[type].filter((collection) => {
      if (listedUids.has(collection.uid)) return false
      const created = createdCollections.get(collection.uid)
      return created?.type === type && created.accountEpoch === listing.accountEpoch && created.mark > listing.start
    })
    if (missing.length === 0) continue
    listed[type] = [...listed[type], ...missing]
    for (const collection of missing) kept.add(collection.uid)
  }
  if (kept.size) logger.debug(`[etebase-store] Kept ${kept.size} collection(s) created after their listing began`)
  return kept
}

/** A listing of `types` was published: it decided on every collection of them created before it began. */
function settleCreatedCollections(types: readonly CollectionTypeKey[], listing: CollectionListing): void {
  for (const created of createdCollections.values()) {
    if (created.accountEpoch === listing.accountEpoch && types.includes(created.type) && created.mark <= listing.start) created.settled = true
  }
}

function endCollectionListing(listing: CollectionListing): void {
  runningCollectionListings.delete(listing)
  dropOtherAccountCreates()
  for (const [uid, created] of createdCollections) {
    if (!created.settled) continue
    let olderOut = false
    for (const running of runningCollectionListings) {
      if (running.accountEpoch === created.accountEpoch && running.start < created.mark) olderOut = true
    }
    if (!olderOut) createdCollections.delete(uid)
  }
}

/** Test only: the uids of collections created here that still hold a mark. */
export function _createdCollectionMarksForTests(): string[] {
  return [...createdCollections.keys()]
}

let deletedNotebookReconcile: { accountEpoch: number; running: Promise<void>; started: boolean; again: boolean } | null = null

/** The longest a reconcile waits for a running poll to end before it starts anyway. */
const RECONCILE_AFTER_POLL_MAX_MS = 60_000

/**
 * Resolves once the sync engine is not polling. A reconcile pauses the engine, and a
 * poll that ends while paused never settles its status or schedules the next poll.
 */
function afterRunningPoll(): Promise<void> {
  const engine = useEtebaseStore.getState().syncEngine
  if (typeof engine?.getStatus !== 'function' || typeof engine.onStatusChange !== 'function' || engine.getStatus() !== 'syncing') {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | undefined
    const done = () => {
      clearTimeout(timer)
      unsubscribe?.()
      resolve()
    }
    const timer = setTimeout(done, RECONCILE_AFTER_POLL_MAX_MS)
    unsubscribe = engine.onStatusChange((status: string) => {
      if (status !== 'syncing') done()
    })
  })
}

/**
 * A fresh read (the sync poll's, a save's, a copy's or a move's) found a notes notebook
 * deleted, or a save's or a copy's found it no longer readable by this account: it is
 * recorded as such, and once no poll is running the notebooks are
 * reconciled as Sync now does, so it leaves the list instead of taking more writes. A note
 * in it that holds text that was not saved stays listed, read-only (#744). One reconcile
 * runs at a time; a notebook found while one runs, whose listing may predate it, gets one
 * more reconcile after it.
 */
export function notebookDeletedOnServer(collectionUid: string, accountEpoch: number): void {
  if (!isCurrentAccountEpoch(accountEpoch)) return
  notebookFoundDeleted(collectionUid, accountEpoch)
  reconcileNotebooksAfterPoll(accountEpoch)
}

/**
 * A fresh read after a refused write found a notes notebook live and read-only for this account:
 * the notebooks are reconciled as for one found deleted, so the list shows it read-only without
 * waiting for a sync, but it is not marked deleted and stays listed.
 */
export function notebookAccessLostOnServer(accountEpoch: number): void {
  if (!isCurrentAccountEpoch(accountEpoch)) return
  reconcileNotebooksAfterPoll(accountEpoch)
}

function reconcileNotebooksAfterPoll(accountEpoch: number): void {
  if (deletedNotebookReconcile?.accountEpoch === accountEpoch) {
    // One still waiting for the poll lists after this; one already listing may have missed it.
    if (deletedNotebookReconcile.started) deletedNotebookReconcile.again = true
    return
  }
  reconcileDeletedNotebooks(accountEpoch)
}

function reconcileDeletedNotebooks(accountEpoch: number): void {
  const entry: NonNullable<typeof deletedNotebookReconcile> = { accountEpoch, running: Promise.resolve(), started: false, again: false }
  entry.running = afterRunningPoll()
    .then(() => {
      if (!isCurrentAccountEpoch(accountEpoch)) return undefined
      entry.started = true
      return useEtebaseStore.getState().reconcileCollections('notes')
    })
    // reconcileCollections logs its own failure; the next poll reports the notebook again.
    .catch(() => undefined)
    .finally(() => {
      if (deletedNotebookReconcile !== entry) return
      deletedNotebookReconcile = null
      if (entry.again && isCurrentAccountEpoch(accountEpoch)) reconcileDeletedNotebooks(accountEpoch)
    })
  deletedNotebookReconcile = entry
}

/**
 * Test reset: waits for a reconcile a found-deleted notebook started, so it cannot land in the
 * next case, then forgets every notebook found deleted.
 */
export async function _resetDeletedNotebooksForTests(): Promise<void> {
  await _settleDeletedNotebookReconcileForTests()
  deletedNotebooks.clear()
}

/** Test only: waits for the reconcile a found-deleted notebook started, and any it chained. */
export async function _settleDeletedNotebookReconcileForTests(): Promise<void> {
  // A reconcile may start one more after it; each needs a new report, so this ends.
  while (deletedNotebookReconcile) await deletedNotebookReconcile.running
}

/** Thrown as a note's write would go out, when its held text was discarded or replaced meanwhile: nothing is sent. */
class HeldTextNotWantedError extends Error {}

/**
 * A sealed-intent note save (#744 §7). It dispatches only at the captured
 * base revision, through a clone, and never borrows the cached item's own
 * revision. On a conflict or an unknown revision it rebinds once to a fresh,
 * live copy that still equals the base. A known conflict is never admitted
 * offline; any other network failure goes through checked admission.
 */
async function updateNoteAtCapturedBase(
  itemUid: string,
  content: string,
  options: UpdateItemOptions,
  get: () => EtebaseState,
  set: (partial: Partial<EtebaseState>) => void,
): Promise<'remote' | 'queued' | false> {
  const accountEpoch = getAccountEpoch()
  const { account, collections, itemCache, itemCollectionMap, accountFingerprint } = get()
  const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!offlineQueueGuard) return false
  // 'changed' only with proof that the note moved on from the base (#1113 D1).
  const refuse = (reason?: NoteSaveRefusal): false => {
    if (isCurrentAccountEpoch(accountEpoch)) options.onRefused?.(reason)
    return false
  }
  const base = options.base
  if (!base) return refuse()
  const knownCollectionUid = itemCollectionMap.get(itemUid) ?? options.collectionUid
  if (!knownCollectionUid) return refuse()
  const collection = resolveCollection(collections, 'notes', knownCollectionUid)
  const cached = itemCache.get(itemUid)
  const meta = options.meta
  const assertGuard = () => assertOfflineQueueAccountGuard(offlineQueueGuard, get())
  let admissionRevision: string | null = knownRevision(base.revision) ? base.revision : null
  // What the fresh read is compared with: the base the text was typed on, or the base of the held
  // record the save goes on as (goOnAsHeldRecord), which is never proved by its own text.
  let proofBase: SealedEditingBase = base
  // The held record that save goes on as, at the revision it was read: retired once the save lands.
  let heldRecord: { id: string; rev: number } | null = null
  // Replay may have held this note's queued text, which this save was typed on (title and text, at
  // no server revision), as the note's own held text: its notebook turned read-only. The save then
  // goes on from that record's own base, as an editor that took the record in does: once write
  // access is back, it is written only over the revision the record was typed on, or over the queued
  // text itself if that reached the server with its answer lost, and it retires the record once it lands.
  const goOnAsHeldRecord = async (records: QueueEntry[]): Promise<boolean> => {
    if (base.digestOnly !== undefined || base.revision !== null) return false
    const held = await openHeldRefusedTextRecord(records, itemUid, offlineQueueGuard, accountEpoch)
    assertGuard()
    const payload = held === null ? null : parseSealedNotePayload(held)
    if (payload?.v !== 2 || payload.body.meta.name !== base.title || payload.body.content !== base.content) return false
    const queuedText = await noteTextDigest(itemUid, payload.body.meta, payload.body.content)
    assertGuard()
    proofBase = {
      title: '', content: '', revision: payload.base.revision, digestOnly: payload.base.digest, prior: [...payload.prior, queuedText].slice(-32),
    }
    admissionRevision = knownRevision(proofBase.revision) ? proofBase.revision : null
    heldRecord = { id: records[0]!.id, rev: records[0]!.rev as number }
    return true
  }
  let sawConflict = false
  let proving = false
  let standIn = false
  // The server refused this save's write itself with 403 (not a read before it).
  let writeRefused = false
  const admitOffline = async (): Promise<'queued' | false> => {
    let storageFailed = false
    const queued = await queueOfflineUpdate(
      'notes',
      itemUid,
      collection?.uid ?? knownCollectionUid,
      content,
      meta,
      { ...options, admissionRevision, onStorageFailure: () => { storageFailed = true } },
      offlineQueueGuard,
      accountEpoch,
      get,
    )
    if (queued !== 'queued') {
      // The queue may have found the text's record gone, or holding other text, which this page was not told of: a read tells.
      await options.heldText?.readAgain()
      if (options.heldText?.wanted() === false) return false
    }
    // Storage that did not take the text (a full disk) is a failed save, not a refusal: the
    // editor says "Not saved" and tries again, and no conflict is named.
    return queued === 'queued' ? 'queued' : storageFailed ? false : refuse()
  }
  // Outstanding custody comes first (§7 step 2): no dispatch or admission runs
  // while this note has queued work, except a proved descendant of its stub.
  let outstanding: QueueEntry[]
  try {
    outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, offlineQueueGuard)
    assertGuard()
  } catch (err) {
    if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
    // A queue that cannot be read (a full disk, a closed connection) fails the save: it proves
    // nothing about the note, so the editor says "Not saved" and tries again, naming no conflict.
    logger.warn('[etebase-store] Note custody read failed', getSafeErrorDetails(err))
    return false
  }
  // The note's own refused text, held as a v2 record (#1113 D1), is not queued work:
  // it never replays on its own, so the save goes on and an accepted one deletes it.
  let ownRefusedText = false
  if (outstanding.length > 0) {
    try {
      ownRefusedText = await isHeldRefusedTextRecord(outstanding, itemUid, offlineQueueGuard, accountEpoch)
      assertGuard()
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      ownRefusedText = false
    }
  }
  // Held by replay before this save read the queue. A record that does not open again here is
  // still the note's own held text: the save goes on as for that text, from its own base.
  if (ownRefusedText) {
    try {
      await goOnAsHeldRecord(outstanding)
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
    }
  }
  // Typed on queued text (no server revision, no digest) that replay then held, and not going on
  // from the held record's base: the server never had that text, so a fresh read that differs
  // from it proves nothing about the note moving on.
  const baseNeverOnServer = ownRefusedText && heldRecord === null && base.digestOnly === undefined && base.revision === null
  if (outstanding.length > 0 && !ownRefusedText) {
    options.onCustodyObserved?.()
    try {
      const merged = await replaceNoteStubWithDescendant(
        outstanding, itemUid, content, meta, base, offlineQueueGuard, accountEpoch, get,
      )
      if (merged) return 'queued'
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      logger.warn('[etebase-store] Sealed note succession failed', getSafeErrorDetails(err))
      return isQueueStorageFailure(err) ? false : refuse()
    }
    // Held by replay while this save tried to replace the stub: the save goes on as that record,
    // and is refused with the reason while the notebook stays read-only.
    let goesOn = false
    try {
      const now = await readOutstanding({ collectionType: 'notes', itemUid }, offlineQueueGuard)
      assertGuard()
      goesOn = now.length > 0 && await goOnAsHeldRecord(now)
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      // Storage that failed this read is a failed save, as for the succession above.
      if (isQueueStorageFailure(err)) return false
    }
    if (!goesOn) return refuse()
  }
  // No notebook object in memory (reload while offline): only checked admission is possible.
  // An obligated save can never be admitted offline, so it refuses.
  if (!collection) return options.obligated ? refuse() : admitOffline()
  try {
    const core = await import('@silentsuite/core')
    assertGuard()
    // The notebook is read fresh before the write, as replay does: the server accepts a write
    // into a notebook another device deleted, and the text would then leave the list with it.
    const readNotebook = async (): Promise<any | null> => {
      let read: any = null
      const readStart = notebookReadStart()
      try {
        read = await readNotebookFresh(core, account, collection.uid)
      } catch (err) {
        // A notebook this account can no longer read (no longer shared) takes no note either.
        if (!sdkErrorNamed(err, 'NotFoundError')) throw err
      }
      assertGuard()
      if (read && !read.isDeleted) {
        notebookReadLive(collection.uid, readStart, accountEpoch)
        return read
      }
      notebookDeletedOnServer(collection.uid, accountEpoch)
      return null
    }
    let notebook: any = await readNotebook()
    if (!notebook) return refuse('notebook-deleted')
    // This account may only read the notebook now (its owner made it read-only): the server would
    // refuse the write, so none is sent, and the notebook list is read again.
    if (notebook.accessLevel === READ_ONLY_ACCESS_LEVEL) {
      notebookAccessLostOnServer(accountEpoch)
      return refuse('read-only')
    }
    // After a refused write: whether the notebook changed since the write read it (its rename,
    // not the note, may have refused the write), or was deleted. It is read again either way.
    const notebookMoved = async (): Promise<boolean | 'deleted'> => {
      const before = notebook
      const read = await readNotebook()
      if (!read) return 'deleted'
      notebook = read
      return read.etag !== before.etag
    }
    // The write depends on the notebook as read, so a delete that lands first is refused (409).
    // It goes through the notebook object already held, with the cached item or one fetched
    // through that notebook.
    const dispatch = async (source: any, etag: string) => {
      try {
        await options.heldText?.readAgain()
        assertGuard()
        return await core.updateItemIfUnchanged(account, collection, source, content, meta, {
          etagOverride: etag,
          deps: [notebook.item],
          beforeDispatch: () => {
            assertGuard()
            if (options.heldText?.wanted() === false) throw new HeldTextNotWantedError()
          },
        })
      } catch (err) {
        if (sdkErrorNamed(err, 'PermissionDeniedError')) writeRefused = true
        throw err
      }
    }
    // The save went on as the held record replay made of its stub, and the server took it: the
    // record's text is superseded by this save's, which was typed on it. The record is deleted at
    // the revision read, as a page deletes the record of its own held text once that text is
    // saved, and the pages are told, as for a Discard. A record that moved on is left as it is.
    const retireHeldRecord = async (record: { id: string; rev: number }) => {
      try {
        if (!await casStub(record.id, record.rev, 'delete', offlineQueueGuard)) return
        assertGuard()
        const { heldNoteRecordDiscarded } = await import('@/app/stores/use-note-store')
        assertGuard()
        heldNoteRecordDiscarded(itemUid, record.id)
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
        // The text is on the server either way; a record left behind stays listed in the banner.
        logger.warn('[etebase-store] Deleting a held note record a save superseded failed', getSafeErrorDetails(err))
      }
    }
    // `replaced` is the revision the write went over; null when the server already held the text.
    const publish = async (saved: { item: any; etag: string }, replaced: string | null): Promise<'remote'> => {
      assertGuard()
      const nextCache = new Map(get().itemCache)
      nextCache.set(itemUid, saved.item)
      set({ itemCache: nextCache })
      if (heldRecord) await retireHeldRecord(heldRecord)
      options.onSaved?.(saved.etag, replaced)
      return 'remote'
    }
    // An obligated save skips the revision dispatch: it writes only after the fresh proof below.
    // So does a save whose cached item is at another revision (a sync can leave an older one):
    // its metadata, merged into the write, would not be the metadata of the revision written over.
    // The fresh read then stands in for that dispatch, so a server error there shows the save
    // error, as one on the dispatch would.
    standIn = !options.obligated && Boolean(cached && admissionRevision) && core.savedRevisionOf(cached) !== admissionRevision
    if (!options.obligated && cached && admissionRevision && !standIn) {
      const first = await dispatch(cached, admissionRevision)
      assertGuard()
      if (first.kind === 'saved') return await publish(first, admissionRevision)
      sawConflict = true
    }
    // A rebind: a fresh, live copy that still equals the editing base.
    proving = true
    // A refused write may have depended on a notebook deleted since it was read.
    if (sawConflict && await notebookMoved() === 'deleted') return refuse('notebook-deleted')
    // A write refused while its notebook changed gets one more rebind; a write refused while
    // the notebook stayed as read was refused for the note alone.
    for (let rebinds = 1; ; rebinds++) {
      const fresh = await core.fetchItemFresh(account, collection, itemUid)
      assertGuard()
      // A missing copy is not proof of anything; a live or deleted one that differs is.
      if (!fresh) return refuse()
      // The server already holds exactly this text (the banner's Retry replayed this note's own
      // record, or the same edit was saved elsewhere): nothing is written, and the save is done
      // at that revision.
      const typedTitle = meta?.name
      if (typeof typedTitle === 'string' && await noteMatchesBase(core, fresh, itemUid, { title: typedTitle, content, revision: null }, assertGuard)) {
        const heldRevision = core.savedRevisionOf(fresh)
        if (heldRevision) return await publish({ item: fresh, etag: heldRevision }, null)
      }
      // A digest-only base is compared only with the texts replaced on it, so a mismatch proves
      // nothing about it; nor about queued text the server never had.
      if (!await noteMatchesBase(core, fresh, itemUid, proofBase, assertGuard)
        && !await noteHoldsPrior(fresh, itemUid, proofBase, assertGuard)) {
        return proofBase.digestOnly !== undefined || baseNeverOnServer ? refuse() : refuse('changed')
      }
      const freshRevision = core.savedRevisionOf(fresh)
      if (!freshRevision) return refuse()
      if (!admissionRevision) admissionRevision = freshRevision
      const second = await dispatch(fresh, freshRevision)
      assertGuard()
      if (second.kind === 'saved') return await publish(second, freshRevision)
      // A known conflict from here on: a connection lost on the read below never admits it offline.
      sawConflict = true
      const moved = await notebookMoved()
      if (moved === 'deleted') return refuse('notebook-deleted')
      if (!moved) return refuse('changed')
      if (rebinds >= 2) return refuse()
    }
  } catch (err) {
    if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
    if (err instanceof HeldTextNotWantedError) return false
    // A refused session token (401) ends the session and keeps this text (#1267): the sign-in
    // page says what was kept, with no message to try again.
    if (isSyncSessionRefusal(err) && await endSessionOnSyncRefusal(err)) return false
    // A request the server refused with 403 is never admitted offline, even if the browser went
    // offline meanwhile: it would only be refused again. After a refused write, a fresh read of
    // the notebook says why; a read the server refused says nothing more when sent again.
    const refused = sdkErrorNamed(err, 'PermissionDeniedError') && Boolean(collection)
    if (refused && writeRefused) {
      let access: 'deleted' | 'read-only' | 'unknown' = 'unknown'
      try {
        const core = await import('@silentsuite/core')
        assertGuard()
        access = await notebookAccessAfterRefusedWrite(core, account, collection.uid, assertGuard, accountEpoch)
      } catch (readErr) {
        if (!isCurrentAccountEpoch(accountEpoch) || readErr instanceof AccountBoundaryChangedError) return false
        if (isSyncSessionRefusal(readErr) && await endSessionOnSyncRefusal(readErr)) return false
      }
      if (access === 'deleted') {
        notebookDeletedOnServer(collection.uid, accountEpoch)
        return refuse('notebook-deleted')
      }
      if (access === 'read-only') {
        // The notebook list is read again, so the note turns read-only without waiting for a sync.
        notebookAccessLostOnServer(accountEpoch)
        return refuse('read-only')
      }
    }
    if (refused || !isOfflineError(err)) {
      console.error('[etebase-store] Failed to update notes item', getSafeErrorDetails(err))
      // An obligated save writes only after a fresh proof, so a failed read refuses it, as a
      // failed proof does.
      if (sawConflict || options.obligated || (proving && !standIn)) return refuse()
      if (!options.suppressErrorToast) showErrorToast(`Failed to save ${itemSaveNoun('notes')}. Please try again.`)
      return false
    }
    // A known conflict leaves reconciliation unproved; a pre-await snapshot cannot prove it.
    // An obligated save is never sealed offline.
    if (sawConflict || options.obligated) return refuse()
    return admitOffline()
  }
}

/**
 * T2 (#744): whether a note has outstanding queue custody in the current
 * account. An unreadable queue counts as outstanding, so the editor is obliged.
 */
export async function hasOutstandingNoteCustody(itemUid: string): Promise<boolean> {
  const accountEpoch = getAccountEpoch()
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint })
  if (!guard) return false
  try {
    const outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, guard)
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    if (outstanding.length === 0) return false
    // The note's own refused text (#1113 D1) is not queued work, as in the save path.
    const own = await isHeldRefusedTextRecord(outstanding, itemUid, guard, accountEpoch)
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    return !own
  } catch (err) {
    if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
    return true
  }
}

/**
 * What the note's edit queued on this device that replay will still send holds: custody that is
 * pending, not held (the note's own refused text is always held) and not a legacy entry, which
 * replay never sends. 'same' when it holds the title and body of `draft`, 'other' for other text
 * (another tab can replace a pending edit without changing the note ID), 'none' when no such edit
 * is queued, and 'unknown' when there is no account or the queue or its record cannot be read.
 */
export async function waitingNoteCustodyText(itemUid: string, draft: { title: string; content: string }): Promise<'same' | 'other' | 'none' | 'unknown'> {
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint })
  if (!guard) return 'unknown'
  try {
    const outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, guard)
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    const entry = outstanding.find((entry) => entry.status === 'pending' && !entry.held && !isLegacyEntry(entry))
    if (!entry) return 'none'
    if (!entry.sealed) return 'unknown'
    const opened = await cacheOpenQueuePayload(entry.sealed, `${guard.accountFingerprint}|notes|${itemUid}`, guard.accountEpoch)
    assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
    if (opened.kind === 'not-ready' || opened.kind === 'unreadable') return 'unknown'
    const payload = parseSealedNotePayload(opened.plaintext)
    if (!payload) return 'unknown'
    return payload.body.meta.name === draft.title && payload.body.content === draft.content ? 'same' : 'other'
  } catch {
    return 'unknown'
  }
}

/**
 * Whether the note has an edit queued on this device that replay will still send, with the text
 * of `draft`. Unlike the check above, an unreadable queue answers false: this only lets a label
 * say the edit waits, so unknown claims nothing.
 */
export async function hasWaitingNoteCustody(itemUid: string, draft: { title: string; content: string }): Promise<boolean> {
  return await waitingNoteCustodyText(itemUid, draft) === 'same'
}

/**
 * Release proof (#744 §5): a fresh live copy of the note still equals `base`
 * (at its revision, when known) and the note has no outstanding custody,
 * before and after the read. Anything unproved resolves false.
 */
export async function proveLiveNoteBase(itemUid: string, base: SealedEditingBase): Promise<boolean> {
  const { account, accountFingerprint, collections, itemCollectionMap } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return false
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const collectionUid = itemCollectionMap.get(itemUid)
  const collection = collectionUid ? resolveCollection(collections, 'notes', collectionUid) : null
  if (!collection) return false
  const noCustody = async () => {
    const outstanding = await readOutstanding({ collectionType: 'notes', itemUid }, guard)
    assertGuard()
    return outstanding.length === 0
  }
  try {
    if (!await noCustody()) return false
    const core = await import('@silentsuite/core')
    assertGuard()
    const fresh = await core.fetchItemFresh(account, collection, itemUid)
    assertGuard()
    if (!fresh || !await noteMatchesBase(core, fresh, itemUid, base, assertGuard)) return false
    if (knownRevision(base.revision) && core.savedRevisionOf(fresh) !== base.revision) return false
    return await noCustody()
  } catch {
    return false
  }
}

/** A fresh live note copy that equals the shown note, with its own saved revision. */
export interface ProvedNote {
  revision: string
  /** The fresh SDK item the proof read; never published to the item cache. */
  item: any
}

/**
 * #744 §9 proof for a destructive note path: a fresh live copy that equals
 * `base`, returning that copy with its own saved revision. Any error, or an
 * unknown revision, is not proved.
 */
export async function proveNoteRevision(itemUid: string, base: SealedEditingBase): Promise<ProvedNote | null> {
  const { account, accountFingerprint, collections, itemCollectionMap } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return null
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const collectionUid = itemCollectionMap.get(itemUid)
  const collection = collectionUid ? resolveCollection(collections, 'notes', collectionUid) : null
  if (!collection) return null
  try {
    const core = await import('@silentsuite/core')
    assertGuard()
    const fresh = await core.fetchItemFresh(account, collection, itemUid)
    assertGuard()
    if (!fresh || !await noteMatchesBase(core, fresh, itemUid, base, assertGuard)) return null
    const revision = core.savedRevisionOf(fresh)
    return revision ? { revision, item: fresh } : null
  } catch {
    return null
  }
}

/** What a read of a note's live server copy found (#1113 D1). */
export type LiveNoteRead =
  | { kind: 'note'; title: string; content: string; revision: string | null; updatedAt: Date; item: unknown }
  /** The server holds a tombstone: proof that the note was deleted. */
  | { kind: 'deleted' }
  | { kind: 'offline' }
  /** The copy could not be decrypted, or another app made it something other than a note. */
  | { kind: 'unreadable' }
  /** Anything else, including a missing copy, which is not proof of deletion. */
  | { kind: 'unknown' }

/**
 * A fresh read of a note's live server copy, decrypted in memory for display
 * only. It never touches the item cache, the note store or any editor.
 */
export async function readLiveNote(itemUid: string, collectionUid?: string): Promise<LiveNoteRead> {
  const { account, accountFingerprint, collections, itemCollectionMap } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return { kind: 'unknown' }
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const knownCollectionUid = itemCollectionMap.get(itemUid) ?? collectionUid
  const collection = knownCollectionUid ? resolveCollection(collections, 'notes', knownCollectionUid) : null
  if (!collection) return { kind: 'unknown' }
  let core: EtebaseCore
  let fresh: any
  try {
    core = await import('@silentsuite/core')
    assertGuard()
    fresh = await core.fetchItemFresh(account, collection, itemUid)
    assertGuard()
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) return { kind: 'unknown' }
    return isOfflineError(err) ? { kind: 'offline' } : { kind: 'unknown' }
  }
  if (!fresh) return { kind: 'unknown' }
  if (fresh.isDeleted) return { kind: 'deleted' }
  try {
    const meta = fresh.getMeta()
    if (!core.isMarkdownNoteItem(meta)) return { kind: 'unreadable' }
    const raw = await fresh.getContent()
    assertGuard()
    const content = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
    const read = core.noteFromEtebaseItem(itemUid, content, meta)
    return { kind: 'note', title: read.title, content, revision: core.savedRevisionOf(fresh), updatedAt: read.updated_at, item: fresh }
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) return { kind: 'unknown' }
    return { kind: 'unreadable' }
  }
}

/**
 * Puts a note's freshly read SDK item into the item cache (#1113 D1), as a sync of
 * that one item would, only while the cache still holds `expected` for it. The
 * list row and the cached item then stay one revision, which the save and move
 * paths rely on. Only an existing entry is replaced, so its type and notebook maps
 * already hold it. Resolves false, changing nothing, when the cache moved on.
 */
export function publishFetchedNoteItem(itemUid: string, expected: unknown, fresh: unknown): boolean {
  const state = useEtebaseStore.getState()
  if (expected === undefined || state.itemCache.get(itemUid) !== expected) return false
  const itemCache = new Map(state.itemCache)
  itemCache.set(itemUid, fresh)
  useEtebaseStore.setState({ itemCache })
  return true
}

/**
 * Builds a Save as a copy item locally (#1113 D1): its UID and revision are
 * chosen here, before anything is sent. No network.
 */
export async function prepareNoteCopyItem(collectionUid: string, content: string, meta: ItemMeta): Promise<any | null> {
  const { account, collections } = useEtebaseStore.getState()
  if (!account) return null
  const collection = resolveCollection(collections, 'notes', collectionUid)
  if (!collection) return null
  return account.getCollectionManager().getItemManager(collection).create(meta, content)
}

/**
 * The same copy with newer text (#1113 D1): a new revision of the prepared
 * item, same UID, built locally. No network.
 */
export async function reviseNoteCopyItem(prepared: any, content: string, meta: ItemMeta): Promise<any> {
  const next = prepared._clone()
  next.setMeta(meta)
  await next.setContent(content)
  return next
}

/** What an upload of a prepared copy established (#1113 D1). */
export type NoteCopyUpload =
  | { kind: 'note-limit' }
  /** The copy exists on the server and is published here; title and content are the server's. */
  | { kind: 'copied'; item: any; revision: string | null; title: string; content: string }
  /** The copy's UID holds a tombstone: it landed and was deleted, so a new copy needs a new UID. */
  | { kind: 'deleted' }
  /** Not confirmed: the copy may or may not exist, unless `unsent` says nothing was sent. */
  | { kind: 'unconfirmed'; unsent?: true }
  /** The server refused the write: nothing this call sent landed. */
  | { kind: 'refused' }
  | { kind: 'no-notebook' }
  /**
   * A fresh read found the notebook deleted, or this account can no longer read it: nothing was
   * sent, or the server refused what was sent (a 409 on the notebook dependency).
   */
  | { kind: 'notebook-deleted' }

function sdkErrorNamed(err: unknown, name: string): boolean {
  return err instanceof Error && err.name === name
}

/**
 * The server refused a write, so it did not apply it: 401, 403, 404 and 409 (named SDK errors
 * without a status) or any other 4xx. A 5xx, a network error or any other error says nothing about
 * whether the write landed: a proxy can lose the answer to a write the server applied.
 */
function isDefiniteRefusal(err: unknown): boolean {
  if (['ConflictError', 'UnauthorizedError', 'PermissionDeniedError', 'NotFoundError'].some((name) => sdkErrorNamed(err, name))) return true
  const status = err instanceof Error ? (err as { status?: unknown }).status : undefined
  return typeof status === 'number' && status >= 400 && status <= 499
}

/**
 * Reads a notebook fresh before a note is written into it. The read's deleted state and revision
 * decide whether the write is sent, and its main item is the write's dependency; the write itself
 * goes through the notebook object this browser already holds. A read whose uid is not the one
 * asked sends nothing.
 */
async function readNotebookFresh(core: typeof import('@silentsuite/core'), account: any, notebookUid: string): Promise<any> {
  const read = await core.getCollection(account, notebookUid)
  if (read?.uid !== notebookUid) throw new Error('A notebook read answered for another notebook')
  return read
}

// Only the client knows which items are notes. Count against a fresh
// notebook and submit its stoken so two devices cannot both take slot ten.
async function commitNewNotes(
  core: EtebaseCore, manager: any, notebook: any, items: any[], assertGuard: () => void,
) {
  assertGuard()
  if (useAuthStore.getState().hostedPlan !== 'free') return manager.transaction(items, [notebook.item])
  const usage = currentUsage()
  if (!usage || !usage.editableCollections.includes(notebook.uid) || !notebook.stoken) {
    throw new ReplayNotConfirmedError('Waiting for current notebook access.')
  }
  if (usage.incomingCollections.includes(notebook.uid)) return manager.transaction(items, [notebook.item])
  const ids = new Set<string>(items.map(item => item.uid))
  const state = useEtebaseStore.getState()
  for (const [id, type] of state.itemTypeMap) {
    const owner = state.itemCollectionMap.get(id)
    if (type === 'notes' && owner && owner !== notebook.uid && usage.ownedCollections.includes(owner)) ids.add(id)
  }
  let stoken: string | undefined
  const next = nextItemPageStoken()
  for (;;) {
    const page = await manager.list({ stoken, limit: FREE_NOTES + 1 })
    assertGuard()
    for (const item of page.data) {
      if (!item.isDeleted && core.isMarkdownNoteItem(item.getMeta())) ids.add(item.uid)
    }
    if (ids.size > FREE_NOTES) throw new ReplayNotConfirmedError('Free note allowance reached.', 'note-limit')
    if (page.done) break
    stoken = next(page)
  }
  if (currentUsage()?.revision !== usage.revision) throw new ReplayNotConfirmedError('Notebook choice changed.')
  await manager.transaction(items, [notebook.item], { stoken: notebook.stoken })
}

/** The Etebase access level of a member who can read a collection but not write to it. */
const READ_ONLY_ACCESS_LEVEL = 0

/**
 * Why the server refused a note write into a notebook with 403, as a fresh read of the notebook
 * shows it: 'deleted' when it is deleted or this account can no longer read it (404), 'read-only'
 * when it is live and this account may only read it. Anything else is 'unknown': the notebook
 * reads as writable (the server refused the write for another reason, such as a write permission
 * of its own), or the read failed. A 403 alone never shows which. Throws only at an account boundary.
 */
async function notebookAccessAfterRefusedWrite(
  core: typeof import('@silentsuite/core'),
  account: any,
  notebookUid: string,
  assertGuard: () => void,
  accountEpoch: number,
): Promise<'deleted' | 'read-only' | 'unknown'> {
  assertGuard()
  const readStart = notebookReadStart()
  let read: any
  try {
    read = await readNotebookFresh(core, account, notebookUid)
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
    assertGuard()
    // A refused session token (401) says nothing about the notebook: it reaches the caller, which
    // ends the session as for the write's own 401 (#1267).
    if (isSyncSessionRefusal(err)) throw err
    return sdkErrorNamed(err, 'NotFoundError') ? 'deleted' : 'unknown'
  }
  assertGuard()
  if (read.isDeleted) return 'deleted'
  notebookReadLive(notebookUid, readStart, accountEpoch)
  return read.accessLevel === READ_ONLY_ACCESS_LEVEL ? 'read-only' : 'unknown'
}

/**
 * New note: sends the note only into a notebook a fresh read finds live, and makes it depend on
 * the notebook as read. The server takes a note into a notebook another device deleted, out of
 * view, and it would leave the list with the notebook at the next Sync now or reload. A refused
 * send wrote nothing; one refused while the notebook changed (a rename elsewhere) goes once more
 * against the notebook as read again. Resolves null when a read found the notebook deleted or no
 * longer readable by this account (a 404): nothing was created. Throws what a read or send threw,
 * except that a read failing after a refused send throws the refusal, so it is never queued.
 * A read decides whether the note is sent and gives its dependency; the note is made with
 * `notebook`, the object already held.
 */
async function createNoteInLiveNotebook(
  core: typeof import('@silentsuite/core'),
  account: any,
  notebook: any,
  content: string,
  meta: ItemMeta | undefined,
  assertGuard: () => void,
  accountEpoch: number,
): Promise<any | null> {
  const readNotebook = async (): Promise<any | null> => {
    let read: any = null
    const readStart = notebookReadStart()
    try {
      read = await readNotebookFresh(core, account, notebook.uid)
    } catch (err) {
      // A notebook this account can no longer read (no longer shared) takes no note either.
      if (!sdkErrorNamed(err, 'NotFoundError')) throw err
    }
    assertGuard()
    if (read && !read.isDeleted) {
      notebookReadLive(notebook.uid, readStart, accountEpoch)
      return read
    }
    notebookDeletedOnServer(notebook.uid, accountEpoch)
    return null
  }
  let asRead = await readNotebook()
  if (!asRead) return null
  const manager = account.getCollectionManager().getItemManager(notebook)
  const item = await core.prepareItem(manager, content, meta)
  for (let sends = 1; ; sends++) {
    assertGuard()
    try {
      // Depends on the notebook as read, so a delete that lands first is refused (409).
      await commitNewNotes(core, manager, asRead, [item], assertGuard)
      return item
    } catch (err) {
      if (sends >= 2 || !sdkErrorNamed(err, 'ConflictError')) throw err
      let reread: any
      try {
        reread = await readNotebook()
      } catch (readErr) {
        if (readErr instanceof AccountBoundaryChangedError) throw readErr
        throw err
      }
      if (!reread) return null
      if (reread.etag === asRead.etag) throw err
      asRead = reread
    }
  }
}

/**
 * Uploads a prepared copy (#1113 D1). Every call sends a clone of the same item,
 * so a retry carries the same UID at the same revision, which the server answers
 * as a success when it already holds it. The upload is a transaction: a copy that
 * another device changed since it landed gets a 409, never an overwrite, and that
 * 409 counts as copied only once a fresh fetch of the UID finds the copy live,
 * still a note, and readable here. Only a confirmed copy is published to the item
 * cache and the display cache.
 */
export async function uploadNoteCopyItem(collectionUid: string, prepared: any, own: { title: string; content: string }): Promise<NoteCopyUpload> {
  const accountEpoch = getAccountEpoch()
  const { account, collections, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, 'notes')
  if (!guard) return { kind: 'unconfirmed', unsent: true }
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  const collection = resolveCollection(collections, 'notes', collectionUid)
  if (!collection) return { kind: 'no-notebook' }
  const core = await import('@silentsuite/core')
  assertGuard()
  // Read fresh before anything is sent: the server accepts a write into a notebook another
  // device deleted, and the copy would then leave the list with it.
  let notebook: any
  const readStart = notebookReadStart()
  try {
    notebook = await readNotebookFresh(core, account, collection.uid)
    assertGuard()
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
    if (!sdkErrorNamed(err, 'NotFoundError')) return { kind: 'unconfirmed', unsent: true }
    // This account can no longer read the notebook (no longer shared): it takes no copy either.
    notebookDeletedOnServer(collection.uid, accountEpoch)
    return { kind: 'notebook-deleted' }
  }
  if (notebook.isDeleted) {
    notebookDeletedOnServer(collection.uid, accountEpoch)
    return { kind: 'notebook-deleted' }
  }
  notebookReadLive(collection.uid, readStart, accountEpoch)
  let committed: any
  let fetched = false
  // The copy is sent at most twice: again only when a notebook changed (renamed) since it was
  // read refused it and no copy landed, as the copy's dependency on that notebook did.
  for (let sends = 1; !committed; sends++) {
    try {
      const clone = prepared._clone()
      // A clone reads as saved at its own revision; the copy goes out as a create, with no etag.
      clone.encryptedItem.lastEtag = null
      // Depends on the notebook as read, so a delete that lands first is refused (409). The copy
      // was prepared with, and goes to, the notebook object already held.
      await commitNewNotes(core, account.getCollectionManager().getItemManager(collection), notebook, [clone], assertGuard)
      assertGuard()
      committed = clone
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
      if (err instanceof ReplayNotConfirmedError && err.reason === 'note-limit') return { kind: 'note-limit' }
      if (sdkErrorNamed(err, 'PermissionDeniedError')) return { kind: 'refused' }
      if (!sdkErrorNamed(err, 'ConflictError')) {
        logger.warn('[etebase-store] Note copy upload not confirmed', getSafeErrorDetails(err))
        return { kind: 'unconfirmed' }
      }
      let reread: any
      try {
        // The 409 may be the notebook dependency: a notebook deleted meanwhile, or one this
        // account can no longer read (no longer shared), takes no copy.
        try {
          reread = await readNotebookFresh(core, account, collection.uid)
        } catch (readErr) {
          if (!sdkErrorNamed(readErr, 'NotFoundError')) throw readErr
          reread = null
        }
        assertGuard()
        if (!reread || reread.isDeleted) {
          notebookDeletedOnServer(collection.uid, accountEpoch)
          return { kind: 'notebook-deleted' }
        }
        committed = await core.fetchItemFresh(account, collection, prepared.uid)
        assertGuard()
      } catch (fetchErr) {
        if (fetchErr instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
        return { kind: 'unconfirmed' }
      }
      if (committed) {
        if (committed.isDeleted) return { kind: 'deleted' }
        fetched = true
      } else if (sends >= 2 || reread.etag === notebook.etag) {
        // No copy landed, and the notebook as read did not refuse it, or refused it twice.
        return { kind: 'unconfirmed' }
      } else {
        notebook = reread
      }
    }
  }
  let { title, content } = own
  const revision = core.savedRevisionOf(committed)
  if (fetched) {
    // The copy landed earlier at a revision other than the one just sent: show the server's text.
    try {
      const meta = committed.getMeta()
      // Another app made it something other than a note: it is not published as one.
      if (!core.isMarkdownNoteItem(meta)) return { kind: 'unconfirmed' }
      const raw = await committed.getContent()
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
      title = core.noteFromEtebaseItem(committed.uid, '', meta).title
      content = text
    } catch {
      // Unreadable here, so nothing shows which text the server holds: this tab's text stays held.
      return { kind: 'unconfirmed' }
    }
    assertGuard()
  }
  const state = useEtebaseStore.getState()
  const itemCache = new Map(state.itemCache)
  const itemTypeMap = new Map(state.itemTypeMap)
  const itemCollectionMap = new Map(state.itemCollectionMap)
  itemCache.set(committed.uid, committed)
  itemTypeMap.set(committed.uid, 'notes')
  itemCollectionMap.set(committed.uid, collection.uid)
  useEtebaseStore.setState({ itemCache, itemTypeMap, itemCollectionMap })
  assertGuard()
  return { kind: 'copied', item: committed, revision, title, content }
}

/** #744 §9 editor check: the mounted editor shows exactly the shown note, saved, with nothing in flight. */
export function noteEditorMatches(
  editor: { isClean: () => boolean; chainIdle: () => boolean; base: () => SealedEditingBase },
  note: { title: string; content: string; revision: string | null },
): boolean {
  if (!editor.isClean() || !editor.chainIdle()) return false
  const base = editor.base()
  return base.revision === note.revision && base.title === note.title && base.content === note.content
}

/**
 * #744 §9 bulk clear of a notebook or address book. Only the members shown at
 * the start are considered, each at its paired revision, so a child created
 * later is never swept. A member with custody, an unknown revision, an
 * obligation, a mismatched editor or a draft is protected; every other one is
 * deleted only at its snapshot revision. Local cleanup touches only members
 * that were deleted or queued.
 */
async function clearMembersConditionally(
  type: 'notes' | 'contacts',
  collection: any,
  guard: OfflineQueueAccountGuard,
  accountEpoch: number,
  get: () => EtebaseState,
  set: (partial: Partial<EtebaseState>) => void,
): Promise<number> {
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, get())
  const noteStore = type === 'notes' ? await import('@/app/stores/use-note-store') : null
  const contactStore = type === 'contacts' ? await import('@/app/stores/use-contact-store') : null
  assertGuard()
  // The displayed members and their paired revisions, before any network work.
  const shownNotes = noteStore ? noteStore.useNoteStore.getState().notes.filter((note) => note.notebookId === collection.uid) : []
  const members: { uid: string; revision: string | null }[] = noteStore
    ? shownNotes.map((note) => ({ uid: note.id, revision: note.revision }))
    : contactStore!.useContactStore.getState().contacts
      .filter((contact) => contact.listId === collection.uid)
      .map((contact) => ({ uid: contact.id, revision: contact.revision }))
  const core = await import('@silentsuite/core')
  assertGuard()
  const removed: string[] = []
  let protectedCount = 0
  // The editor period each member was authorized in; later typing keeps the member shown.
  const periods = new Map<string, number | undefined>()
  for (const member of members) {
    assertGuard()
    let outstanding: QueueEntry[]
    try {
      outstanding = await readOutstanding({ collectionType: type, itemUid: member.uid }, guard)
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return 0
      // Unknown whether this device owes work on it (a full disk): it is not deleted.
      logger.warn('[etebase-store] Clear could not read queued work for a member', getSafeErrorDetails(err))
      protectedCount += 1
      continue
    }
    assertGuard()
    let isProtected = outstanding.length > 0 || !knownRevision(member.revision)
    if (!isProtected && noteStore) {
      const editor = noteStore.getMountedNoteEditor(member.uid)
      const shown = shownNotes.find((note) => note.id === member.uid)
      isProtected = Boolean(noteStore.getNoteObligation(member.uid))
        || Boolean(noteStore.getHeldNoteDraft(member.uid))
        || Boolean(editor && (!shown || !noteEditorMatches(editor, { ...shown, revision: member.revision })))
      periods.set(member.uid, editor?.periodGen())
    }
    if (!isProtected && contactStore) isProtected = Boolean(contactStore.useContactStore.getState().contactSaveStates[member.uid])
    const item = get().itemCache.get(member.uid)
    if (isProtected || !item || !knownRevision(member.revision)) {
      protectedCount += 1
      continue
    }
    try {
      const result = await core.deleteItemIfUnchanged(get().account, collection, item, { etagOverride: member.revision, beforeDispatch: assertGuard })
      assertGuard()
      if (result.kind === 'deleted') removed.push(member.uid)
      else protectedCount += 1
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return 0
      if (!isOfflineError(err)) {
        protectedCount += 1
        continue
      }
      let inserted: boolean
      try {
        inserted = await insertIfNoOutstanding(
          { type: 'delete', collectionType: type, collectionUid: collection.uid, itemUid: member.uid, expectedEtag: member.revision },
          guard,
        )
      } catch (queueErr) {
        if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return 0
        // The queue did not take the delete (a full disk): the member stays, counted as not deleted.
        logger.warn('[etebase-store] Clear could not queue a member delete', getSafeErrorDetails(queueErr))
        protectedCount += 1
        continue
      }
      assertGuard()
      if (inserted) removed.push(member.uid)
      else protectedCount += 1
    }
  }
  // Typing or a draft begun on a member while the clear was in flight stays shown (#744).
  const retired = removed.filter((uid) => {
    if (contactStore) return !contactStore.useContactStore.getState().contactSaveStates[uid]
    if (noteStore!.getHeldNoteDraft(uid)) return false
    const editor = noteStore!.getMountedNoteEditor(uid)
    return !editor || (editor.isClean() && editor.periodGen() === periods.get(uid))
  })
  if (retired.length > 0) {
    const uidSet = new Set(retired)
    const itemCache = new Map(get().itemCache)
    const itemTypeMap = new Map(get().itemTypeMap)
    const itemCollectionMap = new Map(get().itemCollectionMap)
    for (const uid of uidSet) {
      itemCache.delete(uid)
      itemTypeMap.delete(uid)
      itemCollectionMap.delete(uid)
    }
    set({ itemCache, itemTypeMap, itemCollectionMap })
    await removeItemsFromDomainStore(type, collection.uid, retired, accountEpoch)
    assertGuard()
  }
  if (protectedCount > 0) {
    showErrorToast(`Deleted ${removed.length} of ${members.length} ${collectionItemNoun(type)}. Please try again to delete the rest.`)
  }
  return removed.length
}

/**
 * #744 §9 collection delete fence for a notebook or address book. Nothing local
 * may be owed for it (queued work, an obligation, an open editor that is not
 * clean and idle, a contact draft), and every live server child must be shown
 * here at its paired revision. The children are listed between two reads of
 * the collection at the same stoken S (two retries), local state is read again,
 * and the tombstone is sent only at S and the main item's fetched revision.
 * Anything unproved refuses; there is no unconditional or offline fallback.
 */
/**
 * Why a proved notebook or address book delete was refused (#1113 D1): this device
 * still owes work on it, the server holds items or changes this context does not show,
 * or a notebook holds a note whose metadata does not decode here ('unreadable'). A delete
 * cannot be undone, so a note this app cannot show is never deleted with its notebook.
 */
export type CollectionDeleteRefusal = 'unsaved' | 'changed' | 'unreadable'

async function deleteCollectionIfProved(
  type: 'notes' | 'contacts',
  collectionUid: string,
  get: () => EtebaseState,
): Promise<'deleted' | CollectionDeleteRefusal> {
  const { account, accountFingerprint } = get()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
  // Without the account guard nothing owed here can be checked: an error, not a refusal.
  if (!guard) throw new Error('No account guard for a proved collection delete')
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, get())
  const noteStore = type === 'notes' ? await import('@/app/stores/use-note-store') : null
  const contactStore = type === 'contacts' ? await import('@/app/stores/use-contact-store') : null
  const core = await import('@silentsuite/core')
  assertGuard()
  const shownMembers = (): Map<string, string | null> => new Map(noteStore
    ? noteStore.useNoteStore.getState().notes.filter((note) => note.notebookId === collectionUid).map((note) => [note.id, note.revision] as const)
    : contactStore!.useContactStore.getState().contacts.filter((contact) => contact.listId === collectionUid).map((contact) => [contact.id, contact.revision] as const))
  const localWorkOwed = async (members: Map<string, string | null>): Promise<boolean> => {
    const entries = await getQueuedMutations(guard)
    assertGuard()
    if (entries.some((entry) => entry.collectionType === type && entry.collectionUid === collectionUid)) return true
    for (const uid of members.keys()) {
      if (noteStore) {
        const editor = noteStore.getMountedNoteEditor(uid)
        // An open editor must show exactly the shown note, saved and idle, not merely be clean.
        const shown = noteStore.useNoteStore.getState().notes.find((note) => note.id === uid)
        if (noteStore.getNoteObligation(uid) || noteStore.getHeldNoteDraft(uid) || (editor && (!shown || !noteEditorMatches(editor, shown)))) return true
      } else if (contactStore!.useContactStore.getState().contactSaveStates[uid]) {
        return true
      }
    }
    return false
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const members = shownMembers()
    if (await localWorkOwed(members)) return 'unsaved'
    const before = await core.getCollection(account, collectionUid)
    assertGuard()
    const stoken = before.stoken
    if (!stoken || before.isDeleted) return 'changed'
    let pageToken: string | null = null
    const nextStoken = nextItemPageStoken()
    for (;;) {
      const page = await core.listItems(account, before, pageToken)
      assertGuard()
      for (const child of page.items) {
        if (child.isDeleted) continue
        // A note whose metadata does not decode is never shown here, and it refuses the delete
        // with its own reason rather than failing it.
        let meta: ItemMeta | undefined
        if (type === 'notes') {
          try {
            meta = itemMetaOf(child)
          } catch {
            return 'unreadable'
          }
        }
        const revision = members.get(child.uid)
        if (!knownRevision(revision) || core.savedRevisionOf(child) !== revision) return 'changed'
        if (type === 'notes' && !core.isMarkdownNoteItem(meta)) return 'changed'
      }
      if (page.done) break
      pageToken = nextStoken(page)
    }
    const after = await core.getCollection(account, collectionUid)
    assertGuard()
    // Something changed while the children were listed: list them again.
    if (after.stoken !== stoken) continue
    if (await localWorkOwed(shownMembers())) return 'unsaved'
    const result = await core.deleteCollectionIfUnchanged(account, after, stoken, { beforeDispatch: assertGuard })
    assertGuard()
    return result.kind === 'deleted' ? 'deleted' : 'changed'
  }
  return 'changed'
}

/** The record a contact edit was made on (#744 §8): its revision (null if unknown) and complete vCard. */
export interface ContactEditingBase {
  revision: string | null
  witness: string
}

interface SealedFavoritePayload {
  v: 1
  kind: 'favorite'
  body: { content: string }
  base: { revision: string | null; digest: string }
  prior: string[]
}

/** Exact validation of an opened sealed favorite payload; anything else is unreadable. */
function parseSealedFavoritePayload(plaintext: string): SealedFavoritePayload | null {
  let value: unknown
  try {
    value = JSON.parse(plaintext)
  } catch {
    return null
  }
  if (!hasExactKeys(value, ['v', 'kind', 'body', 'base', 'prior'])) return null
  if (value.v !== 1 || value.kind !== 'favorite') return null
  const { body, base, prior } = value
  if (!hasExactKeys(body, ['content']) || typeof body.content !== 'string') return null
  if (!hasExactKeys(base, ['revision', 'digest'])) return null
  if (base.revision !== null && !(typeof base.revision === 'string' && base.revision.length > 0)) return null
  if (typeof base.digest !== 'string' || !SEALED_DIGEST.test(base.digest)) return null
  if (!Array.isArray(prior) || prior.length > 32) return null
  if (!prior.every((digest: unknown) => typeof digest === 'string' && SEALED_DIGEST.test(digest))) return null
  return value as SealedFavoritePayload
}

function pimUid(content: string): string | null {
  const unfolded = content.replace(/\r?\n[ \t]/g, '')
  const match = unfolded.match(/^UID(?:;[^:]*)?:(.*)$/im)
  return match?.[1]?.trim() || null
}

async function taskEditContent(entry: QueueEntry, guard: OfflineQueueAccountGuard) {
  if (!entry.sealed || !entry.collectionUid || !entry.itemUid || !entry.expectedEtag) return undefined
  const opened = await cacheOpenQueuePayload(entry.sealed,
    taskEditBinding(guard.accountFingerprint, entry.itemUid), guard.accountEpoch)
  if (opened.kind !== 'opened') return undefined
  try {
    const body = JSON.parse(opened.plaintext)
    if (body?.v === 1 && body.collectionUid === entry.collectionUid && body.expectedEtag === entry.expectedEtag &&
        typeof body.content === 'string') return body.content as string
  } catch {
    // An unreadable edit must never fall back to the display copy.
  }
  return undefined
}

async function calendarCreateContent(entry: QueueEntry, guard: OfflineQueueAccountGuard) {
  if (!entry.sealed) return entry.content
  if (!entry.tempId || !entry.collectionUid) return undefined
  const opened = await cacheOpenQueuePayload(entry.sealed,
    calendarCreateBinding(guard.accountFingerprint, entry.collectionUid, entry.tempId), guard.accountEpoch)
  return opened.kind === 'opened' ? opened.plaintext : undefined
}

// Display only. The SDK maps, server revisions and resume cursors always belong
// to the remote base. A queued body cannot prove a later conditional write.
// `report.unreadable` counts queued edits whose text could not be read and so are not shown: the
// Background refresh must not replace a reminder schedule from a view that lacks one (B7).
async function withQueuedEdits(
  type: CollectionTypeKey, items: CachedContentItem[], guard: OfflineQueueAccountGuard, report?: { unreadable: number },
): Promise<CachedContentItem[]> {
  const omit = () => { if (report) report.unreadable++ }
  const state = useEtebaseStore.getState()
  const check = () => assertOfflineQueueAccountGuard(guard, useEtebaseStore.getState())
  // The Background refresh document reads the queue through its read-only projection (B4).
  const entries = await (syncSession?.host?.queue ?? getQueuedMutations)(guard)
  check()
  const rows = new Map(items.map(item => [item.uid, item]))
  const owners = new Set(state.collections[type].map(c => c.uid))
  let cached: Awaited<ReturnType<typeof cacheGetItemsByType>> | undefined
  for (const entry of entries) {
    if (entry.accountFingerprint !== guard.accountFingerprint || entry.collectionType !== type || entry.type === 'replica-intent') continue
    const uid = entry.itemUid ?? entry.tempId
    if (!uid || !entry.collectionUid || !owners.has(entry.collectionUid)) continue
    const old = rows.get(uid)
    if (old && old.collectionUid !== entry.collectionUid) continue
    if (entry.type === 'delete') {
      rows.delete(uid)
      continue
    }
    const collectionUid = entry.type === 'move' ? entry.targetCollectionUid : entry.collectionUid
    if (!collectionUid || !owners.has(collectionUid)) continue
    let content = entry.content
    let meta: ItemMeta | undefined
    if (entry.type === 'create' && type === 'calendar') {
      content = await calendarCreateContent(entry, guard)
      check()
      // A refresh may already include a create whose upload response was lost.
      const eventUid = content && pimUid(content)
      if (eventUid && items.some(item => item.collectionUid === collectionUid && pimUid(item.content) === eventUid)) continue
    } else if (entry.type === 'sealed-update' && type === 'tasks') {
      if (entry.held) continue
      content = await taskEditContent(entry, guard)
      check()
    } else if (entry.type === 'sealed-update') {
      // Held text and prepared copies have their own recovery UI. Never
      // substitute the display cache for a missing or unreadable seal.
      if (entry.held || !entry.sealed || !entry.itemUid) continue
      const opened = await cacheOpenQueuePayload(entry.sealed, guard.accountFingerprint + '|' + type + '|' + uid, guard.accountEpoch)
      check()
      if (opened.kind !== 'opened') { omit(); continue }
      const payload = type === 'notes' ? parseSealedNotePayload(opened.plaintext)
        : type === 'contacts' ? parseSealedFavoritePayload(opened.plaintext) : null
      if (!payload) { omit(); continue }
      content = payload.body.content
      if (payload.kind === 'note') meta = payload.body.meta
    } else if (content === undefined && entry.type === 'update' && (type === 'calendar' || type === 'tasks')) {
      cached ??= await cacheGetItemsByType(type)
      check()
      content = cached.find(row => row.itemUid === uid && row.collectionUid === collectionUid)?.content
    }
    if (content === undefined) { omit(); continue }
    // A move may have copied the target before the source delete failed.
    // Keep the optimistic id until replay replaces it exactly once.
    if (entry.confirmedTargetUid && rows.get(entry.confirmedTargetUid)?.collectionUid === collectionUid) {
      rows.delete(entry.confirmedTargetUid)
    }
    rows.set(uid, { uid, collectionUid, content, meta, revision: null })
  }
  check()
  return [...rows.values()]
}

/**
 * A contact record is proved only by its complete vCard text (#744): the parsed
 * model drops fields it does not keep, so text that differs anywhere is a
 * different record, and a proof that cannot show equality refuses.
 */
function sameContact(a: string, b: string): boolean {
  return a === b
}

async function contactMatchesWitness(item: any, witness: string, assertGuard: () => void): Promise<boolean> {
  if (!item || item.isDeleted) return false
  const raw = await item.getContent()
  assertGuard()
  return sameContact(typeof raw === 'string' ? raw : new TextDecoder().decode(raw), witness)
}

/**
 * Favorite custody admission (#744 §8): the accepted vCard and the proof of the
 * record it was toggled on go into one sealed payload. Admission needs the
 * record's own revision and binds it to the item observed at the commit.
 */
async function queueSealedFavoriteUpdate(
  itemUid: string,
  collectionUid: string,
  content: string,
  base: ContactEditingBase,
  guard: OfflineQueueAccountGuard,
  accountEpoch: number,
  getState: () => EtebaseState,
): Promise<boolean> {
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, getState())
  if (!knownRevision(base.revision)) return false
  const admissionRevision = base.revision
  await cacheEnsureFingerprint(guard.accountFingerprint, accountEpoch, undefined, { takeOver: false })
  assertGuard()
  if (!await cacheEnsureEncryptedEnvelope(accountEpoch, guard.accountFingerprint)) return false
  assertGuard()
  const core = await import('@silentsuite/core')
  assertGuard()
  const payload: SealedFavoritePayload = {
    v: 1,
    kind: 'favorite',
    body: { content },
    base: { revision: admissionRevision, digest: await cacheSealedPayloadDigest(['favorite', base.witness]) },
    prior: [],
  }
  assertGuard()
  const sealed = await cacheSealQueuePayload(JSON.stringify(payload), `${guard.accountFingerprint}|contacts|${itemUid}`, accountEpoch)
  assertGuard()
  if (!sealed) return false
  const admit = () => {
    if (!isCurrentAccountEpoch(accountEpoch)) return false
    const state = getState()
    if (!state.account || state.accountFingerprint !== guard.accountFingerprint) return false
    return core.savedRevisionOf(state.itemCache.get(itemUid)) === admissionRevision
  }
  const inserted = await insertIfNoOutstanding(
    { type: 'sealed-update', collectionType: 'contacts', collectionUid, itemUid, sealed, rev: 1 },
    guard,
    admit,
  )
  assertGuard()
  if (inserted) logger.warn(`[etebase-store] Queued sealed favorite for contacts/${itemUid}`)
  return inserted
}

/**
 * Favorite succession: a favorite may replace the contact's sealed record only
 * if that record is its single outstanding custody, opens as a favorite, and
 * holds the vCard this toggle was made on. The original base proof is kept.
 */
async function replaceFavoriteStubWithDescendant(
  outstanding: QueueEntry[],
  itemUid: string,
  content: string,
  base: ContactEditingBase,
  guard: OfflineQueueAccountGuard,
  accountEpoch: number,
  getState: () => EtebaseState,
): Promise<boolean> {
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, getState())
  const stub = outstanding[0]
  if (outstanding.length !== 1 || !stub || stub.type !== 'sealed-update' || !stub.sealed || typeof stub.rev !== 'number') return false
  const associatedData = `${guard.accountFingerprint}|contacts|${itemUid}`
  const opened = await cacheOpenQueuePayload(stub.sealed, associatedData, accountEpoch)
  assertGuard()
  if (opened.kind !== 'opened') return false
  const payload = parseSealedFavoritePayload(opened.plaintext)
  if (!payload) return false
  if (!sameContact(payload.body.content, base.witness)) return false
  const replacedDigest = await cacheSealedPayloadDigest(['favorite', payload.body.content])
  assertGuard()
  const successor: SealedFavoritePayload = {
    v: 1,
    kind: 'favorite',
    body: { content },
    base: payload.base,
    prior: [...payload.prior, replacedDigest].slice(-32),
  }
  const sealed = await cacheSealQueuePayload(JSON.stringify(successor), associatedData, accountEpoch)
  assertGuard()
  if (!sealed) return false
  const replaced = await replaceStub({ collectionType: 'contacts', itemUid }, { id: stub.id, rev: stub.rev }, sealed, guard)
  assertGuard()
  return replaced
}

/**
 * A contact save at its captured record base (#744 §8). Outstanding custody
 * refuses any ordinary or photo edit before anything is sent; only a favorite
 * may succeed its own sealed record. The save dispatches at the record's
 * revision through a clone of the item cached at dispatch, and on a conflict or
 * an unknown revision rebinds once to a fresh live copy equal to the witness.
 * A known conflict is never admitted offline; only a favorite is ever sealed.
 */
async function updateContactAtCapturedBase(
  itemUid: string,
  content: string,
  options: UpdateItemOptions,
  get: () => EtebaseState,
  set: (partial: Partial<EtebaseState>) => void,
): Promise<'remote' | 'queued' | false> {
  const accountEpoch = getAccountEpoch()
  const { account, collections, itemCollectionMap, accountFingerprint } = get()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint })
  if (!guard) return false
  const refuse = (offlineFavorite = false): false => {
    if (isCurrentAccountEpoch(accountEpoch)) {
      if (offlineFavorite) options.onOfflineFavoriteRefused?.()
      options.onRefused?.()
    }
    return false
  }
  const base = options.contactBase
  if (!base) return refuse()
  const favorite = options.sealIntent === 'favorite'
  if (isAndroidBundle && favorite && !navigator.onLine) return refuse(true)
  const knownCollectionUid = itemCollectionMap.get(itemUid) ?? options.collectionUid
  if (!knownCollectionUid) return refuse()
  const collection = resolveCollection(collections, 'contacts', knownCollectionUid)
  const assertGuard = () => assertOfflineQueueAccountGuard(guard, get())
  const isBoundary = (err: unknown) => !isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError
  let outstanding: QueueEntry[]
  try {
    outstanding = await readOutstanding({ collectionType: 'contacts', itemUid }, guard)
    assertGuard()
  } catch (err) {
    if (isBoundary(err)) return false
    return refuse()
  }
  if (outstanding.length > 0) {
    if (!favorite || isAndroidBundle) return refuse()
    try {
      return await replaceFavoriteStubWithDescendant(outstanding, itemUid, content, base, guard, accountEpoch, get) ? 'queued' : refuse()
    } catch (err) {
      if (isBoundary(err)) return false
      logger.warn('[etebase-store] Sealed favorite succession failed', getSafeErrorDetails(err))
      return refuse()
    }
  }
  if (!collection) return refuse()
  let sawConflict = false
  try {
    const core = await import('@silentsuite/core')
    assertGuard()
    const dispatch = (source: any, etag: string) => core.updateItemIfUnchanged(account, collection, source, content, undefined, {
      etagOverride: etag,
      beforeDispatch: assertGuard,
    })
    const publish = async (saved: { item: any; etag: string }): Promise<'remote'> => {
      assertGuard()
      const nextCache = new Map(get().itemCache)
      nextCache.set(itemUid, saved.item)
      set({ itemCache: nextCache })
      options.onSaved?.(saved.etag)
      return 'remote'
    }
    // The item cached at dispatch, written only at the record's own revision.
    const cached = get().itemCache.get(itemUid)
    if (cached && knownRevision(base.revision)) {
      const first = await dispatch(cached, base.revision)
      assertGuard()
      if (first.kind === 'saved') return await publish(first)
      sawConflict = true
    }
    // One rebind: a fresh, live copy that still equals the witness.
    const fresh = await core.fetchItemFresh(account, collection, itemUid)
    assertGuard()
    if (!fresh || !await contactMatchesWitness(fresh, base.witness, assertGuard)) return refuse()
    const freshRevision = core.savedRevisionOf(fresh)
    if (!freshRevision) return refuse()
    const second = await dispatch(fresh, freshRevision)
    assertGuard()
    if (second.kind === 'saved') return await publish(second)
    return refuse()
  } catch (err) {
    if (isBoundary(err)) return false
    if (isOfflineError(err) && favorite && !sawConflict) {
      if (isAndroidBundle) return refuse(true)
      try {
        return await queueSealedFavoriteUpdate(itemUid, collection.uid, content, base, guard, accountEpoch, get) ? 'queued' : refuse()
      } catch (queueErr) {
        if (isBoundary(queueErr)) return false
        logger.warn('[etebase-store] Sealed favorite admission failed', getSafeErrorDetails(queueErr))
        return refuse()
      }
    }
    if (!isOfflineError(err)) console.error('[etebase-store] Failed to update contacts item', getSafeErrorDetails(err))
    return refuse()
  }
}

/**
 * Sealed note custody admission (#744). The accepted text and the proof of
 * the editing base it was typed on go into one AES-GCM payload in the offline
 * queue, bound to the record identity. The queue record is the custody; the
 * display cache is written only afterwards and is never authority.
 */
async function queueSealedNoteUpdate(
  type: CollectionTypeKey,
  itemUid: string,
  collectionUid: string,
  content: string,
  meta: ItemMeta | undefined,
  options: { sealIntent?: SealIntent; base?: SealedEditingBase; admissionRevision?: string | null; heldText?: HeldTextCheck },
  offlineQueueGuard: OfflineQueueAccountGuard,
  accountEpoch: number,
  getState: () => EtebaseState,
): Promise<'queued' | false> {
  const base = options.base
  if (type !== 'notes' || options.sealIntent !== 'note' || !base) return false
  // Custody needs the base text's proof; a digest-only base is never admitted offline.
  if (base.digestOnly !== undefined) return false
  if (typeof meta?.name !== 'string' || typeof meta.mtime !== 'number' || !Number.isFinite(meta.mtime)) return false
  await cacheEnsureFingerprint(offlineQueueGuard.accountFingerprint, accountEpoch, undefined, { takeOver: false })
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  if (!await cacheEnsureEncryptedEnvelope(accountEpoch, offlineQueueGuard.accountFingerprint)) return false
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  const core = await import('@silentsuite/core')
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  // The same title normalization every note producer applies.
  const baseTitle = core.noteFromEtebaseItem(itemUid, '', { name: base.title }).title
  // r*: the captured base revision, or the revision of a fresh read proved equal
  // to the base. Never a cached or fetched revision that was not proved.
  const admissionRevision = options.admissionRevision !== undefined
    ? options.admissionRevision
    : (knownRevision(base.revision) ? base.revision : null)
  const payload = {
    v: 1,
    kind: 'note',
    body: { content, meta: { name: meta.name, mtime: meta.mtime } },
    base: {
      revision: admissionRevision,
      digest: await cacheSealedPayloadDigest(['note', baseTitle, base.content]),
    },
    prior: [] as string[],
  }
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  const sealed = await cacheSealQueuePayload(
    JSON.stringify(payload),
    `${offlineQueueGuard.accountFingerprint}|${type}|${itemUid}`,
    accountEpoch,
  )
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  if (!sealed) return false
  // Admission binds the observation current at the commit, not a pre-await snapshot.
  const observed = getState().itemCache.get(itemUid)
  if (!admissionRevision && observed !== undefined) {
    const matches = await noteMatchesBase(core, observed, itemUid, base, () => assertOfflineQueueAccountGuard(offlineQueueGuard, getState()))
    if (!matches) return false
  }
  const admit = () => {
    if (!isCurrentAccountEpoch(accountEpoch)) return false
    const state = getState()
    if (!state.account || state.accountFingerprint !== offlineQueueGuard.accountFingerprint) return false
    if (options.heldText?.wanted() === false) return false
    // Asked only while the queue has no record of this note: text the page still counts as held in one was
    // discarded since that record was read, or its record is gone otherwise, and the page was not told.
    if (options.heldText?.countedInRecord()) return false
    const current = state.itemCache.get(itemUid)
    return admissionRevision ? core.savedRevisionOf(current) === admissionRevision : current === observed
  }
  const inserted = await insertIfNoOutstanding(
    { type: 'sealed-update', collectionType: type, collectionUid, itemUid, sealed, rev: 1 },
    offlineQueueGuard,
    admit,
  )
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  if (!inserted) return false
  // Custody is durable; a failed display write does not revoke acceptance.
  try {
    const cacheContent = await toCacheContent(type, itemUid, collectionUid, content, meta)
    assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
    await cachePutItem({
      itemUid,
      collectionType: type,
      collectionUid,
      content: cacheContent,
      lastModified: Date.now(),
    }, accountEpoch, offlineQueueGuard.accountFingerprint)
  } catch (displayErr) {
    // Only a boundary this tab crossed revokes it; a display record another tab cleared does not.
    if (displayErr instanceof AccountBoundaryChangedError && !isCurrentAccountEpoch(accountEpoch)) throw displayErr
    logger.warn('[etebase-store] Display write after sealed custody failed', getSafeErrorDetails(displayErr))
  }
  assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
  logger.warn(`[etebase-store] Queued sealed update for ${type}/${itemUid}`)
  return 'queued'
}

/**
 * A step in the local cache. Refused because another tab signed in to another account, whose cache it is
 * now, it fails as any other step does, with the same message: this tab's account goes on. Whether this
 * tab's account ended is for the caller's catch to check.
 */
async function cacheStep<T>(step: Promise<T>): Promise<T> {
  try {
    return await step
  } catch (err) {
    throw err instanceof AccountBoundaryChangedError ? new Error('The local cache belongs to another account') : err
  }
}

/**
 * Queues an update for replay when it cannot be applied now. With
 * `persistEncryptedOfflineContent` the body goes to the encrypted local cache
 * and the queue entry stays content free; otherwise the content rides in the
 * entry. Used both when the server is unreachable and when no item object is
 * in memory, for example after a reload while offline.
 */
async function queueOfflineUpdate(
  type: CollectionTypeKey,
  itemUid: string,
  collectionUid: string,
  content: string,
  meta: ItemMeta | undefined,
  options: {
    suppressErrorToast?: boolean
    persistEncryptedOfflineContent?: boolean
    sealIntent?: SealIntent
    base?: SealedEditingBase
    admissionRevision?: string | null
    heldText?: HeldTextCheck
    /** Called when storage refused the queue write (a full disk), as opposed to a refusal. */
    onStorageFailure?: () => void
  } | undefined,
  offlineQueueGuard: OfflineQueueAccountGuard,
  accountEpoch: number,
  getState: () => EtebaseState,
): Promise<'queued' | false> {
  try {
    assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
    if (options?.sealIntent) {
      return await queueSealedNoteUpdate(type, itemUid, collectionUid, content, meta, options, offlineQueueGuard, accountEpoch, getState)
    }
    if (options?.persistEncryptedOfflineContent) {
      await cacheStep(cacheEnsureFingerprint(offlineQueueGuard.accountFingerprint, accountEpoch, undefined, { takeOver: false }))
      assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
      // The encrypted envelope commit validates the account fingerprint
      // meta record. Seed that record first so a cold, flag-disabled
      // cache can safely persist this content-free replay payload.
      const encryptedEnvelopeReady = await cacheStep(cacheEnsureEncryptedEnvelope(accountEpoch, offlineQueueGuard.accountFingerprint))
      assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
      if (!encryptedEnvelopeReady) return false
      const cacheContent = await toCacheContent(type, itemUid, collectionUid, content, meta)
      assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
      await cacheStep(cachePutItem({
        itemUid,
        collectionType: type,
        collectionUid,
        content: cacheContent,
        lastModified: Date.now(),
      }, accountEpoch, offlineQueueGuard.accountFingerprint))
      assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
      const cachedItems = await cacheGetItemsByType(type)
      assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
      const persisted = cachedItems.find((cached) => cached.itemUid === itemUid)
      if (persisted?.content !== cacheContent || persisted.collectionUid !== collectionUid) {
        return false
      }
      assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
      await enqueue({
        type: 'update', collectionType: type, collectionUid, itemUid,
        ...(type === 'calendar' && options.admissionRevision ? { expectedEtag: options.admissionRevision } : {}),
      }, offlineQueueGuard)
    } else {
      await enqueue({ type: 'update', collectionType: type, collectionUid, content, itemUid }, offlineQueueGuard)
    }
    assertOfflineQueueAccountGuard(offlineQueueGuard, getState())
    logger.warn(`[etebase-store] Queued update for ${type}/${itemUid}`)
    return 'queued'
  } catch (queueErr) {
    if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return false
    console.error('[etebase-store] Failed to enqueue update', getSafeErrorDetails(queueErr))
    if (isQueueStorageFailure(queueErr)) options?.onStorageFailure?.()
    if (!options?.suppressErrorToast) {
      showErrorToast(`Failed to save ${itemSaveNoun(type)} for offline sync. Please try again.`)
    }
    return false
  }
}

function resolveCollection(
  collections: Record<CollectionTypeKey, any[]>,
  type: CollectionTypeKey,
  collectionUid?: string,
): any | null {
  const typedCollections = collections[type] ?? []
  if (collectionUid && collectionUid !== 'default' && collectionUid !== 'all') {
    const match = typedCollections.find((collection) => collection.uid === collectionUid)
    if (match) return match
    logger.warn(`[etebase-store] Unknown ${type} collection ${collectionUid}`)
    return null
  }
  return typedCollections[0] ?? null
}

const SHARING_PUBLIC_KEY_LENGTH = 32

export type PendingCollectionInvite = Readonly<{
  type: CollectionTypeKey
  collectionUid: string
  username: string
  accessLevel: CollectionAccessLevel
  fingerprint: string
}>

export type IncomingInvitationView = Readonly<{
  uid: string
  senderName: string | null
  accessLevel: number
  senderFingerprint: string | null
  /** False when the invitation is for a collection type the app does not use; it can only be declined. */
  supported: boolean
}>

interface SharingBoundary {
  accountEpoch: number
  account: any
  accountFingerprint: string | null
}

interface PendingInviteBinding extends SharingBoundary {
  collection: any
  pubkey: Uint8Array
}

interface IncomingInvitationBinding extends SharingBoundary {
  invitation: any
  confirmedFromPubkey: Uint8Array | null
  used: boolean
}

// Key bytes and SDK objects stay module-private; React only receives frozen tokens.
const pendingInviteBindings = new WeakMap<PendingCollectionInvite, PendingInviteBinding>()
const incomingInvitationBindings = new WeakMap<IncomingInvitationView, IncomingInvitationBinding>()

function copySharingPublicKey(value: unknown): Uint8Array | null {
  if (!(value instanceof Uint8Array) || value.length !== SHARING_PUBLIC_KEY_LENGTH) return null
  return value.slice()
}

/** Sharing targets must match an exact uid; unlike resolveCollection there is no default fallback. */
function findExactSharingCollection(
  collections: Record<CollectionTypeKey, any[]>,
  type: CollectionTypeKey,
  collectionUid: string,
): any | null {
  if (!collectionUid || collectionUid === 'default' || collectionUid === 'all') return null
  return (collections[type] ?? []).find((collection) => collection.uid === collectionUid) ?? null
}

function isCurrentSharingBoundary(
  boundary: SharingBoundary,
  state: { account: any; accountFingerprint: string | null },
): boolean {
  return isCurrentAccountEpoch(boundary.accountEpoch)
    && state.account === boundary.account
    && state.accountFingerprint === boundary.accountFingerprint
}

function getCollectionName(collection: any, fallback: string): string {
  try {
    const meta = collection?.getMeta?.()
    return meta?.name || fallback
  } catch {
    return fallback
  }
}

function getCollectionColor(collection: any): string | undefined {
  try {
    return collection?.getMeta?.()?.color
  } catch {
    return undefined
  }
}

const BIRTHDAY_COLLECTION_MESSAGE = 'The Birthdays calendar is managed in Settings and can\u2019t be cleared or deleted here.'

/** A calendar with a readable Birthdays marker (active or retired). Only the explicit Birthdays setting writes to it. */
function isMarkedBirthdayCalendar(collectionUid: string, accountEpoch: number, accountFingerprint: string | null): boolean {
  const snapshot = useBirthdayMarkerStore.getState().snapshot
  return selectManagedBirthdayCalendarIds(snapshot, accountEpoch, accountFingerprint).includes(collectionUid)
    || selectRetiredBirthdayCalendarIds(snapshot, accountEpoch, accountFingerprint).includes(collectionUid)
}

/** A calendar whose marker this session has not read: unreadable, or discovered after the last read. */
function isUnclassifiedCalendar(collectionUid: string, accountEpoch: number, accountFingerprint: string | null): boolean {
  const snapshot = useBirthdayMarkerStore.getState().snapshot
  if (!isBirthdayProjectionReady(snapshot, accountEpoch, accountFingerprint)) return true
  return Boolean(snapshot?.unreadableIds?.includes(collectionUid)
    || (snapshot?.readIds && !snapshot.readIds.includes(collectionUid)))
}

function getCollectionAccessLevel(collection: any): number | undefined {
  return typeof collection?.accessLevel === 'number' ? collection.accessLevel : undefined
}

async function hydrateListStores(
  collections: Record<CollectionTypeKey, any[]>,
  accountEpoch = getAccountEpoch(),
  only?: VisibleCollectionTypeKey,
  current?: () => boolean,
): Promise<void> {
  const [calendarListStore, taskListStore, contactListStore, notebookStore] = await Promise.all([
    import('@/app/stores/use-calendar-list-store'),
    import('@/app/stores/use-task-list-store'),
    import('@/app/stores/use-contact-list-store'),
    import('@/app/stores/use-notebook-store'),
  ])
  assertCurrentAccountEpoch(accountEpoch)

  // Mark active Birthdays calendars (from their encrypted content marker) before they
  // are listed, so a managed calendar is never shown as editable. Never throws.
  const fingerprint = useEtebaseStore.getState().accountFingerprint
  if (current && !current()) return
  if (fingerprint && (!only || only === 'calendar')) {
    await projectBirthdayMarkers({
      epoch: accountEpoch,
      fingerprint,
      isCurrent: () => isCurrentAccountEpoch(accountEpoch) && useEtebaseStore.getState().accountFingerprint === fingerprint,
    }, collections.calendar)
    assertCurrentAccountEpoch(accountEpoch)
  }
  if (current && !current()) return
  // Saved with the list, so the next page load hides a Birthdays calendar until its marker is read.
  const markers = useBirthdayMarkerStore.getState().snapshot
  const markersRead = isBirthdayProjectionReady(markers, accountEpoch, fingerprint)
  const activeIds = selectManagedBirthdayCalendarIds(markers, accountEpoch, fingerprint)
  const retiredIds = selectRetiredBirthdayCalendarIds(markers, accountEpoch, fingerprint)
  const unreadableIds = markersRead ? markers?.unreadableIds ?? [] : []
  // A marker that could not be read is saved as unknown, so the next page load waits for it.
  const birthdayMarkerOf = (uid: string) => (
    !markersRead ? undefined
      : activeIds.includes(uid) ? 'active' as const
        : retiredIds.includes(uid) ? 'retired' as const
          : unreadableIds.includes(uid) ? 'unknown' as const : 'none' as const
  )

  if (!only || only === 'calendar') {
    const calendars = collections.calendar.map((collection, index) => ({
      id: collection.uid,
      name: getCollectionName(collection, index === 0 ? 'Personal' : `Calendar ${index + 1}`),
      color: getCollectionColor(collection) || '',
      visible: true,
      accessLevel: getCollectionAccessLevel(collection),
      birthdayMarker: birthdayMarkerOf(collection.uid),
    }))
    // Assign in stable UID order without changing the displayed server order.
    const palette = calendarListStore.DEFAULT_CALENDAR_COLORS
    const used = new Set(calendars.map(c => c.color.toLowerCase()))
    const unused = palette.filter(color => !used.has(color))
    const missing = calendars.filter(c => !c.color).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    missing.forEach((calendar, index) => {
      calendar.color = unused[index] ?? palette[(index - unused.length) % palette.length]
    })
    calendarListStore.useCalendarListStore.getState().replaceCalendarsFromRemote(calendars)
  }
  if (!only || only === 'tasks') taskListStore.useTaskListStore.getState().replaceListsFromRemote(
    collections.tasks.map((collection, index) => ({
      id: collection.uid,
      name: getCollectionName(collection, index === 0 ? 'My Tasks' : `Task List ${index + 1}`),
      color: getCollectionColor(collection) || taskListStore.DEFAULT_TASK_LIST_COLORS[index % taskListStore.DEFAULT_TASK_LIST_COLORS.length],
      visible: true,
      accessLevel: getCollectionAccessLevel(collection),
    })),
  )
  if (!only || only === 'contacts') contactListStore.useContactListStore.getState().replaceListsFromRemote(
    collections.contacts.map((collection, index) => ({
      id: collection.uid,
      name: getCollectionName(collection, index === 0 ? 'My Contacts' : `Contacts ${index + 1}`),
      color: getCollectionColor(collection) || contactListStore.DEFAULT_CONTACT_LIST_COLORS[index % contactListStore.DEFAULT_CONTACT_LIST_COLORS.length],
      visible: true,
      accessLevel: getCollectionAccessLevel(collection),
    })),
  )
  if (!only || only === 'notes') recordNotebookListSource(collections.notes)
  if (!only || only === 'notes') notebookStore.useNotebookStore.getState().replaceListsFromRemote(
    collections.notes.map((collection, index) => ({
      id: collection.uid,
      name: getCollectionName(collection, index === 0 ? 'Personal Notes' : `Notebook ${index + 1}`),
      color: getCollectionColor(collection) || notebookStore.DEFAULT_NOTEBOOK_COLORS[index % notebookStore.DEFAULT_NOTEBOOK_COLORS.length],
      visible: true,
      accessLevel: getCollectionAccessLevel(collection),
    })),
  )
  // A complete collection refresh (including the last address book going away) may change birthdays.
  if (!only) requestBirthdayReconcile(accountEpoch)
}

/**
 * Removes items of a collection from its domain store: those `itemUids` names, or every item of the
 * collection but those `keep` names.
 */
async function removeItemsFromDomainStore(
  type: CollectionTypeKey,
  collectionUid: string,
  itemUids?: string[],
  accountEpoch?: number,
  keep?: ReadonlySet<string>,
): Promise<number> {
  if (type === 'preferences') return 0
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)

  const itemUidSet = itemUids ? new Set(itemUids) : null

  if (type === 'calendar') {
    const { useCalendarStore } = await import('@/app/stores/use-calendar-store')
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    let removed = 0
    useCalendarStore.setState((state) => {
      const events = state.events.filter((event) => {
        const shouldRemove = itemUidSet
          ? itemUidSet.has(event.id)
          : (event.calendarId ?? 'default') === collectionUid && !keep?.has(event.id)
        if (shouldRemove) removed++
        return !shouldRemove
      })
      const selectedEventId = state.selectedEventId && (itemUidSet
        ? itemUidSet.has(state.selectedEventId)
        : !keep?.has(state.selectedEventId) && state.events.some((event) => event.id === state.selectedEventId && (event.calendarId ?? 'default') === collectionUid))
        ? null
        : state.selectedEventId
      return { events, selectedEventId }
    })
    return removed
  }
  if (type === 'tasks') {
    const { useTaskStore } = await import('@/app/stores/use-task-store')
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    let removed = 0
    useTaskStore.setState((state) => ({
      tasks: state.tasks.filter((task) => {
        const shouldRemove = itemUidSet
          ? itemUidSet.has(task.id)
          : (task.listId ?? 'default') === collectionUid && !keep?.has(task.id)
        if (shouldRemove) removed++
        return !shouldRemove
      }),
    }))
    return removed
  }
  if (type === 'notes') {
    const { useNoteStore, hasUnsavedNoteText, getNoteObligation, isNoteSaveClosing } = await import('@/app/stores/use-note-store')
    if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
    let removed = 0
    useNoteStore.setState((state) => ({
      notes: state.notes.filter((note) => {
        // Every removal keeps a note with unsaved typing, held text (#1113 D1), a closing save
        // still running (its refusal holds the text with this row) or an owed reconciliation,
        // read here at the removal itself, after any earlier await (#744).
        const owned = hasUnsavedNoteText(note.id) || isNoteSaveClosing(note.id) || Boolean(getNoteObligation(note.id))
        const shouldRemove = !owned && (itemUidSet
          ? itemUidSet.has(note.id)
          : (note.notebookId ?? 'default') === collectionUid && !keep?.has(note.id))
        if (shouldRemove) removed++
        return !shouldRemove
      }),
    }))
    return removed
  }
  const { useContactStore, hasContactFieldDraft } = await import('@/app/stores/use-contact-store')
  if (accountEpoch !== undefined) assertCurrentAccountEpoch(accountEpoch)
  let removed = 0
  useContactStore.setState((state) => ({
    contacts: state.contacts.filter((contact) => {
      // Every removal keeps a contact with a draft or unsaved field typing, read here at the
      // removal itself, after any earlier await (#744).
      const owned = Boolean(state.contactSaveStates?.[contact.id]) || hasContactFieldDraft(contact.id)
      const shouldRemove = !owned && (itemUidSet
        ? itemUidSet.has(contact.id)
        : (contact.listId ?? 'default') === collectionUid && !keep?.has(contact.id))
      if (shouldRemove) removed++
      return !shouldRemove
    }),
  }))
  return removed
}

/**
 * Removes a collection a fresh read found deleted on the server, with the same steps a
 * reconcile takes for a collection no longer listed: untrack it, drop it and its cached items,
 * clear its eligible queued work and its domain items, and refresh the list stores.
 */
async function removeDeletedCollection(
  type: CollectionTypeKey,
  collectionUid: string,
  accountEpoch: number,
  accountFingerprint: string | null,
): Promise<void> {
  assertCurrentAccountEpoch(accountEpoch)
  untrackCollectionWithSyncEngine(useEtebaseStore.getState().syncEngine, collectionUid)
  useEtebaseStore.setState((state) => {
    const itemCache = new Map(state.itemCache)
    const itemTypeMap = new Map(state.itemTypeMap)
    const itemCollectionMap = new Map(state.itemCollectionMap)
    for (const [uid, owner] of itemCollectionMap) {
      if (owner !== collectionUid) continue
      itemCache.delete(uid)
      itemTypeMap.delete(uid)
      itemCollectionMap.delete(uid)
    }
    return {
      collections: { ...state.collections, [type]: state.collections[type].filter((collection) => collection.uid !== collectionUid) },
      itemCache, itemTypeMap, itemCollectionMap,
    }
  })
  await Promise.all([
    removeQueuedMutationsForCollection(type, collectionUid, true, accountEpoch, accountFingerprint),
    removeItemsFromDomainStore(type, collectionUid, undefined, accountEpoch),
  ])
  assertCurrentAccountEpoch(accountEpoch)
  await hydrateListStores(useEtebaseStore.getState().collections, accountEpoch)
}

async function removeQueuedMutationsForCollection(
  type: CollectionTypeKey,
  collectionUid: string,
  includeDeletes: boolean,
  accountEpoch: number,
  accountFingerprint: string | null,
): Promise<number> {
  if (!accountFingerprint) return 0
  try {
    const guard = { accountEpoch, accountFingerprint: accountFingerprint }
    assertCurrentAccountEpoch(accountEpoch)
    const entries = await getQueuedMutations(guard)
    assertCurrentAccountEpoch(accountEpoch)
    const matching = entries.filter((entry) => (
      entry.collectionType === type
      && entry.collectionUid === collectionUid
      && (includeDeletes || entry.type !== 'delete')
      // Sealed custody and legacy entries (#744) are never pruned with their collection.
      && !entry.sealed
      && !isLegacyEntry(entry)
    ))
    for (const entry of matching) {
      assertCurrentAccountEpoch(accountEpoch)
      await removeQueuedMutation(entry.id, guard)
      assertCurrentAccountEpoch(accountEpoch)
    }
    return matching.length
  } catch (err) {
    if (err instanceof AccountBoundaryChangedError) throw err
    logger.warn(`[etebase-store] Failed to prune queued mutations for ${type}/${collectionUid}`, err)
    return 0
  }
}

/**
 * A copy of a cached Etebase item for a delete: the SDK's `delete()` marks the item itself deleted,
 * so a delete that fails would leave the cached item marked, and the next edit of a row shown again
 * would delete it on the server. `deleteItemIfUnchanged` deletes a clone the same way. A test
 * double without `_clone` passes as it is.
 */
function cloneForDelete<T>(item: T): T {
  const clonable = item as { _clone?: () => T }
  return typeof clonable?._clone === 'function' ? clonable._clone() : item
}

function collectionItemNoun(type: CollectionTypeKey): string {
  if (type === 'calendar') return 'events'
  if (type === 'tasks') return 'tasks'
  if (type === 'notes') return 'notes'
  if (type === 'preferences') return 'preferences'
  return 'contacts'
}

async function canAddFreeNotes(uid: string, count: number, guard: OfflineQueueAccountGuard, replay = false) {
  const usage = currentUsage()
  if (usage?.incomingCollections.includes(uid)) return true
  const { useNoteStore } = await import('./use-note-store')
  const entries = replay ? [] : await getQueuedMutations(guard)
  const state = useEtebaseStore.getState()
  assertOfflineQueueAccountGuard(guard, state)
  if (state.domainLoadState.notes !== 'loaded') return false
  const ids = new Set(ownNotes(useNoteStore.getState().notes, usage).map(note => note.id))
  // A replayed create is in the SDK cache before the Notes view refreshes.
  for (const [id, type] of state.itemTypeMap) {
    if (type === 'notes' && !usage?.incomingCollections.includes(state.itemCollectionMap.get(id) ?? '')) ids.add(id)
  }
  for (const entry of entries) {
    if (entry.type === 'create' && entry.collectionType === 'notes'
      && !usage?.incomingCollections.includes(entry.collectionUid ?? '')) ids.add(entry.confirmedTargetUid ?? entry.tempId ?? entry.id)
  }
  return ids.size + count <= FREE_NOTES
}

function freeLimit(message: string) {
  showErrorToast(message + ' See your plan in Settings.')
}

function paused(uid?: string) {
  if (useAuthStore.getState().hostedPlan !== 'free' || !collectionPaused(uid)) return false
  freeLimit('Choose this collection to edit it on Free.')
  return true
}

function collectionDisplayName(type: CollectionTypeKey): string {
  if (type === 'calendar') return 'calendar'
  if (type === 'tasks') return 'task list'
  if (type === 'contacts') return 'address book'
  if (type === 'notes') return 'notebook'
  return 'preferences'
}

/**
 * Why `createItem` neither created nor queued an item: the offline queue refused
 * it ('queue-refused', as it does for a note's text), a fresh read found a note's
 * notebook deleted or no longer readable by this account ('notebook-deleted', notes
 * only), or the request or the queue failed another way ('failed').
 */
export type CreateItemRefusal = 'queue-refused' | 'failed' | 'notebook-deleted'

type PreparedItem = Awaited<ReturnType<typeof import('@silentsuite/core').prepareItem>>

/** An unconfirmed New Contact send can only be retried with its original item and book. */
export interface ContactCreateAttempt {
  unconfirmed?: { item: PreparedItem; collectionUid: string }
}

const CONTACT_CREATE_TIMEOUT_MS = 60_000

function itemSaveNoun(type: CollectionTypeKey): string {
  if (type === 'calendar') return 'event'
  if (type === 'tasks') return 'task'
  if (type === 'contacts') return 'contact'
  if (type === 'notes') return 'note'
  return 'preferences'
}

// Preserve the revision that was displayed when the user requested a delete.
// It may no longer be present in memory by the time the queue runs.
function deleteProof(item: any) {
  const revision = item?.encryptedItem?.lastEtag
  return useEtebaseStore.getState().offlineReplayBlocked !== undefined && knownRevision(revision) && revision === item.etag
    ? { expectedEtag: revision } : {}
}

function isDomainLoadedForBulkMutation(domainLoadState: DomainLoadState, type: CollectionTypeKey): boolean {
  if (domainLoadState[type] !== 'loaded') return false
  // Local completeness is enough for display, never for a destructive bulk operation.
  const { offlineReplayBlocked, syncEngine } = useEtebaseStore.getState()
  return offlineReplayBlocked === undefined ||
    (!offlineReplayBlocked && navigator.onLine && syncEngine?.getStatus() === 'synced')
}

// ── File contact import uploads (opt-in) ──

/** Attempts per batch for a file import, with 1 s, 2 s and 4 s backoff between them. */
export const FILE_IMPORT_ATTEMPTS = 4
/** No single file-import request (upload, collection read or page) may wait longer. */
export const FILE_IMPORT_TIMEOUT_MS = 60_000

export type FileImportOutcome = 'saved' | 'notSent' | 'refused' | 'uncertain'
export interface FileImportResult {
  outcome: FileImportOutcome
  /** The SDK item created or replayed for this content, null if none was created. */
  item: any | null
}
export interface FileImportUpload {
  /** SDK items from an earlier uncertain upload, replayed as they are, by content index. */
  replay?: ReadonlyMap<number, any>
  onProgress?: (saved: number, total: number) => void
  /** Receives one result per content index once the upload has settled. */
  onSettled?: (results: FileImportResult[]) => void
}

export class FileImportTimeoutError extends Error {
  constructor() {
    super('Request timed out')
    this.name = 'FileImportTimeoutError'
  }
}

/** Rejects after `ms`; the underlying request is left to finish on its own. */
function withRequestTimeout<T>(request: Promise<T>, ms: number, error: Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(error), ms)
  })
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer))
}

function withFileImportTimeout<T>(request: Promise<T>): Promise<T> {
  return withRequestTimeout(request, FILE_IMPORT_TIMEOUT_MS, new FileImportTimeoutError())
}

/** A refusal the server made in full: its batch transaction did not commit, and resending
 * the same request cannot succeed. Everything else (network, timeout, 5xx, 408, 429,
 * unknown) may have committed and is retried. */
function isDefinitiveRefusal(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name
  if (name === 'UnauthorizedError' || name === 'PermissionDeniedError' || name === 'ConflictError' || name === 'NotFoundError') return true
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function createItemsForFileImport(
  get: () => EtebaseState,
  set: (partial: Partial<EtebaseState>) => void,
  type: CollectionTypeKey,
  contents: { content: string; tempId: string }[],
  collectionUid: string | undefined,
  onCommitted: ((tempId: string, item: any) => void) | undefined,
  upload: FileImportUpload,
  facts?: ImportFacts,
): Promise<(string | null)[]> {
  const accountEpoch = getAccountEpoch()
  const notesAccess = captureAndroidNotesAccess(type)
  const { account, collections, syncEngine } = get()
  // A replayed item already had an attempt whose outcome is unknown.
  const ambiguous = contents.map((_, index) => upload.replay?.has(index) === true)
  const results: FileImportResult[] = contents.map((_, index) => ({
    outcome: ambiguous[index] ? 'uncertain' : 'notSent',
    item: upload.replay?.get(index) ?? null,
  }))
  const settle = () => upload.onSettled?.(results)
  const collection = account ? resolveCollection(collections, type, collectionUid) : null
  if (!account || !collection) {
    settle()
    return contents.map(() => null)
  }
  const noun = type === 'calendar' ? 'events' : type === 'tasks' ? 'tasks' : type === 'contacts' ? 'contacts' : 'preferences'
  syncEngine?.pause()
  try {
    const itemManager = account.getCollectionManager().getItemManager(collection)
    const items: any[] = []
    for (let i = 0; i < contents.length; i++) {
      const item = results[i]!.item ?? await itemManager.create({}, contents[i]!.content)
      assertCurrentAccountEpoch(accountEpoch)
      results[i]!.item = item
      items.push(item)
      if (i > 0 && i % 25 === 0) {
        await sleep(0)
        assertCurrentAccountEpoch(accountEpoch)
      }
    }

    let saved = 0
    let failure: unknown = null
    upload.onProgress?.(0, items.length)
    batches: for (let start = 0; start < items.length; start += 20) {
      const positions = items.slice(start, start + 20).map((_, offset) => start + offset)
      for (let attempt = 1; ; attempt++) {
        try {
          assertCurrentAccountEpoch(accountEpoch)
          assertAndroidNotesAccess(notesAccess)
          await withFileImportTimeout(itemManager.batch(positions.map((position) => items[position])))
          assertCurrentAccountEpoch(accountEpoch)
          for (const position of positions) results[position]!.outcome = 'saved'
          saved += positions.length
          upload.onProgress?.(saved, items.length)
          break
        } catch (err) {
          if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
          if (isDefinitiveRefusal(err)) {
            for (const position of positions) results[position]!.outcome = ambiguous[position] ? 'uncertain' : 'refused'
            failure = err
            break batches
          }
          for (const position of positions) {
            ambiguous[position] = true
            results[position]!.outcome = 'uncertain'
          }
          if (attempt >= FILE_IMPORT_ATTEMPTS) {
            failure = err
            break batches
          }
          logger.warn(`[etebase-store] File import batch ${start / 20 + 1} failed (attempt ${attempt}/${FILE_IMPORT_ATTEMPTS}), retrying`)
          if (facts) facts.retried = true
          await sleep(1000 * 2 ** (attempt - 1))
          assertCurrentAccountEpoch(accountEpoch)
        }
      }
    }

    // Publish exactly what the server acknowledged, with the content that was uploaded.
    const itemCache = new Map(get().itemCache)
    const itemTypeMap = new Map(get().itemTypeMap)
    const itemCollectionMap = new Map(get().itemCollectionMap)
    const uids: (string | null)[] = []
    for (let i = 0; i < items.length; i++) {
      if (results[i]!.outcome !== 'saved') {
        uids.push(null)
        continue
      }
      const item = items[i]
      itemCache.set(item.uid, item)
      itemTypeMap.set(item.uid, type)
      itemCollectionMap.set(item.uid, collection.uid)
      uids.push(item.uid)
    }
    assertCurrentAccountEpoch(accountEpoch)
    set({ itemCache, itemTypeMap, itemCollectionMap })
    for (let i = 0; i < items.length; i++) {
      assertCurrentAccountEpoch(accountEpoch)
      if (results[i]!.outcome === 'saved') onCommitted?.(contents[i]!.tempId, items[i])
    }
    if (failure) {
      console.error('[etebase-store] File import failed', getSafeErrorDetails(failure))
      showErrorToast(saved > 0 ? `Imported ${saved} of ${items.length} ${noun}. Please try again to import the rest.` : `Failed to import ${noun}. Please try again.`)
    }
    if (failure && facts) facts.error = failure
    settle()
    return uids
  } catch (err) {
    settle()
    if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return contents.map(() => null)
    if (facts) facts.error = err
    console.error(`[etebase-store] Failed to file-import ${type} items`, getSafeErrorDetails(err))
    showErrorToast(`Failed to import ${noun}. Please try again.`)
    return contents.map(() => null)
  } finally {
    if (isCurrentAccountEpoch(accountEpoch) && get().syncEngine === syncEngine) syncEngine?.resume()
  }
}

interface EtebaseState {
  // The live Account object (null until session restored)
  account: any | null
  // Stable account public-key fingerprint for cross-device verification.
  accountFingerprint: string | null
  // Collection references keyed by type; each type may have multiple collections.
  collections: Record<CollectionTypeKey, any[]>
  // Item cache: itemUid -> Etebase.Item (needed for update/delete which require the Item object)
  itemCache: Map<string, any>
  // Tracks which collection type each item belongs to
  itemTypeMap: Map<string, CollectionTypeKey>
  // Tracks the concrete collection UID each item belongs to for update/delete routing
  itemCollectionMap: Map<string, string>
  applyingInitialCalendar: boolean
  // Whether initial data load from server is complete
  isInitialized: boolean
  // True when the encrypted session could not be restored on this browser
  // (missing/invalid/corrupt local session) and re-unlocking would help.
  // Not set for offline errors or post-restore listing/sync failures.
  restoreBlocked: boolean
  // A loaded domain can still be an offline snapshot. Bulk operations
  // additionally require successful discovery and a current engine.
  domainLoadState: DomainLoadState
  /** A local snapshot confers no authority to replay before discovery. */
  offlineReplayBlocked?: boolean
  offlineCopy: { generation: string; saved: Record<string, number | null> } | null
  // SyncEngine reference
  syncEngine: any | null
}

interface EtebaseActions {
  /**
   * Restore Etebase session from localStorage, initialize collections,
   * load all items into data stores, and start the SyncEngine.
   *
   * Visible domains are enumerated one at a time; options.onDomainLoaded is
   * invoked after each reaches a terminal state so callers can paint a fast
   * domain (calendar) before slower domains finish.
   */
  initialize: (options?: InitializeOptions) => Promise<void>

  /**
   * Create an item in the given collection type.
   * Returns the item UID.
   * @param tempId - optional temp ID from the domain store, used for offline queue mapping
   */
  createItem: (
    type: CollectionTypeKey,
    content: string,
    tempId?: string,
    collectionUid?: string,
    meta?: ItemMeta,
    /** Receives the committed SDK item synchronously, after it is published and before the cache write (#744). */
    onCommitted?: (item: any) => void,
    /** Opt-in for a caller that words its own failure message; other callers keep the default toasts. */
    options?: {
      /** Skip the generic "Please try again." toasts when the item was neither created nor queued. */
      suppressErrorToast?: boolean
      /** Called once when the create request or the queue failed, or a note's notebook was found gone. Not called for a missing session or collection, an account change, or a queued create. */
      onRefused?: (reason: CreateItemRefusal) => void
      /** Called once when the create was queued for replay instead of created now. The call still resolves null. */
      onQueued?: () => void
      /** New Contact only. Holds the exact prepared item when a send may have committed. */
      contactAttempt?: ContactCreateAttempt
    },
  ) => Promise<string | null>

  setOfflineCopy: (enabled: boolean) => Promise<boolean>
  retireOfflineBase: (type: CollectionTypeKey, guard: OfflineQueueAccountGuard) => Promise<void>

  /** Execute a queued mutation remotely without ordinary offline fallback/requeue behavior. */
  replayQueuedMutation: (entry: QueueEntry, guard: OfflineQueueAccountGuard, checkpoint?: ReplayCheckpoint) => Promise<ConfirmedRemoteMutation>

  /**
   * Create a new Etebase collection for the given type.
   */
  createCollection: (type: CollectionTypeKey, name: string, color?: string, options?: { suppressErrorToast?: boolean }) => Promise<string | null>

  /**
   * Delete an Etebase collection and remove its cached items locally.
   */
  /**
   * `onRefused` (#1113 D1, notes and contacts): a refused proved delete reports its
   * reason there instead of the generic toast, so the caller can say why.
   */
  deleteCollection: (
    type: CollectionTypeKey,
    collectionUid: string,
    options?: { onRefused?: (reason: CollectionDeleteRefusal) => void },
  ) => Promise<boolean>

  /**
   * Update Etebase collection metadata and refresh local list stores.
   */
  updateCollectionMeta: (type: CollectionTypeKey, collectionUid: string, updates: CollectionMetaUpdates) => Promise<boolean>

  /**
   * Re-list remote collections and reconcile local state with active collections.
   */
  reconcileCollections: (scope?: 'notes') => Promise<void>
  updateAndroidDomainTracking: () => CollectionTypeKey[]

  /**
   * List pending incoming sharing invitations as key-free views bound to private list-time snapshots.
   */
  listIncomingInvitations: () => Promise<IncomingInvitationView[]>

  /**
   * List pending outgoing sharing invitations for the current account.
   * Resolves to null when the list could not be read, so "none" is never confused with "unknown".
   */
  listOutgoingInvitations: () => Promise<any[] | null>

  /**
   * Cancel an outgoing sharing invitation before it is accepted.
   */
  cancelOutgoingInvitation: (invitation: any) => Promise<boolean>

  /**
   * Accept the list-time snapshot behind a view after the user confirmed its displayed sender fingerprint,
   * then reconcile collections so the shared collection appears. Single-use.
   */
  acceptInvitation: (invitation: IncomingInvitationView, displayedFingerprint: string) => Promise<boolean>

  /**
   * Reject an incoming sharing invitation. Single-use.
   */
  rejectInvitation: (invitation: IncomingInvitationView) => Promise<boolean>

  /**
   * Fetch the recipient's public key once and return a frozen token carrying its fingerprint for comparison.
   * Nothing is sent until confirmCollectionInvite. With `silent`, a failed lookup shows no toast;
   * the caller reports it, and only if the user is still waiting for it.
   */
  prepareCollectionInvite: (
    type: CollectionTypeKey,
    collectionUid: string,
    username: string,
    accessLevel: CollectionAccessLevel,
    options?: { silent?: boolean },
  ) => Promise<PendingCollectionInvite | null>

  /**
   * Send a prepared invite with the exact key captured at prepare time. Single-use.
   */
  confirmCollectionInvite: (pending: PendingCollectionInvite) => Promise<boolean>

  /**
   * Drop a prepared invite without sending it.
   */
  discardCollectionInvite: (pending: PendingCollectionInvite) => void

  /**
   * List members for a collection.
   */
  listCollectionMembers: (type: CollectionTypeKey, collectionUid: string) => Promise<any[]>

  /**
   * Remove a member from a collection.
   */
  removeCollectionMember: (type: CollectionTypeKey, collectionUid: string, username: string) => Promise<boolean>

  /**
   * Leave a shared collection as the current account.
   */
  leaveCollection: (type: CollectionTypeKey, collectionUid: string) => Promise<boolean>

  /**
   * Change a member's access level.
   */
  modifyCollectionMemberAccess: (type: CollectionTypeKey, collectionUid: string, username: string, accessLevel: CollectionAccessLevel) => Promise<boolean>

  /**
   * Delete every item inside a collection while keeping the collection itself.
   */
  deleteItemsInCollection: (type: CollectionTypeKey, collectionUid: string) => Promise<number>

  /**
   * Create multiple items in a single batch upload.
   * Returns an array of item UIDs (null for any that failed).
   */
  createItemsBatch: (
    type: CollectionTypeKey,
    contents: { content: string; tempId: string }[],
    collectionUid?: string,
    /** Receives each acknowledged SDK item with its temp id, after it is published (#744). */
    onCommitted?: (tempId: string, item: any) => void,
    /** File contact import only: bounded requests, retry policy, progress, per-item outcomes. */
    options?: { fileImport?: FileImportUpload; report?: ImportFacts },
  ) => Promise<(string | null)[]>

  /** The concrete collection uid an alias such as 'default' resolves to, or null. */
  resolveCollectionUid: (type: CollectionTypeKey, collectionUid?: string) => string | null

  /**
   * vCard UIDs of every item in one concrete collection, read from the server with a
   * bounded wait per request. Read-only: no store or cache writes, no cached fallback.
   * Null on any error, timeout, unreadable item, or a changed account.
   */
  /** `report.error` receives the read failure, for the import's problem-report cause only. */
  readCollectionVCardUids: (type: CollectionTypeKey, collectionUid: string, report?: ImportFacts) => Promise<Set<string> | null>

  /**
   * Update an existing item by UID.
   */
  updateItem: (
    type: CollectionTypeKey,
    itemUid: string,
    content: string,
    options?: {
      suppressErrorToast?: boolean
      persistEncryptedOfflineContent?: boolean
      taskBase?: string
      meta?: ItemMeta
      /**
       * Owning collection for an item that is not in memory, such as one known
       * only from the local cache after a reload while offline. The edit is then
       * queued by UID and applied when the item can be fetched.
       */
      collectionUid?: string
      /** The only operations that may be sealed into offline custody (#744). */
      sealIntent?: SealIntent
      /** The editing base the content was typed on; required with `sealIntent`. */
      base?: SealedEditingBase
      /**
       * Called with the saved etag right after a conditional save is published; a note save
       * also passes the revision its write replaced, or null when nothing was written.
       */
      onSaved?: (etag: string, replaced?: string | null) => void
      /**
       * Called when the save is refused because reconciliation is unproved; a note
       * save passes 'changed' when the note proved to have moved on (#1113 D1), and
       * 'notebook-deleted' when a fresh read found its notebook deleted.
       */
      onRefused?: (reason?: NoteSaveRefusal) => void
      /** A bundled contact favorite could not be saved because the connection was unavailable. */
      onOfflineFavoriteRefused?: () => void
      /** The note owes a reconciliation proof: write only through a proved fresh copy, never offline (#744 §7). */
      obligated?: boolean
      /** Called when the save gate observes outstanding custody for this note (#744 T1). */
      onCustodyObserved?: () => void
      /** For a note save: whether its text, when a held record holds it, is still to be sent. */
      heldText?: HeldTextCheck
      /** A contact save's captured record base (#744 §8); contacts save only through it. */
      contactBase?: ContactEditingBase
    },
  ) => Promise<'remote' | 'queued' | false>

  /** Commit a recurring-series edit in its source collection, then move the saved copy if needed. */
  saveScopedCalendarEdit: (request: ScopedCalendarRequest) => Promise<ScopedCalendarResult>

  /**
   * Move an existing item to another concrete collection by recreating it there.
   * Returns the new item UID, or the original UID if the target is unchanged.
   */
  moveItem: (
    type: CollectionTypeKey,
    itemUid: string,
    content: string,
    targetCollectionUid: string,
    sourceCollectionUid?: string,
    meta?: ItemMeta,
    /**
     * #744 §9: remove the source only at `sourceRevision`. On a conflict the copy is
     * taken back; offline, the source delete is admitted only conditionally.
     * `keepBothOnNetworkError`: when that delete cannot be admitted after a network error,
     * keep both rather than take the copy back, since the answer to a delete that landed can
     * be lost that way too.
     */
    options?: { sourceRevision?: string; offlineAllowed?: boolean; keepBothOnNetworkError?: boolean; suppressErrorToast?: boolean; onSaved?: (etag: string) => void },
  ) => Promise<string | null>

  /**
   * Delete an item by UID.
   */
  /** `collectionUid` names the owner when the item is not in memory; the delete is then queued by UID. */
  deleteItem: (
    type: CollectionTypeKey,
    itemUid: string,
    options?: {
      collectionUid?: string
      /** #744 §9: delete only at `expectedRevision`; a conflict or an unknown revision refuses. */
      conditional?: boolean
      expectedRevision?: string | null
      /** Synchronous check repeated inside the offline admission transaction. */
      admit?: () => boolean
      /** False when the delete may never be admitted offline (an obligated note). */
      offlineAllowed?: boolean
    },
  ) => Promise<'remote' | 'queued' | false>

  /**
   * Fetch all items from the local cache for a collection type.
   */
  fetchAllItems: (type: CollectionTypeKey, accountEpoch?: number, display?: boolean, report?: { unreadable: number }, verified?: VerifiedItems) => Promise<CachedContentItem[]>

  /**
   * Re-fetch all items from the Etebase server for a collection type.
   * Updates the local cache and returns fresh content.
   * This is what the sync change handler should call.
   * `report.unreadable` counts server items left out because their content, or a note's
   * metadata, could not be read.
   */
  refreshCollection: (type: CollectionTypeKey, collectionUid?: string, report?: { unreadable: number }) => Promise<CachedContentItem[]>

  /**
   * Clean up on logout -- stop sync engine, clear all state.
   * Returns the account epoch this teardown produced (not one observed after
   * re-entrant callbacks); throws EtebaseTeardownError carrying it on failure.
   */
  destroy: () => number

  /**
   * Register a handler for sync change events from the SyncEngine.
   * Returns an unsubscribe function.
   */
  onSyncChange: (handler: (event: SyncChangeEvent) => void) => (() => void) | null

  /**
   * Register a handler for sync status changes.
   */
  onStatusChange: (handler: (status: string) => void) => (() => void) | null
}

function withAndroidDomainGuards(state: EtebaseState & EtebaseActions): EtebaseState & EtebaseActions {
  if (!isAndroidBundle) return state
  function guard<Args extends unknown[], Result>(
    action: (type: CollectionTypeKey, ...args: Args) => Promise<Result>,
    refused: Result,
  ) {
    return (type: CollectionTypeKey, ...args: Args) =>
      runAndroidDomainWrite(type, refused, () => action(type, ...args))
  }

  return {
    ...state,
    createCollection: guard(state.createCollection, null),
    deleteCollection: guard(state.deleteCollection, false),
    updateCollectionMeta: guard(state.updateCollectionMeta, false),
    createItem: guard(state.createItem, null),
    updateItem: guard(state.updateItem, false),
    moveItem: guard(state.moveItem, null),
    deleteItem: guard(state.deleteItem, false),
    deleteItemsInCollection: guard(state.deleteItemsInCollection, 0),
    createItemsBatch: (type, items, ...args) =>
      runAndroidDomainWrite(type, items.map(() => null), () => state.createItemsBatch(type, items, ...args)),
    saveScopedCalendarEdit: request =>
      runAndroidDomainWrite('calendar', { kind: 'failed' }, () => state.saveScopedCalendarEdit(request)),
    prepareCollectionInvite: guard(state.prepareCollectionInvite, null),
    confirmCollectionInvite: pending =>
      runAndroidDomainWrite(pending.type, false, () => state.confirmCollectionInvite(pending)),
    removeCollectionMember: guard(state.removeCollectionMember, false),
    leaveCollection: guard(state.leaveCollection, false),
    modifyCollectionMemberAccess: guard(state.modifyCollectionMemberAccess, false),
    readCollectionVCardUids: guard(state.readCollectionVCardUids, null),
  }
}

export const useEtebaseStore = create<EtebaseState & EtebaseActions>((set, get) => withAndroidDomainGuards({
  account: null,
  accountFingerprint: null,
  collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
  itemCache: new Map(),
  itemTypeMap: new Map(),
  itemCollectionMap: new Map(),
  applyingInitialCalendar: false,
  isInitialized: false,
  restoreBlocked: false,
  domainLoadState: unknownDomainLoadState(),
  offlineReplayBlocked: undefined,
  offlineCopy: null,
  syncEngine: null,

  initialize: async (options?: InitializeOptions) => {
    const accountEpoch = getAccountEpoch()
    const sessionStartedAt = Date.now()
    syncSession = options?.onEngineReady ? { epoch: accountEpoch, onEngineReady: options.onEngineReady, isActive: options.isActive, seeds: new Map() } : undefined
    const session = syncSession
    const originalBinding = boundLogoutGeneration()
    const logoutGenerationAtStart = readLogoutGeneration()
    const boundary = captureSessionBoundary(true, logoutGenerationAtStart)
    const assertCurrent = () => {
      if (logoutGenerationAtStart === undefined || !boundary()) {
        const latestGeneration = readLogoutGeneration()
        if (logoutGenerationAtStart !== undefined && latestGeneration !== undefined && latestGeneration !== logoutGenerationAtStart
          && accountEpoch === getAccountEpoch() && boundLogoutGeneration() === originalBinding) {
          // An authenticated tab may still be waiting for its first SDK account.
          // Send that tab through the usual local teardown without publishing one.
          if (!originalBinding) establishLogoutGeneration(logoutGenerationAtStart)
          isCurrentAccountEpoch(accountEpoch)
        }
        throw new AccountBoundaryChangedError()
      }
      assertCurrentAccountEpoch(accountEpoch)
    }
    const serverUrl = getServerUrl()
    const diagnostics = new RestoreDiagnosticsRecorder({
      source: 'restore',
      etebaseServerUrl: serverUrl,
      billingApiUrl: BILLING_API_URL,
    })
    // Clear any stale blocked state from a prior attempt before re-trying.
    set({ restoreBlocked: false })
    try {
      diagnostics.startPhase('sessionRead')
      const desktopAuth = isDesktopBundle ? await import('@/app/stores/use-auth-store') : null
      const admission = desktopAuth?.getAdmittedDesktopSession()
      // While a hosted sign-in waits for Billing, this tab holds a session that is not the shown account's.
      const shown = useAuthStore.getState().user?.id
      const unconfirmed = !!shown && shown !== 'self-hosted' && getSessionScope() === 'tab' && readTabSessionOwner() !== shown
      const savedSession = isDesktopBundle ? admission?.savedSession : unconfirmed ? null : await secureGet('etebase_session')
      assertCurrent()
      diagnostics.completePhase('sessionRead', {
        session: classifySessionPersistence(savedSession),
      })
      if (!savedSession) {
        diagnostics.skipPhase('restoreSession')
        diagnostics.persist()
        // Authenticated (initialize only runs under ProtectedRoute) but no local
        // vault to unlock -- re-entering credentials re-persists the session.
        assertCurrentAccountEpoch(accountEpoch)
        set({ restoreBlocked: true })
        logger.debug('[etebase-store] No saved session, restore blocked')
        return
      }

      // Dynamic import to avoid SSR issues with etebase WASM
      const core = await import('@silentsuite/core')
      // Before any collection is listed or fetched: core refuses to admit one without it.
      core.setCollectionKeyPinStore(collectionKeyPinStore)
      assertCurrent()

      // 1. Restore the Account
      logger.debug('[etebase-store] Restoring Etebase session...')
      diagnostics.startPhase('restoreSession')
      const account = await core.restoreSession(admission?.server ?? serverUrl, savedSession)
      const accountFingerprint = core.getAccountFingerprint(account)
      if (admission && (desktopAuth?.getAdmittedDesktopSession() !== admission || accountFingerprint !== admission.fingerprint)) {
        throw new AccountBoundaryChangedError()
      }
      diagnostics.completePhase('restoreSession')
      assertCurrent()
      resetConnectedCalendars()
      establishLogoutGeneration(logoutGenerationAtStart)
      // Publishing the account lets the notes page reopen held text; kept changes return below.
      startKeptChangesReturn(accountEpoch)
      let optedIn = false
      try { optedIn = !!session && !!offlineGeneration() } catch { /* No local authority. */ }
      set({ account, accountFingerprint, offlineCopy: null, offlineReplayBlocked: optedIn ? true : undefined })
      assertCurrent()
      logger.debug('[etebase-store] Session restored')
      // Learn a login name changed elsewhere (hosted only; never blocks the restore).
      if (!isDesktopBundle) void import('@/app/lib/login-email-change').then((m) => m.syncLoginIdentity()).catch(() => undefined)

      // Local-cache fingerprint check: if a different account previously
      // hydrated this browser, wipe before reseeding. Belt-and-braces against
      // the Android-style stale-cache contamination bug.
      //
      // The encrypted envelope is restored on every session: offline edits keep
      // their replay payload in that envelope (the queue entries themselves are
      // content-free), and it must still be readable after a reload.
      let cacheIsThisAccounts = false
      try {
        await cacheEnsureFingerprint(accountFingerprint, accountEpoch)
        assertCurrentAccountEpoch(accountEpoch)
        await cacheStep(cacheEnsureEncryptedEnvelope(accountEpoch, accountFingerprint))
        assertCurrentAccountEpoch(accountEpoch)
        cacheIsThisAccounts = true
        const auth = useAuthStore.getState()
        if (auth.hostedPlan === 'free' && auth.isDegraded()) {
          await restoreFreeChoices(accountFingerprint, accountEpoch).catch(() => undefined)
          assertCurrentAccountEpoch(accountEpoch)
        }
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) {
          throw new AccountBoundaryChangedError()
        }
        logger.warn('[etebase-store] Cache fingerprint check failed', err)
      }

      // They stay kept for a later start, and this one goes on.
      const keptNotRestored = (err: unknown) => {
        if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) {
          throw new AccountBoundaryChangedError()
        }
        logger.warn('[etebase-store] Kept changes could not be restored', getSafeErrorDetails(err))
      }
      // Changes kept when this account's last session ended return to the queue before
      // anything replays or reopens it; another account's kept changes are deleted (#1267).
      try {
        // A session of this account started: its writes may queue again after its last session end.
        // Note text a tab stored after that end goes first once it is 30 days old, as kept changes do.
        await reopenAfterSessionEnd(accountFingerprint, KEPT_CHANGES_MS)
        assertCurrent()
        const kept = await import('@/app/lib/kept-changes')
        assertCurrent()
        if (!cacheIsThisAccounts) {
          // A cache that may still be another account's gets none of them: they stay kept for a later
          // start. Another account's go now, as that needs no cache.
          await kept.deleteOtherKeptChanges(accountFingerprint, accountEpoch)
          throw new Error('The local cache fingerprint check failed')
        }
        // A kept edit, delete or move of an item returns only while the server holds the revision it
        // was kept with, so it never replaces a change made since on another device.
        const owners = new Map<string, Promise<any>>()
        const itemRevision = async (record: QueueEntry): Promise<string | null> => {
          const uid = record.collectionUid as string
          let owner = owners.get(uid)
          if (!owner) {
            owner = core.getCollection(account, uid)
            owners.set(uid, owner)
          }
          let collection: any
          try {
            collection = await owner
          } catch (err) {
            if (err instanceof Error && err.name === 'NotFoundError') return null
            throw err
          }
          if (collection.isDeleted) return null
          const item = await core.fetchItemFresh(account, collection, record.itemUid as string)
          return item && !item.isDeleted ? item.etag : null
        }
        const restore = async (online: boolean) => {
          assertCurrent()
          let deferredRevision = false
          const { unreadableIds, changedIds } = await kept.restoreKeptChanges({
            account: account as unknown as KeepingAccount, accountFingerprint, accountEpoch,
            itemRevision: online ? itemRevision : undefined,
            ...(optedIn && { onDeferredRevision: () => { deferredRevision = true } }),
          })
          assertCurrent()
          await kept.reportUnreadableKeptChanges(unreadableIds.length + changedIds.length > 0 ? accountFingerprint : null, unreadableIds, changedIds)
          return deferredRevision
        }
        // Return locally provable records before first paint. Leave the rest
        // sealed until discovery succeeds, even if it takes a reconnect.
        if (await restore(!optedIn) && optedIn && session) {
          session.checkKept = async () => {
            owners.clear()
            if (!await restore(true)) session.checkKept = undefined
          }
        }
      } catch (err) {
        keptNotRestored(err)
      } finally {
        settleKeptChangesReturn(accountEpoch)
      }

      recordWebSyncStep(accountEpoch, 'session', 'recovered', sessionStartedAt)

      const firstDomain = options?.firstDomain
      const loadOrder = firstDomain
        ? [...COLLECTION_DEFINITIONS.filter(([key]) => key === firstDomain),
           ...COLLECTION_DEFINITIONS.filter(([key]) => key !== firstDomain)]
        : COLLECTION_DEFINITIONS

      // Local coverage is usable before discovery, but is never evidence
      // that the remote account still grants access or has no newer changes.
      let offline: OfflineResume | undefined
      if (session && optedIn && cacheIsThisAccounts) {
        const active = () => syncSession === session && (session.isActive?.() ?? true)
        const assertSession = () => {
          assertCurrent()
          if (!active()) throw new AccountBoundaryChangedError()
        }
        try {
          const { resumeOfflineCopy } = await import('../lib/offline-resume')
          offline = await resumeOfflineCopy(account, active)
        } catch { /* Continue with the ordinary online listing. */ }
        assertSession()
        if (!offline?.current()) offline = undefined
        if (offline) {
          attachOfflineCopy(session, offline)
          for (const [key, domain] of loadOrder) {
            if (!offline.allowed(domain) || !androidDomainVisible(key)) continue
            const snapshot = await offline.read(domain, !!options?.onDomainLoaded)
            assertSession()
            if (!snapshot || !offline.allowed(domain)) continue
            const maps = {
              itemCache: new Map<string, any>(),
              itemTypeMap: new Map<string, CollectionTypeKey>(),
              itemCollectionMap: new Map<string, string>(),
            }
            const localCollections = snapshot.collections.map(({ collection, items }) => {
              // The verified SDK snapshot carries the last known access. Allow local event
              // drafts, never administration. Replay waits for fresh permissions.
              collection.encryptedCollection.accessLevel = key === 'calendar' && canWriteCollection(collection) ? 2 : 0
              if (key === 'notes') markDisplayOnlyNotebook(collection)
              for (const item of items) {
                if (key === 'notes' && !core.isMarkdownNoteItem(item.getMeta())) continue
                maps.itemCache.set(item.uid, item)
                maps.itemTypeMap.set(item.uid, key)
                maps.itemCollectionMap.set(item.uid, collection.uid)
              }
              return collection
            })
            const current = () => offline!.allowed(domain) && androidDomainVisible(key)
            if (!current()) continue
            set(state => ({
              ...buildInitialDomainPublish(state, key, maps, { ...state.domainLoadState, [key]: 'loaded' }, 'loaded'),
              applyingInitialCalendar: key === 'calendar',
              collections: { ...state.collections, [key]: localCollections },
            }))
            await hydrateListStores(get().collections, accountEpoch, key, current)
            assertSession()
            if (!current()) {
              if (key === 'calendar') set({ applyingInitialCalendar: false })
              continue
            }
            // Keep plaintext out of the store and the aggregate event. Only this
            // callback may consume the verified bytes, even if it retains the reader.
            let verified = snapshot.verified
            let applied
            try {
              applied = await options?.onDomainLoaded?.({
                type: key, status: 'loaded', itemCount: maps.itemCache.size, pageCount: 0,
                collectionCount: localCollections.length, local: { syncedAt: snapshot.syncedAt, current },
              }, () => {
                assertSession()
                if (!verified || !current()) throw new AccountBoundaryChangedError()
                return get().fetchAllItems(key, accountEpoch, true, undefined, verified)
              })
            } finally {
              verified?.clear()
              verified = undefined
            }
            assertSession()
            if (key === 'calendar') set({ applyingInitialCalendar: false })
            if (!current()) continue
            if (!applied) {
              set(state => ({ domainLoadState: { ...state.domainLoadState, [key]: 'failed' } }))
              continue
            }
            offline.covered.add(domain)
            for (const { collection, cursor } of snapshot.collections) session.seeds.set(collection.uid, cursor)
          }
        }
      }

      if (!offline && optedIn) {
        await session?.checkKept?.().catch(keptNotRestored)
        assertCurrent()
        set({ offlineReplayBlocked: undefined })
      }

      // 2. Discover existing collections. Only core domains get automatic defaults;
      // the first Notes notebook is created by the explicit Experimental opt-in.
      const discoveryStartedAt = Date.now()
      diagnostics.startPhase('ensureCollections')
      let collections: Record<CollectionTypeKey, any[]>
      // The account is published above, so a create can run while this listing is out. A boundary
      // change before its end below leaves it to `dropOtherAccountCreates`.
      const listing = offline ? null : beginCollectionListing(accountEpoch)
      try {
        if (offline) {
          await get().reconcileCollections()
          assertCurrent()
          collections = get().collections
        } else collections = await ensureCollectionsForAccount(account, core, accountEpoch)
      } catch (err) {
        if (listing) endCollectionListing(listing)
        if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) {
          throw new AccountBoundaryChangedError()
        }
        recordWebSyncStep(accountEpoch, 'discovery', 'failed', discoveryStartedAt, undefined, err)
        // The session restored fine; only discovery failed (offline or server).
        // Report every visible domain as failed through the per-domain contract
        // so the existing Retry path can recover, without publishing any partial
        // discovery or touching cached data and pending local work.
        diagnostics.failActivePhase(err)
        diagnostics.persist()
        logger.warn('[etebase-store] Collection discovery failed', getSafeErrorDetails(err))
        // A refused session token (401) ends the session, keeping local changes (#1267).
        void endSessionOnSyncRefusal(err)
        pendingSyncEngineStart = { accountEpoch, onSuccessfulPoll: options?.onSuccessfulPoll }
        const failedState: Partial<DomainLoadState> = {}
        for (const [key, domain] of COLLECTION_DEFINITIONS) {
          if (androidDomainVisible(key) && !offline?.covered.has(domain)) failedState[key] = 'failed'
        }
        set((state) => ({
          domainLoadState: { ...state.domainLoadState, ...failedState },
          isInitialized: true,
          restoreBlocked: false,
        }))
        for (const [key, domain] of COLLECTION_DEFINITIONS) {
          if (!androidDomainVisible(key) || offline?.covered.has(domain)) continue
          await options?.onDomainLoaded?.({
            type: key,
            status: 'failed',
            itemCount: 0,
            pageCount: 0,
            collectionCount: get().collections[key].length,
          })
          assertCurrentAccountEpoch(accountEpoch)
        }
        return
      }
      try {
        assertCurrentAccountEpoch(accountEpoch)
        recordWebSyncStep(accountEpoch, 'discovery', 'recovered', discoveryStartedAt)
        diagnostics.completePhase('ensureCollections', {
          collectionCount: COLLECTION_DEFINITIONS.reduce((count, [key]) => count + collections[key].length, 0),
        })

        assertCurrentAccountEpoch(accountEpoch)
        // A collection created after this listing began that it omits stays (and the engine tracks it).
        if (listing) {
          keepCreatedSinceListing(collections, get().collections, listing, LISTED_COLLECTION_TYPES)
          set({ collections })
          settleCreatedCollections(LISTED_COLLECTION_TYPES, listing)
        }
      } finally {
        if (listing) endCollectionListing(listing)
      }
      diagnostics.startPhase('hydrateLists')
      if (!offline) await hydrateListStores(collections, accountEpoch)
      assertCurrentAccountEpoch(accountEpoch)
      diagnostics.completePhase('hydrateLists')

      // 3. Load items from each visible collection into the cache, one domain
      // at a time. After each domain reaches a terminal state we publish that
      // domain into the current live maps and notify the caller, so a fast
      // domain can paint
      // before slower domains finish enumerating without later stale snapshots
      // overwriting user mutations made during that exposed window.
      let totalLoadedItemCount = 0

      const domainLoadState = offline ? { ...get().domainLoadState } : unknownDomainLoadState()

      for (const [key, domain] of loadOrder) {
        if (!androidDomainVisible(key) || offline?.covered.has(domain)) continue
        const coverageEpoch = offline?.coverageEpoch(domain)
        const capture: AcceptedCollection[] | undefined = offline?.allowed(domain) ? [] : undefined
        const notesAccess = captureAndroidNotesAccess(key)
        const phase = `listItems:${key}` as const
        diagnostics.startPhase(phase)
        const typedCollections = collections[key]
        const downloadStartedAt = Date.now()
        let itemCount = 0
        let pageCount = 0
        let seeds: Map<string, string | null> | undefined
        let status: InitialDomainLoadStatus
        const loadedMaps = {
          itemCache: new Map<string, any>(),
          itemTypeMap: new Map<string, CollectionTypeKey>(),
          itemCollectionMap: new Map<string, string>(),
        }

        try {
          const counts = await loadInitialDomainItems(core, account, key, typedCollections, {
            itemCache: loadedMaps.itemCache,
            itemTypeMap: loadedMaps.itemTypeMap,
            itemCollectionMap: loadedMaps.itemCollectionMap,
          }, accountEpoch, notesAccess, capture)
          if (!notesAccess() || !androidDomainVisible(key)) {
            diagnostics.completePhase(phase, { collectionType: key, collectionCount: typedCollections.length,
              itemCount: counts.itemCount, pageCount: counts.pageCount })
            continue
          }
          seeds = counts.seeds
          itemCount = counts.itemCount
          pageCount = counts.pageCount
          totalLoadedItemCount += itemCount
          domainLoadState[key] = 'loaded'
          status = 'loaded'
          if (typedCollections.length) recordWebSyncStep(accountEpoch, 'download', 'recovered', downloadStartedAt, key)
          diagnostics.completePhase(phase, {
            collectionType: key,
            collectionCount: typedCollections.length,
            itemCount,
            pageCount,
          })
        } catch (err) {
          if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) {
            throw new AccountBoundaryChangedError()
          }
          if (!notesAccess()) continue
          domainLoadState[key] = 'failed'
          status = 'failed'
          recordWebSyncStep(accountEpoch, 'download', 'failed', downloadStartedAt, key, err)
          diagnostics.failActivePhase(err)
          logger.warn(`[etebase-store] Failed to load ${key} items`, getSafeErrorDetails(err))
          void endSessionOnSyncRefusal(err)
        }

        // Publish incrementally using the current live maps. Do not overwrite
        // previously painted domains with the snapshot from earlier awaits.
        assertCurrentAccountEpoch(accountEpoch)
        if (coverageEpoch !== offline?.coverageEpoch(domain)) continue
        const persist = status === 'loaded' && capture
          ? offline?.prepare(domain, capture, typedCollections.map(c => c.uid)) : undefined
        // The downloaded cache is visible before the provider has parsed events for the grid.
        set((state) => ({
          ...buildInitialDomainPublish(state, key, loadedMaps, domainLoadState, status),
          applyingInitialCalendar: key === 'calendar' && status === 'loaded',
        }))

        const applyStartedAt = Date.now()
        let applied: boolean | void
        try {
          applied = await options?.onDomainLoaded?.({
            type: key,
            status,
            itemCount,
            pageCount,
            collectionCount: typedCollections.length,
          })
        } catch (error) {
          if (!(error instanceof AccountBoundaryChangedError) && status === 'loaded') {
            recordWebSyncStep(accountEpoch, 'apply', 'failed', applyStartedAt, key, error)
          }
          throw error
        }
        if (key === 'calendar' && isCurrentAccountEpoch(accountEpoch)) set({ applyingInitialCalendar: false })
        if (status === 'loaded' && typeof applied === 'boolean') {
          recordWebSyncStep(accountEpoch, 'apply', applied ? 'recovered' : 'failed', applyStartedAt, key)
        }
        assertCurrentAccountEpoch(accountEpoch)
        if (syncSession?.epoch === accountEpoch) {
          // A replay during projection also supersedes the prepared bytes and cursors.
          if (coverageEpoch !== offline?.coverageEpoch(domain)) continue
          if (applied && seeds) {
            if (capture && offline) {
              offline.covered.add(domain)
              offline.members.set(domain, new Set(typedCollections.map(c => c.uid)))
            }
            persist?.()
            for (const [uid, token] of seeds) syncSession.seeds.set(uid, token)
          } else if (status === 'loaded' && !applied) {
            domainLoadState[key] = 'failed'
            set(state => ({ domainLoadState: { ...state.domainLoadState, [key]: 'failed' } }))
          }
        }
      }

      logger.debug(`[etebase-store] Loaded ${totalLoadedItemCount} items into cache`)

      // 4. Start SyncEngine
      const engine = await startSyncEngine(core, account, serverUrl, collections, accountEpoch, diagnostics, options?.onSuccessfulPoll)
      if (!engine) return
      // The boundary can change after the helper's own check; teardown never
      // saw this unpublished engine, so stop it here instead of publishing.
      if (!isCurrentAccountEpoch(accountEpoch)) {
        engine.stop()
        return
      }
      trackListedCollections(engine, get().collections, accountEpoch)
      set({ syncEngine: engine, isInitialized: true })
      diagnostics.persist()
      logger.debug('[etebase-store] SyncEngine started')
    } catch (err) {
      settleKeptChangesReturn(accountEpoch)
      if (!isCurrentAccountEpoch(accountEpoch)) return
      if (err instanceof AccountBoundaryChangedError) return
      diagnostics.failActivePhase(err)
      diagnostics.persist()
      console.error('[etebase-store] Initialization failed', getSafeErrorDetails(err))
      // A refused session token (401) ends the session, keeping local changes (#1267).
      if (isSyncSessionRefusal(err) && await endSessionOnSyncRefusal(err)) return
      // Don't clear the session -- the user might be offline
      // They can retry on next page load
      // Only a session-restore failure (missing/invalid/corrupt local session)
      // is recoverable by re-unlocking. Offline errors and post-restore
      // listing/sync failures are NOT unlock cases (Slice 3 territory).
      const failedPhase = diagnostics.snapshot().failedPhase
      if ((failedPhase === 'sessionRead' || failedPhase === 'restoreSession') &&
          logoutGenerationAtStart === readLogoutGeneration()) {
        recordWebSyncStep(accountEpoch, 'session', 'failed', sessionStartedAt, undefined, err)
      }
      const isSessionRestoreFailure =
        !isOfflineError(err) && (failedPhase === 'sessionRead' || failedPhase === 'restoreSession')
      set({ applyingInitialCalendar: false, isInitialized: true, restoreBlocked: isSessionRestoreFailure })
      if (!isOfflineError(err)) {
        showErrorToast('Failed to restore session. Please try signing in again.')
      }
    }
  },

  createCollection: async (type: CollectionTypeKey, name: string, color?: string, options?: { suppressErrorToast?: boolean }) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections: existing } = get()
    if (type !== 'preferences' && useAuthStore.getState().hostedPlan === 'free') {
      const usage = currentUsage()
      const owned = existing[type].filter(c => usage?.ownedCollections.includes(c.uid) ?? c.accessLevel === 1)
      if (owned.length === 1 && type === 'calendar' && usage
        && isMarkedBirthdayCalendar(owned[0].uid, accountEpoch, get().accountFingerprint)) {
        // The server cannot recognise a generated calendar. Release its slot
        // without deleting it, then create the personal calendar normally.
        if (usage.editableCollections.includes(owned[0].uid)) {
          const { loadUsage } = await import('@/app/lib/hosted-plan-api')
          if (!isCurrentAccountEpoch(accountEpoch) || !await loadUsage(owned[0].uid, true)) return null
        }
      } else if (owned.length) {
        freeLimit('Free includes one ' + collectionDisplayName(type) + '. Upgrade to Premium to add another.')
        return null
      }
    }
    if (!account) {
      logger.warn('[etebase-store] Cannot create collection: no account')
      return null
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      const colType = keyToCollectionType(type)
      const collection = await core.createCollection(account, colType, { name, color, mtime: Date.now() },
        ...(isAndroidBundle && type === 'notes' ? [() => assertAndroidNotesAccess(notesAccess)] as const : []))
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      const { collections } = get()
      const newCollections = {
        ...collections,
        [type]: [...collections[type], collection],
      }
      // The engine the store holds now: one published while the create ran was started without it.
      const syncEngine = get().syncEngine
      const tracked = trackCollectionWithSyncEngine(syncEngine, type, colType, collection.uid, accountEpoch)
      // A collection listing already out may answer without it.
      collectionCreated(type, collection.uid, accountEpoch, tracked ? syncEngine : null)
      set({ collections: newCollections })
      await hydrateListStores(newCollections, accountEpoch)
      return collection.uid
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return null
      console.error(`[etebase-store] Failed to create ${type} collection`, getSafeErrorDetails(err))
      if (!options?.suppressErrorToast) showErrorToast(`Failed to create ${collectionDisplayName(type)}. Please try again.`)
      return null
    }
  },

  deleteCollection: async (type: CollectionTypeKey, collectionUid: string, options) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections, domainLoadState, accountFingerprint } = get()
    const collection = resolveCollection(collections, type, collectionUid)
    if (!account || !collection) {
      logger.warn(`[etebase-store] Cannot delete ${type} collection ${collectionUid}: missing account or collection`)
      return false
    }
    if (!isDomainLoadedForBulkMutation(domainLoadState, type) || (get().offlineReplayBlocked !== undefined && !canWriteCollection(collection))) {
      showErrorToast(incompleteLoadMessage())
      logger.warn(`[etebase-store] Refusing to delete ${type} collection before domain load completes`)
      return false
    }
    if (collections[type].length <= 1) {
      showErrorToast(`Create another ${collectionDisplayName(type)} before deleting this one.`)
      return false
    }
    if (!canDeleteCollection(collection)) {
      showErrorToast(`Only an admin of this shared ${collectionDisplayName(type)} can delete it.`)
      return false
    }
    // Check the resolved collection: 'default' and 'all' name the first real calendar.
    if (type === 'calendar' && isMarkedBirthdayCalendar(collection.uid, accountEpoch, accountFingerprint)) {
      showErrorToast(BIRTHDAY_COLLECTION_MESSAGE)
      return false
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      if (type === 'notes' || type === 'contacts') {
        // #744 §9: only a proved, unchanged collection with nothing owed here is tombstoned.
        const deleted = await deleteCollectionIfProved(type, collection.uid, get)
        assertCurrentAccountEpoch(accountEpoch)
        if (deleted !== 'deleted') {
          if (options?.onRefused) options.onRefused(deleted)
          else showErrorToast(`Failed to delete ${collectionDisplayName(type)}. Please try again.`)
          return false
        }
      } else {
        await core.deleteCollection(account, collection)
      }
      assertCurrentAccountEpoch(accountEpoch)

      const newItemCache = new Map(get().itemCache)
      const newItemTypeMap = new Map(get().itemTypeMap)
      const newItemCollectionMap = new Map(get().itemCollectionMap)
      for (const [uid, mappedCollectionUid] of newItemCollectionMap.entries()) {
        if (mappedCollectionUid === collection.uid) {
          newItemCache.delete(uid)
          newItemTypeMap.delete(uid)
          newItemCollectionMap.delete(uid)
        }
      }

      const newCollections = {
        ...get().collections,
        [type]: get().collections[type].filter((existing) => existing.uid !== collection.uid),
      }
      // The engine the store holds now: one published while the delete ran tracks the collection too.
      untrackCollectionWithSyncEngine(get().syncEngine, collection.uid)
      set({
        collections: newCollections,
        itemCache: newItemCache,
        itemTypeMap: newItemTypeMap,
        itemCollectionMap: newItemCollectionMap,
      })
      assertCurrentAccountEpoch(accountEpoch)
      await removeQueuedMutationsForCollection(type, collection.uid, true, accountEpoch, accountFingerprint)
      assertCurrentAccountEpoch(accountEpoch)
      await removeItemsFromDomainStore(type, collection.uid, undefined, accountEpoch)
      assertCurrentAccountEpoch(accountEpoch)
      await hydrateListStores(newCollections, accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error(`[etebase-store] Failed to delete ${type} collection`, getSafeErrorDetails(err))
      showErrorToast(`Failed to delete ${collectionDisplayName(type)}. Please try again.`)
      return false
    }
  },

  updateCollectionMeta: async (type: CollectionTypeKey, collectionUid: string, updates: CollectionMetaUpdates) => {
    if (paused(collectionUid)) return false
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections, accountFingerprint } = get()
    const collection = resolveCollection(collections, type, collectionUid)
    if (!account || !collection) {
      logger.warn(`[etebase-store] Cannot update ${type} collection ${collectionUid}: missing account or collection`)
      return false
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      const currentMeta = collection?.getMeta?.() ?? {}
      const updatedMeta: CollectionMetaUpdates = {}
      if (updates.name !== undefined) updatedMeta.name = updates.name
      else if (currentMeta.name !== undefined) updatedMeta.name = currentMeta.name
      if (updates.description !== undefined) updatedMeta.description = updates.description
      else if (currentMeta.description !== undefined) updatedMeta.description = currentMeta.description
      if (updates.color !== undefined) updatedMeta.color = updates.color
      else if (currentMeta.color !== undefined) updatedMeta.color = currentMeta.color
      updatedMeta.mtime = Date.now()
      const updatedCollection = await core.updateCollectionMeta(account, collection, updatedMeta,
        ...(isAndroidBundle && type === 'notes' ? [() => assertAndroidNotesAccess(notesAccess)] as const : []))
      assertCurrentAccountEpoch(accountEpoch)
      const newCollections = {
        ...get().collections,
        [type]: get().collections[type].map((existing) =>
          existing.uid === collection.uid ? updatedCollection : existing,
        ),
      }
      set({ collections: newCollections })
      await hydrateListStores(newCollections, accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error(`[etebase-store] Failed to update ${type} collection`, getSafeErrorDetails(err))
      showErrorToast(`Failed to update ${collectionDisplayName(type)}. Please try again.`)
      return false
    }
  },

  updateAndroidDomainTracking: () => {
    const { collections, syncEngine } = get()
    const restored: CollectionTypeKey[] = []
    if (!isAndroidBundle || !syncEngine) return restored
    const accountEpoch = getAccountEpoch()
    const tracked = engineTrackedCollections.get(syncEngine)
    for (const [type, colType] of COLLECTION_DEFINITIONS) {
      for (const { uid } of collections[type]) {
        if (!androidDomainVisible(type)) {
          untrackCollectionWithSyncEngine(syncEngine, uid)
        } else if (!tracked?.has(uid)) {
          trackCollectionWithSyncEngine(syncEngine, type, colType, uid, accountEpoch)
          if (!restored.includes(type)) restored.push(type)
        }
      }
    }
    return restored
  },

  reconcileCollections: async (scope) => {
    const accountEpoch = getAccountEpoch()
    const { account, syncEngine, accountFingerprint } = get()
    const offline = syncSession?.epoch === accountEpoch ? syncSession.offline : undefined
    if (offline && !scope) set({ offlineReplayBlocked: true })
    if (!account) {
      logger.warn('[etebase-store] Cannot reconcile collections: no account')
      return
    }

    syncEngine?.pause?.()
    let listing: CollectionListing | undefined
    try {
      const core = await import('@silentsuite/core')
      const previousCollections = get().collections
      const discoveryStartedAt = Date.now()
      listing = beginCollectionListing(accountEpoch)
      const listingStart = listing.start
      const listedTypes = scope ? [scope] : LISTED_COLLECTION_TYPES
      const discover = async () => {
        if (scope !== 'notes') return ensureCollectionsForAccount(account, core, accountEpoch)
        const notes = await core.listCollections(account, core.COLLECTION_TYPE_NOTES)
        assertCurrentAccountEpoch(accountEpoch)
        return { ...get().collections, notes }
      }
      const activeCollections = await discover().catch(error => {
        if (!(error instanceof AccountBoundaryChangedError)) {
          recordWebSyncStep(accountEpoch, 'discovery', 'failed', discoveryStartedAt, undefined, error)
        }
        throw error
      })
      recordWebSyncStep(accountEpoch, 'discovery', 'recovered', discoveryStartedAt)
      assertCurrentAccountEpoch(accountEpoch)
      if (!scope && offline && syncSession?.offline === offline) {
        await syncSession.checkKept?.()
        assertCurrentAccountEpoch(accountEpoch)
      }
      // A notes notebook found deleted or unreadable that this listing shows again is live.
      notebooksListedLive(activeCollections.notes.map((collection) => collection.uid), listingStart, accountEpoch)
      // A collection created after this listing began that it omits stays, with its items and queued work.
      const keptUids = keepCreatedSinceListing(activeCollections, get().collections, listing, listedTypes)
      const removedCollections = new Set<string>()
      const cleanupPromises: Promise<unknown>[] = []
      const incomplete: Partial<DomainLoadState> = {}
      let removedCollectionCount = 0
      // The engine the store holds now, as this listing is applied: one published while it was out
      // tracks only what the store listed then.
      const engineNow = get().syncEngine

      for (const [type, colType] of COLLECTION_DEFINITIONS) {
        if (scope && type !== scope) continue
        if (!androidDomainVisible(type)) {
          // Keep the queued work and cached items while the tab is hidden. Untrack from the engine the
          // store holds now: one published during the listing tracks the tab and would keep polling it.
          for (const { uid } of previousCollections[type]) untrackCollectionWithSyncEngine(get().syncEngine, uid)
          continue
        }
        const activeUids = new Set(activeCollections[type].map((collection) => collection.uid))
        const previousUids = new Set(previousCollections[type].map((collection) => collection.uid))
        const removedUids = new Set<string>()

        for (const collection of previousCollections[type]) {
          if (!activeUids.has(collection.uid)) removedUids.add(collection.uid)
        }

        for (const [itemUid, mappedCollectionUid] of get().itemCollectionMap.entries()) {
          if (get().itemTypeMap.get(itemUid) === type && !activeUids.has(mappedCollectionUid)) {
            removedUids.add(mappedCollectionUid)
          }
        }

        let clearAlarms: Promise<void> | undefined
        const removedFromDisk = offline?.members.get(colType)
        const revoked = removedUids.size > 0 || (removedFromDisk && [...removedFromDisk].some(uid => !activeUids.has(uid)))
        if (offline && (revoked || [...activeUids].some(uid => !previousUids.has(uid)))) {
          // A delta cannot establish new membership. Drop old coverage before
          // replay and request one all-or-nothing snapshot of the new group.
          for (const uid of previousUids) syncSession?.seeds.delete(uid)
          if (activeUids.size) incomplete[type] = 'unknown'
          if (revoked) {
            cleanupPromises.push(offline.invalidate(colType))
            if (type === 'calendar') {
              // The calendar store change reschedules surviving reminders.
              // Finish the old clear before triggering that change.
              clearAlarms = import('../lib/notification-alarms').then(m => m.clearReminderRecords(offline.current))
              cleanupPromises.push(clearAlarms)
            }
          } else offline.covered.delete(colType)
        }

        for (const collectionUid of removedUids) {
          assertCurrentAccountEpoch(accountEpoch)
          removedCollectionCount++
          untrackCollectionWithSyncEngine(engineNow, collectionUid)
          removedCollections.add(collectionUid)
          cleanupPromises.push(removeQueuedMutationsForCollection(type, collectionUid, true, accountEpoch, accountFingerprint))
          const remove = () => removeItemsFromDomainStore(type, collectionUid, undefined, accountEpoch)
          cleanupPromises.push(clearAlarms ? clearAlarms.finally(remove) : remove())
        }

        for (const collection of activeCollections[type]) {
          if (previousUids.has(collection.uid)) continue
          // A kept collection this engine already tracks keeps its sync token: tracking it again
          // resets it.
          if (keptUids.has(collection.uid) && trackedSinceCreate(collection.uid, engineNow)) continue
          trackCollectionWithSyncEngine(engineNow, type, colType, collection.uid, accountEpoch)
        }
      }

      // A visible type with no collections is completely discovered; types with
      // collections reach 'loaded' through their item refresh.
      const emptyDomainState: Partial<DomainLoadState> = {}
      for (const [type] of COLLECTION_DEFINITIONS) {
        if ((!scope || type === scope) && activeCollections[type].length === 0) emptyDomainState[type] = 'loaded'
      }

      assertCurrentAccountEpoch(accountEpoch)
      set(state => {
        const itemCache = new Map(state.itemCache)
        const itemTypeMap = new Map(state.itemTypeMap)
        const itemCollectionMap = new Map(state.itemCollectionMap)
        for (const [uid, owner] of itemCollectionMap) {
          if (!removedCollections.has(owner)) continue
          itemCache.delete(uid)
          itemTypeMap.delete(uid)
          itemCollectionMap.delete(uid)
        }
        return {
          collections: scope ? { ...state.collections, notes: activeCollections.notes } : activeCollections,
          itemCache, itemTypeMap, itemCollectionMap,
          domainLoadState: { ...state.domainLoadState, ...incomplete, ...emptyDomainState },
        }
      })
      settleCreatedCollections(listedTypes, listing)
      await Promise.all(cleanupPromises)
      assertCurrentAccountEpoch(accountEpoch)
      await hydrateListStores(get().collections, accountEpoch)

      if (offline && offline.current()) {
        for (const [type, domain] of COLLECTION_DEFINITIONS) {
          if ((syncEngine || pendingSyncEngineStart) && (!scope || scope === type) && !activeCollections[type].length && !offline.covered.has(domain)) {
            offline.accepted(domain, [], [])
          }
        }
      }
      // Successful discovery authorizes replay even if this session has
      // permanently lost permission to use the local copy.
      if (offline && !scope && syncSession?.offline === offline && syncSession.isActive?.() !== false && get().account === account) {
        assertCurrentAccountEpoch(accountEpoch)
        set({ offlineReplayBlocked: false })
      }

      // Initial discovery failed before the SyncEngine started: start it once
      // now that discovery succeeded for the same account.
      const pendingStart = pendingSyncEngineStart
      if (!scope && pendingStart?.accountEpoch === accountEpoch && !get().syncEngine) {
        pendingSyncEngineStart = null
        try {
          const engine = await startSyncEngine(core, account, getServerUrl(), activeCollections, accountEpoch, undefined, pendingStart.onSuccessfulPoll)
          if (!engine) throw new AccountBoundaryChangedError()
          if (!isCurrentAccountEpoch(accountEpoch)) {
            engine.stop()
            throw new AccountBoundaryChangedError()
          }
          trackListedCollections(engine, get().collections, accountEpoch)
          set({ syncEngine: engine })
        } catch (err) {
          if (isCurrentAccountEpoch(accountEpoch) && !get().syncEngine) pendingSyncEngineStart = pendingStart
          throw err
        }
      }
      logger.debug(`[etebase-store] Reconciled collections (${removedCollectionCount} removed)`)
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return
      console.error('[etebase-store] Failed to reconcile collections', getSafeErrorDetails(err))
      throw err
    } finally {
      if (listing) endCollectionListing(listing)
      if (isCurrentAccountEpoch(accountEpoch) && get().syncEngine === syncEngine) syncEngine?.resume?.()
    }
  },

  listIncomingInvitations: async () => {
    const accountEpoch = getAccountEpoch()
    const { account, accountFingerprint } = get()
    if (!account) return []
    const boundary: SharingBoundary = { accountEpoch, account, accountFingerprint }

    try {
      const core = await import('@silentsuite/core')
      const invitations = await core.listIncomingInvitations(account)
      if (!isCurrentSharingBoundary(boundary, get())) throw new AccountBoundaryChangedError()
      return invitations.map((invitation: any) => {
        let snapshot: any = null
        let confirmedFromPubkey: Uint8Array | null = null
        let senderFingerprint: string | null = null
        let supported = true
        try {
          snapshot = core.snapshotInvitation(invitation)
          confirmedFromPubkey = copySharingPublicKey(snapshot?.fromPubkey)
          senderFingerprint = confirmedFromPubkey ? core.getPublicKeyFingerprint(confirmedFromPubkey) : null
          if (snapshot && confirmedFromPubkey && senderFingerprint) {
            supported = core.isSupportedInvitationType(core.invitationCollectionType(account, snapshot))
          }
        } catch {
          senderFingerprint = null
        }
        if (!snapshot || !confirmedFromPubkey || !senderFingerprint) {
          // Malformed invitations stay rejectable but can never be accepted.
          snapshot = null
          confirmedFromPubkey = null
          senderFingerprint = null
        } else if (!supported) {
          // Neither can invitations for a collection type the app does not use.
          confirmedFromPubkey = null
          senderFingerprint = null
        }
        const source = snapshot ?? invitation
        const fromUsername = typeof source?.fromUsername === 'string' ? source.fromUsername.trim() : ''
        const view: IncomingInvitationView = Object.freeze({
          uid: typeof source?.uid === 'string' ? source.uid : '',
          senderName: fromUsername || null,
          accessLevel: typeof source?.accessLevel === 'number' ? source.accessLevel : -1,
          senderFingerprint,
          supported,
        })
        incomingInvitationBindings.set(view, {
          ...boundary,
          invitation: snapshot ?? { ...invitation },
          confirmedFromPubkey,
          used: false,
        })
        return view
      })
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return []
      console.error('[etebase-store] Failed to list incoming invitations', getSafeErrorDetails(err))
      showErrorToast('Failed to load sharing invitations. Please try again.')
      return []
    }
  },

  listOutgoingInvitations: async () => {
    const accountEpoch = getAccountEpoch()
    const { account } = get()
    if (!account) return []

    try {
      const core = await import('@silentsuite/core')
      const invitations = await core.listOutgoingInvitations(account)
      assertCurrentAccountEpoch(accountEpoch)
      return invitations
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return []
      console.error('[etebase-store] Failed to list outgoing invitations', getSafeErrorDetails(err))
      showErrorToast('Failed to load sent sharing invitations. Please try again.')
      return null
    }
  },

  cancelOutgoingInvitation: async (invitation: any) => {
    const accountEpoch = getAccountEpoch()
    const { account } = get()
    if (!account) {
      logger.warn('[etebase-store] Cannot cancel outgoing invitation: no account')
      return false
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      await core.cancelOutgoingInvitation(account, invitation)
      assertCurrentAccountEpoch(accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to cancel outgoing invitation', getSafeErrorDetails(err))
      showErrorToast('Failed to cancel sharing invitation. Please try again.')
      return false
    }
  },

  acceptInvitation: async (view: IncomingInvitationView, displayedFingerprint: string) => {
    if (useAuthStore.getState().hostedPlan === 'free' && currentUsage()?.incomingCollections.length) {
      freeLimit('Free includes one incoming share. Upgrade to Premium to accept more.')
      return false
    }
    const binding = incomingInvitationBindings.get(view)
    if (
      !binding || binding.used || !binding.confirmedFromPubkey
      || !view.senderFingerprint || displayedFingerprint !== view.senderFingerprint
    ) {
      logger.warn('[etebase-store] Cannot accept invitation: confirmation is missing, mismatched, or already used')
      return false
    }
    binding.used = true
    const { accountEpoch, account } = binding
    const confirmedFromPubkey = binding.confirmedFromPubkey

    try {
      const core = await import('@silentsuite/core')
      if (core.getPublicKeyFingerprint(confirmedFromPubkey) !== view.senderFingerprint) {
        throw new Error('Sender fingerprint changed before accept')
      }
      if (!isCurrentSharingBoundary(binding, get())) throw new AccountBoundaryChangedError()
      await core.acceptInvitation(account, binding.invitation, confirmedFromPubkey)
      if (!isCurrentSharingBoundary(binding, get())) return false
      // The server already accepted the invitation. Neither refresh can undo it.
      if (isAndroidBundle) {
        const client = connectAndroidSettings()
        void client?.request({ operation: 'refreshAfterInvitation', args: {} })
          .catch(() => logger.warn('[etebase-store] Android collection refresh unavailable'))
          .finally(() => client.close())
        await get().reconcileCollections().catch(() => {
          if (isCurrentSharingBoundary(binding, get())) showErrorToast(incompleteLoadMessage())
        })
      } else {
        await get().reconcileCollections()
      }
      return isCurrentSharingBoundary(binding, get())
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to accept invitation', getSafeErrorDetails(err))
      showErrorToast('Failed to accept sharing invitation. Please try again.')
      return false
    }
  },

  rejectInvitation: async (view: IncomingInvitationView) => {
    const binding = incomingInvitationBindings.get(view)
    if (!binding || binding.used) {
      logger.warn('[etebase-store] Cannot reject invitation: unknown or already used')
      return false
    }
    binding.used = true
    const { accountEpoch, account } = binding

    try {
      const core = await import('@silentsuite/core')
      if (!isCurrentSharingBoundary(binding, get())) throw new AccountBoundaryChangedError()
      await core.rejectInvitation(account, binding.invitation)
      assertCurrentAccountEpoch(accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to reject invitation', getSafeErrorDetails(err))
      showErrorToast('Failed to reject sharing invitation. Please try again.')
      return false
    }
  },

  prepareCollectionInvite: async (type: CollectionTypeKey, collectionUid: string, username: string, accessLevel: CollectionAccessLevel, options?: { silent?: boolean }) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections, accountFingerprint } = get()
    const collection = findExactSharingCollection(collections, type, collectionUid)
    if (useAuthStore.getState().hostedPlan === 'free') {
      freeLimit('Inviting others requires Premium.')
      return null
    }
    const recipient = username.trim()
    if (!account || !collection || !recipient) {
      logger.warn(`[etebase-store] Cannot prepare ${type} invite: missing account, exact collection, or username`)
      return null
    }
    const boundary: SharingBoundary = { accountEpoch, account, accountFingerprint }
    const isCurrentTarget = () => notesAccess() && isCurrentSharingBoundary(boundary, get())
      && findExactSharingCollection(get().collections, type, collectionUid) === collection

    try {
      const core = await import('@silentsuite/core')
      if (!isCurrentTarget()) throw new AccountBoundaryChangedError()
      const profile = await core.fetchUserProfile(account, recipient)
      if (!isCurrentTarget()) throw new AccountBoundaryChangedError()
      const pubkey = copySharingPublicKey(profile?.pubkey)
      if (!pubkey) throw new Error('Recipient sharing key is missing or malformed')
      const fingerprint = core.getPublicKeyFingerprint(pubkey)
      const pending: PendingCollectionInvite = Object.freeze({ type, collectionUid, username: recipient, accessLevel, fingerprint })
      pendingInviteBindings.set(pending, { ...boundary, collection, pubkey })
      return pending
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return null
      console.error('[etebase-store] Failed to fetch sharing profile', getSafeErrorDetails(err))
      if (!options?.silent) showErrorToast('Could not fetch the security fingerprint for that account. Please verify the username and try again.')
      return null
    }
  },

  confirmCollectionInvite: async (pending: PendingCollectionInvite) => {
    const notesAccess = captureAndroidNotesAccess(pending.type)
    const binding = pendingInviteBindings.get(pending)
    // Single-use: the token is spent before any await, so a second confirm can never dispatch.
    pendingInviteBindings.delete(pending)
    if (useAuthStore.getState().hostedPlan === 'free') return false
    if (!binding) {
      logger.warn('[etebase-store] Cannot send invite: confirmation is unknown, discarded, or already used')
      return false
    }
    const { accountEpoch, account, collection, pubkey } = binding

    try {
      const core = await import('@silentsuite/core')
      if (core.getPublicKeyFingerprint(pubkey) !== pending.fingerprint) {
        throw new Error('Recipient fingerprint changed before invite')
      }
      const state = get()
      if (
        !notesAccess() || !isCurrentSharingBoundary(binding, state)
        || findExactSharingCollection(state.collections, pending.type, pending.collectionUid) !== collection
      ) {
        throw new AccountBoundaryChangedError()
      }
      await core.inviteToCollection(account, collection, pending.username, pubkey, pending.accessLevel)
      assertCurrentAccountEpoch(accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to create sharing invitation', getSafeErrorDetails(err))
      showErrorToast('Failed to create sharing invitation. Invite again to fetch and compare a fresh fingerprint.')
      return false
    }
  },

  discardCollectionInvite: (pending: PendingCollectionInvite) => {
    pendingInviteBindings.delete(pending)
  },

  listCollectionMembers: async (type: CollectionTypeKey, collectionUid: string) => {
    const accountEpoch = getAccountEpoch()
    const { account, collections, accountFingerprint } = get()
    const collection = resolveCollection(collections, type, collectionUid)
    if (!account || !collection) return []

    try {
      const core = await import('@silentsuite/core')
      const members = await core.listCollectionMembers(account, collection)
      assertCurrentAccountEpoch(accountEpoch)
      return members
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return []
      console.error('[etebase-store] Failed to list collection members', getSafeErrorDetails(err))
      showErrorToast('Failed to load collection members. Please try again.')
      return []
    }
  },

  removeCollectionMember: async (type: CollectionTypeKey, collectionUid: string, username: string) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections, accountFingerprint } = get()
    const collection = resolveCollection(collections, type, collectionUid)
    if (!account || !collection) {
      logger.warn(`[etebase-store] Cannot remove member from ${type} collection ${collectionUid}: missing account or collection`)
      return false
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      await core.removeCollectionMember(account, collection, username)
      assertCurrentAccountEpoch(accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to remove collection member', getSafeErrorDetails(err))
      showErrorToast('Failed to remove collection member. Please try again.')
      return false
    }
  },

  leaveCollection: async (type: CollectionTypeKey, collectionUid: string) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections, accountFingerprint } = get()
    const collection = resolveCollection(collections, type, collectionUid)
    if (!account || !collection) {
      logger.warn(`[etebase-store] Cannot leave ${type} collection ${collectionUid}: missing account or collection`)
      return false
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      await core.leaveCollection(account, collection)
      assertCurrentAccountEpoch(accountEpoch)
      await get().reconcileCollections()
      assertCurrentAccountEpoch(accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to leave collection', getSafeErrorDetails(err))
      showErrorToast('Failed to leave shared collection. Please try again.')
      return false
    }
  },

  modifyCollectionMemberAccess: async (type: CollectionTypeKey, collectionUid: string, username: string, accessLevel: CollectionAccessLevel) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    const { account, collections, accountFingerprint } = get()
    const collection = resolveCollection(collections, type, collectionUid)
    if (!account || !collection) {
      logger.warn(`[etebase-store] Cannot modify member access for ${type} collection ${collectionUid}: missing account or collection`)
      return false
    }

    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      assertAndroidNotesAccess(notesAccess)
      await core.modifyCollectionMemberAccess(account, collection, username, accessLevel)
      assertCurrentAccountEpoch(accountEpoch)
      return true
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      console.error('[etebase-store] Failed to change collection member access', getSafeErrorDetails(err))
      showErrorToast('Failed to update collection member access. Please try again.')
      return false
    }
  },

  deleteItemsInCollection: async (type: CollectionTypeKey, collectionUid: string) => {
    const accountEpoch = getAccountEpoch()
    const { account, collections, domainLoadState, itemCache, itemCollectionMap, accountFingerprint } = get()
    const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
    if (!offlineQueueGuard) return 0
    const collection = resolveCollection(collections, type, collectionUid)
    if (!collection) {
      logger.warn(`[etebase-store] Cannot clear ${type} collection ${collectionUid}: missing account or collection`)
      return 0
    }
    if (!isDomainLoadedForBulkMutation(domainLoadState, type) || (get().offlineReplayBlocked !== undefined && !canWriteCollection(collection))) {
      showErrorToast(incompleteLoadMessage())
      logger.warn(`[etebase-store] Refusing to clear ${type} collection before domain load completes`)
      return 0
    }
    // Check the resolved collection: 'default' and 'all' name the first real calendar.
    if (type === 'calendar' && isMarkedBirthdayCalendar(collection.uid, accountEpoch, accountFingerprint)) {
      showErrorToast(BIRTHDAY_COLLECTION_MESSAGE)
      return 0
    }
    // Notes and contacts clear only proved, unprotected snapshot members (#744 §9).
    if (type === 'notes' || type === 'contacts') {
      try {
        return await clearMembersConditionally(type, collection, offlineQueueGuard, accountEpoch, get, set)
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return 0
        throw err
      }
    }

    const removeCachedItems = (uids: string[]) => {
      if (uids.length === 0) return
      assertCurrentAccountEpoch(accountEpoch)
      const uidSet = new Set(uids)
      const newItemCache = new Map(get().itemCache)
      const newItemTypeMap = new Map(get().itemTypeMap)
      const newItemCollectionMap = new Map(get().itemCollectionMap)
      for (const uid of uidSet) {
        newItemCache.delete(uid)
        newItemTypeMap.delete(uid)
        newItemCollectionMap.delete(uid)
      }
      assertCurrentAccountEpoch(accountEpoch)
      set({ itemCache: newItemCache, itemTypeMap: newItemTypeMap, itemCollectionMap: newItemCollectionMap })
    }

    const itemEntries = Array.from(itemCollectionMap.entries())
      .filter(([, mappedCollectionUid]) => mappedCollectionUid === collection.uid)
      .map(([uid]) => ({ uid, item: itemCache.get(uid) }))
      .filter((entry): entry is { uid: string; item: any } => Boolean(entry.item))

    if (itemEntries.length === 0) {
      try {
        await removeQueuedMutationsForCollection(type, collection.uid, true, accountEpoch, accountFingerprint)
        return await removeItemsFromDomainStore(type, collection.uid, undefined, accountEpoch)
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return 0
        throw err
      }
    }

    const successfulUids: string[] = []

    try {
      const collectionManager = account.getCollectionManager()
      const itemManager = collectionManager.getItemManager(collection)
      const BATCH_SIZE = 20

      for (let i = 0; i < itemEntries.length; i += BATCH_SIZE) {
        const batchEntries = itemEntries.slice(i, i + BATCH_SIZE)
        // Copies: a batch that fails leaves the cached items as they were.
        const batchItems = batchEntries.map(({ item }) => cloneForDelete(item))
        for (const item of batchItems) item.delete()
        assertCurrentAccountEpoch(accountEpoch)
        await itemManager.batch(batchItems)
        assertCurrentAccountEpoch(accountEpoch)
        successfulUids.push(...batchEntries.map(({ uid }) => uid))
      }

      removeCachedItems(successfulUids)
      await removeQueuedMutationsForCollection(type, collection.uid, true, accountEpoch, accountFingerprint)
      const removedLocal = await removeItemsFromDomainStore(type, collection.uid, undefined, accountEpoch)
      assertCurrentAccountEpoch(accountEpoch)
      return Math.max(successfulUids.length, removedLocal)
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return 0
      try {
        if (isOfflineError(err)) {
          assertCurrentAccountEpoch(accountEpoch)
          await removeQueuedMutationsForCollection(type, collection.uid, false, accountEpoch, accountFingerprint)
          const alreadyDeleted = new Set(successfulUids)
          const queuedUids: string[] = []
          for (const { uid } of itemEntries) {
            if (alreadyDeleted.has(uid)) continue
            try {
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
              await enqueue({ type: 'delete', collectionType: type, collectionUid: collection.uid, itemUid: uid, ...deleteProof(itemCache.get(uid)) }, offlineQueueGuard)
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
              queuedUids.push(uid)
            } catch (queueErr) {
              if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return 0
              console.error('[etebase-store] Failed to enqueue collection item delete', getSafeErrorDetails(queueErr))
              // The queue did not take this delete (a full disk): a server item not deleted or queued
              // stays shown. Items made offline go as on a clear that finishes: their queued creates
              // were removed above.
              const gone = [...successfulUids, ...queuedUids]
              const kept = new Set(itemEntries.map((entry) => entry.uid).filter((uid) => !gone.includes(uid)))
              removeCachedItems(gone)
              const removedLocal = await removeItemsFromDomainStore(type, collection.uid, undefined, accountEpoch, kept)
              assertCurrentAccountEpoch(accountEpoch)
              if (removedLocal > 0) {
                showErrorToast(`Deleted ${removedLocal} of ${removedLocal + kept.size} ${collectionItemNoun(type)}. Please try again to delete the rest.`)
              } else {
                showErrorToast(`Failed to delete ${collectionItemNoun(type)}. Please try again.`)
              }
              return 0
            }
          }
          removeCachedItems(itemEntries.map(({ uid }) => uid))
          const removedLocal = await removeItemsFromDomainStore(type, collection.uid, undefined, accountEpoch)
          assertCurrentAccountEpoch(accountEpoch)
          return Math.max(itemEntries.length, removedLocal)
        }

        console.error(`[etebase-store] Failed to clear ${type} collection`, getSafeErrorDetails(err))
        if (successfulUids.length > 0) {
          removeCachedItems(successfulUids)
          await removeItemsFromDomainStore(type, collection.uid, successfulUids, accountEpoch)
          assertCurrentAccountEpoch(accountEpoch)
          showErrorToast(`Deleted ${successfulUids.length} of ${itemEntries.length} ${collectionItemNoun(type)}. Please try again to delete the rest.`)
        } else {
          showErrorToast(`Failed to delete ${collectionItemNoun(type)}. Please try again.`)
        }
        return 0
      } catch (cleanupErr) {
        if (!isCurrentAccountEpoch(accountEpoch) || cleanupErr instanceof AccountBoundaryChangedError) return 0
        throw cleanupErr
      }
    }
  },

  setOfflineCopy: async enabled => {
    const session = syncSession
    const { account, isInitialized } = get()
    if (!session || !account || !isInitialized) return false
    const active = () => syncSession === session && session.isActive?.() !== false &&
      isCurrentAccountEpoch(session.epoch) && get().account === account
    if (!active()) return false
    if (!enabled) {
      const copy = session.offline
      if (!copy?.current() || !await copy.disable?.() || !active() || offlineGeneration()) return false
      // An offline start must still discover permissions before replay, even
      // when the user has just removed the copy.
      if (!get().offlineReplayBlocked) {
        session.offline = undefined
        set({ offlineReplayBlocked: undefined })
      }
      set({ offlineCopy: null })
      return true
    }

    const { resumeOfflineCopy } = await import('../lib/offline-resume')
    if (!active()) return false
    const copy = await resumeOfflineCopy(account, active, true)
    if (!copy?.current()) return false
    // Establish the starting disk revisions before handing polls to the copy.
    for (const [, domain] of COLLECTION_DEFINITIONS) await copy.read(domain)
    if (!copy.current()) return false
    attachOfflineCopy(session, copy)
    set({ offlineReplayBlocked: true })
    try {
      const engine = get().syncEngine
      await get().reconcileCollections()
      // A newly recovered engine already ran its initial full poll.
      if (engine && engine === get().syncEngine && copy.current()) await engine.refreshSnapshots()
      await copy.settled()
    } catch (error) {
      // The opt-in is durable. Reconnect will retry missing domains.
      if (active()) logger.warn('[etebase-store] Offline copy incomplete', getSafeErrorDetails(error))
    }
    return copy.current()
  },

  retireOfflineBase: async (type, guard) => {
    assertOfflineQueueAccountGuard(guard, get())
    const session = syncSession
    // A disable can finish while the server is acknowledging a queued write.
    if (session?.epoch === guard.accountEpoch && !session.offline && !offlineGeneration()) return
    if (session?.epoch !== guard.accountEpoch || !session.offline) throw new AccountBoundaryChangedError()
    await session.offline.replayed(keyToCollectionType(type), () => syncSession === session &&
      isCurrentAccountEpoch(guard.accountEpoch) && get().accountFingerprint === guard.accountFingerprint)
  },

  replayQueuedMutation: async (entry, accountGuard, checkpoint = async () => {}) => {
    const guard = isAndroidBundle && entry.collectionType === 'notes'
      ? { ...accountGuard, notesAccess: captureAndroidNotesAccess('notes', accountGuard.accountFingerprint) }
      : accountGuard
    const beforeDispatch = guard.notesAccess ? [() => assertOfflineQueueAccountGuard(guard, get())] as const : []
    assertOfflineQueueAccountGuard(guard, get())
    const { account, collections, itemCache, itemCollectionMap } = get()
    if (!account) throw new ReplayNotConfirmedError('Replay requires an active Etebase account')
    if (get().offlineReplayBlocked) throw new ReplayNotConfirmedError('Waiting for collection discovery')

    // Keep an edit that lost its list available for Retry or Discard.
    // Incomplete discovery alone does not establish a loss of access.
    if (entry.type === 'sealed-update' && entry.collectionType === 'tasks' &&
        !canWriteCollection(resolveCollection(collections, 'tasks', entry.collectionUid))) {
      if (get().domainLoadState.tasks === 'loaded') await checkpoint({ status: 'failed' })
      throw new ReplayNotConfirmedError('Task list is unavailable')
    }

    if (entry.type === 'replica-intent') {
      const { replayConnectedIntent } = await import('./connected-calendars')
      assertOfflineQueueAccountGuard(guard, get())
      return replayConnectedIntent(entry, guard)
    }
    if (entry.collectionType === 'calendar' && [entry.collectionUid, entry.targetCollectionUid, entry.itemUid, entry.tempId].some(isConnectedId)) {
      throw new ReplayNotConfirmedError('Connected calendars require an encrypted provider operation.')
    }
    // Only the Birthdays setting writes to a Birthdays calendar, also for edits queued by an older build.
    // Such an edit is left for Retry or Discard rather than sent or kept pending; a delete still goes out.
    // An edit for a calendar whose marker is not yet read stays pending until it is.
    if (entry.collectionType === 'calendar' && entry.type !== 'delete') {
      if (!isBirthdayProjectionReady(useBirthdayMarkerStore.getState().snapshot, guard.accountEpoch, guard.accountFingerprint)) {
        throw new ReplayNotConfirmedError('Waiting for collection discovery')
      }
      const uids = [entry.collectionUid, entry.targetCollectionUid].filter((uid): uid is string => Boolean(uid))
      if (uids.some(uid => isMarkedBirthdayCalendar(uid, guard.accountEpoch, guard.accountFingerprint))) {
        await checkpoint({ status: 'failed' })
        throw new ReplayNotConfirmedError('The Birthdays calendar is managed in Settings')
      }
      if (uids.some(uid => isUnclassifiedCalendar(uid, guard.accountEpoch, guard.accountFingerprint))) {
        throw new ReplayNotConfirmedError('Waiting for collection discovery')
      }
    }

    if (entry.type !== 'delete' && useAuthStore.getState().hostedPlan === 'free'
      && (collectionPaused(entry.collectionUid) || collectionPaused(entry.targetCollectionUid))) {
      throw new ReplayNotConfirmedError('Choose this collection in Settings to resume syncing.')
    }
    if (entry.collectionType === 'notes' && useAuthStore.getState().hostedPlan === 'free' && entry.type !== 'delete') {
      if (!currentUsage()) throw new ReplayNotConfirmedError('Waiting for notebook choices.')
      if (entry.itemUid && !entry.confirmedTargetUid) {
        const { useNoteStore } = await import('./use-note-store')
        assertOfflineQueueAccountGuard(guard, get())
        const notes = useNoteStore.getState()
        const note = notes.notes.find(row => row.id === entry.itemUid)
        if (note && !notes.canWriteNote(note)) throw new ReplayNotConfirmedError('Waiting for note selection.')
      }
    }
    const resumed = get().offlineReplayBlocked === false
    if (resumed) {
      for (const uid of [entry.collectionUid, entry.targetCollectionUid]) {
        if (uid && !canWriteCollection(resolveCollection(collections, entry.collectionType, uid))) {
          throw new ReplayNotConfirmedError('Collection access changed')
        }
      }
    }
    const requireCollection = (uid: string | undefined, role: string) => {
      if (!uid) throw new ReplayNotConfirmedError(`Replay requires a ${role} collection UID`)
      const resolved = resolveCollection(collections, entry.collectionType, uid)
      if (!resolved || resolved.uid !== uid) throw new ReplayNotConfirmedError(`Replay ${role} collection is unavailable`)
      return resolved
    }

    const core = await import('@silentsuite/core')
    assertOfflineQueueAccountGuard(guard, get())

    const logicalUid = (content: string): string | null => {
      if (entry.collectionType !== 'calendar' && entry.collectionType !== 'tasks' && entry.collectionType !== 'contacts') return null
      return pimUid(content)
    }
    const findRemoteItem = async (collection: any, wantedContent: string, confirmedUid?: string) => {
      const wantedLogicalUid = logicalUid(wantedContent)
      if (!wantedLogicalUid && !confirmedUid && !wantedContent) {
        throw new ReplayNotConfirmedError('Replay create cannot be reconciled without content identity')
      }
      let stoken: string | null | undefined
      const nextStoken = nextItemPageStoken()
      do {
        assertOfflineQueueAccountGuard(guard, get())
        const response = await core.listItems(account, collection, stoken)
        assertOfflineQueueAccountGuard(guard, get())
        for (const candidate of response.items) {
          if (candidate.isDeleted) continue
          if (confirmedUid && candidate.uid === confirmedUid) return candidate
          const rawCandidateContent = await candidate.getContent()
          assertOfflineQueueAccountGuard(guard, get())
          const candidateContent = typeof rawCandidateContent === 'string' ? rawCandidateContent : new TextDecoder().decode(rawCandidateContent)
          if (wantedLogicalUid ? logicalUid(candidateContent) === wantedLogicalUid : candidateContent === wantedContent) return candidate
        }
        if (response.done) return null
        stoken = nextStoken(response)
      } while (true)
    }
    // A deleted item is found only with `tombstones`, as itself.
    const findRemoteItemByUid = async (collection: any, uid: string, tombstones = false) => {
      let stoken: string | null | undefined
      const nextStoken = nextItemPageStoken()
      do {
        assertOfflineQueueAccountGuard(guard, get())
        const response = await core.listItems(account, collection, stoken)
        assertOfflineQueueAccountGuard(guard, get())
        const found = response.items.find((candidate: any) => (tombstones || !candidate.isDeleted) && candidate.uid === uid)
        if (found) return found
        if (response.done) return null
        stoken = nextStoken(response)
      } while (true)
    }
    // A move's source delete (`movedCopy`) is sent only while the copy the move made is live, so a
    // copy deleted meanwhile leaves the source in place instead of losing both. A read that fails is
    // thrown as the source's own reads are; a record that names no usable copy counts as a copy gone.
    const movedCopyLive = async (): Promise<boolean> => {
      const copy = entry.movedCopy
      if (!copy || typeof copy.collectionUid !== 'string' || !copy.collectionUid
        || typeof copy.itemUid !== 'string' || !copy.itemUid
        // A move's copy is a new item: a record naming the item itself names no copy.
        || copy.itemUid === entry.itemUid) return false
      // A delete of the copy waiting in this browser's queue is sent after this one: sending this
      // one would delete both.
      const copyDeleteQueued = async () => {
        assertOfflineQueueAccountGuard(guard, get())
        const queued = await getQueuedMutations(guard)
        assertOfflineQueueAccountGuard(guard, get())
        return queued.some((other) => other.id !== entry.id && other.type === 'delete'
          && other.collectionType === entry.collectionType && other.itemUid === copy.itemUid)
      }
      if (await copyDeleteQueued()) return false
      let copyCollection: any
      try {
        copyCollection = await core.getCollection(account, copy.collectionUid)
      } catch (err) {
        // A collection this account can no longer read holds no copy for it.
        if (sdkErrorNamed(err, 'NotFoundError')) return false
        throw err
      }
      assertOfflineQueueAccountGuard(guard, get())
      if (copyCollection.isDeleted) return false
      if (!(await findRemoteItemByUid(copyCollection, copy.itemUid))) return false
      // Checked again after the reads: another tab can queue a delete of the copy meanwhile.
      return !(await copyDeleteQueued())
    }

    const publishConfirmedReplayItem = (
      item: any,
      itemUid: string,
      collectionUid: string,
      removeUid?: string,
    ) => {
      assertOfflineQueueAccountGuard(guard, get())
      const current = get()
      const nextItemCache = new Map(current.itemCache)
      const nextItemTypeMap = new Map(current.itemTypeMap)
      const nextItemCollectionMap = new Map(current.itemCollectionMap)
      if (removeUid && removeUid !== itemUid) {
        nextItemCache.delete(removeUid)
        nextItemTypeMap.delete(removeUid)
        nextItemCollectionMap.delete(removeUid)
      }
      nextItemCache.set(itemUid, item)
      nextItemTypeMap.set(itemUid, entry.collectionType)
      nextItemCollectionMap.set(itemUid, collectionUid)
      assertOfflineQueueAccountGuard(guard, get())
      set({
        itemCache: nextItemCache,
        itemTypeMap: nextItemTypeMap,
        itemCollectionMap: nextItemCollectionMap,
      })
    }

    // Resolves null only after a complete listing of the live owning collection
    // has no live item with this UID; any failed read throws.
    const findItem = async () => {
      if (!entry.itemUid) throw new ReplayNotConfirmedError('Replay requires an item UID')
      if (!entry.collectionUid) throw new ReplayNotConfirmedError('Replay item collection ownership is unavailable')
      const cached = itemCache.get(entry.itemUid)
      if (cached && !resumed && !(entry.collectionType === 'tasks' && entry.expectedEtag)) {
        if (itemCollectionMap.get(entry.itemUid) !== entry.collectionUid) {
          throw new ReplayNotConfirmedError('Replay item collection ownership is unavailable')
        }
        return cached
      }
      // A local SDK object is for display. Re-read the owner even when the
      // item was present at startup, before a poll validated its revision.
      const collection = requireCollection(entry.collectionUid, 'owner')
      const remote = await findRemoteItemByUid(collection, entry.itemUid)
      if (!remote) return null
      if (!resumed) publishConfirmedReplayItem(remote, entry.itemUid, collection.uid)
      return remote
    }
    const requireItem = async () => {
      const item = await findItem()
      if (!item) {
        // Only a complete owner listing proves absence. A failed read
        // throws above and leaves this edit pending for the next reconnect.
        if (entry.collectionType === 'tasks' && entry.type === 'sealed-update' && entry.expectedEtag) {
          assertOfflineQueueAccountGuard(guard, get())
          await checkpoint({ status: 'failed' })
        }
        throw new ReplayNotConfirmedError('Replay item is unavailable')
      }
      return item
    }

    const update = async (collection: any, item: any, content: string, meta?: ItemMeta) => {
      if (!resumed && !entry.expectedEtag) return core.updateItem(account, collection, item, content, meta, ...beforeDispatch)
      const revision = entry.expectedEtag ?? core.savedRevisionOf(item)
      if (!revision) throw new ReplayNotConfirmedError('Missing replay revision')
      const result = await core.updateItemIfUnchanged(account, collection, item, content, meta, {
        etagOverride: revision, beforeDispatch: () => assertOfflineQueueAccountGuard(guard, get()),
      })
      if (result.kind === 'conflict') {
        // Retrying the same revision cannot resolve a competing edit.
        // Leave the encrypted edit available for Retry or Discard in the sync banner.
        if ((entry.type === 'update' && entry.collectionType === 'calendar') ||
            (entry.type === 'sealed-update' && entry.collectionType === 'tasks' && entry.expectedEtag)) {
          assertOfflineQueueAccountGuard(guard, get())
          await checkpoint({ status: 'failed' })
        }
        throw new ReplayNotConfirmedError('Replay item changed')
      }
      publishConfirmedReplayItem(result.item, item.uid, collection.uid)
    }
    const drop = async (collection: any, item: any) => {
      if (!resumed) return core.deleteItem(account, collection, item)
      const revision = entry.expectedEtag ?? core.savedRevisionOf(item)
      if (!revision) throw new ReplayNotConfirmedError('Missing replay revision')
      const result = await core.deleteItemIfUnchanged(account, collection, item, {
        etagOverride: revision, beforeDispatch: () => assertOfflineQueueAccountGuard(guard, get()),
      })
      if (result.kind === 'conflict') throw new ReplayNotConfirmedError('Replay item changed')
    }

    const replayCreate = async (target: any, content: string) => {
      if (entry.collectionType !== 'notes' || useAuthStore.getState().hostedPlan !== 'free') {
        return core.createItem(account, target, content, undefined, ...beforeDispatch)
      }
      try {
        return await createNoteInLiveNotebook(core, account, target, content, undefined,
          () => assertOfflineQueueAccountGuard(guard, get()), guard.accountEpoch)
      } catch (error) {
        if (sdkErrorNamed(error, 'ConflictError')) throw new ReplayNotConfirmedError('Notebook changed during replay.')
        throw error
      }
    }

    switch (entry.type) {
      case 'create': {
        const content = entry.collectionType === 'calendar' ? await calendarCreateContent(entry, guard) : entry.content
        assertOfflineQueueAccountGuard(guard, get())
        if (typeof content !== 'string') throw new ReplayNotConfirmedError('Replay create content is unavailable')
        const collection = requireCollection(entry.collectionUid, 'target')
        if (entry.sealed && !canWriteCollection(collection)) throw new ReplayNotConfirmedError('Collection access changed')
        let created = await findRemoteItem(collection, content, entry.confirmedTargetUid)
        if (!created) {
          if (entry.collectionType === 'notes' && useAuthStore.getState().hostedPlan === 'free'
            && !await canAddFreeNotes(collection.uid, 1, guard, true)) {
            throw new ReplayNotConfirmedError('Free note allowance reached. Your change remains queued.')
          }
          assertOfflineQueueAccountGuard(guard, get())
          created = await replayCreate(collection, content)
        }
        const createdUid = created?.uid
        if (!createdUid) throw new ReplayNotConfirmedError('Replay create did not return a server UID')
        await checkpoint({ replayPhase: 'target-confirmed', confirmedTargetUid: createdUid })
        assertOfflineQueueAccountGuard(guard, get())
        publishConfirmedReplayItem(created, createdUid, collection.uid, entry.tempId)
        return { remoteMutationConfirmed: true, itemUid: createdUid }
      }
      case 'update': {
        let content = entry.content
        let itemMeta: ItemMeta | undefined
        if (typeof content !== 'string' && entry.itemUid) {
          assertOfflineQueueAccountGuard(guard, get())
          const cachedItems = await cacheGetItemsByType(entry.collectionType)
          assertOfflineQueueAccountGuard(guard, get())
          content = cachedItems.find((cached) => cached.itemUid === entry.itemUid && cached.collectionUid === entry.collectionUid)?.content
          if (entry.collectionType === 'notes' && typeof content === 'string') {
            // Notes cache an envelope carrying the title/mtime alongside the body.
            const note = core.deserializeNote(content, entry.itemUid)
            content = note.content
            itemMeta = core.noteToItemMeta(note)
          }
        }
        if (typeof content !== 'string') throw new ReplayNotConfirmedError('Replay update content is unavailable')
        const collection = requireCollection(entry.collectionUid, 'owner')
        const item = await requireItem()
        assertOfflineQueueAccountGuard(guard, get())
        await update(collection, item, content, itemMeta)
        assertOfflineQueueAccountGuard(guard, get())
        return { remoteMutationConfirmed: true }
      }
      case 'sealed-update': {
        if (entry.collectionType === 'tasks') {
          const content = await taskEditContent(entry, guard)
          assertOfflineQueueAccountGuard(guard, get())
          if (content === undefined) throw new ReplayNotConfirmedError('Task edit is unavailable')
          const collection = requireCollection(entry.collectionUid, 'owner')
          const item = await requireItem()
          assertOfflineQueueAccountGuard(guard, get())
          // A lost response or a failed snapshot retirement can leave an
          // already applied edit queued. Only the exact body proves success.
          const raw = await item.getContent()
          if ((typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) === content) {
            publishConfirmedReplayItem(item, item.uid, collection.uid)
            return { remoteMutationConfirmed: true }
          }
          await update(collection, item, content)
          assertOfflineQueueAccountGuard(guard, get())
          return { remoteMutationConfirmed: true }
        }
        // #744 sealed replay (§12): write the accepted text only while the
        // server still holds the editing base it was typed on; otherwise hold.
        let rev = entry.rev
        const hold = async (reason: NonNullable<QueueEntry['held']>): Promise<never> => {
          assertOfflineQueueAccountGuard(guard, get())
          await casStub(entry.id, rev, { held: reason }, guard)
          assertOfflineQueueAccountGuard(guard, get())
          throw new ReplayNotConfirmedError(`Sealed custody held: ${reason}`)
        }
        const itemUid = entry.itemUid
        // Closed world: a note record carries a note payload, a contact record a favorite payload.
        const kind = entry.collectionType === 'notes' ? 'note' : entry.collectionType === 'contacts' ? 'favorite' : null
        if (!kind || !itemUid || !entry.collectionUid) return hold('unreadable')
        const opened = await cacheOpenQueuePayload(
          entry.sealed,
          `${guard.accountFingerprint}|${entry.collectionType}|${itemUid}`,
          guard.accountEpoch,
        )
        assertOfflineQueueAccountGuard(guard, get())
        if (opened.kind === 'not-ready') throw new ReplayNotConfirmedError('Sealed custody key is not ready')
        if (opened.kind === 'unreadable') return hold('unreadable')
        const payload: SealedNotePayload | SealedFavoritePayload | null = kind === 'note'
          ? parseSealedNotePayload(opened.plaintext)
          : parseSealedFavoritePayload(opened.plaintext)
        if (!payload) return hold('unreadable')
        const noteMeta = payload.kind === 'note' ? payload.body.meta : undefined
        if (opened.resealed) {
          // Old-key-only open: store the identical plaintext under the current key first.
          const resealed = await casStub(entry.id, rev, { sealed: opened.resealed }, guard)
          assertOfflineQueueAccountGuard(guard, get())
          if (!resealed) throw new ReplayNotConfirmedError('Sealed custody changed during replay')
          rev = (rev ?? 0) + 1
        }
        // An offline note edit (a v1 record) held because its note or notebook is gone is held as the
        // note's text: the same body, base and prior in a v2 payload under the same binding, as
        // holdAsReadOnlyNoteText below does, so a page start reopens it as refused text that offers
        // Save as a copy and is never saved on its own. Not sealed: held as it is. Any other record is
        // held as it is. One held because the note changed elsewhere stays an offline edit, as on
        // main, so a later save of the same editor still goes into it; a page start converts it
        // (openHeldNoteRecords).
        const holdNoteEdit = async (reason: 'target-missing'): Promise<never> => {
          if (payload.kind !== 'note' || payload.v !== 1) return hold(reason)
          const text: SealedNotePayload = { v: 2, kind: 'note', body: payload.body, base: payload.base, prior: payload.prior }
          const sealed = await cacheSealQueuePayload(JSON.stringify(text), `${guard.accountFingerprint}|notes|${itemUid}`, guard.accountEpoch)
          assertOfflineQueueAccountGuard(guard, get())
          if (!sealed) return hold(reason)
          await casStub(entry.id, rev, { sealed, held: reason }, guard)
          assertOfflineQueueAccountGuard(guard, get())
          throw new ReplayNotConfirmedError(`Sealed custody held: ${reason}`)
        }
        // One text's digest in this payload's own kind: a note by title and body, a
        // contact by its complete vCard text, never a lossy parsed model.
        const digestOf = async (text: string, meta: { name?: string } | undefined): Promise<string | null> => {
          if (kind === 'note') return cacheSealedPayloadDigest(['note', core.noteFromEtebaseItem(itemUid, '', meta ?? {}).title, text])
          return cacheSealedPayloadDigest(['favorite', text])
        }
        const bodyDigest = await digestOf(payload.body.content, noteMeta ? { name: noteMeta.name } : undefined)
        assertOfflineQueueAccountGuard(guard, get())
        // The child is proved against the original base only, never against a fresher revision.
        let alreadySaved = false
        const proves = async (child: any): Promise<boolean> => {
          alreadySaved = false
          if (child.isDeleted) return false
          if (payload.base.revision !== null && core.savedRevisionOf(child) === payload.base.revision) return true
          const raw = await child.getContent()
          assertOfflineQueueAccountGuard(guard, get())
          const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
          const digest = await digestOf(text, kind === 'note' ? child.getMeta() : undefined)
          assertOfflineQueueAccountGuard(guard, get())
          if (digest === null) return false
          alreadySaved = resumed && digest === bodyDigest
          return digest === payload.base.digest || payload.prior.includes(digest) || digest === bodyDigest
        }
        // The server refused this note edit because this account can no longer edit its notebook.
        // The record becomes the note's held text, as a refused live save is held: the same body,
        // base and prior in a v2 payload under the same binding (a v2 record keeps its own payload,
        // with its prepared copy), held 'retry-exhausted' at its revision, so replay sends it no
        // more until the user retries it. A record that moved on meanwhile is left as it is. The
        // note's page text then reopens from it, in this tab and the others of this browser, and the
        // notebook list is read again.
        const holdAsReadOnlyNoteText = async (note: SealedNotePayload): Promise<never> => {
          const assertGuard = () => assertOfflineQueueAccountGuard(guard, get())
          let change: Partial<Pick<QueueEntry, 'held' | 'sealed'>> = { held: 'retry-exhausted' }
          if (note.v === 1) {
            const text: SealedNotePayload = { v: 2, kind: 'note', body: note.body, base: note.base, prior: note.prior }
            const sealed = await cacheSealQueuePayload(JSON.stringify(text), `${guard.accountFingerprint}|notes|${itemUid}`, guard.accountEpoch)
            assertGuard()
            // Not sealed: held as it is, still sent no more; a Retry tries again.
            if (sealed) change = { sealed, held: 'retry-exhausted' }
          }
          const held = await casStub(entry.id, rev, change, guard)
          assertGuard()
          if (!held || typeof rev !== 'number') throw new ReplayNotConfirmedError('Sealed custody changed during replay')
          notebookAccessLostOnServer(guard.accountEpoch)
          try {
            const { heldNoteRecordReadOnly } = await import('@/app/stores/use-note-store')
            assertGuard()
            await heldNoteRecordReadOnly(itemUid, { id: entry.id, rev: rev + 1 }, { tellOtherTabs: true })
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError) throw err
            // The record holds the text either way; the next page start reopens it.
            logger.warn('[etebase-store] Reopening note text refused as read-only failed', getSafeErrorDetails(err))
          }
          throw new ReplayNotConfirmedError('Sealed custody held: read-only')
        }
        for (let attempt = 0; attempt < 3; attempt++) {
          let collection: any
          try {
            assertOfflineQueueAccountGuard(guard, get())
            collection = await core.getCollection(account, entry.collectionUid)
          } catch (err) {
            if (err instanceof Error && err.name === 'NotFoundError') return holdNoteEdit('target-missing')
            throw err
          }
          assertOfflineQueueAccountGuard(guard, get())
          if (collection.isDeleted) return holdNoteEdit('target-missing')
          let child: any = null
          let stoken: string | null | undefined
          const nextStoken = nextItemPageStoken()
          do {
            assertOfflineQueueAccountGuard(guard, get())
            const response = await core.listItems(account, collection, stoken)
            assertOfflineQueueAccountGuard(guard, get())
            child = response.items.find((candidate: any) => candidate.uid === itemUid) ?? null
            if (child || response.done) break
            stoken = nextStoken(response)
          } while (true)
          if (!child) return holdNoteEdit('target-missing')
          // Deleted elsewhere: the item is gone, not changed (#744).
          if (child.isDeleted) return holdNoteEdit('target-missing')
          if (!await proves(child)) return hold('base-changed')
          const provedRevision = core.savedRevisionOf(child)
          if (!provedRevision) throw new ReplayNotConfirmedError('Sealed custody target revision is unknown')
          if (kind === 'note') {
            const { rememberNoteReplayProof } = await import('@/app/stores/use-note-store')
            assertOfflineQueueAccountGuard(guard, get())
            rememberNoteReplayProof(itemUid, provedRevision)
          }
          // After the proof, right before the write: this exact record must still be the item's
          // only, unheld custody at this revision. A successor that replaced it, or was already
          // written and acknowledged meanwhile, is never overwritten by these older bytes, and
          // text discarded meanwhile is not sent. The write runs this once its text is encrypted,
          // so a tab that stalled while it prepared the write reads the queue after that.
          const assertStillQueued = async () => {
            const current = await readOutstanding({ collectionType: entry.collectionType, itemUid }, guard)
            assertOfflineQueueAccountGuard(guard, get())
            const live = current.length === 1 ? current[0] : undefined
            if (!live?.sealed || live.id !== entry.id || live.rev !== rev || live.held) {
              throw new ReplayNotConfirmedError('Sealed custody changed during replay')
            }
          }
          // A previous attempt may have committed before the tab closed or
          // the offline base could be retired. Acknowledge that exact body.
          let written: { kind: 'saved'; etag: string } | { kind: 'conflict' }
          try {
            if (alreadySaved) {
              await assertStillQueued()
              written = { kind: 'saved', etag: provedRevision }
            } else {
              written = await core.updateItemIfUnchanged(account, collection, child, payload.body.content, noteMeta, {
                etagOverride: provedRevision,
                deps: [collection.item],
                beforeDispatch: assertStillQueued,
              })
            }
          } catch (err) {
            // A note edit refused with 403 because this account can no longer edit its notebook is
            // held at once, with no retry spent: sending it again would only be refused again.
            if (payload.kind !== 'note' || !sdkErrorNamed(err, 'PermissionDeniedError')) throw err
            const access = await notebookAccessAfterRefusedWrite(
              core, account, entry.collectionUid, () => assertOfflineQueueAccountGuard(guard, get()), guard.accountEpoch,
            )
            if (access === 'deleted') return holdNoteEdit('target-missing')
            if (access !== 'read-only') throw err
            return holdAsReadOnlyNoteText(payload)
          }
          assertOfflineQueueAccountGuard(guard, get())
          // No row or item is published locally; the next refresh brings the server copy and its paired revision.
          // A contact write obliges no note editor; once this exact record is acknowledged, its queued overlay retires.
          if (written.kind === 'saved' && kind === 'favorite') {
            const { contactSealedFavoriteAcknowledged } = await import('@/app/stores/use-contact-store')
            assertOfflineQueueAccountGuard(guard, get())
            // The record now on the server, paired with the revision this write produced.
            const accepted = {
              over: provedRevision,
              record: { ...core.deserializeContact(payload.body.content), id: itemUid, listId: entry.collectionUid, revision: written.etag, [contactSource]: payload.body.content },
            }
            const onAcknowledged = () => {
              if (getAccountEpoch() === guard.accountEpoch) contactSealedFavoriteAcknowledged(itemUid, accepted)
            }
            return { remoteMutationConfirmed: true, acknowledgeRev: rev, onAcknowledged }
          }
          if (written.kind === 'saved') {
            const { noteSealedWriteAccepted, noteReplayAccepted } = await import('@/app/stores/use-note-store')
            assertOfflineQueueAccountGuard(guard, get())
            // The server holds this write now, whether or not its record is acknowledged: a sync
            // row of the note at the revision it was proved at, or at the base it was typed on,
            // was read before it landed and gives way, as after a live save.
            noteReplayAccepted(itemUid, written.etag, [provedRevision, payload.base.revision])
            // T3 (#744): this context's own proved write obliges a mounted editor of
            // the note, but only once the queue acknowledged this exact record.
            const onAcknowledged = () => {
              if (getAccountEpoch() === guard.accountEpoch) noteSealedWriteAccepted(itemUid)
            }
            return { remoteMutationConfirmed: true, acknowledgeRev: rev, onAcknowledged }
          }
          // 409: the child or its collection changed after the proof; fetch and prove again.
        }
        throw new ReplayNotConfirmedError('Sealed custody target kept changing')
      }
      case 'delete': {
        if (entry.expectedEtag !== undefined) {
          // #744 §9: a conditional delete removes the item only at the revision it was authorized at.
          if (!entry.itemUid || !entry.collectionUid) throw new ReplayNotConfirmedError('Replay delete requires an item UID')
          const restored = (child: any) => {
            let title: string | undefined
            try {
              if (entry.collectionType === 'notes' && child) title = core.noteFromEtebaseItem(child.uid, '', child.getMeta()).title
            } catch {
              title = undefined
            }
            showErrorToast(`Couldn't delete "${title ?? itemSaveNoun(entry.collectionType)}" because it changed after you deleted it. It's been restored.`)
          }
          if (!knownRevision(entry.expectedEtag)) {
            restored(null)
            return { remoteMutationConfirmed: true }
          }
          let owner: any
          try {
            assertOfflineQueueAccountGuard(guard, get())
            owner = await core.getCollection(account, entry.collectionUid)
          } catch (err) {
            if (err instanceof Error && err.name === 'NotFoundError') return { remoteMutationConfirmed: true }
            throw err
          }
          assertOfflineQueueAccountGuard(guard, get())
          if (owner.isDeleted) return { remoteMutationConfirmed: true }
          const child = await findRemoteItemByUid(owner, entry.itemUid, true)
          assertOfflineQueueAccountGuard(guard, get())
          // Not listed proves nothing about the note, so nothing is recorded.
          if (!child) return { remoteMutationConfirmed: true }
          // Loaded before the delete, so nothing can fail between the delete and its record.
          const noteStore = entry.collectionType === 'notes' ? await import('@/app/stores/use-note-store') : null
          assertOfflineQueueAccountGuard(guard, get())
          // A moved note's contact links follow it to its copy once the original is deleted.
          const moveLinksToCopy = (copyLive: boolean) => {
            if (!copyLive || entry.collectionType !== 'notes' || !entry.movedCopy || !entry.collectionUid || !entry.itemUid) return
            noteContactLinkMoveCommitted({
              epoch: guard.accountEpoch,
              source: { collectionUid: entry.collectionUid, itemUid: entry.itemUid },
              destination: { collectionUid: entry.movedCopy.collectionUid, itemUid: entry.movedCopy.itemUid },
            })
          }
          if (child.isDeleted) {
            // Already deleted on the server (an earlier try's delete whose response was lost, or
            // another device's): recorded as this delete would be.
            // The server already holds the end state: a copy read that fails leaves only the links
            // where they are. A lost connection waits for the next replay, which reads it again.
            const copyLive = noteStore !== null && entry.movedCopy !== undefined && await movedCopyLive().catch((err) => {
              if (err instanceof AccountBoundaryChangedError || isOfflineError(err)) throw err
              return false
            })
            assertOfflineQueueAccountGuard(guard, get())
            noteStore?.noteReplayAccepted(entry.itemUid, null, [entry.expectedEtag])
            moveLinksToCopy(copyLive)
            return { remoteMutationConfirmed: true }
          }
          // Checked last, so that only the delete request itself follows the read of the copy.
          const copyLive = entry.movedCopy !== undefined && await movedCopyLive()
          assertOfflineQueueAccountGuard(guard, get())
          if (entry.movedCopy !== undefined && !copyLive) return { remoteMutationConfirmed: true }
          const result = await core.deleteItemIfUnchanged(account, owner, child, {
            etagOverride: entry.expectedEtag,
            beforeDispatch: () => assertOfflineQueueAccountGuard(guard, get()),
          })
          assertOfflineQueueAccountGuard(guard, get())
          if (result.kind === 'conflict') {
            // A delete that landed after the read above (another device's, or a move's own whose
            // answer was lost) also answers 409: read once more, and a tombstone is done as above.
            const reread = await findRemoteItemByUid(owner, entry.itemUid, true)
            assertOfflineQueueAccountGuard(guard, get())
            if (reread?.isDeleted) {
              noteStore?.noteReplayAccepted(entry.itemUid, null, [entry.expectedEtag])
              moveLinksToCopy(copyLive)
              return { remoteMutationConfirmed: true }
            }
            if (entry.collectionType === 'contacts') {
              let name: string | undefined
              try {
                const raw = await child.getContent()
                name = core.deserializeContact(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)).displayName
              } catch {
                name = undefined
              }
              // The name was read across an await: it is shown only while its own account is current.
              assertOfflineQueueAccountGuard(guard, get())
              showErrorToast(`Couldn't delete "${name ?? itemSaveNoun(entry.collectionType)}" because it changed after you deleted it. It's been restored.`)
            } else {
              restored(child)
            }
          } else {
            // Deleted on the server at the revision it was authorized at, as a live delete
            // records: a sync that read the note before stays without it.
            noteStore?.noteReplayAccepted(entry.itemUid, null, [entry.expectedEtag])
            moveLinksToCopy(copyLive)
          }
          return { remoteMutationConfirmed: true }
        }
        const collection = requireCollection(entry.collectionUid, 'owner')
        const item = await findItem()
        assertOfflineQueueAccountGuard(guard, get())
        // Already gone on the server (deleted elsewhere, or an earlier delete
        // whose response was lost): the wanted end state holds.
        if (!item) return { remoteMutationConfirmed: true }
        // An offline move at an unknown revision: sent, as above, only while its copy is live.
        if (entry.movedCopy !== undefined && !(await movedCopyLive())) return { remoteMutationConfirmed: true }
        assertOfflineQueueAccountGuard(guard, get())
        await drop(collection, item)
        assertOfflineQueueAccountGuard(guard, get())
        return { remoteMutationConfirmed: true }
      }
      case 'move': {
        if (typeof entry.content !== 'string') throw new ReplayNotConfirmedError('Replay move content is unavailable')
        const sourceCollection = requireCollection(entry.collectionUid, 'source')
        const targetCollection = requireCollection(entry.targetCollectionUid, 'target')
        if (!entry.itemUid) throw new ReplayNotConfirmedError('Replay move requires a source item UID')
        if (sourceCollection.uid === targetCollection.uid) {
          const item = await requireItem()
          assertOfflineQueueAccountGuard(guard, get())
          await update(sourceCollection, item, entry.content)
          assertOfflineQueueAccountGuard(guard, get())
          return { remoteMutationConfirmed: true, itemUid: entry.itemUid }
        }

        // Copy first, checkpoint its opaque Etebase UID, then monotonically retry
        // source deletion. We intentionally never roll the target back: an
        // ambiguous rollback recreates the duplicate window this state machine
        // is designed to close.
        let targetItem = await findRemoteItem(targetCollection, entry.content, entry.confirmedTargetUid)
        if (!targetItem) {
          assertOfflineQueueAccountGuard(guard, get())
          targetItem = await replayCreate(targetCollection, entry.content)
        }
        const targetItemUid = targetItem?.uid
        if (!targetItemUid) throw new ReplayNotConfirmedError('Replay move create did not return a server UID')
        await checkpoint({ replayPhase: 'target-confirmed', confirmedTargetUid: targetItemUid })
        assertOfflineQueueAccountGuard(guard, get())

        const sourceItem = await findRemoteItemByUid(sourceCollection, entry.itemUid)
        if (sourceItem) {
          assertOfflineQueueAccountGuard(guard, get())
          await drop(sourceCollection, sourceItem)
          assertOfflineQueueAccountGuard(guard, get())
        }
        publishConfirmedReplayItem(targetItem, targetItemUid, targetCollection.uid, entry.itemUid)
        return { remoteMutationConfirmed: true, itemUid: targetItemUid }
      }
    }
  },

  createItem: async (type: CollectionTypeKey, content: string, tempId?: string, collectionUid?: string, meta?: ItemMeta, onCommitted?: (item: any) => void, options?) => {
    const accountEpoch = getAccountEpoch()
    const { account, collections, accountFingerprint } = get()
    const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
    if (!offlineQueueGuard) return null
    const contactAttempt = options?.contactAttempt
    const retry = contactAttempt?.unconfirmed
    const collection = resolveCollection(collections, type, retry?.collectionUid ?? collectionUid)
    if (!collection) {
      logger.warn(`[etebase-store] Cannot create item: no ${type} collection`)
      return null
    }
    if (paused(collection.uid)) return null
    if (type === 'notes' && useAuthStore.getState().hostedPlan === 'free'
      && !await canAddFreeNotes(collection.uid, 1, offlineQueueGuard)) {
      freeLimit('Free includes up to 10 notes. Upgrade to Premium to add more.')
      return null
    }
    if (contactAttempt && !canWriteCollection(collection)) return null

    const queueCreate = async () => {
      const queueTempId = tempId ?? `pending-${Date.now()}`
      try {
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        if (type === 'calendar' && tempId) {
          if (!canWriteCollection(collection)) return null
          await cacheStep(cacheEnsureFingerprint(offlineQueueGuard.accountFingerprint, accountEpoch, undefined, { takeOver: false }))
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          if (!await cacheStep(cacheEnsureEncryptedEnvelope(accountEpoch, offlineQueueGuard.accountFingerprint))) throw new Error('Offline encryption unavailable')
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          const sealed = await cacheSealQueuePayload(content,
            calendarCreateBinding(offlineQueueGuard.accountFingerprint, collection.uid, tempId), accountEpoch)
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          if (!sealed) throw new Error('Offline encryption unavailable')
          await enqueue({ type: 'create', collectionType: type, collectionUid: collection.uid, sealed, rev: 1, tempId }, offlineQueueGuard)
        } else {
          await enqueue({ type: 'create', collectionType: type, collectionUid: collection.uid, content, tempId: queueTempId }, offlineQueueGuard)
        }
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        logger.warn(`[etebase-store] Offline — queued create for ${type} (tempId: ${queueTempId})`)
        options?.onQueued?.()
      } catch (queueErr) {
        if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return null
        console.error('[etebase-store] Failed to enqueue create', getSafeErrorDetails(queueErr))
        if (!options?.suppressErrorToast) showErrorToast(`Failed to save ${itemSaveNoun(type)} for offline sync. Please try again.`)
        options?.onRefused?.(queueErr instanceof Error && queueErr.name === 'OfflineQueueRefusedError' ? 'queue-refused' : 'failed')
      }
      return null
    }

    let dispatched = retry
    try {
      if (type === 'calendar' && tempId && (!navigator.onLine || get().offlineReplayBlocked)) return queueCreate()
      if (contactAttempt && !navigator.onLine) return retry ? null : queueCreate()
      const core = await import('@silentsuite/core')
      assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      let item: PreparedItem
      if (contactAttempt) {
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        const manager = account.getCollectionManager().getItemManager(collection)
        item = retry?.item ?? await core.prepareItem(manager, content, meta)
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        if (!navigator.onLine) return retry ? null : queueCreate()
        // A late send can acknowledge this revision, but cannot overwrite a newer one.
        // Keep the Android write tracked until the actual transaction settles, even if the form times out.
        const transaction = runAndroidDomainWrite(type, false, async () => {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          dispatched = { item, collectionUid: collection.uid }
          await manager.transaction([item])
          return true
        })
        if (!await withRequestTimeout(transaction, CONTACT_CREATE_TIMEOUT_MS, new Error('Contact create timed out'))) return null
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      } else if (type === 'notes') {
        // Notes only; other types are created as before.
        const created = await createNoteInLiveNotebook(core, account, collection, content, meta,
          () => assertOfflineQueueAccountGuard(offlineQueueGuard, get()), accountEpoch)
        if (!created) {
          logger.warn(`[etebase-store] Did not create ${type}: the ${collectionDisplayName(type)} was deleted or is no longer shared`)
          if (!options?.suppressErrorToast) showErrorToast(`No ${itemSaveNoun(type)} was created: this ${collectionDisplayName(type)} is no longer available to this account.`)
          options?.onRefused?.('notebook-deleted')
          return null
        }
        item = created
      } else {
        item = await core.createItem(account, collection, content, meta)
      }
      assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      // Sync may have seen an unconfirmed contact before the retry settled.
      if (!contactAttempt || !get().itemCache.has(item.uid)) {
        const itemCache = new Map(get().itemCache)
        const itemTypeMap = new Map(get().itemTypeMap)
        const itemCollectionMap = new Map(get().itemCollectionMap)
        itemCache.set(item.uid, item)
        itemTypeMap.set(item.uid, type)
        itemCollectionMap.set(item.uid, collection.uid)
        set({ itemCache, itemTypeMap, itemCollectionMap })
      }
      // The committed SDK object, still under the account the item was created in.
      assertCurrentAccountEpoch(accountEpoch)
      onCommitted?.(item)
      return item.uid
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return null
      if (contactAttempt && dispatched && (retry || !isDefinitiveRefusal(err))) {
        contactAttempt.unconfirmed = dispatched
        logger.warn('[etebase-store] Contact create unconfirmed', getSafeErrorDetails(err))
        return null
      }
      if ((!contactAttempt || !dispatched) && isOfflineError(err)) return queueCreate()
      console.error(`[etebase-store] Failed to create ${type} item`, getSafeErrorDetails(err))
      if (!options?.suppressErrorToast) showErrorToast(`Failed to save ${itemSaveNoun(type)}. Please try again.`)
      options?.onRefused?.('failed')
      return null
    }
  },

  resolveCollectionUid: (type: CollectionTypeKey, collectionUid?: string) =>
    resolveCollection(get().collections, type, collectionUid)?.uid ?? null,

  readCollectionVCardUids: async (type: CollectionTypeKey, collectionUid: string, report?: ImportFacts) => {
    const accountEpoch = getAccountEpoch()
    const { account, collections } = get()
    const collection = (collections[type] ?? []).find((candidate: any) => candidate.uid === collectionUid)
    if (!account || !collection) return null
    try {
      const colManager = account.getCollectionManager()
      const fresh = await withFileImportTimeout(colManager.fetch(collection.uid))
      assertCurrentAccountEpoch(accountEpoch)
      const itemManager = colManager.getItemManager(fresh)
      const uids = new Set<string>()
      let stoken: string | undefined
      let done = false
      const nextStoken = nextItemPageStoken()
      while (!done) {
        const page: { data: any[]; stoken: string | null; done: boolean } = await withFileImportTimeout(itemManager.list({ stoken }))
        assertCurrentAccountEpoch(accountEpoch)
        for (const item of page.data) {
          if (item.isDeleted) continue
          const raw = await item.getContent()
          assertCurrentAccountEpoch(accountEpoch)
          // Only one complete, valid UTF-8 vCard vouches for its UID; an unframed or
          // damaged payload never makes a file card look already imported. A failed read
          // or decrypt above still aborts the whole check.
          let text: string
          try {
            text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw)
          } catch (err) {
            if (err instanceof TypeError) continue
            throw err
          }
          const { cards, incomplete } = splitVCardFile(text)
          if (cards.length !== 1 || incomplete !== 0) continue
          const uid = parseVCard(cards[0]!, { keepMissingUid: true }).uid
          if (uid) uids.add(uid)
        }
        done = page.done
        if (!done) stoken = nextStoken(page)
      }
      return uids
    } catch (err) {
      if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
      if (report) report.error = err
      console.error(`[etebase-store] Failed to read ${type} before import`, getSafeErrorDetails(err))
      return null
    }
  },

  createItemsBatch: async (type: CollectionTypeKey, contents: { content: string; tempId: string }[], collectionUid?: string, onCommitted?: (tempId: string, item: any) => void, options?: { fileImport?: FileImportUpload; report?: ImportFacts }) => {
    if (paused(resolveCollection(get().collections, type, collectionUid)?.uid)) return contents.map(() => null)
    if (options?.fileImport) return createItemsForFileImport(get, set, type, contents, collectionUid, onCommitted, options.fileImport, options.report)
    const report = options?.report
    const accountEpoch = getAccountEpoch()
    const { account, collections, accountFingerprint } = get()
    const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
    if (!offlineQueueGuard) return contents.map(() => null)
    const collection = resolveCollection(collections, type, collectionUid)
    if (!collection) {
      logger.warn(`[etebase-store] Cannot create items: no ${type} collection`)
      return contents.map(() => null)
    }

    if (type === 'notes' && useAuthStore.getState().hostedPlan === 'free'
      && !await canAddFreeNotes(collection.uid, contents.length, offlineQueueGuard)) {
      freeLimit('Free includes up to 10 notes. Choose fewer notes or upgrade to Premium.')
      return contents.map(() => null)
    }

    /** Queues unacknowledged creates under the captured owner; false once the account boundary moved. */
    const enqueueCreates = async (pending: typeof contents): Promise<boolean> => {
      for (const { content, tempId } of pending) {
        try {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          await enqueue({ type: 'create', collectionType: type, collectionUid: collection.uid, content, tempId }, offlineQueueGuard)
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        } catch (queueErr) {
          if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return false
          console.error('[etebase-store] Failed to enqueue create', getSafeErrorDetails(queueErr))
        }
      }
      return true
    }

    // Pause the sync engine for the duration of the import. The local-crypto
    // phase below blocks the main thread; without this, a 30s poll firing
    // mid-import would also decrypt freshly-imported items on the same thread,
    // freezing the UI long enough for the user to refresh and abort the import.
    const { syncEngine } = get()
    syncEngine?.pause()

    try {
      const core = await import('@silentsuite/core')
      const collectionManager = account.getCollectionManager()
      const itemManager = collectionManager.getItemManager(collection)

      // Create all item objects locally. Yield to the event loop every
      // YIELD_EVERY items so the UI stays responsive during 1000+ item imports.
      const YIELD_EVERY = 25
      const items: any[] = []
      for (let i = 0; i < contents.length; i++) {
        const item = await itemManager.create({}, contents[i]!.content)
        assertCurrentAccountEpoch(accountEpoch)
        items.push(item)
        if (i > 0 && i % YIELD_EVERY === 0) {
          await new Promise((r) => setTimeout(r, 0))
          assertCurrentAccountEpoch(accountEpoch)
        }
      }

      // Smaller batches finish each request faster, so a single slow batch is
      // less likely to cross a Cloudflare/proxy gateway timeout. Combined with
      // retry-with-backoff, this turns a transient batch failure from
      // "import aborted, ~100 items stuck" into "1-3s pause, then resume".
      const BATCH_SIZE = 20
      const MAX_BATCH_RETRIES = 3
      let lastSuccessfulItemIndex = -1
      let permanentFailure: unknown = null
      let offlineAfterAck = false

      for (let i = 0; i < items.length; i += BATCH_SIZE) {
        const batch = items.slice(i, i + BATCH_SIZE)
        let attempt = 0
        let succeeded = false

        while (attempt < MAX_BATCH_RETRIES) {
          try {
            assertOfflineQueueAccountGuard(offlineQueueGuard, get())
            if (type === 'notes' && useAuthStore.getState().hostedPlan === 'free') {
              const notebook = await readNotebookFresh(core, account, collection.uid)
              await commitNewNotes(core, itemManager, notebook, batch,
                () => assertOfflineQueueAccountGuard(offlineQueueGuard, get()))
            } else {
              await itemManager.batch(batch)
            }
            assertCurrentAccountEpoch(accountEpoch)
            succeeded = true
            lastSuccessfulItemIndex = i + batch.length - 1
            break
          } catch (err) {
            if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
            // Offline errors are not retried on a known-down network. Before any
            // acknowledgement the outer catch queues everything; after one, the
            // acknowledged prefix is settled below and only the rest is queued.
            if (isOfflineError(err)) {
              if (lastSuccessfulItemIndex < 0) throw err
              if (report) report.error = err
              offlineAfterAck = true
              break
            }
            attempt++
            if (attempt >= MAX_BATCH_RETRIES) {
              permanentFailure = err
              break
            }
            const backoffMs = 1000 * 2 ** (attempt - 1) // 1s, 2s, 4s
            if (report) report.retried = true
            logger.warn(
              `[etebase-store] Batch ${i / BATCH_SIZE + 1} failed (attempt ${attempt}/${MAX_BATCH_RETRIES}), retrying in ${backoffMs}ms:`,
              err,
            )
            await new Promise((r) => setTimeout(r, backoffMs))
            assertCurrentAccountEpoch(accountEpoch)
          }
        }

        if (!succeeded) break
      }

      // Update cache with whatever made it to the server. Items past
      // lastSuccessfulItemIndex never got an ack, so we can't claim them.
      const itemCache = new Map(get().itemCache)
      const itemTypeMap = new Map(get().itemTypeMap)
      const itemCollectionMap = new Map(get().itemCollectionMap)
      const uids: (string | null)[] = []
      for (let i = 0; i < items.length; i++) {
        if (i <= lastSuccessfulItemIndex) {
          const item = items[i]
          itemCache.set(item.uid, item)
          itemTypeMap.set(item.uid, type)
          itemCollectionMap.set(item.uid, collection.uid)
          uids.push(item.uid)
        } else {
          uids.push(null)
        }
      }
      assertCurrentAccountEpoch(accountEpoch)
      set({ itemCache, itemTypeMap, itemCollectionMap })
      // Each acknowledged SDK object, still under the account the batch was created in (#744).
      for (let i = 0; i <= lastSuccessfulItemIndex; i++) {
        assertCurrentAccountEpoch(accountEpoch)
        onCommitted?.(contents[i]!.tempId, items[i])
      }

      if (permanentFailure) {
        const succeeded = lastSuccessfulItemIndex + 1
        const total = items.length
        const noun = type === 'calendar' ? 'events' : type === 'tasks' ? 'tasks' : type === 'contacts' ? 'contacts' : 'preferences'
        console.error('[etebase-store] Batch import failed after retries', getSafeErrorDetails(permanentFailure))
        if (succeeded > 0) {
          showErrorToast(`Imported ${succeeded} of ${total} ${noun}. Please try again to import the rest.`)
        } else {
          showErrorToast(`Failed to import ${noun}. Please try again.`)
        }
      }

      // Went offline after an acknowledged chunk: the acknowledged items stay
      // published above; only the items never acknowledged go to the queue.
      if (offlineAfterAck && !await enqueueCreates(contents.slice(lastSuccessfulItemIndex + 1))) {
        return contents.map(() => null)
      }
      if (permanentFailure && report) report.error = permanentFailure

      return uids
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return contents.map(() => null)
      // The queue outcome is unchanged; the error only gives the import's report row its cause.
      if (report) report.error = err
      if (isOfflineError(err)) {
        if (!await enqueueCreates(contents)) return contents.map(() => null)
      } else {
        console.error(`[etebase-store] Failed to batch create ${type} items`, getSafeErrorDetails(err))
        showErrorToast(`Failed to import ${type === 'calendar' ? 'events' : type === 'tasks' ? 'tasks' : type === 'contacts' ? 'contacts' : 'preferences'}. Please try again.`)
      }
      return contents.map(() => null)
    } finally {
      if (isCurrentAccountEpoch(accountEpoch) && get().syncEngine === syncEngine) syncEngine?.resume()
    }
  },

  updateItem: async (type: CollectionTypeKey, itemUid: string, content: string, options) => {
    if (paused(get().itemCollectionMap.get(itemUid) ?? options?.collectionUid)) {
      options?.onRefused?.()
      return false
    }
    // Sealed-intent note saves dispatch only at their captured editing base (#744 §7).
    if (options?.sealIntent === 'note') {
      if (type !== 'notes') {
        options.onRefused?.()
        return false
      }
      return updateNoteAtCapturedBase(itemUid, content, options, get, set)
    }
    // Contact saves dispatch only at their captured record base (#744 §8).
    if (type === 'contacts' && options?.contactBase) return updateContactAtCapturedBase(itemUid, content, options, get, set)
    if (options?.sealIntent === 'favorite') {
      options.onRefused?.()
      return false
    }
    const accountEpoch = getAccountEpoch()
    const { account, collections, itemCache, itemCollectionMap, accountFingerprint } = get()
    const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
    if (!offlineQueueGuard) return false
    const knownCollectionUid = itemCollectionMap.get(itemUid) ?? options?.collectionUid
    const collection = resolveCollection(collections, type, knownCollectionUid)
    const item = itemCache.get(itemUid)
    if (!collection || !item) {
      if (!knownCollectionUid) {
        logger.warn(`[etebase-store] Cannot update item ${itemUid}: missing collection or item`)
        return false
      }
      // The item exists on the server and in the local cache but no item
      // object is in memory (a reload while offline): queue the edit by UID.
      return queueOfflineUpdate(type, itemUid, knownCollectionUid, content, options?.meta, options, offlineQueueGuard, accountEpoch, get)
    }

    const taskGeneration = type === 'tasks' && get().offlineCopy?.generation
    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      if (type === 'tasks' && taskGeneration) {
        const revision = core.savedRevisionOf(item)
        // Discovery pauses replay. Previously discovered lists retain their
        // access level, while a cold offline copy opens task lists read-only.
        const current = () => get().offlineCopy?.generation === taskGeneration && offlineGeneration() === taskGeneration &&
          get().itemCache.get(itemUid) === item && get().itemCollectionMap.get(itemUid) === collection.uid &&
          canWriteCollection(resolveCollection(get().collections, type, collection.uid))
        if (!revision || !current()) return false
        const beforeDispatch = () => {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          if (!current()) throw new AccountBoundaryChangedError()
        }
        const key = { collectionType: type, itemUid } as const
        const pending = (await readOutstanding(key, offlineQueueGuard)).length > 0
        const queue = async (): Promise<'queued' | false> => {
          const saved = await queueTaskEdit(itemUid, collection.uid, revision, offlineQueueGuard, async prior => {
            if (pending !== !!prior) return null
            beforeDispatch()
            await cacheEnsureFingerprint(offlineQueueGuard.accountFingerprint, accountEpoch, undefined, { takeOver: false })
            if (!await cacheEnsureEncryptedEnvelope(accountEpoch, offlineQueueGuard.accountFingerprint)) return null
            if (prior && (!options?.taskBase || await taskEditContent(prior, offlineQueueGuard) !== options.taskBase)) return null
            beforeDispatch()
            return cacheSealQueuePayload(JSON.stringify({ v: 1, collectionUid: collection.uid, expectedEtag: revision, content }),
              taskEditBinding(offlineQueueGuard.accountFingerprint, itemUid), accountEpoch)
          }, current)
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          return saved ? 'queued' : false
        }
        if (pending) return await queue()
        if (options?.taskBase) {
          // A poll can advance the SDK cache before the task list repaints.
          // Compare the same model the list parsed. Imported tasks without
          // timestamps acquire local dates each time they are parsed.
          const raw = await item.getContent()
          const source = typeof raw === 'string' ? raw : new TextDecoder().decode(raw)
          const base = core.deserializeTask(options.taskBase)
          const remote = core.deserializeTask(source)
          if (!/^CREATED[:;]/mi.test(source)) remote.created_at = base.created_at
          if (!/^LAST-MODIFIED[:;]/mi.test(source)) remote.updated_at = base.updated_at
          // A just-saved body can be byte-identical even when parsing
          // normalizes categories or completion before the next repaint.
          if (source !== options.taskBase && core.serializeTask(remote) !== options.taskBase) return false
        }
        beforeDispatch()
        try {
          const result = await core.updateItemIfUnchanged(account, collection, item, content, options?.meta, {
            etagOverride: revision, beforeDispatch,
          })
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          if (result.kind === 'conflict') {
            if (!options?.suppressErrorToast) showErrorToast('This task changed. Sync and try again.')
            return false
          }
          if (current()) set({ itemCache: new Map(get().itemCache).set(itemUid, result.item) })
          return 'remote'
        } catch (error) {
          if (!isOfflineError(error)) throw error
          beforeDispatch()
          return await queue()
        }
      }
      // The SDK changes its argument before dispatch. Keep the saved cache
      // intact for a refused bundled task edit or a discarded calendar update.
      assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      const source = get().offlineReplayBlocked !== undefined || (type === 'calendar' && options?.persistEncryptedOfflineContent)
        || (isAndroidBundle && (type === 'tasks' || type === 'notes'))
        ? item._clone() : item
      const updated = await core.updateItem(account, collection, source, content, options?.meta,
        ...(isAndroidBundle && type === 'notes' ? [() => assertOfflineQueueAccountGuard(offlineQueueGuard, get())] as const : []))
      assertCurrentAccountEpoch(accountEpoch)
      const newCache = new Map(get().itemCache)
      newCache.set(itemUid, updated)
      set({ itemCache: newCache })
      assertCurrentAccountEpoch(accountEpoch)
      if (type === 'calendar' && options?.onSaved) {
        const revision = core.savedRevisionOf(updated)
        if (revision) options.onSaved(revision)
      }
      if (type === 'notes') {
        // A confirmed online save supersedes queued offline edits of this note;
        // replaying them later would resurrect the older cached body.
        try {
          await removeQueuedItemMutations(type, itemUid, offlineQueueGuard)
        } catch (queueErr) {
          if (queueErr instanceof AccountBoundaryChangedError) throw queueErr
          logger.warn('[etebase-store] Failed to drop superseded note queue entries', getSafeErrorDetails(queueErr))
        }
        assertCurrentAccountEpoch(accountEpoch)
      }
      return 'remote'
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      if (!taskGeneration && isOfflineError(err)) {
        // The SDK mutates the working copy before sending. Replay at its saved
        // revision so a later server edit cannot be overwritten on reconnect.
        const queued = type === 'calendar' ? { ...options, admissionRevision: item.encryptedItem?.lastEtag } : options
        return queueOfflineUpdate(type, itemUid, collection.uid, content, options?.meta ?? itemMetaOf(item), queued, offlineQueueGuard, accountEpoch, get)
      } else {
        console.error(`[etebase-store] Failed to update ${type} item`, getSafeErrorDetails(err))
        if (!options?.suppressErrorToast) {
          showErrorToast(`Failed to save ${itemSaveNoun(type)}. Please try again.`)
        }
        return false
      }
    }
  },

  saveScopedCalendarEdit: async (request) => {
    const { account, accountFingerprint } = get()
    const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint })
    if (!account || !guard) return { kind: 'failed' }
    if (!navigator.onLine) return { kind: 'retry-online' }
    const { masterUid } = request
    let scope = scopedCalendarProgress.get(account)
    if (!scope || scope.epoch !== guard.accountEpoch) {
      scope = { epoch: guard.accountEpoch, items: new Map() }
      scopedCalendarProgress.set(account, scope)
    }
    const progress = scope.items.get(masterUid) ?? { busy: false }
    if (progress.busy) return { kind: 'failed' }
    if (progress.completedRevision === request.baseRevision) return { kind: 'conflict' }
    progress.busy = true
    scope.items.set(masterUid, progress)

    const assertGuard = () => assertOfflineQueueAccountGuard(guard, get())
    const hasOutstanding = async (write: ScopedCalendarRequest): Promise<boolean> => {
      const uids = [write.masterUid, ...(write.tempUid ? [write.tempUid] : [])]
      const entries = await Promise.all(uids.map((itemUid) => readOutstanding({ collectionType: 'calendar', itemUid }, guard)))
      assertGuard()
      return entries.some((matches) => matches.length > 0)
    }

    try {
      const pending = progress.pending
      const write = pending?.request ?? request
      const current = get()
      const source = resolveCollection(current.collections, 'calendar', write.sourceCalendarUid)
      const target = () => resolveCollection(get().collections, 'calendar', write.targetCalendarUid)
      if (!source || current.itemCollectionMap.get(masterUid) !== source.uid) return { kind: 'conflict' }
      const core = await import('@silentsuite/core')
      assertGuard()

      let prepared = pending?.prepared
      let saved: Awaited<ReturnType<typeof core.commitScopedCalendarItems>> | undefined
      const reconcile = async (attempt: ScopedCalendarItems) => {
        try {
          assertGuard()
          const result = await core.reconcileScopedCalendarItems(account, source, attempt)
          assertGuard()
          return result
        } catch (err) {
          assertGuard()
          return { kind: 'unconfirmed' } as const
        }
      }
      const sameIntent = write.baseRevision === request.baseRevision && write.intent === request.intent
      if (prepared) {
        const recovered = await reconcile(prepared)
        if (recovered.kind === 'saved') saved = recovered
        else if (recovered.kind === 'conflict' || (recovered.kind === 'retry' && !sameIntent)) {
          // No copy exists. Refresh and require a fresh draft instead of replaying the old one.
          progress.pending = undefined
          return { kind: 'conflict' }
        } else if (recovered.kind !== 'retry') return { kind: 'unconfirmed' }
      }
      if (!saved) {
        if (!canWriteCollection(source) || !canWriteCollection(target())) return { kind: 'failed' }
        const master = get().itemCache.get(masterUid)
        if (!master || master.isDeleted || !knownRevision(write.baseRevision)) return { kind: 'conflict' }
        if (!prepared) {
          prepared = await core.prepareScopedCalendarItems(account, source, master, write.baseRevision, write.masterContent, write.copyContent)
        }
        try {
          if (await hasOutstanding(write)) return { kind: 'retry-online' }
        } catch (err) {
          assertGuard()
          return { kind: 'retry-online' }
        }
        assertGuard()
        if (!navigator.onLine) return { kind: 'retry-online' }
        const liveSource = resolveCollection(get().collections, 'calendar', write.sourceCalendarUid)
        if (!canWriteCollection(liveSource) || !canWriteCollection(target())) return { kind: 'failed' }
        if (get().itemCollectionMap.get(masterUid) !== source.uid) return { kind: 'conflict' }

        saved = await core.commitScopedCalendarItems(account, source, prepared)
        assertGuard()
        if (saved.kind === 'unconfirmed' || (pending && saved.kind !== 'saved')) {
          progress.pending = { prepared, request: write }
          const recovered = await reconcile(prepared)
          if (recovered.kind !== 'saved') return { kind: 'unconfirmed' }
          saved = recovered
        }
      }

      if (saved.kind !== 'saved') return { kind: saved.kind === 'conflict' ? 'conflict' : 'failed' }
      progress.pending = undefined
      progress.completedRevision = write.baseRevision
      const itemCache = new Map(get().itemCache)
      const itemTypeMap = new Map(get().itemTypeMap)
      const itemCollectionMap = new Map(get().itemCollectionMap)
      for (const item of [saved.master, saved.copy]) {
        itemCache.set(item.uid, item)
        itemTypeMap.set(item.uid, 'calendar')
        itemCollectionMap.set(item.uid, source.uid)
      }
      set({ itemCache, itemTypeMap, itemCollectionMap })
      assertGuard()

      const master = { uid: saved.master.uid, content: write.masterContent, collectionUid: source.uid, revision: core.savedRevisionOf(saved.master) }
      const copy = { uid: saved.copy.uid, content: write.copyContent, collectionUid: source.uid, revision: core.savedRevisionOf(saved.copy) }
      const destination = target()
      let moveUnconfirmed = destination?.uid !== source.uid
      if (moveUnconfirmed && copy.revision && navigator.onLine && canWriteCollection(destination)) {
        try {
          let destinationRevision: string | null = null
          const movedUid = await get().moveItem('calendar', copy.uid, copy.content, destination.uid, source.uid, undefined, {
            sourceRevision: copy.revision,
            offlineAllowed: false,
            keepBothOnNetworkError: true,
            suppressErrorToast: true,
            onSaved: (etag) => { destinationRevision = etag },
          })
          assertGuard()
          if (movedUid) {
            copy.uid = movedUid
            copy.revision = destinationRevision
            copy.collectionUid = destination.uid
            moveUnconfirmed = false
          }
        } catch (err) {
          assertGuard()
          logger.warn('[etebase-store] Scoped calendar move failed', getSafeErrorDetails(err))
        }
      }
      return { kind: 'saved', master, copy, moveUnconfirmed, ...(!sameIntent ? { previousIntent: true } : {}) }
    } catch (err) {
      if (!isOfflineQueueBoundaryCancellation(err)) logger.warn('[etebase-store] Scoped calendar edit failed', getSafeErrorDetails(err))
      return { kind: 'failed' }
    } finally {
      progress.busy = false
      if (!progress.pending && !progress.completedRevision) scope.items.delete(masterUid)
    }
  },

  moveItem: async (type: CollectionTypeKey, itemUid: string, content: string, targetCollectionUid: string, sourceCollectionUid?: string, meta?: ItemMeta, options?: { sourceRevision?: string; offlineAllowed?: boolean; keepBothOnNetworkError?: boolean; suppressErrorToast?: boolean; onSaved?: (etag: string) => void }) => {
    if (paused(targetCollectionUid) || paused(get().itemCollectionMap.get(itemUid) ?? sourceCollectionUid)) return null
    const sourceRevision = options?.sourceRevision
    const accountEpoch = getAccountEpoch()
    const { account, collections, itemCache, itemCollectionMap, accountFingerprint } = get()
    const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
    if (!offlineQueueGuard) return null
    const resolvedSourceCollectionUid = itemCollectionMap.get(itemUid) ?? sourceCollectionUid
    const sourceCollection = resolveCollection(collections, type, resolvedSourceCollectionUid)
    const targetCollection = resolveCollection(collections, type, targetCollectionUid)
    const item = itemCache.get(itemUid)
    if (!sourceCollection || !targetCollection || !item) {
      logger.warn(`[etebase-store] Cannot move item ${itemUid}: missing source collection, target collection, or item`)
      return null
    }

    try {
      if (sourceCollection.uid === targetCollection.uid) {
        await get().updateItem(type, itemUid, content)
        assertCurrentAccountEpoch(accountEpoch)
        return itemUid
      }

      const core = await import('@silentsuite/core')
      assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      let created: any
      if (type === 'notes') {
        // The server accepts a note into a notebook another device deleted, out of view, and the
        // move then deletes the original: the target is read fresh, and the copy depends on it.
        const readTarget = async (): Promise<any | null> => {
          let read: any = null
          const readStart = notebookReadStart()
          try {
            read = await readNotebookFresh(core, account, targetCollection.uid)
          } catch (err) {
            // A target this account can no longer read (no longer shared) takes no note either.
            if (!sdkErrorNamed(err, 'NotFoundError')) throw err
          }
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          if (read && !read.isDeleted) {
            notebookReadLive(targetCollection.uid, readStart, accountEpoch)
            return read
          }
          notebookDeletedOnServer(targetCollection.uid, accountEpoch)
          logger.warn(`[etebase-store] Did not move ${type}/${itemUid}: the target notebook was deleted or is no longer shared`)
          return null
        }
        let target = await readTarget()
        if (!target) return null
        // The read decides whether the copy is sent and gives its dependency; the copy is
        // prepared with, and sent to, the target object already held.
        const targetManager = account.getCollectionManager().getItemManager(targetCollection)
        created = await core.prepareItem(targetManager, content, meta)
        // A refused send wrote nothing. When the target changed meanwhile (a rename on another
        // device), the copy is sent once more against it as read again.
        for (let sends = 1; ; sends++) {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          try {
            await commitNewNotes(core, targetManager, target, [created],
              () => assertOfflineQueueAccountGuard(offlineQueueGuard, get()))
            break
          } catch (err) {
            if (sends >= 2 || !sdkErrorNamed(err, 'ConflictError')) throw err
            const reread = await readTarget()
            if (!reread) return null
            if (reread.etag === target.etag) throw err
            target = reread
          }
        }
      } else {
        created = await core.createItem(account, targetCollection, content, meta)
      }
      assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      let keepSourceUntilQueuedDelete = false
      let sendQueuedNow = false

      const moveFailed = (): null => {
        if (!options?.suppressErrorToast) showErrorToast(`Failed to move ${collectionItemNoun(type).replace(/s$/, '')}. Please try again.`)
        return null
      }
      // The source delete may have landed, but nothing confirmed it and it could not be queued:
      // the copy stays, since taking it back could leave the item in neither place.
      const keptBoth = (): null => {
        if (!options?.suppressErrorToast) {
          showErrorToast(`Move not confirmed: the ${collectionItemNoun(type).replace(/s$/, '')} may be in both ${collectionDisplayName(type)}s. Check after the next sync.`, { stay: true })
        }
        return null
      }
      // #744 §13: a failed conditional move takes its copy back, only at the copy's own
      // saved revision. When the server cannot confirm that, the same conditional delete
      // is queued for this account; a copy someone changed meanwhile is never removed.
      const takeBackCopy = async (): Promise<null> => {
        const copyRevision = core.savedRevisionOf(created)
        try {
          if (!copyRevision) throw new Error('Moved copy revision is unknown')
          const result = await core.deleteItemIfUnchanged(account, targetCollection, created, {
            etagOverride: copyRevision,
            beforeDispatch: () => assertOfflineQueueAccountGuard(offlineQueueGuard, get()),
          })
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          if (result.kind === 'conflict') logger.warn(`[etebase-store] Kept moved ${type} item ${created.uid}: it changed before the rollback`)
        } catch (rollbackErr) {
          if (!isCurrentAccountEpoch(accountEpoch) || rollbackErr instanceof AccountBoundaryChangedError) return null
          logger.warn(`[etebase-store] Failed to roll back moved ${type} item ${created.uid}`, getSafeErrorDetails(rollbackErr))
          if (copyRevision) {
            try {
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
              await insertIfNoOutstanding(
                { type: 'delete', collectionType: type, collectionUid: targetCollection.uid, itemUid: created.uid, expectedEtag: copyRevision },
                offlineQueueGuard,
              )
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
            } catch (queueErr) {
              if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return null
              console.error('[etebase-store] Failed to queue the rollback of a moved item', getSafeErrorDetails(queueErr))
            }
          }
        }
        return moveFailed()
      }
      try {
        if (sourceRevision !== undefined) {
          const removed = await core.deleteItemIfUnchanged(account, sourceCollection, item, {
            etagOverride: sourceRevision,
            beforeDispatch: () => assertOfflineQueueAccountGuard(offlineQueueGuard, get()),
          })
          assertCurrentAccountEpoch(accountEpoch)
          // The source changed after this move was authorized: it stays, and the copy is taken back.
          if (removed.kind === 'conflict') return await takeBackCopy()
        } else {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          // A clone, so a failed delete leaves the cached item unmarked and deleteProof below
          // still sees the revision this move was asked at.
          await core.deleteItem(account, sourceCollection, cloneForDelete(item))
        }
        assertCurrentAccountEpoch(accountEpoch)
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return null
        // Checked first: while the browser is offline every error counts as offline.
        const offline = isOfflineError(err)
        if (offline || !isDefiniteRefusal(err)) {
          // Offline, or a server error after which the source delete may have landed: the copy
          // stays, and the source delete is queued as an offline move queues it.
          // Online it is sent at once below, so the shared "Saved offline" toast would be wrong
          // for it; offline the toast is shown as before.
          const releaseOfflineToast = offline ? undefined : quietOfflineToastForDelete(type, itemUid)
          // Replay sends the source delete only while this copy is live: a copy deleted meanwhile (as
          // a duplicate, say) leaves the source in place instead of losing both.
          const movedCopy = { collectionUid: targetCollection.uid, itemUid: created.uid }
          try {
            assertOfflineQueueAccountGuard(offlineQueueGuard, get())
            if (sourceRevision !== undefined) {
              // The source delete is admitted only at the authorized revision. Refused, the source
              // stays: offline the copy is taken back as before (unless the caller keeps both);
              // after a server error the source may already be gone, so both stay.
              const admitted = options?.offlineAllowed !== false && await insertIfNoOutstanding(
                { type: 'delete', collectionType: type, collectionUid: sourceCollection.uid, itemUid, expectedEtag: sourceRevision, movedCopy },
                offlineQueueGuard,
              )
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
              if (!admitted) return offline && !options?.keepBothOnNetworkError ? await takeBackCopy() : keptBoth()
            } else if (offline) {
              await enqueue({ type: 'delete', collectionType: type, collectionUid: sourceCollection.uid, itemUid, ...deleteProof(item), movedCopy }, offlineQueueGuard)
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
            } else {
              // After a server error the source can show again until this delete is sent, so it is
              // removed only at the revision this move was asked at: a later edit to it stays.
              const revision = core.savedRevisionOf(item)
              if (!revision) return keptBoth()
              // Admitted only when nothing else waits for the item: merged into a waiting edit (one
              // another tab made, say, that this move never saw), the delete would drop that edit.
              const admitted = await insertIfNoOutstanding(
                { type: 'delete', collectionType: type, collectionUid: sourceCollection.uid, itemUid, expectedEtag: revision, movedCopy },
                offlineQueueGuard,
              )
              assertOfflineQueueAccountGuard(offlineQueueGuard, get())
              if (!admitted) return keptBoth()
            }
          } catch (queueErr) {
            if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return null
            // A full disk or a queue that refused the write: the delete is not queued, and the copy stays.
            if (isQueueStorageFailure(queueErr) || (queueErr instanceof Error && queueErr.name === 'OfflineQueueRefusedError')) {
              console.error(`[etebase-store] Failed to queue the source delete of a moved ${type} item`, getSafeErrorDetails(queueErr))
              return keptBoth()
            }
            throw queueErr
          } finally {
            // The queue tells its listeners before its write resolves, so the claim covers them.
            releaseOfflineToast?.()
          }
          if (offline) logger.warn(`[etebase-store] Offline after moving ${type}/${itemUid} - queued source delete`)
          else console.error(`[etebase-store] Source delete of moved ${type} item not confirmed - queued it`, getSafeErrorDetails(err))
          keepSourceUntilQueuedDelete = true
          sendQueuedNow = !offline
        } else if (sourceRevision !== undefined) {
          console.error(`[etebase-store] Failed to move ${type} item`, getSafeErrorDetails(err))
          return await takeBackCopy()
        } else {
          try {
            assertOfflineQueueAccountGuard(offlineQueueGuard, get())
            await core.deleteItem(account, targetCollection, created)
            assertCurrentAccountEpoch(accountEpoch)
          } catch (rollbackErr) {
            if (!isCurrentAccountEpoch(accountEpoch) || rollbackErr instanceof AccountBoundaryChangedError) return null
            logger.warn(`[etebase-store] Failed to roll back moved ${type} item ${created.uid}`, rollbackErr)
          }
          throw err
        }
      }

      assertCurrentAccountEpoch(accountEpoch)
      const newCache = new Map(get().itemCache)
      const newTypeMap = new Map(get().itemTypeMap)
      const newCollectionMap = new Map(get().itemCollectionMap)
      if (!keepSourceUntilQueuedDelete) {
        newCache.delete(itemUid)
        newTypeMap.delete(itemUid)
        newCollectionMap.delete(itemUid)
      }
      newCache.set(created.uid, created)
      newTypeMap.set(created.uid, type)
      newCollectionMap.set(created.uid, targetCollection.uid)
      assertCurrentAccountEpoch(accountEpoch)
      set({ itemCache: newCache, itemTypeMap: newTypeMap, itemCollectionMap: newCollectionMap })
      assertCurrentAccountEpoch(accountEpoch)
      if (type === 'notes' && !keepSourceUntilQueuedDelete) {
        noteContactLinkMoveCommitted({
          epoch: accountEpoch,
          source: { collectionUid: sourceCollection.uid, itemUid },
          destination: { collectionUid: targetCollection.uid, itemUid: created.uid },
        })
      }
      const revision = core.savedRevisionOf(created)
      if (revision) options?.onSaved?.(revision)
      // Queued after a server error with the browser online: no online event follows, so the
      // source delete is sent now rather than at the next reconnect. Not awaited.
      if (sendQueuedNow && navigator.onLine) {
        void import('@/app/stores/use-sync-store')
          .then(({ useSyncStore }) => {
            const sync = useSyncStore.getState()
            if (isCurrentAccountEpoch(accountEpoch) && get().offlineReplayBlocked !== true && sync.isOnline) return sync.replayOfflineQueue()
          })
          .catch(() => {})
      }
      return created.uid
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return null
      console.error(`[etebase-store] Failed to move ${type} item`, getSafeErrorDetails(err))
      if (!options?.suppressErrorToast) showErrorToast(`Failed to move ${collectionItemNoun(type).replace(/s$/, '')}. Please try again.`)
      return null
    }
  },

  deleteItem: async (type: CollectionTypeKey, itemUid: string, options) => {
    const accountEpoch = getAccountEpoch()
    const { account, collections, itemCache, itemCollectionMap, accountFingerprint } = get()
    const offlineQueueGuard = captureOfflineQueueAccountGuard({ account, accountFingerprint }, type)
    if (!offlineQueueGuard) return false
    const knownCollectionUid = itemCollectionMap.get(itemUid) ?? options?.collectionUid
    const collection = resolveCollection(collections, type, knownCollectionUid)
    const item = itemCache.get(itemUid)
    if (options?.conditional) {
      // #744 §9: a note or contact is deleted only at the revision this context authorized.
      const revision = options.expectedRevision
      if (!knownRevision(revision) || !knownCollectionUid) return false
      const admitOffline = async (): Promise<'queued' | false> => {
        if (options.offlineAllowed === false) return false
        try {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          const inserted = await insertIfNoOutstanding(
            { type: 'delete', collectionType: type, collectionUid: collection?.uid ?? knownCollectionUid, itemUid, expectedEtag: revision },
            offlineQueueGuard,
            options.admit,
          )
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          return inserted ? 'queued' : false
        } catch (queueErr) {
          if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return false
          console.error('[etebase-store] Failed to admit a conditional delete', getSafeErrorDetails(queueErr))
          // The queue did not take the delete (a full disk): the item stays, and that is said.
          showErrorToast(`Failed to delete ${itemSaveNoun(type)} for offline sync. Please try again.`)
          return false
        }
      }
      // C2: a proved server uid with no SDK item in memory goes through checked admission only.
      if (!collection || !item) return admitOffline()
      try {
        const core = await import('@silentsuite/core')
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        const result = await core.deleteItemIfUnchanged(account, collection, item, {
          etagOverride: revision,
          beforeDispatch: () => assertOfflineQueueAccountGuard(offlineQueueGuard, get()),
        })
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        // A conflict refuses: the server holds something this context never authorized deleting.
        if (result.kind === 'conflict') return false
        const newCache = new Map(get().itemCache)
        const newTypeMap = new Map(get().itemTypeMap)
        const newCollectionMap = new Map(get().itemCollectionMap)
        newCache.delete(itemUid)
        newTypeMap.delete(itemUid)
        newCollectionMap.delete(itemUid)
        set({ itemCache: newCache, itemTypeMap: newTypeMap, itemCollectionMap: newCollectionMap })
        return 'remote'
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
        if (isOfflineError(err)) return admitOffline()
        console.error(`[etebase-store] Failed to delete ${type} item`, getSafeErrorDetails(err))
        return false
      }
    }
    if (!collection || !item) {
      if (!knownCollectionUid) {
        logger.warn(`[etebase-store] Cannot delete item ${itemUid}: missing collection or item`)
        return false
      }
      // No item object in memory (a reload while offline): queue the delete by UID.
      try {
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        await enqueue({ type: 'delete', collectionType: type, collectionUid: knownCollectionUid, itemUid }, offlineQueueGuard)
        assertOfflineQueueAccountGuard(offlineQueueGuard, get())
        logger.warn(`[etebase-store] Queued delete for ${type}/${itemUid}`)
        return 'queued'
      } catch (queueErr) {
        if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return false
        console.error('[etebase-store] Failed to enqueue delete', getSafeErrorDetails(queueErr))
        showErrorToast(`Failed to delete ${itemSaveNoun(type)} for offline sync. Please try again.`)
        return false
      }
    }

    try {
      const core = await import('@silentsuite/core')
      assertOfflineQueueAccountGuard(offlineQueueGuard, get())
      await core.deleteItem(account, collection, cloneForDelete(item))
      assertCurrentAccountEpoch(accountEpoch)
      const newCache = new Map(get().itemCache)
      const newTypeMap = new Map(get().itemTypeMap)
      const newCollectionMap = new Map(get().itemCollectionMap)
      newCache.delete(itemUid)
      newTypeMap.delete(itemUid)
      newCollectionMap.delete(itemUid)
      set({ itemCache: newCache, itemTypeMap: newTypeMap, itemCollectionMap: newCollectionMap })
      if (type === 'notes') {
        // Queued offline edits of a note that no longer exists can never replay.
        try {
          await removeQueuedItemMutations(type, itemUid, offlineQueueGuard)
        } catch (queueErr) {
          if (queueErr instanceof AccountBoundaryChangedError) throw queueErr
          logger.warn('[etebase-store] Failed to drop queue entries for a deleted note', getSafeErrorDetails(queueErr))
        }
        assertCurrentAccountEpoch(accountEpoch)
      }
      return 'remote'
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
      if (isOfflineError(err)) {
        try {
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          await enqueue({ type: 'delete', collectionType: type, collectionUid: collection.uid, itemUid, ...deleteProof(item) }, offlineQueueGuard)
          assertOfflineQueueAccountGuard(offlineQueueGuard, get())
          logger.warn(`[etebase-store] Offline — queued delete for ${type}/${itemUid}`)
          return 'queued'
        } catch (queueErr) {
          if (!isCurrentAccountEpoch(accountEpoch) || queueErr instanceof AccountBoundaryChangedError) return false
          console.error('[etebase-store] Failed to enqueue delete', getSafeErrorDetails(queueErr))
          showErrorToast(`Failed to delete ${itemSaveNoun(type)} for offline sync. Please try again.`)
          return false
        }
      }
      console.error(`[etebase-store] Failed to delete ${type} item`, getSafeErrorDetails(err))
      showErrorToast(`Failed to delete ${itemSaveNoun(type)}. Please try again.`)
      return false
    }
  },

  fetchAllItems: async (type: CollectionTypeKey, accountEpoch = getAccountEpoch(), display = false, report?: { unreadable: number }, verified?: VerifiedItems) => {
    assertCurrentAccountEpoch(accountEpoch)
    const notesAccess = captureAndroidNotesAccess(type)
    if (!notesAccess() || !androidDomainVisible(type)) return []
    const { itemCache, itemTypeMap, itemCollectionMap } = get()
    const results: CachedContentItem[] = []
    const { savedRevisionOf } = await import('@silentsuite/core')
    assertCurrentAccountEpoch(accountEpoch)

    for (const [uid, item] of itemCache.entries()) {
      if (!notesAccess()) return []
      if (itemTypeMap.get(uid) !== type) continue
      try {
        const saved = verified?.get(item)
        if (saved) verified?.delete(item)
        const reusable = saved && savedRevisionOf(item) === saved.etag
        const content = reusable ? saved.content : await item.getContent()
        assertCurrentAccountEpoch(accountEpoch)
        const contentStr = typeof content === 'string' ? content : new TextDecoder().decode(content)
        const collectionUid = itemCollectionMap.get(uid)
        // Content and revision come from the same SDK item.
        if (collectionUid) results.push({ uid, content: contentStr, collectionUid, meta: reusable ? saved.meta : itemMetaOf(item), revision: savedRevisionOf(item) })
      } catch (err) {
        if (err instanceof AccountBoundaryChangedError || !isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
        // Skip items that fail to decode
        if (report) report.unreadable++
      }
    }

    assertCurrentAccountEpoch(accountEpoch)
    if (display && notesAccess() && get().offlineReplayBlocked !== undefined) {
      const guard = captureOfflineQueueAccountGuard(get(), type)
      if (!guard || guard.accountEpoch !== accountEpoch) throw new AccountBoundaryChangedError()
      return withQueuedEdits(type, results, guard, report)
    }
    return notesAccess() ? results : []
  },

  refreshCollection: async (type: CollectionTypeKey, collectionUid?: string, report?: { unreadable: number }) => {
    const accountEpoch = getAccountEpoch()
    const notesAccess = captureAndroidNotesAccess(type)
    if (!notesAccess() || !androidDomainVisible(type)) return []
    const startedAt = Date.now()
    const service = type === 'preferences' ? undefined : type
    const { account, collections, accountFingerprint } = get()
    const targetCollections = collectionUid
      ? [resolveCollection(collections, type, collectionUid)].filter(Boolean)
      : collections[type]
    if (!account || targetCollections.length === 0) return []

    let incomplete = false
    try {
      const core = await import('@silentsuite/core')
      assertCurrentAccountEpoch(accountEpoch)
      const colManager = account.getCollectionManager()
      const refreshed: { collection: any; items: { item: any; content: string }[] }[] = []
      const allResults: CachedContentItem[] = []

      for (const collection of targetCollections) {
        if (!notesAccess() || !androidDomainVisible(type)) return []
        // Fetch fresh collection reference from server; its items are cached for later writes.
        const freshCollection = await boundDownloadRequest(type, core.getCollection(account, collection.uid))
        assertCurrentAccountEpoch(accountEpoch)
        // A domain hidden during the fetch keeps its queued work and cached items, as in a reconcile.
        if (!notesAccess() || !androidDomainVisible(type)) return []
        // Deleted on the server since it was listed: removed now, as a reconcile removes a
        // collection no longer listed, so a later failure here cannot leave it as a write target.
        if (freshCollection.isDeleted) {
          await removeDeletedCollection(type, collection.uid, accountEpoch, accountFingerprint)
          if (type === 'notes') notebookDeletedOnServer(collection.uid, accountEpoch)
          continue
        }

        // Fetch ALL items (no stoken = full fetch)
        const itemManager = colManager.getItemManager(freshCollection)
        const collectionItems: { item: any; content: string }[] = []

        // Paginate through all items
        let stoken: string | undefined = undefined
        let done = false
        const nextStoken = nextItemPageStoken()
        while (!done) {
          if (!notesAccess() || !androidDomainVisible(type)) return []
          const response: { data: any[]; stoken: string | null; done: boolean } = await boundDownloadRequest(type, itemManager.list({ stoken }))
          assertCurrentAccountEpoch(accountEpoch)
          if (!notesAccess()) return []
          for (const item of response.data) {
            if (item.isDeleted) continue
            // Other types still fail the refresh on metadata that does not decode: their callers
            // read a missing item as absent (preferences would then write a second item).
            let meta = type === 'notes' ? undefined : itemMetaOf(item)
            try {
              if (type === 'notes') {
                // Inside the per-item checks: a note whose metadata does not decode is skipped alone.
                meta = itemMetaOf(item)
                if (!core.isMarkdownNoteItem(meta)) continue
              }
              const content = await item.getContent()
              assertCurrentAccountEpoch(accountEpoch)
              if (!notesAccess()) return []
              const contentStr = typeof content === 'string' ? content : new TextDecoder().decode(content)
              collectionItems.push({ item, content: contentStr })
              allResults.push({ uid: item.uid, content: contentStr, collectionUid: freshCollection.uid, meta, revision: core.savedRevisionOf(item) })
            } catch (err) {
              if (err instanceof AccountBoundaryChangedError) throw err
              // Skip items whose content, or a note's metadata, fails to decode
              incomplete = true
              if (report) report.unreadable += 1
            }
          }
          done = response.done
          if (!done) stoken = nextStoken(response)
        }

        refreshed.push({ collection: freshCollection, items: collectionItems })
      }

      if (!notesAccess()) return []
      const refreshedUids = new Set(refreshed.map((entry) => entry.collection.uid))
      assertCurrentAccountEpoch(accountEpoch)
      const newItemCache = new Map(get().itemCache)
      const newItemTypeMap = new Map(get().itemTypeMap)
      const newItemCollectionMap = new Map(get().itemCollectionMap)

      // Remove old items for the refreshed concrete collections only.
      for (const [uid, mappedCollectionUid] of newItemCollectionMap.entries()) {
        if (refreshedUids.has(mappedCollectionUid)) {
          newItemCache.delete(uid)
          newItemTypeMap.delete(uid)
          newItemCollectionMap.delete(uid)
        }
      }

      for (const { collection, items } of refreshed) {
        for (const { item } of items) {
          newItemCache.set(item.uid, item)
          newItemTypeMap.set(item.uid, type)
          newItemCollectionMap.set(item.uid, collection.uid)
        }
      }

      // Update collection references too (in case metadata changed).
      const refreshedByUid = new Map(refreshed.map((entry) => [entry.collection.uid, entry.collection]))
      const newCollections = { ...get().collections }
      newCollections[type] = newCollections[type].map((collection) =>
        refreshedByUid.get(collection.uid) ?? collection,
      )
      const nextDomainStatus = collectionUid ? get().domainLoadState[type] : 'loaded'

      assertCurrentAccountEpoch(accountEpoch)
      set((state) => ({
        itemCache: newItemCache,
        itemTypeMap: newItemTypeMap,
        itemCollectionMap: newItemCollectionMap,
        collections: newCollections,
        domainLoadState: { ...state.domainLoadState, [type]: nextDomainStatus },
      }))

      if (incomplete && !report) {
        showErrorToast('Some items could not be read. The list may be incomplete.')
      }
      if (service && !collectionUid) recordWebSyncStep(accountEpoch, 'download', 'recovered', startedAt, service)
      logger.debug(`[etebase-store] Refreshed ${type}: ${allResults.length} items`)
      return allResults
    } catch (err) {
      if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
      if (err instanceof AccountBoundaryChangedError) throw err
      assertCurrentAccountEpoch(accountEpoch)
      if (!notesAccess()) return []
      if (service) recordWebSyncStep(accountEpoch, 'download', 'failed', startedAt, service, err)
      console.error(`[etebase-store] Failed to refresh ${type}`, getSafeErrorDetails(err))
      // A refused session token (401) ends the session, keeping local changes (#1267).
      void endSessionOnSyncRefusal(err)
      assertCurrentAccountEpoch(accountEpoch)
      set((state) => ({ domainLoadState: { ...state.domainLoadState, [type]: 'failed' } }))
      assertCurrentAccountEpoch(accountEpoch)
      return get().fetchAllItems(type, accountEpoch)
    }
  },

  destroy: () => {
    const leaving = getAccountEpoch()
    pendingSyncEngineStart = null
    syncSession = undefined
    const epoch = bumpAccountEpoch()
    dropOtherAccountCreates()
    resetConnectedCalendars()
    resetHostedEvents(true)
    resetNoteContactLinks()
    resetBirthdayMarkers(leaving)
    void import('@/app/lib/birthday-calendar/session').then(({ resetBirthdayProjection }) => {
      resetBirthdayProjection(leaving)
    }).catch(() => {
      // The projection was already dropped above; a pending debounce re-checks its account.
    })
    // The account goes with its generation; released first so the check below sees only this bump.
    releaseLogoutGeneration()
    // Any failure after the bump, including a nested teardown's typed error,
    // is stamped with this invocation's token so callers never adopt another.
    try {
      const { syncEngine } = get()
      if (syncEngine) {
        syncEngine.stop()
      }
      // A synchronously re-entrant account boundary now owns this store.
      if (!isCurrentAccountEpoch(epoch)) return epoch
      set({
        account: null,
        accountFingerprint: null,
        collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
        itemCache: new Map(),
        itemTypeMap: new Map(),
        itemCollectionMap: new Map(),
        applyingInitialCalendar: false,
        isInitialized: false,
        restoreBlocked: false,
        domainLoadState: unknownDomainLoadState(),
        offlineReplayBlocked: undefined,
        offlineCopy: null,
        syncEngine: null,
      })
      logger.debug('[etebase-store] Destroyed')
      return epoch
    } catch (err) {
      throw new EtebaseTeardownError(epoch, err)
    }
  },

  onSyncChange: (handler) => {
    const { syncEngine } = get()
    if (!syncEngine) return null
    return syncEngine.onChange(handler)
  },

  onStatusChange: (handler) => {
    const { syncEngine } = get()
    if (!syncEngine) return null
    return syncEngine.onStatusChange(handler)
  },
}))

// The SDK renews an expired sync session once per refused request (session-renewal.ts).
installSessionRenewal(() => useEtebaseStore.getState().account)
// A renewal is bound to the sign-in that published its account (session-renewal.ts).
useEtebaseStore.subscribe((state, previous) => {
  if (state.account && state.account !== previous.account) bindSessionAccount(state.account)
})

export interface BackgroundRefreshStart {
  session: string
  offlineBinding: string
  /** Types whose choice is "In SilentSuite", as the native host read them. */
  types: readonly VisibleCollectionTypeKey[]
  maxPages: number
  host: PageConsumerHost
  active: () => boolean
  committed: (domain: string, revision: string | null) => void
}

/**
 * Android Background refresh (Settings > Experimental): the host-mode bootstrap of the UI-less
 * refresh document. It runs the open app's engine, page consumer and offline-copy chain once,
 * differing from `initialize` only where the refresh rules require it: the session comes from the
 * native host and Billing is not asked; the existing offline admission runs in its verify-only mode
 * with the host's binding, so it never enables, rebuilds or deletes a copy generation; collections and cursors
 * come from the offline copy and are never reconciled, so no collection (not even a default one) is
 * created; kept changes are not restored and the queue is only read through the host's projection.
 * Returns the domains whose listings started from the copy with the collections each started with,
 * or null when nothing is eligible.
 */
export async function runBackgroundRefresh(start: BackgroundRefreshStart): Promise<{ domain: string; collections: string[] }[] | null> {
  if (!isAndroidBundle || useEtebaseStore.getState().account) return null
  // No renewal and no sign-in storage write in this document (B9): a 401 ends the run.
  ;(await import('@/app/lib/session-renewal')).disableSessionRenewal()
  const accountEpoch = getAccountEpoch()
  const generation = readLogoutGeneration()
  const boundary = captureSessionBoundary(true, generation)
  // A copy that is off, or whose rebuild or deletion is pending, is left for the open app (B1).
  const marker = offlineGeneration()
  if (!marker || marker.startsWith('deleting:') || marker.startsWith('rebuild:')) return null
  const { restoreBackgroundRefreshAuth } = await import('./use-auth-store')
  if (!restoreBackgroundRefreshAuth()) return null
  const core = await import('@silentsuite/core')
  core.setCollectionKeyPinStore(collectionKeyPinStore)
  const account = await core.restoreSession(getServerUrl(), start.session)
  const accountFingerprint = core.getAccountFingerprint(account)
  if (!boundary() || !isCurrentAccountEpoch(accountEpoch) || !start.active()) return null
  establishLogoutGeneration(generation)
  publishAndroidPresentation({ calendar: start.types.includes('calendar'), tasks: start.types.includes('tasks'),
    contacts: start.types.includes('contacts') })
  publishAndroidOfflineBinding(start.offlineBinding, () => useEtebaseStore.getState().accountFingerprint)
  useEtebaseStore.setState({ account, accountFingerprint, offlineCopy: null, offlineReplayBlocked: true })
  const session: NonNullable<typeof syncSession> = {
    epoch: accountEpoch, onEngineReady: () => {}, isActive: start.active, seeds: new Map(),
    host: start.host, maxListPages: start.maxPages,
  }
  syncSession = session
  const active = () => syncSession === session && start.active() && boundary() && isCurrentAccountEpoch(accountEpoch)
  const { resumeOfflineCopy } = await import('../lib/offline-resume')
  // Verify only: a copy whose key, opt-in or binding no longer matches is refused unchanged (B1, B9).
  const offline = await resumeOfflineCopy(account, active, false, true)
  if (!offline?.current() || offline.generation !== marker) return null
  session.offline = offline
  offline.onCommitted = start.committed
  // A failed copy write (storage full) is a run failure with its own code (B9).
  offline.onFailed = (domain, error) => start.host.failed(domain, error)
  const collections = { ...useEtebaseStore.getState().collections }
  const started: { domain: string; collections: string[] }[] = []
  // One read-only collection list per run, the same listing the open app's discovery reads. A type
  // whose listed collections (or their access levels) differ from the copy's is stopped as
  // "membership changed" with no write; the open app reconciles it (B6). Only a type the copy
  // holds is compared, so a listing failure fails the run before any type is written.
  let listed: Map<string, any[]> | undefined
  const listedOf = async () => listed ??= await core.listCollections(
    account, COLLECTION_DEFINITIONS.map(([, type]) => type), { pageTimeoutMs: CONTACTS_REQUEST_TIMEOUT_MS },
  )
  const stores = await Promise.all([import('./use-calendar-store'), import('./use-task-store'), import('./use-contact-store')])
  let envelopeOpened = false
  for (const [key, domain] of COLLECTION_DEFINITIONS) {
    if (key === 'notes' || !start.types.includes(key) || !offline.allowed(domain)) continue
    const snapshot = await offline.read(domain)
    if (!active()) return null
    // No stored copy for the type: a first listing is the open app's job.
    if (!snapshot) continue
    const current = new Map((await listedOf()).get(domain)!.map(c => [c.uid, c.accessLevel]))
    if (!active()) return null
    if (current.size !== snapshot.collections.length ||
      snapshot.collections.some(({ collection }) => current.get(collection.uid) !== collection.accessLevel)) {
      start.host.membershipChanged(domain)
      continue
    }
    const maps = { itemCache: new Map<string, any>(), itemTypeMap: new Map<string, CollectionTypeKey>(), itemCollectionMap: new Map<string, string>() }
    collections[key] = snapshot.collections.map(({ collection, items }) => {
      // Unlike the open app (which sets 0 for display until discovery supplies the current level),
      // the stored level is kept: the consumer compares it with each fresh read, so a changed
      // access level stops the type instead of every owned collection looking changed (B6).
      for (const item of items) {
        maps.itemCache.set(item.uid, item)
        maps.itemTypeMap.set(item.uid, key)
        maps.itemCollectionMap.set(item.uid, collection.uid)
      }
      return collection
    })
    useEtebaseStore.setState(state => ({
      ...buildInitialDomainPublish(state, key as VisibleCollectionTypeKey, maps, { ...state.domainLoadState, [key]: 'loaded' }, 'loaded'),
      collections: { ...state.collections, [key]: collections[key] },
    }))
    // The list stores the page consumer patches and the reminder transfer reads, built as the open
    // app builds them from the copy (sync-provider `loadDomainIntoStore`): the copy's items with
    // the queued edits laid over them, pending creates included, the queue read only through the
    // host's projection. These stores are memory only; the persisted list stores and the display
    // cache are not written (`hydrateListStores` is not run). A copy item that does not parse is
    // counted as omitted, so this run never replaces that type's reminder schedule (B7).
    // A copy item that fails to decrypt counts as omitted too (B7).
    // Calendar edits and older task edits can depend on the encrypted display cache, so the
    // overlay needs that envelope's stored key. A cold document opens it read-only (no key is
    // created); an edit whose text is still missing or unreadable counts as omitted (B7).
    if (!envelopeOpened) envelopeOpened = await cacheOpenStoredEnvelope(accountFingerprint, accountEpoch)
    if (!active()) return null
    const report = { unreadable: 0 }
    const rows = await useEtebaseStore.getState().fetchAllItems(key, accountEpoch, true, report)
    if (!active()) return null
    for (let i = 0; i < report.unreadable; i++) start.host.omitted(domain)
    const parse = <T,>(build: (row: CachedContentItem) => T) => rows.flatMap(row => {
      try { return [build(row)] } catch { start.host.omitted(domain); return [] }
    })
    if (key === 'calendar') stores[0].useCalendarStore.getState().syncFromRemote(parse(row => ({
      ...core.deserializeCalendarEvent(row.content), id: row.uid, calendarId: row.collectionUid, ...(row.revision ? { revision: row.revision } : {}),
    })))
    else if (key === 'tasks') stores[1].useTaskStore.getState().syncFromRemote(parse(row => ({
      ...core.deserializeTask(row.content), id: row.uid, listId: row.collectionUid,
    })))
    else stores[2].useContactStore.getState().syncFromRemote(parse(row => ({
      ...core.deserializeContact(row.content), id: row.uid, listId: row.collectionUid, revision: row.revision, [contactSource]: row.content,
    })))
    offline.covered.add(domain)
    for (const { collection, cursor } of snapshot.collections) session.seeds.set(collection.uid, cursor)
    started.push({ domain, collections: snapshot.collections.map(({ collection }) => collection.uid) })
  }
  if (!started.length) return null
  const tracked = Object.fromEntries(COLLECTION_DEFINITIONS.map(([key, domain]) =>
    [key, started.some(entry => entry.domain === domain) ? collections[key] : []])) as Record<CollectionTypeKey, any[]>
  // One poll: `start` resolves after the first cycle; the engine is stopped before any timer poll.
  const engine = await startSyncEngine(core, account, getServerUrl(), tracked, accountEpoch)
  engine?.stop()
  await offline.settled()
  return started
}

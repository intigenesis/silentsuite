/**
 * Where a signed-in browser keeps the Etebase session and decrypted names.
 *
 * With "Keep me signed in on this device" off, the session lives only in this
 * tab's sessionStorage, never in IndexedDB, and decrypted collection and label
 * names follow it there instead of localStorage. Browsers delete sessionStorage
 * when the tab closes (session restore can keep it longer), so this shrinks the
 * on-disk exposure rather than removing it.
 */
import { offlineGeneration } from './offline-generation'
import type { StateStorage } from 'zustand/middleware'
import { canUseSession, readLogoutGeneration } from '@/app/lib/account-epoch'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'

/** This tab's copy of the Etebase session when the device is not remembered. */
export const TAB_SESSION_KEY = 'silentsuite-tab-etebase-session'

/**
 * Where this tab may read and write its Etebase session, decided by the auth
 * store from a verified sign-in, restore or refresh before any account is
 * published: 'device' (IndexedDB) for self-hosted and Billing-confirmed
 * remembered devices, 'tab' otherwise, null while undecided or signed out.
 * It lives in memory only, so every page load decides again.
 */
export type SessionScope = 'tab' | 'device' | null
let sessionScope: SessionScope = null
let scopeVersion = 0

export function sessionScopeVersion() {
  return scopeVersion
}
/**
 * For 'device': the Billing user the stored session must belong to, checked on
 * every read; null for self-hosted, which has no Billing owner.
 */
let deviceOwner: string | null = null

export function getSessionScope(): SessionScope {
  return sessionScope
}

export function getDeviceOwner(): string | null {
  return deviceOwner
}

const scopedStores = new Set<() => unknown>()

/**
 * Name stores hydrate when they are created, before the scope is known. Each
 * registers its rehydrate function, which runs whenever the scope moves to or
 * from 'device', so a remembered or self-hosted reload reads its saved names.
 */
export function registerScopedStore(rehydrate: () => unknown) {
  scopedStores.add(rehydrate)
  return () => { scopedStores.delete(rehydrate) }
}

const scopeListeners = new Set<() => void>()

/** Calls `listener` after every change of the session scope, in either direction. */
export function subscribeSessionScope(listener: () => void): () => void {
  scopeListeners.add(listener)
  return () => { scopeListeners.delete(listener) }
}

export function setSessionScope(scope: SessionScope, owner: string | null = null): void {
  const previous = sessionScope
  if (scope !== previous || owner !== deviceOwner) {
    scopeVersion++
    privateNames = null
  }
  sessionScope = scope
  deviceOwner = scope === 'device' ? owner : null
  if (previous !== scope) {
    for (const listener of scopeListeners) {
      try {
        listener()
      } catch {
        // A listener must never stop a sign-in, restore or Log out.
      }
    }
  }
  if (previous === scope || (!isDesktopBundle && previous !== 'device' && scope !== 'device')) return
  rereadScopedStores()
}

/** Reads the saved names again into every registered store, as the scope now admits them. */
export function rereadScopedStores(): void {
  for (const rehydrate of scopedStores) {
    try {
      void rehydrate()
    } catch {
      // A store that can't rehydrate keeps its in-memory state.
    }
  }
}

/**
 * The server identity a saved session was last confirmed for (server `whoami`),
 * kept with the session in the same place and replaced or removed with it.
 */
export interface SessionIdentity {
  id: number
  loginVersion: number
  username: string
}

export function isSessionIdentity(value: unknown): value is SessionIdentity {
  const v = value as Partial<SessionIdentity> | null
  return typeof v === 'object' && v !== null
    && Number.isSafeInteger(v.id) && (v.id as number) > 0
    && Number.isSafeInteger(v.loginVersion) && (v.loginVersion as number) >= 0
    && typeof v.username === 'string' && v.username.length > 0
}

interface TabSessionRecord {
  /** The logout generation when it was written; any later logout voids it. */
  generation: string | null
  /** The Billing user this copy was confirmed for; null until confirmed. */
  owner: string | null
  session: string
  /** Absent until the first confirmed `whoami` for this session. */
  identity?: SessionIdentity
}

/** The current logout generation, or undefined when it can't be read. */
function currentLogoutGeneration(): string | null | undefined {
  try {
    return readLogoutGeneration()
  } catch {
    return undefined
  }
}

/** Persisted stores that hold decrypted collection or label names. */
export const NAME_STORE_KEYS = [
  'silentsuite-calendar-lists',
  'silentsuite-task-lists',
  'silentsuite-contact-lists',
  'silentsuite-notebooks',
  'silentsuite-label-colors',
  'silentsuite-calendar-views',
] as const

function tabStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage
  } catch {
    return null
  }
}

function deviceStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function readTabRecord(): TabSessionRecord | null {
  let raw: string | null
  try {
    raw = tabStorage()?.getItem(TAB_SESSION_KEY) ?? null
  } catch {
    return null
  }
  if (raw === null) return null
  try {
    const record = JSON.parse(raw) as Partial<TabSessionRecord>
    const generation = currentLogoutGeneration()
    if (typeof record.session === 'string' && record.session
      && generation !== undefined && record.generation === generation
      && (record.owner === null || typeof record.owner === 'string')) {
      if (!canUseSession(generation)) return null
      const identity = isSessionIdentity(record.identity) ? { identity: record.identity } : {}
      return { generation: record.generation, owner: record.owner, session: record.session, ...identity }
    }
  } catch {
    // Unreadable: treated as stale below.
  }
  removeTabMaterial()
  return null
}

/**
 * This tab's session copy, only while no logout happened anywhere since it was
 * written (an unreadable generation counts as changed). A stale or unreadable
 * copy is removed with this tab's names.
 */
export function readTabSession(): string | null {
  return readTabRecord()?.session ?? null
}

/** This tab's session copy together with the identity saved beside it. */
export function readTabSessionWithIdentity(): { session: string; identity: SessionIdentity | null } | null {
  const record = readTabRecord()
  return record ? { session: record.session, identity: record.identity ?? null } : null
}

/** The Billing user this tab's copy was confirmed for, or null. */
export function readTabSessionOwner(): string | null {
  return readTabRecord()?.owner ?? null
}

/**
 * Write this tab's copy, replacing any earlier one. The old copy is removed
 * first, so a failed write never leaves it readable.
 */
export function writeTabSession(value: string, owner: string | null, identity: SessionIdentity | null, generation: string | null | undefined): void {
  if (generation === undefined || !canUseSession(generation)) return
  removeTabSession()
  const storage = tabStorage()
  if (!storage) throw new Error('Tab storage is not available')
  const record: TabSessionRecord = { generation, owner, session: value, ...(identity ? { identity } : {}) }
  storage.setItem(TAB_SESSION_KEY, JSON.stringify(record))
}

/**
 * Records the Billing user a fresh copy was confirmed for, only if the copy is
 * still the session that sign-in saved. A copy already bound to someone else
 * belongs to an earlier sign-in and is removed.
 */
export function bindTabSession(owner: string, expectedSession: string): void {
  const record = readTabRecord()
  if (!record || record.session !== expectedSession) return
  if (record.owner !== null && record.owner !== owner) {
    removeTabMaterial()
    return
  }
  try {
    tabStorage()?.setItem(TAB_SESSION_KEY, JSON.stringify({ ...record, owner }))
  } catch {
    // Unbound copies are rejected at the next restore, which then asks to unlock.
  }
}

let tabSessionChanges = 0

/**
 * How many times this tab's session copy has been written or removed since the
 * page loaded (every call counts, even when nothing was stored). Lets a
 * pending durable save see that a later operation in this tab took over.
 */
export function tabSessionChangeCount(): number {
  return tabSessionChanges
}

export function removeTabSession(): void {
  tabSessionChanges += 1
  try {
    tabStorage()?.removeItem(TAB_SESSION_KEY)
  } catch {
    // Unavailable storage holds nothing to remove.
  }
}

/**
 * Taken before a sign-in puts `session` in this tab, which names no account yet. If Billing never says whose it
 * is, the returned function drops it: the tab goes back to its own session and saved names when they belong to
 * `shown`, the account the page still shows, and otherwise has none until an unlock or a sign-in. It returns
 * false when it left the tab alone.
 */
export function rememberTabPlace(session: string): (shown: string | undefined) => boolean {
  const scope = sessionScope
  const owner = preferenceOwner()
  const record = readTabRecord()
  return (shown) => {
    // Billing confirmed the session, or something else has settled the scope or saved another one since.
    const found = readTabRecord()
    if (sessionScope !== 'tab' || (found && (found.owner !== null || found.session !== session))) return false
    removeTabSession()
    if (owner !== shown) {
      setSessionScope(null)
      return true
    }
    try {
      if (scope === 'tab' && record) writeTabSession(record.session, owner, record.identity ?? null, record.generation)
    } catch {
      // Without its session the tab reads no saved names, and the unlock banner asks for the password.
    }
    setSessionScope(scope, owner)
    if (scope === 'tab') rereadScopedStores()
    return true
  }
}

/** Remove this tab's session copy and decrypted names (not this tab's account any more). */
export function removeTabMaterial(): void {
  removeTabSession()
  removeTabNames()
}

/** Drop decrypted names from localStorage; the in-memory stores keep them. */
export function removePersistentNames(): void {
  const storage = deviceStorage()
  for (const key of NAME_STORE_KEYS) {
    try {
      storage?.removeItem(key)
    } catch {
      // Best effort; the next store write lands in tab storage.
    }
  }
}

/** Drop decrypted names from this tab's sessionStorage (logout). */
export function removeTabNames(): void {
  const storage = tabStorage()
  for (const key of NAME_STORE_KEYS) {
    try {
      storage?.removeItem(key)
    } catch {
      // Best effort.
    }
  }
}

// Zustand and calendar views require synchronous reads. Only the admitted
// account can supply an in-memory view of its encrypted preferences.
type PrivateNames = {
  current: () => boolean
  values: Map<string, string>
  save: (name: string, value: string | null) => void
}
let privateNames: PrivateNames | null = null

export function publishPrivateNames(names: PrivateNames) {
  if (!names.current()) return
  privateNames = names
  for (const rehydrate of scopedStores) {
    if (!names.current()) return
    void rehydrate()
  }
  window.dispatchEvent(new Event('silentsuite-calendar-views'))
}

/** Task lists, address books and notebooks, saved with which are hidden and which one is the default. */
const SAVED_LIST_KEYS: readonly string[] = ['silentsuite-task-lists', 'silentsuite-contact-lists', 'silentsuite-notebooks']

/** Saved copies that name the account they belong to, and are read back only for that account. */
const OWNED_KEYS: readonly string[] = ['silentsuite-calendar-lists', 'silentsuite-label-colors', ...SAVED_LIST_KEYS]

function hasOwner(name: string) {
  return !isDesktopBundle && OWNED_KEYS.includes(name)
}

function preferenceOwner() {
  return sessionScope === 'device' ? deviceOwner : readTabSessionOwner()
}

// Offline migration reads plaintext directly and must apply the same owner check.
export function admittedPreference(name: string, raw: string | null): string | null {
  if (!raw || !hasOwner(name)) return raw
  if (!sessionScope) return null
  const owner = preferenceOwner()
  if (sessionScope === 'tab' && !owner) return null
  try {
    return (JSON.parse(raw).owner ?? null) === owner ? raw : null
  } catch {
    return null
  }
}

export function ownedPreference(name: string, value: string, owner: string | null) {
  return owner && hasOwner(name) ? JSON.stringify({ ...JSON.parse(value), owner }) : value
}

/**
 * Once `owner` is the confirmed account, removes what was saved for any other one, or by an older version
 * that named none. Null, for a sign-in to a self-hosted or custom server, removes every copy of the task
 * lists, address books and notebooks: those name no owner, so nothing tells one account's from another's.
 */
export function removeOtherSavedCopies(owner: string | null): void {
  for (const storage of [deviceStorage(), tabStorage()]) {
    for (const name of owner === null ? SAVED_LIST_KEYS : OWNED_KEYS) {
      try {
        const raw = storage?.getItem(name)
        if (raw && !(owner !== null && savedOwner(raw) === owner)) storage?.removeItem(name)
      } catch {
        // Best effort.
      }
    }
  }
}

/**
 * The same account can sign in again with "Keep me signed in" changed. Its saved copies are then in the
 * storage this tab no longer reads, and move to the one it does.
 */
export function carrySavedCopies(): void {
  const owner = preferenceOwner()
  const onDevice = sessionScope === 'device'
  const target = onDevice ? deviceStorage() : tabStorage()
  const other = onDevice ? tabStorage() : deviceStorage()
  if (!owner || !target || offlineGeneration()) return
  for (const name of OWNED_KEYS) {
    try {
      const raw = other?.getItem(name)
      if (!raw || savedOwner(raw) !== owner) continue
      if (!target.getItem(name)) target.setItem(name, raw)
      other?.removeItem(name)
    } catch {
      // Best effort; the lists then start again as the server sends them.
    }
  }
}

function savedOwner(raw: string): string | null {
  try {
    return JSON.parse(raw).owner ?? null
  } catch {
    return null
  }
}

// While a change of account waits for its reset, the scope names the new account and the stores still
// hold the old one's names. Saving or reading then would mix the two, so neither happens. A Billing retry can
// still stop after its reset, with the old account shown, so there they stay held until it shows the new one.
let ownedPreferencesHeld = false

/**
 * Held before the scope moves to another account than the one shown. An account reset that completes lets go,
 * except the resets of a hosted sign-in and a Billing retry, which let go themselves later.
 * Returns whether they were held before.
 */
export function holdOwnedPreferences(held: boolean): boolean {
  const previous = ownedPreferencesHeld
  ownedPreferencesHeld = held
  return previous
}

/**
 * Lets go after a sign-in that stopped while the names were held, and reads those of `shown`, the account the
 * page still shows. When the scope already names another account, that account's reset or Billing retry lets go
 * instead.
 */
export function releaseOwnedPreferences(shown: string | undefined): void {
  const owner = preferenceOwner()
  if (!ownedPreferencesHeld || (sessionScope && owner && owner !== shown)) return
  ownedPreferencesHeld = false
  rereadScopedStores()
}

// Zustand persists setState synchronously. An account reset must clear memory
// without replacing the incoming account's saved choices with empty defaults.
let resettingPreferences = false
export function resetOwnedPreferencesInMemory(reset: () => void) {
  const previous = resettingPreferences
  resettingPreferences = true
  try {
    reset()
  } finally {
    resettingPreferences = previous
  }
}

// A tab whose account another tab signed out clears the names it holds without
// writing either storage: a newer account may own the saved names by then.
let resettingNamesInMemory = false

export function resetNamesInMemory(reset: () => void) {
  const previous = resettingNamesInMemory
  resettingNamesInMemory = true
  try {
    reset()
  } finally {
    resettingNamesInMemory = previous
  }
}

/**
 * zustand storage for stores holding decrypted names: localStorage only while
 * this tab's session scope is 'device', sessionStorage otherwise (including
 * before the scope is decided and while signed out). A write also removes the
 * key from the other storage.
 */
export const tabScopedStateStorage: StateStorage = {
  getItem: (name) => {
    if (isDesktopBundle && sessionScope === null) return null
    if (ownedPreferencesHeld && hasOwner(name)) return null
    const target = sessionScope === 'device' ? deviceStorage() : tabStorage()
    try {
      if (offlineGeneration()) return privateNames?.current() ? privateNames.values.get(name) ?? null : null
      return admittedPreference(name, target?.getItem(name) ?? null)
    } catch {
      return null
    }
  },
  setItem: (name, value) => {
    const onDevice = sessionScope === 'device'
    const target = onDevice ? deviceStorage() : tabStorage()
    const other = onDevice ? tabStorage() : deviceStorage()
    try {
      if (resettingNamesInMemory || ((resettingPreferences || ownedPreferencesHeld) && hasOwner(name))) return
      if (offlineGeneration()) {
        if (privateNames?.current()) privateNames.save(name, value)
        return
      }
      if (hasOwner(name)) {
        if (!sessionScope) return
        const owner = preferenceOwner()
        if (sessionScope === 'tab' && !owner) return
        value = ownedPreference(name, value, owner)
      }
      target?.setItem(name, value)
      // Another tab can opt in between the first check and setItem.
      if (offlineGeneration()) target?.removeItem(name)
    } catch {
      // Quota or unavailable storage: the in-memory store stays authoritative.
    }
    try {
      other?.removeItem(name)
    } catch {
      // Best effort.
    }
  },
  removeItem: (name) => {
    if (privateNames?.current()) privateNames.save(name, null)
    for (const storage of [tabStorage(), deviceStorage()]) {
      try {
        storage?.removeItem(name)
      } catch {
        // Best effort.
      }
    }
  },
}

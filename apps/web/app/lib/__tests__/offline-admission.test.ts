import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as core from '@silentsuite/core'
import { useAuthStore } from '../../stores/use-auth-store'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { establishLogoutGeneration, writeLogoutGeneration } from '../account-epoch'
import { ETEBASE_SERVER_URL } from '../config'
import { ensureFingerprint } from '../data-cache'
import { admitOfflineCopy } from '../offline-admission'
import { offlineDatabase, offlineGeneration } from '../offline-generation'
import { REPLICA_KEY, secureClear, secureClearIfSession, secureGet, secureRemove, secureSet } from '../secure-storage'
import { NAME_STORE_KEYS, resetOwnedPreferencesInMemory, setSessionScope, tabScopedStateStorage as names } from '../session-scope'

const owner = 'synthetic-owner'
const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
const account = { user: { username: identity.username }, serverUrl: ETEBASE_SERVER_URL, authToken: 'synthetic' }
const user = { id: owner, email: identity.username, planId: 'pro', isAdmin: false, onboardedAt: null, rememberDevice: true }
const marker = 'silentsuite-hosted-validation-remembered'
const bytes = new TextEncoder().encode('private')
const session = 'etebase_session'
const name = 'silentsuite-calendar-views'

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  await secureClear()
  establishLogoutGeneration(null)
  await ensureFingerprint('fingerprint')
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account as any)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  useEtebaseStore.setState({ account: account as any, accountFingerprint: 'fingerprint' })
  useAuthStore.setState({ user, isAuthenticated: true, isLoading: false })
  await secureSet(session, 'saved', { persist: true, owner, identity })
  localStorage.setItem(marker, JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
})

afterEach(() => { vi.restoreAllMocks() })

it('keeps ordinary names by default and never seeds a copy during restore', async () => {
  names.setItem(name, 'ordinary')
  expect(await admitOfflineCopy()).toBeNull()
  expect(localStorage.getItem(name)).toBe('ordinary')
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(core.restoreSession).not.toHaveBeenCalled()
})

it.each(['tab', null] as const)('never opens or creates a key for %s scope', async scope => {
  setSessionScope(scope)
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(core.restoreSession).not.toHaveBeenCalled()
  expect(offlineGeneration()).toBeNull()
})

it('migrates only name stores, fences a stale tab, rehydrates and resumes ordinary writes on disable', async () => {
  localStorage.setItem('theme', 'dark')
  for (const key of NAME_STORE_KEYS) names.setItem(key, JSON.stringify({ state: {}, version: 1 }))
  const first = (await admitOfflineCopy(true))!
  expect(first.current()).toBe(true)
  for (const key of NAME_STORE_KEYS) expect(localStorage.getItem(key)).toBeNull()
  expect(localStorage.getItem('theme')).toBe('dark')
  setSessionScope(null)
  setSessionScope('device', owner)
  names.setItem(name, 'stale')
  expect(localStorage.getItem(name)).toBeNull()
  expect(names.getItem(name)).toBeNull()
  const restored = (await admitOfflineCopy())!
  expect(names.getItem(name)).toContain('state')
  names.setItem(name, 'live')
  expect(await restored.disable()).toBe(true)
  expect(first.current()).toBe(false)
  expect(localStorage.getItem(name)).toBe('live')
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(await secureGet(session)).toBe('saved')
})

it('binds ciphertext to record and generation, rotates IVs and survives same-account renewal', async () => {
  const access = (await admitOfflineCopy(true))!
  expect(await secureGet(REPLICA_KEY)).toMatchObject({ key: { extractable: false, algorithm: { name: 'AES-GCM' } } })
  const sealed = await access.seal('a', bytes)
  expect((await access.seal('a', bytes)).iv).not.toEqual(sealed.iv)
  await expect(access.open('b', sealed)).rejects.toThrow()
  await secureSet(session, 'renewed', { persist: true, owner, identity })
  const renewed = (await admitOfflineCopy())!
  expect([...(await renewed.open('a', sealed))]).toEqual([...bytes])
  await renewed.disable()
  const next = (await admitOfflineCopy(true))!
  expect(next.generation).not.toBe(access.generation)
  await expect(next.open('a', sealed)).rejects.toThrow()
})

it.each(['clear', 'conditional', 'recreated', 'removed'])('retires the key on %s', async mode => {
  const access = (await admitOfflineCopy(true))!
  if (mode === 'clear') await secureClear()
  if (mode === 'conditional') await secureClearIfSession(async saved => saved === 'saved')
  if (mode === 'removed') await secureRemove(session)
  if (mode === 'recreated') await secureSet(session, 'other', { persist: true, owner, identity: { ...identity, id: 22 } })
  expect(access.current()).toBe(false)
  expect(await secureGet(REPLICA_KEY)).toBeNull()
})

it('rejects a second tab restoring across logout', async () => {
  const access = (await admitOfflineCopy(true))!
  vi.mocked(core.restoreSession).mockImplementationOnce(async () => {
    writeLogoutGeneration()
    return account as any
  })
  expect(await admitOfflineCopy()).toBeNull()
  await expect(access.seal('late', bytes)).rejects.toThrow()
})

it.each(['expired', 'owner', 'fingerprint', 'server', 'refused'])('withdraws access on %s', async mode => {
  const access = (await admitOfflineCopy(true))!
  if (mode === 'expired') localStorage.setItem(marker, JSON.stringify({ userId: owner, validatedAt: 1, rememberDevice: true }))
  if (mode === 'owner') useAuthStore.setState({ user: { ...user, id: 'other' } })
  if (mode === 'fingerprint') useEtebaseStore.setState({ accountFingerprint: 'other' })
  if (mode === 'server') localStorage.setItem('silentsuite-server-url', 'https://other.invalid')
  if (mode === 'refused') useAuthStore.setState({ isAuthenticated: false })
  expect(access.current()).toBe(false)
  expect(await admitOfflineCopy()).toBeNull()
})

it.each([true, false])('reuses the generation after renewed validation (observed expiry %s)', async observed => {
  const first = (await admitOfflineCopy(true))!
  const sealed = await first.seal('record', bytes)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400000)
  if (observed) {
    expect(first.current()).toBe(false)
    expect(await admitOfflineCopy()).toBeNull()
    await secureGet(session)
    expect(offlineGeneration()).toBe(first.generation)
  }
  localStorage.setItem(marker, JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  const refreshed = (await admitOfflineCopy())!
  expect(refreshed?.generation).toBe(first.generation)
  expect([...(await refreshed.open('record', sealed))]).toEqual([...bytes])
  names.setItem(name, 'renewed')
  expect(localStorage.getItem(name)).toBeNull()
})

it('preserves opt-in across a lost key and rebuilds on the next authorized admission', async () => {
  const first = (await admitOfflineCopy(true))!
  await secureRemove(REPLICA_KEY)
  expect(await admitOfflineCopy()).toBeNull()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(offlineGeneration()).toBe('rebuild:' + first.generation)
  names.setItem(name, 'stale')
  expect(localStorage.getItem(name)).toBeNull()
  expect(first.current()).toBe(false)
  const next = (await admitOfflineCopy())!
  expect(next.generation).not.toBe(first.generation)
  names.setItem(name, 'new')
  expect(localStorage.getItem(name)).toBeNull()
})

it('clears a blocked deletion when the last handle closes even in tab scope', async () => {
  const access = (await admitOfflineCopy(true))!
  const db = await new Promise<IDBDatabase>(resolve => {
    const request = indexedDB.open(offlineDatabase(access.generation))
    request.onsuccess = () => resolve(request.result)
  })
  expect(await access.disable()).toBe(false)
  expect(access.current()).toBe(false)
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(offlineGeneration()).toContain('deleting:')
  setSessionScope('tab')
  db.close()
  await vi.waitFor(() => expect(offlineGeneration()).toBeNull())
  names.setItem(name, 'tab-only')
  expect(sessionStorage.getItem(name)).toBe('tab-only')
  setSessionScope('device', owner)
  expect(await admitOfflineCopy(true)).toBeTruthy()
})

it('does not drop the durable session or names when a replica write fails', async () => {
  names.setItem(name, 'original')
  const put = IDBObjectStore.prototype.put
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    if (key === REPLICA_KEY) throw new DOMException('Full', 'QuotaExceededError')
    return put.call(this, value, key)
  })
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
  expect(names.getItem(name)).toBe('original')
  expect(await secureGet(session)).toBe('saved')
  await secureSet(session, 'renewed', { persist: true, owner, identity })
  expect(await secureGet(session)).toBe('renewed')
})

it('requires a matching saved fingerprint and verified Billing principal', async () => {
  vi.mocked(core.getAccountFingerprint).mockReturnValueOnce('other')
  expect(await admitOfflineCopy(true)).toBeNull()
  useAuthStore.setState({ user: { ...user, etebasePrincipal: '99' } })
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
})

it('uses the self-hosted server and its saved identity without a network lookup', async () => {
  const serverUrl = 'https://self.synthetic.invalid'
  const hosted = { ...account, serverUrl }
  localStorage.setItem('silentsuite-server-url', serverUrl)
  localStorage.removeItem(marker)
  useEtebaseStore.setState({ account: hosted as any })
  useAuthStore.setState({ user: { ...user, id: 'self-hosted' } })
  vi.mocked(core.restoreSession).mockResolvedValue(hosted as any)
  await secureSet(session, 'custom', { persist: true, identity })
  const fetch = vi.spyOn(globalThis, 'fetch')
  const access = (await admitOfflineCopy(true))!
  expect((await admitOfflineCopy())?.generation).toBe(access.generation)
  expect(fetch).not.toHaveBeenCalled()
})

it('only admits one of two simultaneous opt-ins', async () => {
  const results = await Promise.all([admitOfflineCopy(true), admitOfflineCopy(true)])
  expect(results.filter(Boolean)).toHaveLength(1)
  expect((await admitOfflineCopy())?.generation).toBe(results.find(Boolean)?.generation)
})

it('requires the bound cache and the saved principal before migrating any names', async () => {
  await ensureFingerprint('foreign')
  expect(await admitOfflineCopy(true)).toBeNull()
  await ensureFingerprint('fingerprint')
  vi.mocked(core.restoreSession).mockResolvedValueOnce({ ...account, user: { username: 'other' } } as any)
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
})

it('rejects a decrypt that completed after another tab signed out', async () => {
  const access = (await admitOfflineCopy(true))!
  const sealed = await access.seal('record', bytes)
  const pending = access.open('record', sealed)
  writeLogoutGeneration()
  await expect(pending).rejects.toThrow()
})

it('keeps the active key when conditional removal targets a different session', async () => {
  const first = (await admitOfflineCopy(true))!
  expect(await secureClearIfSession(async () => false)).toBe(false)
  expect(first.current()).toBe(false)
  setSessionScope('device', owner)
  expect((await admitOfflineCopy())?.generation).toBe(first.generation)
})

it('does not overwrite a newer preference during opt-in', async () => {
  names.setItem(name, 'earlier')
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
    localStorage.setItem(name, 'newer')
    return encrypt(...args)
  })
  expect(await admitOfflineCopy(true)).toBeNull()
  expect(offlineGeneration()).toBeNull()
  expect(names.getItem(name)).toBe('newer')
  expect(await secureGet(REPLICA_KEY)).toBeNull()
})

it.each(['logout', 'replacement'])('ends the opt-in on %s even with the key missing', async mode => {
  await admitOfflineCopy(true)
  await secureRemove(REPLICA_KEY)
  if (mode === 'logout') await secureClear()
  else {
    expect(await admitOfflineCopy()).toBeNull()
    await secureSet(session, 'replacement', { persist: true, owner, identity: { ...identity, id: 45 } })
  }
  await vi.waitFor(() => expect(offlineGeneration()).toBeNull())
  expect(await admitOfflineCopy()).toBeNull()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
})

it('keeps the name fence while a lost generation is blocked and rejects a different profile', async () => {
  const first = (await admitOfflineCopy(true))!
  const db = await new Promise<IDBDatabase>(resolve => {
    const request = indexedDB.open(offlineDatabase(first.generation))
    request.onsuccess = () => resolve(request.result)
  })
  await secureRemove(REPLICA_KEY)
  expect(await admitOfflineCopy()).toBeNull()
  names.setItem(name, 'private')
  expect(localStorage.getItem(name)).toBeNull()
  db.close()
  await ensureFingerprint('different')
  vi.mocked(core.getAccountFingerprint).mockReturnValue('different')
  useEtebaseStore.setState({ accountFingerprint: 'different' })
  expect(await admitOfflineCopy()).toBeNull()
  expect(await secureGet(REPLICA_KEY)).toBeNull()
  expect(offlineGeneration()).toBe('rebuild:' + first.generation)
})

it('keeps foreign calendar preferences out of the encrypted copy and binds edits on disable', async () => {
  const key = 'silentsuite-calendar-lists'
  localStorage.setItem(key, JSON.stringify({ owner: 'other', state: { calendars: [] }, version: 1 }))
  const access = (await admitOfflineCopy(true))!
  expect(names.getItem(key)).toBeNull()
  names.setItem(key, JSON.stringify({ state: { calendars: [] }, version: 1 }))
  expect(await access.disable()).toBe(true)
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ owner, state: { calendars: [] } })
})

describe.each(['silentsuite-notebooks', 'silentsuite-task-lists', 'silentsuite-contact-lists'])('the saved choices in %s', key => {
  const chosen = { state: { lists: [{ id: 'a', name: 'Synthetic', visible: false }], activeListId: 'b' }, version: 0 }

  it('move into the encrypted copy and are still there after a reload', async () => {
    names.setItem(key, JSON.stringify(chosen))
    expect(await admitOfflineCopy(true)).not.toBeNull()
    expect(localStorage.getItem(key)).toBeNull()
    expect(JSON.parse(names.getItem(key)!)).toMatchObject(chosen)
    // A reload decides the scope again, and its reset runs before the copy opens.
    setSessionScope(null)
    setSessionScope('device', owner)
    expect(names.getItem(key)).toBeNull()
    resetOwnedPreferencesInMemory(() => names.setItem(key, JSON.stringify({ state: { lists: [], activeListId: 'all' }, version: 0 })))
    expect(await admitOfflineCopy()).not.toBeNull()
    expect(JSON.parse(names.getItem(key)!)).toMatchObject(chosen)
  })

  it('of another account stay out of the encrypted copy, and turning it off names their account', async () => {
    localStorage.setItem(key, JSON.stringify({ owner: 'other', ...chosen }))
    const access = (await admitOfflineCopy(true))!
    expect(names.getItem(key)).toBeNull()
    names.setItem(key, JSON.stringify(chosen))
    expect(await access.disable()).toBe(true)
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ owner, ...chosen })
  })
})

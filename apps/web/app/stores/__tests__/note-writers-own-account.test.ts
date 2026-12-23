// @vitest-environment node
// A tab left open on one account while another account signs in in another tab of the same browser:
// the first tab's note writers use only their own account's local cache and key. The other tab is raw
// IndexedDB writes, so this tab keeps its key in memory, as a real one does. Real Etebase store, note
// store, offline queue and data cache on fake-indexeddb. All data is synthetic.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The data cache as it is, except that a test can run something once just before or after one of its calls. */
const hooks = vi.hoisted(() => ({
  before: {} as Record<string, undefined | (() => Promise<void>)>,
  after: {} as Record<string, undefined | (() => Promise<void>)>,
  opened: [] as Array<{ kind: string; resealed?: unknown }>,
}))
vi.mock('@/app/lib/data-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/data-cache')>()
  const hooked = (name: string, call: (...args: any[]) => Promise<any>) => async (...args: any[]) => {
    const before = hooks.before[name]
    hooks.before[name] = undefined
    await before?.()
    const result = await call(...args)
    if (name === 'openQueuePayload') hooks.opened.push(result)
    const after = hooks.after[name]
    hooks.after[name] = undefined
    await after?.()
    return result
  }
  return {
    ...actual,
    ensureEncryptedEnvelope: hooked('ensureEncryptedEnvelope', actual.ensureEncryptedEnvelope),
    sealQueuePayload: hooked('sealQueuePayload', actual.sealQueuePayload),
    openQueuePayload: hooked('openQueuePayload', actual.openQueuePayload),
    putItem: hooked('putItem', actual.putItem),
  }
})
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { AccountBoundaryChangedError, bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import {
  _resetForTests as forgetPage,
  CACHE_SCHEMA_VERSION,
  ensureEncryptedEnvelope,
  ensureFingerprint,
  getMeta,
  openQueuePayload,
  putItem,
  sealQueuePayload,
} from '@/app/lib/data-cache'
import { _resetForTests as resetOfflineQueue, casStub, getAll, replay } from '@/app/lib/offline-queue'
import { _resetDeletedNotebooksForTests, openHeldNoteRecords, useEtebaseStore, writeHeldNoteRecord } from '../use-etebase-store'
import {
  beginClosingNoteSave,
  countNoteTextOnlyInPage,
  endClosingNoteSave,
  getHeldNoteDraft,
  holdNoteDraft,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { EtebaseRequest, FINGERPRINT, deleteDatabase, installNoteAccount, makeSavedNote, queueGuard, respond, serverText } from './web744-sdk-fixture'
import { SharingServer } from './read-only-sharing-server'

vi.setConfig({ testTimeout: 30_000 })

const OTHER = 'another synthetic account'
const OTHER_BINDING = `${OTHER}|notes|their-note`
const OTHER_TEXT = 'their unsynced edit'
const BINDING = `${FINGERPRINT}|notes|note-1`
const BASE = { title: 'Base title', content: 'Base body' }
const DRAFT = { title: 'Title typed here', content: 'Text typed here' }
const NEWER = { title: 'Title typed here', content: 'Text typed later' }
const CACHE_STORES = ['items', 'meta', 'crypto', 'collections']
const encoder = new TextEncoder()

/** One raw transaction on the data cache (or `database`), as another tab makes it. */
async function inAnotherTab(stores: string[], work: (tx: IDBTransaction) => void, database = 'silentsuite-data-cache'): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(database)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite')
      work(tx)
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function stored(store: string, database?: string): Promise<any[]> {
  let rows: any[] = []
  await inAnotherTab([store], (tx) => {
    const request = tx.objectStore(store).getAll()
    request.onsuccess = () => { rows = request.result }
  }, database)
  return rows
}

const newKey = () => realGenerateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as Promise<CryptoKey>
const realGenerateKey = crypto.subtle.generateKey.bind(crypto.subtle) as (...args: any[]) => Promise<any>
const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle)

/** Every encryption this tab made: what it produced, and under which binding. */
const encryptions: Array<{ algorithm: AesGcmParams; ct: ArrayBuffer }> = []

async function opensWith(key: CryptoKey, algorithm: AesGcmParams, ct: BufferSource): Promise<string | null> {
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt(algorithm, key, ct))
  } catch {
    return null
  }
}

let theirKey: CryptoKey
let theirEdit: { iv: Uint8Array<ArrayBuffer>; ct: ArrayBuffer }
/** The other account's queued edit, sealed with its key. */
const theirRow = () => ({
  id: 'their-edit', type: 'sealed-update', collectionType: 'notes', collectionUid: 'their-notebook', itemUid: 'their-note',
  accountFingerprint: OTHER, status: 'pending', retryCount: 0, createdAt: 1, rev: 1,
  sealed: { iv: [...theirEdit.iv], ct: [...new Uint8Array(theirEdit.ct)] },
})

/** The other account signs in in another tab: it takes the cache over, with its pin, an item and, once made, its key and a queued edit. */
async function otherAccountBinds({ withKey = true } = {}): Promise<void> {
  await inAnotherTab(CACHE_STORES, (tx) => {
    for (const store of CACHE_STORES) tx.objectStore(store).clear()
    tx.objectStore('meta').put({ accountFingerprint: OTHER, cacheSchemaVersion: CACHE_SCHEMA_VERSION, lastInvalidatedAt: null }, 'singleton')
    tx.objectStore('collections').put({ collectionUid: 'their-notebook', account: OTHER, fingerprint: 'their-pin' })
    tx.objectStore('items').put({ itemUid: 'their-note', collectionType: 'notes', collectionUid: 'their-notebook', iv: [1], ct: [2], lastModified: 3 })
    if (withKey) tx.objectStore('crypto').put(theirKey, 'envelope-key')
  })
  if (withKey) await inAnotherTab(['mutations'], (tx) => { tx.objectStore('mutations').put(theirRow()) }, 'silentsuite-offline-queue')
}

/** The other account's cache, key, pin and queued edit are as it left them, its edit opens, and nothing here was encrypted with its key. */
async function expectOtherAccountUntouched({ withKey = true } = {}): Promise<void> {
  expect((await getMeta())?.accountFingerprint).toBe(OTHER)
  expect((await stored('items')).map((row) => [row.itemUid, row.iv, row.ct])).toEqual([['their-note', [1], [2]]])
  expect((await stored('collections')).map((row) => row.fingerprint)).toEqual(['their-pin'])
  const keys = await stored('crypto')
  expect(keys).toHaveLength(withKey ? 1 : 0)
  expect((await stored('mutations', 'silentsuite-offline-queue')).filter((row) => row.accountFingerprint === OTHER)).toEqual(withKey ? [theirRow()] : [])
  if (withKey) expect(await opensWith(keys[0], { name: 'AES-GCM', iv: theirEdit.iv, additionalData: encoder.encode(OTHER_BINDING) }, theirEdit.ct)).toBe(OTHER_TEXT)
  for (const { algorithm, ct } of encryptions) expect(await opensWith(theirKey, algorithm, ct)).toBeNull()
}

/** This account's session ended in another tab: its clear empties the cache; pins stay. */
const cleared = () => inAnotherTab(['items', 'meta', 'crypto'], (tx) => {
  for (const store of ['items', 'meta', 'crypto']) tx.objectStore(store).clear()
})

/** This tab signed in: the cache is this account's, and its key is stored and in memory. */
async function signedIn(): Promise<number> {
  const epoch = getAccountEpoch()
  expect(await ensureFingerprint(FINGERPRINT, epoch)).toBe(true)
  expect(await ensureEncryptedEnvelope(epoch)).toBe(true)
  return epoch
}

beforeEach(async () => {
  hooks.before = {}
  hooks.after = {}
  hooks.opened = []
  await resetOfflineQueue()
  await forgetPage()
  await deleteDatabase('silentsuite-offline-queue')
  await deleteDatabase('silentsuite-data-cache')
  bumpAccountEpoch()
  expect(await getAll(queueGuard())).toEqual([])
  theirKey = await newKey()
  const iv = crypto.getRandomValues(new Uint8Array(12))
  theirEdit = { iv, ct: await realEncrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(OTHER_BINDING) }, theirKey, encoder.encode(OTHER_TEXT)) }
  encryptions.length = 0
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (algorithm, key, data) => {
    const ct = await realEncrypt(algorithm, key, data)
    encryptions.push({ algorithm: algorithm as AesGcmParams, ct })
    return ct
  })
})

afterEach(() => { vi.restoreAllMocks() })

describe('the local cache and key of a note writer\'s own account', () => {
  it('does not take over a cache another account owns, and keeps its key and pins', async () => {
    const epoch = await signedIn()
    await otherAccountBinds()

    await expect(ensureFingerprint(FINGERPRINT, epoch, undefined, { takeOver: false })).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    await expectOtherAccountUntouched()
    // The control: a sign-in still takes the cache over, with its key and pins.
    expect(await ensureFingerprint(FINGERPRINT, epoch)).toBe(false)
    expect([await stored('crypto'), await stored('collections')]).toEqual([[], []])
  })

  it('seeds a cache that names no account, and leaves another account\'s pins there', async () => {
    const epoch = getAccountEpoch()
    await getMeta()
    await inAnotherTab(['collections'], (tx) => { tx.objectStore('collections').put({ collectionUid: 'their-notebook', account: OTHER, fingerprint: 'their-pin' }) })

    expect(await ensureFingerprint(FINGERPRINT, epoch, undefined, { takeOver: false })).toBe(true)

    expect((await getMeta())?.accountFingerprint).toBe(FINGERPRINT)
    expect((await stored('collections')).map((row) => row.fingerprint)).toEqual(['their-pin'])
  })

  it.each([
    ['its key is stored', true],
    ['it has no key yet', false],
  ])('adopts and stores no key when another account binds before a cold tab loads its own (%s)', async (_state, withKey) => {
    const epoch = getAccountEpoch()
    await ensureFingerprint(FINGERPRINT, epoch, undefined, { takeOver: false })
    await otherAccountBinds({ withKey })

    await expect(ensureEncryptedEnvelope(epoch, FINGERPRINT)).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    await expectOtherAccountUntouched({ withKey })
    await expectNothingPutBack(epoch)
  })

  it('stores no key when another account binds while a cold tab makes its own', async () => {
    const epoch = getAccountEpoch()
    await ensureFingerprint(FINGERPRINT, epoch, undefined, { takeOver: false })
    vi.spyOn(crypto.subtle, 'generateKey').mockImplementationOnce((async (...args: any[]) => {
      const key = await realGenerateKey(...args)
      await otherAccountBinds({ withKey: false })
      return key
    }) as never)

    await expect(ensureEncryptedEnvelope(epoch, FINGERPRINT)).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    await expectOtherAccountUntouched({ withKey: false })
    await expectNothingPutBack(epoch)
  })

  /** After a clear, with the cache this account's again, held text finds no key in this tab to put back. */
  async function expectNothingPutBack(epoch: number) {
    await cleared()
    await ensureFingerprint(FINGERPRINT, epoch)
    expect(await sealQueuePayload('text', BINDING, epoch, { putKeyBack: async () => true })).toBeNull()
    expect(await stored('crypto')).toEqual([])
  }

  it('does not count a key the account start loaded after another account bound as this account\'s', async () => {
    const epoch = getAccountEpoch()
    await ensureFingerprint(FINGERPRINT, epoch)
    await otherAccountBinds()
    // As the account start loads it: whichever key is stored.
    expect(await ensureEncryptedEnvelope(epoch)).toBe(true)

    await expect(ensureEncryptedEnvelope(epoch, FINGERPRINT)).rejects.toBeInstanceOf(AccountBoundaryChangedError)
    await expect(putItem({ itemUid: 'note-1', collectionType: 'notes', collectionUid: 'n', content: 'x', lastModified: 1 }, epoch, FINGERPRINT))
      .rejects.toBeInstanceOf(AccountBoundaryChangedError)

    await expectOtherAccountUntouched()
    await expectNothingPutBack(epoch)
    // With the cache this account's, a writer makes this account's own key in its place.
    expect(await ensureEncryptedEnvelope(epoch, FINGERPRINT)).toBe(true)
    const sealed = await sealQueuePayload('text', BINDING, epoch)
    expect(await opensWith(theirKey, { name: 'AES-GCM', iv: Uint8Array.from(sealed!.iv), additionalData: encoder.encode(BINDING) }, Uint8Array.from(sealed!.ct))).toBeNull()
  })

  it('opens its own text with its own key while another account owns the cache, and reseals nothing', async () => {
    const epoch = await signedIn()
    const sealed = await sealQueuePayload('own text', BINDING, epoch)
    encryptions.length = 0
    await otherAccountBinds()

    expect(await openQueuePayload(sealed!, BINDING, epoch)).toEqual({ kind: 'opened', plaintext: 'own text', resealed: null })

    expect(encryptions).toEqual([])
  })

  it('still reseals text that only an older key of the same account opens', async () => {
    const epoch = await signedIn()
    const sealed = await sealQueuePayload('own text', BINDING, epoch)
    const replacement = await newKey()
    await inAnotherTab(['crypto'], (tx) => { tx.objectStore('crypto').put(replacement, 'envelope-key') })

    const opened = await openQueuePayload(sealed!, BINDING, epoch)

    expect(opened).toMatchObject({ kind: 'opened', plaintext: 'own text' })
    const { resealed } = opened as { resealed: { iv: number[]; ct: number[] } }
    expect(await opensWith(replacement, { name: 'AES-GCM', iv: Uint8Array.from(resealed.iv), additionalData: encoder.encode(BINDING) }, Uint8Array.from(resealed.ct))).toBe('own text')
  })
})

describe('note saves in a tab while another account signs in in another tab', () => {
  const originalRequest = EtebaseRequest.default
  let server: SharingServer

  beforeEach(async () => {
    resetNoteLifecycle()
    await _resetDeletedNotebooksForTests()
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(async () => {
    await settleNoteTextForCount()
    await _resetDeletedNotebooksForTests()
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  /** A saved note, open in this signed-in tab, which is offline. */
  async function openNote() {
    const { account, collection, item } = await makeSavedNote(BASE.title, BASE.content)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ activeListId: 'all', lists: [{ id: collection.uid, name: 'Notebook', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({ notes: [{ id: item.uid, uid: item.uid, ...BASE, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }] } as any)
    await signedIn()
    server.offline = true
    const base = { ...BASE, revision: item.etag as string }
    const save = () => useNoteStore.getState().updateNote(item.uid, DRAFT, { base })
    const saveOverQueued = () => useNoteStore.getState().updateNote(item.uid, NEWER, { base: { ...DRAFT, revision: null } })
    const hold = () => writeHeldNoteRecord(item.uid, collection.uid, DRAFT, base, undefined, undefined, 'retry-exhausted')
    /** As the editor does with text a save did not take: the page holds it, and writes its record. */
    const holdInPage = async () => {
      holdNoteDraft(item.uid, { draft: DRAFT, base, failed: 'error' })
      await settleNoteTextForCount()
    }
    return { account, collection, item, save, saveOverQueued, hold, holdInPage }
  }

  /** The note above with one edit queued. */
  async function queuedNote() {
    const note = await openNote()
    expect(await note.save()).toBe(true)
    const [row] = await getAll(queueGuard())
    expect(row).toMatchObject({ type: 'sealed-update', itemUid: note.item.uid, rev: 1 })
    hooks.opened = []
    return { ...note, row: row! }
  }

  const replayQueue = () => {
    const guard = queueGuard()
    return replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
  }

  /** The text of the note's one queue row, opened with this account's stored key. */
  async function queuedText() {
    const [row] = await getAll(queueGuard())
    const opened = await openQueuePayload(row!.sealed!, `${FINGERPRINT}|notes|${row!.itemUid}`, getAccountEpoch())
    return { row: row!, payload: opened.kind === 'opened' ? JSON.parse(opened.plaintext) : opened.kind }
  }

  it.each(['save', 'hold'] as const)('stores nothing after the other account bound the cache (%s)', async (write) => {
    const note = await openNote()
    await otherAccountBinds()

    if (write === 'save') expect(await note.save()).toBe(false)
    else await expect(note.hold()).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    expect(await getAll(queueGuard())).toEqual([])
    await expectOtherAccountUntouched()
  })

  it.each(['save', 'hold'] as const)('stores nothing when the other account binds before a cold tab loads its key (%s)', async (write) => {
    const note = await openNote()
    await cleared()
    await forgetPage()
    hooks.before.ensureEncryptedEnvelope = () => otherAccountBinds()

    if (write === 'save') expect(await note.save()).toBe(false)
    else await expect(note.hold()).rejects.toBeInstanceOf(AccountBoundaryChangedError)

    expect(hooks.before.ensureEncryptedEnvelope).toBeUndefined()
    expect(await getAll(queueGuard())).toEqual([])
    await expectOtherAccountUntouched()
  })

  it.each(['save', 'hold'] as const)('stores nothing when the other account binds just before the text is sealed (%s)', async (write) => {
    const note = await openNote()
    hooks.before.sealQueuePayload = () => otherAccountBinds()

    if (write === 'save') expect(await note.save()).toBe(false)
    else expect(await note.hold()).toBeNull()

    expect(hooks.before.sealQueuePayload).toBeUndefined()
    expect(await getAll(queueGuard())).toEqual([])
    await expectOtherAccountUntouched()
  })

  it.each([
    ['before the save', false],
    ['just before the text is sealed', true],
  ])('keeps the text of a closing editor in the page when the other account binds %s', async (_when, atSeal) => {
    const note = await openNote()
    if (atSeal) hooks.before.sealQueuePayload = () => otherAccountBinds()
    else await otherAccountBinds()

    beginClosingNoteSave(note.item.uid)
    expect(await note.save()).toBe(false)
    await note.holdInPage()
    endClosingNoteSave(note.item.uid)
    await settleNoteTextForCount()

    expect(getHeldNoteDraft(note.item.uid)?.draft).toEqual(DRAFT)
    expect(countNoteTextOnlyInPage()).toBe(1)
    expect(await getAll(queueGuard())).toEqual([])
    await expectOtherAccountUntouched()
  })

  it('stores held text in a cache that names no account, and leaves another account\'s pins there', async () => {
    const note = await openNote()
    await cleared()
    await inAnotherTab(['collections'], (tx) => { tx.objectStore('collections').put({ collectionUid: 'their-notebook', account: OTHER, fingerprint: 'their-pin' }) })
    await forgetPage()

    await note.holdInPage()

    expect((await queuedText()).payload).toMatchObject({ body: { content: DRAFT.content } })
    expect(countNoteTextOnlyInPage()).toBe(0)
    expect((await stored('collections')).map((row) => row.fingerprint)).toContain('their-pin')
  })

  it.each(['openQueuePayload', 'sealQueuePayload'])('leaves a queued edit as it is when the other account binds before %s of a save over it', async (step) => {
    const note = await queuedNote()
    hooks.before[step] = () => otherAccountBinds()

    expect(await note.saveOverQueued()).toBe(false)

    expect(hooks.before[step]).toBeUndefined()
    expect(hooks.opened[0]).toMatchObject({ kind: 'opened', resealed: null })
    expect(await getAll(queueGuard())).toEqual([note.row])
    await expectOtherAccountUntouched()
  })

  it.each(['save', 'save over a queued edit'])('keeps the queued edit but writes no display row once the other account bound (%s)', async (which) => {
    const note = which === 'save' ? await openNote() : await queuedNote()
    let bound = false
    hooks.before.putItem = async () => { bound = true; await otherAccountBinds() }

    expect(await (which === 'save' ? note.save() : note.saveOverQueued())).toBe(true)

    expect(bound).toBe(true)
    expect(await getAll(queueGuard())).toHaveLength(1)
    await expectOtherAccountUntouched()
  })

  it.each(['openQueuePayload', 'sealQueuePayload'])('leaves a held offline edit as it is when the other account binds before %s of its reopen', async (step) => {
    const note = await queuedNote()
    expect(await casStub(note.row.id, note.row.rev, { held: 'base-changed' }, queueGuard())).toBe(true)
    const [held] = await getAll(queueGuard())
    hooks.before[step] = () => otherAccountBinds()

    expect(await openHeldNoteRecords()).toEqual([])

    expect(hooks.before[step]).toBeUndefined()
    expect(hooks.opened[0]).toMatchObject({ kind: 'opened', resealed: null })
    expect(await getAll(queueGuard())).toEqual([held])
    await expectOtherAccountUntouched()
  })

  it('reopens held note text with its own key while the other account owns the cache, and stores no reseal', async () => {
    const note = await openNote()
    expect(await note.hold()).toMatchObject({ rev: 1 })
    const [held] = await getAll(queueGuard())
    await otherAccountBinds()

    expect(await openHeldNoteRecords()).toMatchObject([{ draft: DRAFT, ref: { id: held!.id, rev: 1 } }])

    expect(hooks.opened.at(-1)).toMatchObject({ kind: 'opened', resealed: null })
    expect(await getAll(queueGuard())).toEqual([held])
    await expectOtherAccountUntouched()
  })

  it('replays its own edit without a reseal while the other account owns the cache', async () => {
    const note = await queuedNote()
    server.offline = false
    await otherAccountBinds()

    await replayQueue()

    expect(hooks.opened[0]).toMatchObject({ kind: 'opened', resealed: null })
    expect(await serverText(note.account, note.collection, note.item.uid)).toBe(DRAFT.content)
    await expectOtherAccountUntouched()
  })

  it.each(['replay', 'reopen', 'save over it'])('leaves a queued edit as it is once the account start loaded the other account\'s key (%s)', async (action) => {
    const note = await queuedNote()
    let row = note.row
    if (action === 'reopen') {
      expect(await casStub(row.id, row.rev, { held: 'base-changed' }, queueGuard())).toBe(true)
      row = (await getAll(queueGuard()))[0]!
    }
    // The page reloads; the other account binds between the start's cache check and its key load.
    await forgetPage()
    await ensureFingerprint(FINGERPRINT, getAccountEpoch())
    await otherAccountBinds()
    expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
    server.offline = false
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt')

    if (action === 'replay') await replayQueue()
    else if (action === 'reopen') expect(await openHeldNoteRecords()).toBe('not-ready')
    else expect(await note.saveOverQueued()).toBe(false)

    // No key of this account is left, so none is tried on its text.
    expect(decrypt).not.toHaveBeenCalled()
    expect(hooks.opened.map((opened) => opened.kind)).toContain('not-ready')
    expect(hooks.opened.map((opened) => opened.kind)).not.toContain('unreadable')
    expect(await getAll(queueGuard())).toEqual([row])
    expect(await serverText(note.account, note.collection, note.item.uid)).toBe(BASE.content)
    await expectOtherAccountUntouched()
  })

  /** The server answers a replay so that the edit is held as the note's text: its notebook is read-only, or gone. */
  function refuseReplay(how: string, collectionUid: string) {
    server.offline = false
    if (how === 'read-only') server.readOnly.add(collectionUid)
    else {
      EtebaseRequest.default = (url: string, options: any) => (
        String(options?.method ?? 'get').toLowerCase() === 'get' && new URL(url).pathname.endsWith(`/collection/${collectionUid}/`)
          ? respond(404, { code: 'not_found', detail: 'Synthetic: gone' })
          : server.handle(url, options)
      )
    }
  }

  it.each([['read-only', 'retry-exhausted'], ['gone', 'target-missing']])('holds an edit whose notebook is %s with its ciphertext unchanged when the other account binds before it is sealed as note text', async (how, reason) => {
    const note = await queuedNote()
    refuseReplay(how, note.collection.uid)
    hooks.before.sealQueuePayload = () => otherAccountBinds()

    await replayQueue()

    expect(hooks.before.sealQueuePayload).toBeUndefined()
    expect(await getAll(queueGuard())).toMatchObject([{ id: note.row.id, held: reason, sealed: note.row.sealed }])
    await expectOtherAccountUntouched()
  })

  describe('with no other account, as before', () => {
    it('queues a save and a save over it, from a cold cache too', async () => {
      const note = await openNote()
      await cleared()
      await forgetPage()

      expect(await note.save()).toBe(true)
      expect((await queuedText()).payload.body.content).toBe(DRAFT.content)
      expect(await note.saveOverQueued()).toBe(true)

      const { row, payload } = await queuedText()
      expect([row.rev, payload.body.content]).toEqual([2, NEWER.content])
      expect((await stored('items')).map((item) => item.itemUid)).toEqual([note.item.uid])
    })

    it('reopens a held offline edit as note text', async () => {
      const note = await queuedNote()
      expect(await casStub(note.row.id, note.row.rev, { held: 'base-changed' }, queueGuard())).toBe(true)

      expect(await openHeldNoteRecords()).toMatchObject([{ draft: DRAFT }])

      expect((await queuedText()).payload).toMatchObject({ v: 2, body: { content: DRAFT.content } })
    })

    it.each([['read-only', 'retry-exhausted'], ['gone', 'target-missing']])('holds an edit whose notebook is %s as note text', async (how, reason) => {
      const note = await queuedNote()
      refuseReplay(how, note.collection.uid)

      await replayQueue()

      const { row, payload } = await queuedText()
      expect([row.held, payload.v, payload.body.content]).toEqual([reason, 2, DRAFT.content])
    })
  })
})

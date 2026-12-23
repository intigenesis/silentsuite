// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// While set, the stores' reads of a note's outstanding queue entries fail, as an unreadable queue does.
const queueFault = vi.hoisted(() => ({ outstandingUnreadable: false }))
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return {
    ...actual,
    readOutstanding: async (...args: Parameters<typeof actual.readOutstanding>) => {
      if (queueFault.outstandingUnreadable) throw new Error('Queue read failed')
      return actual.readOutstanding(...args)
    },
  }
})

import {
  _resetForTests as resetOfflineQueue,
  casStub,
  getAll,
  getHeldCount,
  getPendingCount,
  replay,
} from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache, sealedPayloadDigest } from '@/app/lib/data-cache'
import { serializeContact } from '@silentsuite/core'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import {
  _resetDeletedNotebooksForTests,
  _settleDeletedNotebookReconcileForTests,
  isNotebookKnownDeleted,
  openHeldNoteRecords,
  useEtebaseStore,
  writeHeldNoteRecord,
} from '../use-etebase-store'
import * as noteStore from '../use-note-store'
import {
  getHeldNoteDraft,
  registerNoteEditor,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useContactStore } from '../use-contact-store'
import { useContactListStore } from '../use-contact-list-store'
import { useAuthStore } from '../use-auth-store'
import {
  EtebaseRequest,
  FINGERPRINT,
  deleteDatabase,
  installContactAccount,
  installNoteAccount,
  makeSavedContact,
  makeSavedNote,
  queueGuard,
  respond,
  serverText,
} from './web744-sdk-fixture'
import { SharingServer, openRecordPayload } from './read-only-sharing-server'

// A member's offline edit of a note in a shared notebook waits in the queue; the owner makes the
// notebook read-only before it replays. The replay's write is refused with 403. The edit is held at
// once as this note's held text (no retry spent, nothing sent again), comes back in this page, and
// waits for Save as a copy, Discard, or a Retry once write access is back.

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title'
const BASE_BODY = 'Base body'
const DRAFT_TITLE = 'Title typed offline'
const DRAFT_BODY = 'First text typed offline'
const LATER_BODY = 'Later text typed offline on the first'
const TYPED_AFTER = 'Typed in the editor after the offline edit'
const SHARED = 'Shared notebook'
const OWN = 'Own notebook'

describe('an offline note edit replayed after its notebook turned read-only', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  const unregister: (() => void)[] = []

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    await _resetDeletedNotebooksForTests()
    toastMock.showErrorToast.mockReset()
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(async () => {
    queueFault.outstandingUnreadable = false
    while (unregister.length > 0) unregister.pop()!()
    await _resetDeletedNotebooksForTests()
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
    useContactStore.setState({ contacts: [] } as any)
  })

  function listNotebooks(shared: any, own: any, sharedAccess: number) {
    useNotebookStore.setState({
      activeListId: 'all',
      lists: [
        { id: shared.uid, name: SHARED, color: '#fff', visible: true, accessLevel: sharedAccess },
        { id: own.uid, name: OWN, color: '#fff', visible: true, accessLevel: 2 },
      ],
    } as any)
  }

  async function openSharedNote() {
    const { account, collection: shared, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(shared, [item])
    const own = await account.getCollectionManager().create('etebase.md.note', { name: OWN, mtime: 1 }, '')
    own.encryptedCollection.__markSaved()
    server.seed(own, [])
    installNoteAccount(account, shared, item)
    const { collections } = useEtebaseStore.getState()
    useEtebaseStore.setState({ collections: { ...collections, notes: [shared, own] } } as any)
    listNotebooks(shared, own, 2)
    const at = new Date(1000)
    const row = { id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: shared.uid, created_at: at, updated_at: at, revision: item.etag }
    useNoteStore.setState({ notes: [row] } as any)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, shared, own, item, row, base }
  }

  /** Two edits saved while offline, the second typed on the first, as the editor's lineage does. */
  async function editOffline(id: string, base: any) {
    server.offline = true
    const first = await useNoteStore.getState().updateNote(id, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })
    const later = await useNoteStore.getState().updateNote(id, { title: DRAFT_TITLE, content: LATER_BODY }, {
      base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null },
    })
    server.offline = false
    // Precondition: both were accepted as one queued v1 record, the second replacing the first.
    expect([first, later]).toEqual([true, true])
    const [record] = await getAll(queueGuard())
    const payload = await openRecordPayload(record, FINGERPRINT)
    expect(payload).toMatchObject({ v: 1, body: { content: LATER_BODY } })
    expect(payload.prior).toHaveLength(1)
    return { record: record!, payload }
  }

  async function replayQueue() {
    const guard = queueGuard()
    const results = await replay(
      (queued, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(queued, guard, checkpoint),
      guard,
    )
    return results.map((result) => ({ success: result.success, error: result.error ?? null }))
  }

  async function records() {
    const all = await getAll(queueGuard())
    return Promise.all(all.map(async (record) => ({ record, payload: await openRecordPayload(record, FINGERPRINT) })))
  }

  async function counts() {
    const guard = queueGuard()
    return { pending: await getPendingCount(guard), held: await getHeldCount(guard) }
  }

  /** The banner's Retry (PendingSyncBanner.tsx handleRetryHeld) on the note's record. */
  async function retryHeld() {
    const [{ record }] = await records()
    expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    return replayQueue()
  }

  /** A mounted editor of the note, as page.tsx registers it, with its lineage base. */
  function mountEditor(id: string, clean: boolean, base: any) {
    const lineage = { base }
    unregister.push(registerNoteEditor(id, {
      periodGen: () => 0,
      isClean: () => clean,
      chainIdle: () => true,
      base: () => lineage.base,
      draft: () => ({ title: DRAFT_TITLE, content: clean ? LATER_BODY : TYPED_AFTER }),
      rebase: (from, to) => {
        if (lineage.base !== from) return false
        lineage.base = to
        return true
      },
      flushAndWait: async () => {},
    }))
    return lineage
  }

  /** The editor's next save of its typing, and its settle (page.tsx flush). */
  async function editorSaves(id: string, base: any) {
    let refusedWith: string | null = null
    const draft = { title: DRAFT_TITLE, content: TYPED_AFTER }
    const saved = await useNoteStore.getState().updateNote(id, draft, { base, onRefused: (reason) => { refusedWith = reason ?? 'unproved' } })
    if (!saved) noteStore.holdNoteDraft(id, { draft, base, failed: (refusedWith as any) ?? 'error' })
    await settleNoteTextForCount()
    return { saved, refusedWith }
  }

  const sharedAccess = (uid: string) => useNotebookStore.getState().lists.find((list) => list.id === uid)?.accessLevel

  it('T6: holds the refused edit at once, with no retry spent, as this note\'s held text with the same body, base and prior', async () => {
    const { account, shared, item, base } = await openSharedNote()
    const queued = await editOffline(item.uid, base)
    server.readOnly.add(shared.uid)

    const results = await replayQueue()

    expect(results).toEqual([{ success: false, error: expect.any(String) }])
    expect(server.writes().map((request) => request.status)).toEqual([403])
    const [{ record, payload }] = await records()
    expect(record.id).toBe(queued.record.id)
    expect(record.held).toBe('retry-exhausted')
    expect(record.retryCount).toBe(0)
    expect(payload).toEqual({ v: 2, kind: 'note', body: queued.payload.body, base: queued.payload.base, prior: queued.payload.prior })
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    // Held: a later replay sends nothing.
    await replayQueue()
    expect(server.writes()).toHaveLength(1)
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })

  it('T7: brings the held text back into this page, refused as read-only, for a clean open editor and after a page start', async () => {
    const { shared, own, item, row, base } = await openSharedNote()
    await editOffline(item.uid, base)
    mountEditor(item.uid, true, { title: DRAFT_TITLE, content: LATER_BODY, revision: null })
    server.readOnly.add(shared.uid)
    const gen = useNoteStore.getState().heldTextReopenGen

    await replayQueue()

    expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: { title: DRAFT_TITLE, content: LATER_BODY }, failed: 'read-only' })
    // The open editor is remounted on it.
    expect(useNoteStore.getState().heldTextReopenedNotes).toEqual({ [item.uid]: 1 })
    // Only that note's editor: the page-start generation, which remounts any open editor, stays.
    expect(useNoteStore.getState().heldTextReopenGen).toBe(gen)
    // The notebook list is read again: the note turns read-only without a sync.
    await _settleDeletedNotebookReconcileForTests()
    expect(sharedAccess(shared.uid)).toBe(0)
    expect(sharedAccess(own.uid)).toBe(2)
    expect(useNoteStore.getState().canWriteNote(row as any)).toBe(false)
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
    // A page start reopens it too, as held text.
    const reopened = await openHeldNoteRecords()
    expect(reopened === 'not-ready' ? reopened : reopened.map((record) => [record.itemUid, record.draft.content])).toEqual([[item.uid, LATER_BODY]])
    // Save as a copy into a notebook the member can write to lands it there and releases the record.
    const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, own.uid)
    // The result names the notebook the copy went to, which the page adds to a narrowed list.
    expect(copied).toEqual({ kind: 'copied', id: expect.any(String), notebookId: own.uid })
    expect(await serverText(useEtebaseStore.getState().account, own, (copied as any).id)).toBe(LATER_BODY)
    await settleNoteTextForCount()
    expect(await records()).toEqual([])
  })

  it('T8: leaves an open editor with newer typing alone; its next save is refused as read-only and stored in the record', async () => {
    const { account, shared, item, base } = await openSharedNote()
    const queued = await editOffline(item.uid, base)
    const lineage = mountEditor(item.uid, false, { title: DRAFT_TITLE, content: LATER_BODY, revision: null })
    server.readOnly.add(shared.uid)
    const gen = useNoteStore.getState().heldTextReopenGen

    await replayQueue()

    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    expect(useNoteStore.getState().heldTextReopenGen).toBe(gen)
    const [{ record, payload }] = await records()
    expect([record.held, payload.v, payload.body.content]).toEqual(['retry-exhausted', 2, LATER_BODY])
    // Its typing was on the record's text: it goes on from the record's base, and names that text as replaced on it.
    expect(lineage.base).toEqual({
      title: '', content: '', revision: queued.payload.base.revision, digestOnly: queued.payload.base.digest,
      prior: [...queued.payload.prior, await sealedPayloadDigest(['note', DRAFT_TITLE, LATER_BODY])],
    })

    // The list shows the notebook read-only before the editor's next save, as the reconcile makes it.
    await _settleDeletedNotebookReconcileForTests()
    const next = await editorSaves(item.uid, lineage.base)

    expect(next).toEqual({ saved: false, refusedWith: 'read-only' })
    expect(server.writes().map((request) => request.status)).toEqual([403])
    const [after] = await records()
    expect(after!.record.id).toBe(record.id)
    expect([after!.record.held, after!.payload.v, after!.payload.body.content]).toEqual(['retry-exhausted', 2, TYPED_AFTER])
    expect(after!.payload.base).toEqual(queued.payload.base)
    expect(after!.payload.prior).toEqual(lineage.base.prior)
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })

  it('T8: never replaces the record with typing on other text', async () => {
    const { shared, item, base } = await openSharedNote()
    await editOffline(item.uid, base)
    // The editor took the server's text after the offline edit, and typed on that.
    const lineage = mountEditor(item.uid, false, base)
    server.readOnly.add(shared.uid)

    await replayQueue()
    expect(lineage.base).toBe(base)
    await _settleDeletedNotebookReconcileForTests()
    const next = await editorSaves(item.uid, lineage.base)

    expect(next).toEqual({ saved: false, refusedWith: 'read-only' })
    const [{ record, payload }] = await records()
    expect([record.held, payload.v, payload.body.content]).toEqual(['retry-exhausted', 2, LATER_BODY])
  })

  it('T9: Retry while read-only holds it again at once; Retry once write access is back lands it', async () => {
    const { account, shared, own, item, row, base } = await openSharedNote()
    await editOffline(item.uid, base)
    server.readOnly.add(shared.uid)
    await replayQueue()

    const whileReadOnly = await retryHeld()

    expect(whileReadOnly).toEqual([{ success: false, error: expect.any(String) }])
    expect(server.writes().map((request) => request.status)).toEqual([403, 403])
    const [held] = await records()
    expect([held!.record.held, held!.record.retryCount, held!.payload.v, held!.payload.body.content]).toEqual(['retry-exhausted', 0, 2, LATER_BODY])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)

    server.readOnly.delete(shared.uid)
    listNotebooks(shared, own, 2)
    const afterAccess = await retryHeld()

    expect(afterAccess).toEqual([{ success: true, error: null }])
    expect(await serverText(account, shared, item.uid)).toBe(LATER_BODY)
    expect(await records()).toEqual([])
    // Each Retry was the user's: nothing was sent without one.
    expect(server.writes().map((request) => request.status)).toEqual([403, 403, 200])
    expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([row.id])
  })

  it('T10: control: a contact favorite refused with 403 is retried as before', async () => {
    const uid = 'vcard-uid-n271'
    const at = new Date(1000)
    const vcard = serializeContact({
      id: uid, uid, displayName: 'Person', name: { prefix: '', given: 'Person', family: '', suffix: '' },
      phones: [], emails: [], addresses: [], organization: '', title: '', notes: '', birthday: null,
      photoUrl: null, categories: [], favorite: false, created_at: at, updated_at: at,
    } as any)
    const probe = await makeSavedContact('')
    const item = await probe.account.getCollectionManager().getItemManager(probe.collection).create({ mtime: 1 }, vcard)
    item.encryptedItem.__markSaved()
    server.seed(probe.collection, [item])
    installContactAccount(probe.account, probe.collection, item)
    useContactListStore.setState({ lists: [{ id: probe.collection.uid, name: 'Address book', color: '#fff', visible: true, accessLevel: 2 }], activeListId: 'all' } as any)
    useContactStore.setState({ contacts: [{ ...(await import('@silentsuite/core')).deserializeContact(vcard), id: item.uid, listId: probe.collection.uid, revision: item.etag }] } as any)
    server.offline = true
    await useContactStore.getState().setContactFavorite(item.uid, true)
    server.offline = false
    // Only what replay sends counts: the offline attempt never reached the server.
    server.requests = []
    server.readOnly.add(probe.collection.uid)

    await replayQueue()

    const [{ record, payload }] = await records()
    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect([record.held ?? null, record.retryCount, payload.kind]).toEqual([null, 1, 'favorite'])
  })

  it('T11: the single-record reopen is bound to the record id and revision; another changes nothing', async () => {
    const first = await openSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await writeHeldNoteRecord(first.item.uid, first.shared.uid, draft, first.base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const gen = useNoteStore.getState().heldTextReopenGen

    await noteStore.heldNoteRecordReadOnly('another-note-uid', ref)
    await noteStore.heldNoteRecordReadOnly(first.item.uid, { id: 'another-record-id', rev: ref.rev })
    await noteStore.heldNoteRecordReadOnly(first.item.uid, { id: ref.id, rev: ref.rev + 1 })

    expect(getHeldNoteDraft(first.item.uid)).toBeUndefined()
    expect(getHeldNoteDraft('another-note-uid')).toBeUndefined()
    expect(useNoteStore.getState().heldTextReopenedNotes).toEqual({})

    await noteStore.heldNoteRecordReadOnly(first.item.uid, ref)
    expect(getHeldNoteDraft(first.item.uid)).toMatchObject({ draft, failed: 'read-only' })
    expect(useNoteStore.getState().heldTextReopenedNotes).toEqual({ [first.item.uid]: 1 })
    expect(useNoteStore.getState().heldTextReopenGen).toBe(gen)
  })

  it('T12: control: a 403 whose fresh read finds the notebook writable, or fails, is retried as before', async () => {
    const { shared, item, base } = await openSharedNote()
    await editOffline(item.uid, base)
    server.writeDenied.add(shared.uid)

    await replayQueue()
    let [{ record, payload }] = await records()
    expect([record.held ?? null, record.retryCount, payload.v]).toEqual([null, 1, 1])

    server.writeDenied.delete(shared.uid)
    server.readOnly.add(shared.uid)
    server.onRefusedWrite = async () => { server.failingReads.add(shared.uid) }
    await replayQueue()
    ;[{ record, payload }] = await records()
    expect([record.held ?? null, record.retryCount, payload.v]).toEqual([null, 2, 1])
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    // Precondition of this half: the notebook was read again after the 403, and that read failed.
    expect(server.requests.filter((request) => request.status === 500)).toHaveLength(1)
  })

  it.each(['writes', 'share'] as const)('T12: control: a 403 the hosted plan limit answers (%s) stays queued, never held as read-only', async (limit) => {
    const { shared, item, base } = await openSharedNote()
    const queued = await editOffline(item.uid, base)
    server.hostedLimited.set(shared.uid, limit)

    await replayQueue()

    // Still the queued edit, as it was: not held, not rewritten, and pending with no retry spent, as
    // the queue runner keeps an edit a plan limit refused (the 403 reaches it unchanged).
    const [{ record, payload }] = await records()
    expect([record.id, record.held ?? null, record.retryCount ?? 0, payload]).toEqual([queued.record.id, null, 0, queued.payload])
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    // Precondition: 'writes' refuses the write and the notebook then reads as before; on a limited
    // share the replay's read of the notebook is refused already, and nothing is written.
    const reads = server.requests.filter((request) => request.method === 'get' && request.path.endsWith(`collection/${shared.uid}`))
    expect(server.writes().map((request) => request.status)).toEqual(limit === 'writes' ? [403] : [])
    expect(reads.at(-1)?.status).toBe(limit === 'writes' ? 200 : 403)
  })

  it('T12: a notebook read after the 403 that is refused as a revoked token is reaches the queue runner as that refusal, as a write\'s own 401 does (#1267)', async () => {
    const { shared, item, base } = await openSharedNote()
    const queued = await editOffline(item.uid, base)
    server.readOnly.add(shared.uid)
    let writeRefused = false
    server.onRefusedWrite = async () => { writeRefused = true }
    EtebaseRequest.default = async (url: string, options: any) => {
      const method = String(options?.method ?? 'get').toLowerCase()
      const path = new URL(url).pathname.replace(/\/$/, '')
      if (writeRefused && method === 'get' && path.endsWith(`collection/${shared.uid}`)) return respond(401, { detail: 'Invalid token.' })
      return server.handle(url, options)
    }
    // What the replay throws reaches the sync store, which ends the session on a 401 (use-sync-store.ts replay).
    const thrown: unknown[] = []
    const guard = queueGuard()
    await replay(async (entry, checkpoint) => {
      try {
        return await useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint)
      } catch (err) {
        thrown.push(err)
        throw err
      }
    }, guard)

    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(thrown).toEqual([expect.objectContaining({ name: 'UnauthorizedError' })])
    // Not held as read-only: the queued edit stays as it was.
    const [{ record, payload }] = await records()
    expect([record.id, record.held ?? null, payload]).toEqual([queued.record.id, null, queued.payload])
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
  })

  it('T13: control: a record that moved on before the refused edit is held is not rewritten', async () => {
    const { shared, item, base } = await openSharedNote()
    const queued = await editOffline(item.uid, base)
    server.readOnly.add(shared.uid)
    // A successor replaces the record while the refused write is on its way.
    server.onRefusedWrite = async () => {
      expect(await casStub(queued.record.id, queued.record.rev, { retryCount: 0 }, queueGuard())).toBe(true)
    }

    await replayQueue()

    const [{ record, payload }] = await records()
    expect(record.rev).toBe((queued.record.rev as number) + 1)
    expect([record.held ?? null, record.retryCount]).toEqual([null, 0])
    expect(payload).toEqual(queued.payload)
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
  })

  describe('T15: an editor opened on the outstanding offline edit, which replay then holds as read-only', () => {
    /** The edit queued, a clean editor of it open and obliged (T2), then replay holds it as read-only. */
    async function obligedEditorTakesIn(options: { queueUnreadable?: boolean } = {}) {
      const setup = await openSharedNote()
      await editOffline(setup.item.uid, setup.base)
      mountEditor(setup.item.uid, true, { title: DRAFT_TITLE, content: LATER_BODY, revision: null })
      await noteStore.observeNoteCustody(setup.item.uid)
      const obligation = noteStore.getNoteObligation(setup.item.uid)
      expect(obligation).toBeDefined()
      server.readOnly.add(setup.shared.uid)
      // From the refused write on, the queue cannot be read for the note's outstanding entries.
      if (options.queueUnreadable) server.onRefusedWrite = async () => { queueFault.outstandingUnreadable = true }

      expect(await replayQueue()).toEqual([{ success: false, error: expect.any(String) }])
      queueFault.outstandingUnreadable = false
      await _settleDeletedNotebookReconcileForTests()

      // Taken in: the text goes on from the record's base, the revision the queued edit was typed on.
      const held = getHeldNoteDraft(setup.item.uid)!
      expect(held).toMatchObject({ draft: { title: DRAFT_TITLE, content: LATER_BODY }, failed: 'read-only', base: { revision: setup.item.etag, digestOnly: expect.any(String) } })
      expect(server.writes().map((request) => request.status)).toEqual([403])
      return { ...setup, held, obligation: obligation! }
    }

    it('the take-in releases the obligation the queued edit owed; with write access back the save lands at the record\'s base revision', async () => {
      const { account, shared, own, item, held } = await obligedEditorTakesIn()

      expect(noteStore.getNoteObligation(item.uid)).toBeUndefined()

      // Write access back: the editor's save of the held text, with the obligation it captures now (page.tsx flush).
      server.readOnly.delete(shared.uid)
      listNotebooks(shared, own, 2)
      let refusedWith: string | null = null
      const saved = await useNoteStore.getState().updateNote(item.uid, held.draft, {
        base: held.base,
        obligation: noteStore.getNoteObligation(item.uid),
        onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
      })
      expect([saved, refusedWith]).toEqual([true, null])
      expect(server.writes().map((request) => request.status)).toEqual([403, 200])
      expect(await serverText(account, shared, item.uid)).toBe(LATER_BODY)
    })

    it('control: a queue the take-in cannot read keeps the obligation', async () => {
      const { item, obligation } = await obligedEditorTakesIn({ queueUnreadable: true })

      expect(noteStore.getNoteObligation(item.uid)).toBe(obligation)
    })
  })

  describe('T14: whether a Save as a copy of the held text may already be on the server', () => {
    /** The note's offline edit, held as read-only by replay in its record, with the list showing the notebook read-only. */
    async function heldReadOnly() {
      const setup = await openSharedNote()
      await editOffline(setup.item.uid, setup.base)
      server.readOnly.add(setup.shared.uid)
      await replayQueue()
      await _settleDeletedNotebookReconcileForTests()
      expect(getHeldNoteDraft(setup.item.uid)).toMatchObject({ failed: 'read-only' })
      expect(sharedAccess(setup.shared.uid)).toBe(0)
      expect(await records()).toHaveLength(1)
      expect(server.writes().map((request) => request.status)).toEqual([403])
      return setup
    }

    it('no: the Free note limit refuses the copy here, before anything is prepared or sent', async () => {
      const { own, item } = await heldReadOnly()
      const at = new Date(1000)
      const ownRows = Array.from({ length: 10 }, (_, i) => ({ id: `own-note-${i}`, uid: `own-note-${i}`, title: 'Own', content: '', notebookId: own.uid, created_at: at, updated_at: at, revision: `rev-${i}` }))
      useNoteStore.setState((state) => ({ notes: [...state.notes, ...ownRows] }) as any)
      useAuthStore.setState({ hostedPlan: 'free' } as any)
      try {
        expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, own.uid)).toEqual({ kind: 'failed', reason: 'note-limit' })
      } finally {
        useAuthStore.setState({ hostedPlan: null } as any)
      }
      await settleNoteTextForCount()

      expect(server.writes().map((request) => request.status)).toEqual([403])
      const [{ payload }] = await records()
      expect(payload.copy).toBeUndefined()
      expect(noteStore.noteCopyMayHaveLanded(item.uid)).toBe(false)
    })

    it('yes: the server refuses the copy for the hosted plan after its item went into the held record', async () => {
      const { own, item } = await heldReadOnly()
      server.hostedLimited.set(own.uid, 'writes')

      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, own.uid)).toMatchObject({ kind: 'failed' })
      await settleNoteTextForCount()

      // The copy's write reached the server and was refused; the record kept the item, so another tab or a reload can send it.
      expect(server.writes().map((request) => request.status)).toEqual([403, 403])
      const [{ payload }] = await records()
      expect(payload.copy).toMatchObject({ uid: expect.any(String) })
      expect(noteStore.noteCopyMayHaveLanded(item.uid)).toBe(true)
    })

    it('yes, until the held text is released: an attempt that may have landed, dropped once its notebook is no longer offered', async () => {
      const { shared, own, item } = await heldReadOnly()
      // The copy lands in the member's own notebook, but its response is lost.
      let lose = true
      EtebaseRequest.default = async (url: string, options: any) => {
        const response = await server.handle(url, options)
        if (lose && String(options?.method).toLowerCase() === 'post' && url.includes(own.uid) && url.includes('item/transaction')) {
          lose = false
          throw new TypeError('Network request failed')
        }
        return response
      }
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, own.uid)).toEqual({ kind: 'failed', reason: 'unconfirmed' })
      await settleNoteTextForCount()
      expect(lose).toBe(false)
      expect(noteStore.noteCopyMayHaveLanded(item.uid)).toBe(true)

      // That notebook is hidden from the list: the next Save as a copy drops the attempt and goes to the
      // note's own notebook, which is read-only, so nothing is sent.
      useNotebookStore.setState((state) => ({
        lists: state.lists.map((list) => (list.id === own.uid ? { ...list, visible: false } : list)),
      }) as any)
      const writesBefore = server.writes().length
      expect(await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!)).toEqual({ kind: 'failed', reason: 'read-only' })
      await settleNoteTextForCount()
      expect(server.writes()).toHaveLength(writesBefore)
      expect(noteStore.getNoteCopyNotebook(item.uid)).toBeUndefined()
      expect(sharedAccess(shared.uid)).toBe(0)

      expect(noteStore.noteCopyMayHaveLanded(item.uid)).toBe(true)
      noteStore.releaseHeldNoteDraft(item.uid)
      expect(noteStore.noteCopyMayHaveLanded(item.uid)).toBe(false)
    })
  })
})

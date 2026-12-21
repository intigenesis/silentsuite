// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markDisplayOnlyNotebook, recordNotebookListSource } from '@/app/lib/display-only-notebooks'
import { _resetForTests as resetOfflineQueue, getAll, getHeldCount, getPendingCount } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
// Ending the session needs the auth store's sign-in state; here it only records that it was asked to.
const refusalMock = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async () => true) }))
vi.mock('@/app/lib/sync-session-refusal', async (importOriginal) => ({ ...await importOriginal<object>(), ...refusalMock }))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import {
  _resetDeletedNotebooksForTests,
  _settleDeletedNotebookReconcileForTests,
  isNotebookKnownDeleted,
  useEtebaseStore,
} from '../use-etebase-store'
import { holdNoteDraft, resetNoteLifecycle, settleNoteTextForCount, useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { EtebaseRequest, FINGERPRINT, deleteDatabase, installNoteAccount, makeSavedNote, queueGuard, respond, serverText } from './web744-sdk-fixture'
import { SharingServer, openRecordPayload } from './read-only-sharing-server'

// The owner of a shared notebook makes it read-only for this member while the member's save is on
// its way. The server refuses the write with 403. The save is refused with that reason, the text is
// held, nothing is queued, and the notebook list is read again.

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title'
const BASE_BODY = 'Base body'
const DRAFT_TITLE = 'Title typed by the member'
const DRAFT_BODY = 'Text typed by the member after the base'
const SHARED = 'Shared notebook'
const OWN = 'Own notebook'
const TRY_AGAIN = 'Failed to save note. Please try again.'

describe('a note save refused because this account can no longer edit its notebook', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  let online = true

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    await _resetDeletedNotebooksForTests()
    toastMock.showErrorToast.mockReset()
    refusalMock.endSessionOnSyncRefusal.mockClear()
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    online = true
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => online })
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(async () => {
    await _resetDeletedNotebooksForTests()
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    recordNotebookListSource([])
    useNoteStore.setState({ notes: [] })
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

  /** A saved note in a notebook shared with this member (writable), plus the member's own notebook. */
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

  /** The editor's save and its settle (page.tsx flush): text not accepted is held with the reason given. */
  async function editorSave(id: string, base: any, capture: { obligation?: object } = {}) {
    let refusedWith: string | null = null
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const saved = await useNoteStore.getState().updateNote(id, draft, {
      base,
      ...capture,
      onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
    })
    if (!saved) holdNoteDraft(id, { draft, base, failed: (refusedWith as any) ?? 'error' })
    await settleNoteTextForCount()
    return { saved, refusedWith }
  }

  /** The editor's save, with the owner's change made while its write is on its way. */
  async function saveWhileOwnerChanges(id: string, base: any, change: () => Promise<void> | void) {
    const gate = server.holdNextWrite()
    const saving = editorSave(id, base)
    await gate.arrived
    await change()
    gate.release()
    return saving
  }

  async function counts() {
    const guard = queueGuard()
    return { pending: await getPendingCount(guard), held: await getHeldCount(guard) }
  }

  async function records() {
    const all = await getAll(queueGuard())
    return Promise.all(all.map(async (record) => {
      const payload = await openRecordPayload(record, FINGERPRINT)
      return { held: record.held ?? null, retryCount: record.retryCount, v: payload?.v ?? null, body: payload?.body?.content ?? null }
    }))
  }

  const sharedAccess = (uid: string) => useNotebookStore.getState().lists.find((list) => list.id === uid)?.accessLevel

  it('T1: refuses a save on its way when the notebook turns read-only, with that reason, no toast and nothing queued', async () => {
    const { account, shared, item, base } = await openSharedNote()
    const gate = server.holdNextWrite()
    const saving = editorSave(item.uid, base)
    await gate.arrived
    // Precondition: the member could write when the save started.
    expect(sharedAccess(shared.uid)).toBe(2)
    server.readOnly.add(shared.uid)
    gate.release()

    const { saved, refusedWith } = await saving

    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(saved).toBe(false)
    expect(refusedWith).toBe('read-only')
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    // Held as this note's text, which waits for an action; nothing is queued to replay.
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(await records()).toEqual([{ held: 'retry-exhausted', retryCount: 0, v: 2, body: DRAFT_BODY }])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })

  it('T1: refuses it as read-only and queues nothing even when the browser goes offline as the 403 arrives', async () => {
    const { shared, item, base } = await openSharedNote()
    server.onRefusedWrite = async () => { online = false }

    const { saved, refusedWith } = await saveWhileOwnerChanges(item.uid, base, () => { server.readOnly.add(shared.uid) })

    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(saved).toBe(false)
    expect(refusedWith).toBe('read-only')
    expect(await counts()).toEqual({ pending: 0, held: 1 })
  })

  it('T2: keeps the failed save, with its message, for a 403 whose fresh read finds the notebook writable', async () => {
    const { shared, item, base } = await openSharedNote()
    server.writeDenied.add(shared.uid)

    const { saved, refusedWith } = await editorSave(item.uid, base)
    await _settleDeletedNotebookReconcileForTests()

    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(saved).toBe(false)
    expect(refusedWith).toBeNull()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(TRY_AGAIN)
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(sharedAccess(shared.uid)).toBe(2)
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
  })

  it.each(['writes', 'share'] as const)('T2: keeps the failed save for a 403 the hosted plan limit answers (%s), never calling it read-only', async (limit) => {
    const { shared, item, base } = await openSharedNote()
    server.hostedLimited.set(shared.uid, limit)

    const { saved, refusedWith } = await editorSave(item.uid, base)
    await _settleDeletedNotebookReconcileForTests()

    // 'writes' refuses the write, and the notebook, read before it, is read again after it. On a
    // limited share the read before the write is refused already: nothing is written, and that
    // read is not sent again.
    const reads = server.requests.filter((request) => request.method === 'get' && request.path.endsWith(`collection/${shared.uid}`))
    expect(server.writes().map((request) => request.status)).toEqual(limit === 'writes' ? [403] : [])
    expect(reads.map((request) => request.status)).toEqual(limit === 'writes' ? [200, 200] : [403])
    expect(saved).toBe(false)
    expect(refusedWith).toBeNull()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(TRY_AGAIN)
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(sharedAccess(shared.uid)).toBe(2)
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
  })

  it('T2: never queues a 403 for replay, even when the browser goes offline as it arrives', async () => {
    const { shared, item, base } = await openSharedNote()
    server.writeDenied.add(shared.uid)
    server.onRefusedWrite = async () => { online = false }

    const { saved, refusedWith } = await editorSave(item.uid, base)

    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(saved).toBe(false)
    expect(refusedWith).toBeNull()
    // Queued, it would only replay into the same 403; it is held as failed text instead.
    expect(await counts()).toEqual({ pending: 0, held: 1 })
  })

  it('T3: keeps the failed save when the fresh read after the 403 fails, never calling it read-only', async () => {
    const { shared, item, base } = await openSharedNote()
    server.onRefusedWrite = async () => { server.failingReads.add(shared.uid) }

    const { saved, refusedWith } = await saveWhileOwnerChanges(item.uid, base, () => { server.readOnly.add(shared.uid) })
    await _settleDeletedNotebookReconcileForTests()

    expect(server.requests.filter((request) => request.status === 500)).toHaveLength(1)
    expect(saved).toBe(false)
    expect(refusedWith).toBeNull()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(TRY_AGAIN)
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(sharedAccess(shared.uid)).toBe(2)
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
  })

  it('T3: keeps the failed save when the fresh read after the 403 is refused with 403 itself, never calling it read-only', async () => {
    const { shared, item, base } = await openSharedNote()
    // The write is refused, then the notebook's read too, as a hosted plan limit refuses both.
    server.onRefusedWrite = async () => { server.hostedLimited.set(shared.uid, 'share') }

    const { saved, refusedWith } = await saveWhileOwnerChanges(item.uid, base, () => { server.readOnly.add(shared.uid) })
    await _settleDeletedNotebookReconcileForTests()

    // Precondition: the notebook was read again after the refused write, and that read was refused.
    const reads = server.requests.filter((request) => request.method === 'get' && request.path.endsWith(`collection/${shared.uid}`))
    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(reads.at(-1)?.status).toBe(403)
    expect(saved).toBe(false)
    expect(refusedWith).toBeNull()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(TRY_AGAIN)
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
  })

  it('T3: ends the session, keeping the text with no message to try again, when the fresh read after the 403 is refused as a revoked token is (#1267)', async () => {
    const { account, shared, item, base } = await openSharedNote()
    server.writeDenied.add(shared.uid)
    let writeRefused = false
    server.onRefusedWrite = async () => { writeRefused = true }
    // After the refused write, the notebook's read is refused as a revoked session token is.
    let refusedReads = 0
    EtebaseRequest.default = async (url: string, options: any) => {
      const method = String(options?.method ?? 'get').toLowerCase()
      const path = new URL(url).pathname.replace(/\/$/, '')
      if (writeRefused && method === 'get' && path.endsWith(`collection/${shared.uid}`)) {
        refusedReads++
        return respond(401, { detail: 'Invalid token.' })
      }
      return server.handle(url, options)
    }

    const { saved, refusedWith } = await editorSave(item.uid, base)

    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(refusedReads).toBe(1)
    expect([saved, refusedWith]).toEqual([false, null])
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect(refusalMock.endSessionOnSyncRefusal).toHaveBeenCalledWith(expect.objectContaining({ name: 'UnauthorizedError' }))
    // The text is kept in its record; nothing is queued to replay.
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
  })

  it('T3: refuses as notebook-deleted when the fresh read after the 403 finds the notebook deleted', async () => {
    const { account, shared, item, base } = await openSharedNote()
    server.onRefusedWrite = async () => {
      const gone = await account.getCollectionManager().fetch(shared.uid)
      gone.delete()
      server.replaceCollection(gone)
    }

    const { saved, refusedWith } = await saveWhileOwnerChanges(item.uid, base, () => { server.readOnly.add(shared.uid) })

    expect(saved).toBe(false)
    expect(refusedWith).toBe('notebook-deleted')
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect(isNotebookKnownDeleted(shared.uid)).toBe(true)
  })

  it('T3: refuses as notebook-deleted when the fresh read after the 403 can no longer read the notebook', async () => {
    const { shared, item, base } = await openSharedNote()
    server.onRefusedWrite = async () => { server.unreadable.add(shared.uid) }

    const { saved, refusedWith } = await saveWhileOwnerChanges(item.uid, base, () => { server.readOnly.add(shared.uid) })

    expect(saved).toBe(false)
    expect(refusedWith).toBe('notebook-deleted')
    expect(isNotebookKnownDeleted(shared.uid)).toBe(true)
  })

  it('T4: refuses an obliged save, which writes only after a fresh proof, as read-only rather than unproved', async () => {
    const { shared, item, base } = await openSharedNote()
    // The owner's change lands while the proof's read of the note is on its way.
    const proof = server.holdNext((method, path) => method === 'get' && path.endsWith(`item/${item.uid}`))
    const saving = editorSave(item.uid, base, { obligation: {} })
    await proof.arrived
    server.readOnly.add(shared.uid)
    proof.release(false)

    const { saved, refusedWith } = await saving

    // Precondition: the proof ran (the note was read fresh) before the one refused write.
    expect(server.requests.some((request) => request.method === 'get' && request.path.endsWith(`item/${item.uid}`))).toBe(true)
    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(saved).toBe(false)
    expect(refusedWith).toBe('read-only')
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('T4: refuses a save into a notebook its fresh read already shows read-only, with no write sent', async () => {
    const { account, shared, item, base } = await openSharedNote()
    server.readOnly.add(shared.uid)

    const { saved, refusedWith } = await editorSave(item.uid, base)

    expect(server.writes()).toEqual([])
    expect(saved).toBe(false)
    expect(refusedWith).toBe('read-only')
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
    expect(await counts()).toEqual({ pending: 0, held: 1 })
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })

  it('T4: refuses a save whose notebook the list already shows read-only, with nothing sent', async () => {
    const { shared, own, item, base } = await openSharedNote()
    listNotebooks(shared, own, 0)

    const { saved, refusedWith } = await editorSave(item.uid, base)

    expect(server.requests).toEqual([])
    expect(saved).toBe(false)
    expect(refusedWith).toBe('read-only')
    expect(toastMock.showErrorToast).not.toHaveBeenCalled()
  })

  it('T4: a list restored from the offline copy, before the server answered, refuses nothing as read-only', async () => {
    const { shared, own, item, base } = await openSharedNote()
    // The offline copy lists every notebook at access level 0 until discovery answers.
    listNotebooks(shared, own, 0)
    const { collections } = useEtebaseStore.getState()
    markDisplayOnlyNotebook(collections.notes.find((collection: { uid: string }) => collection.uid === shared.uid))
    // The notebook list was built from those collections; discovery may already have replaced them.
    recordNotebookListSource(collections.notes)
    useEtebaseStore.setState({ collections: { ...collections, notes: [] } })

    const { saved, refusedWith } = await editorSave(item.uid, base)

    expect(server.requests).toEqual([])
    expect(saved).toBe(false)
    expect(refusedWith).toBeNull()
  })

  it('T4: a list from the server still refuses as read-only while a later discovery with the offline copy runs', async () => {
    const { shared, own, item, base } = await openSharedNote()
    listNotebooks(shared, own, 0)
    // A full discovery with the offline copy attached sets this until it succeeds, and a failed one leaves it.
    useEtebaseStore.setState({ offlineReplayBlocked: true })

    const { refusedWith } = await editorSave(item.uid, base)

    expect(server.requests).toEqual([])
    expect(refusedWith).toBe('read-only')
  })

  it('T5: reads the notebook list again after the refusal, so the note turns read-only without a sync', async () => {
    const { shared, own, item, row, base } = await openSharedNote()
    server.readOnly.add(shared.uid)
    expect(useNoteStore.getState().canWriteNote(row as any)).toBe(true)

    await editorSave(item.uid, base)
    await _settleDeletedNotebookReconcileForTests()

    expect(server.requests.filter((request) => request.path.endsWith('collection/list_multi'))).toHaveLength(1)
    expect(sharedAccess(shared.uid)).toBe(0)
    expect(sharedAccess(own.uid)).toBe(2)
    expect(useNoteStore.getState().canWriteNote(row as any)).toBe(false)
    // Read-only is not deleted: the notebook stays listed, and so does the note with its held text.
    expect(isNotebookKnownDeleted(shared.uid)).toBe(false)
    expect(useNoteStore.getState().notes.map((note) => note.id)).toEqual([item.uid])
  })
})

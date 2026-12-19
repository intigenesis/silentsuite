// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, casStub, getAll, remove, replay } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { useEtebaseStore } from '../use-etebase-store'
import { _queuedNoteWatchCountForTests, isQueuedNoteRecord, resetNoteLifecycle, useNoteStore, type StoredNote } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import {
  EtebaseRequest,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
} from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title 265'
const BASE_BODY = 'BASE BODY R0 265'
const QUEUED_TITLE = 'Queued title 265'
const LATER_TITLE = 'Typed again while it waits 265'
const OTHER_BODY = 'Another device wrote this 265'
const LATER_BODY = 'Typed into a note with no title 265'

/**
 * A save that cannot reach the server is queued on this device while the browser stays online.
 * The next listing of the note at the version it was typed on must not put that version back.
 */
describe('the note store and a listing of the note a queued save was typed on', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(() => {
    EtebaseRequest.default = originalRequest
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  async function withQueueStore(change: (store: IDBObjectStore) => void) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('silentsuite-offline-queue')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('mutations', 'readwrite')
        change(tx.objectStore('mutations'))
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  }
  /** Changes the queue straight in IndexedDB, as another tab does: this tab is not told. */
  const removeWithoutNotice = (id: string) => withQueueStore((store) => { store.delete(id) })
  const putWithoutNotice = (record: unknown) => withQueueStore((store) => { store.put(record) })

  function storedNote(uid: string): any {
    return useNoteStore.getState().notes.find((note) => note.id === uid)
  }

  /** The note's row as a sync that read it at `revision` hands it over. */
  function rowOf(collection: any, item: any, patch: Partial<StoredNote> = {}): StoredNote {
    const at = new Date(1000)
    return { id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag, ...patch }
  }

  /**
   * A saved note on the server and in this page, then (unless `queue` is false) an edit of its
   * title queued because the server cannot be reached.
   */
  async function queueTitleEdit({ revisionKnown = true, queue = true } = {}) {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook 265', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    useNoteStore.setState({ notes: [rowOf(collection, item, revisionKnown ? {} : { revision: null })] })
    if (!queue) return { account, collection, item, queued: storedNote(item.uid) }
    server.offline = true
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: revisionKnown ? item.etag : null }
    expect(await useNoteStore.getState().updateNote(item.uid, { title: QUEUED_TITLE }, { base })).toBe(true)
    expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])
    const queued = storedNote(item.uid)
    expect(queued).toMatchObject({ title: QUEUED_TITLE, revision: null })
    expect(isQueuedNoteRecord(queued)).toBe(true)
    server.offline = false
    return { account, collection, item, queued }
  }

  it('keeps the queued record over a row at the revision the save was typed on, and hands the row to the display cache', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    const listed = rowOf(collection, item)

    expect(useNoteStore.getState().syncFromRemote([listed])).toEqual([listed])
    expect(storedNote(item.uid)).toBe(queued)
    // A later listing of the same row keeps it too.
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(queued)
  })

  it('takes a row at another revision, as another device\'s edit', async () => {
    const { collection, item } = await queueTitleEdit()
    const other = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })

    useNoteStore.getState().syncFromRemote([other])

    expect(storedNote(item.uid)).toBe(other)
  })

  it('takes a row at another revision even when its text is the one the save was typed on', async () => {
    const { collection, item } = await queueTitleEdit()
    const other = rowOf(collection, item, { revision: 'other-device-revision' })

    useNoteStore.getState().syncFromRemote([other])

    expect(storedNote(item.uid)).toBe(other)
  })

  it('with the revision unknown, keeps the queued record over a row with the text it was typed on', async () => {
    const { collection, item, queued } = await queueTitleEdit({ revisionKnown: false })

    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])

    expect(storedNote(item.uid)).toBe(queued)
  })

  it('with the revision unknown, takes a row with other text', async () => {
    const { collection, item } = await queueTitleEdit({ revisionKnown: false })
    const other = rowOf(collection, item, { content: OTHER_BODY })

    useNoteStore.getState().syncFromRemote([other])

    expect(storedNote(item.uid)).toBe(other)
  })

  it('keeps a save still running over the queued one, which joins the waiting edit', async () => {
    const { collection, item } = await queueTitleEdit()
    // Typing again while the edit waits: the store shows the new text while its save runs.
    const saving = useNoteStore.getState().updateNote(item.uid, { title: LATER_TITLE }, { base: { title: QUEUED_TITLE, content: BASE_BODY, revision: null } })
    const running = storedNote(item.uid)
    expect(running).toMatchObject({ title: LATER_TITLE, revision: null })
    expect(isQueuedNoteRecord(running)).toBe(false)

    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(running)

    expect(await saving).toBe(true)
    expect(storedNote(item.uid)).toBe(running)
    expect(isQueuedNoteRecord(running)).toBe(true)
    expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])
  })

  /** The note's one queue record. */
  async function queuedRecord(item: any) {
    const [record] = (await getAll(queueGuard())).filter((entry: any) => entry.itemUid === item.uid)
    expect(record).toBeTruthy()
    return record!
  }

  it('takes the next listing once the edit is discarded', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(queued)

    const record = await queuedRecord(item)
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))

    const again = rowOf(collection, item)
    useNoteStore.getState().syncFromRemote([again])
    expect(storedNote(item.uid)).toBe(again)
  })

  it('shows the listed row once replay holds the edit after failed sends', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    const listed = rowOf(collection, item)
    useNoteStore.getState().syncFromRemote([listed])

    const record = await queuedRecord(item)
    expect(await casStub(record.id, record.rev!, { held: 'retry-exhausted' }, queueGuard())).toBe(true)

    await vi.waitFor(() => expect(storedNote(item.uid)).toBe(listed))
    expect(isQueuedNoteRecord(queued)).toBe(false)
  })

  it('keeps the record, not the listed row it was kept over, once replay holds the edit for another reason, and takes the next listing', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(queued)

    const record = await queuedRecord(item)
    expect(await casStub(record.id, record.rev!, { held: 'unreadable' }, queueGuard())).toBe(true)

    // That listing is as old as the row the edit was typed on; the server may have a newer copy.
    await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
    expect(storedNote(item.uid)).toBe(queued)
    const next = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })
    useNoteStore.getState().syncFromRemote([next])
    expect(storedNote(item.uid)).toBe(next)
  })

  it('checks the queue again at a listing, as another tab may have discarded the edit', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    // Another tab removes the record; this tab hears nothing of it.
    const record = await queuedRecord(item)
    await removeWithoutNotice(record.id)

    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(queued)
    await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
    const again = rowOf(collection, item)
    useNoteStore.getState().syncFromRemote([again])
    expect(storedNote(item.uid)).toBe(again)
  })

  it('does not show the older row once another tab sent the edit', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    // Another tab sent the edit and removed the record; this tab hears nothing of it.
    const record = await queuedRecord(item)
    await removeWithoutNotice(record.id)

    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
    // The server's text, if the edit was sent, comes with the next listing at its new revision.
    expect(storedNote(item.uid)).toBe(queued)
    const sent = rowOf(collection, item, { title: QUEUED_TITLE, revision: 'sent-by-another-tab' })
    useNoteStore.getState().syncFromRemote([sent])
    expect(storedNote(item.uid)).toBe(sent)
  })

  it('keeps the record of an edit replay sent over a row read before it landed', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    const guard = queueGuard()
    const results = await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
    expect(results.map((result) => result.success)).toEqual([true])
    expect(await getAll(queueGuard())).toEqual([])
    await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))

    // The server has the edit: a row at the revision it was typed on is older than what this page shows.
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(queued)
  })

  it('keeps the record while the edit waits, through queue changes of other notes', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    // Another note's record comes and goes; this edit still waits.
    const other = { ...(await queuedRecord(item)), id: 'other-record', itemUid: 'other-note' }
    await putWithoutNotice(other)
    await remove('other-record', queueGuard())
    await new Promise((resolve) => setTimeout(resolve, 50))

    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    expect(storedNote(item.uid)).toBe(queued)
    expect(isQueuedNoteRecord(queued)).toBe(true)
  })

  it('keeps the record queued while the queue cannot be read, and checks again later', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    const fingerprint = useEtebaseStore.getState().accountFingerprint
    // No account to read the queue for: what the queue holds is unknown.
    useEtebaseStore.setState({ accountFingerprint: null } as any)
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(isQueuedNoteRecord(queued)).toBe(true)
    expect(storedNote(item.uid)).toBe(queued)

    // Readable again: the edit still waits, so the record stays; once it is discarded, it goes.
    useEtebaseStore.setState({ accountFingerprint: fingerprint } as any)
    useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(isQueuedNoteRecord(queued)).toBe(true)
    const record = await queuedRecord(item)
    expect(await casStub(record.id, record.rev!, 'delete', queueGuard())).toBe(true)
    await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
  })

  it('keeps one watch per note while typing goes on over the waiting edit, and none once it is sent', async () => {
    const { item } = await queueTitleEdit()
    expect(_queuedNoteWatchCountForTests()).toBe(1)
    let title = QUEUED_TITLE
    for (let n = 1; n <= 3; n++) {
      const next = `${LATER_TITLE} ${n}`
      expect(await useNoteStore.getState().updateNote(item.uid, { title: next }, { base: { title, content: BASE_BODY, revision: null } })).toBe(true)
      title = next
    }
    expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])
    expect(_queuedNoteWatchCountForTests()).toBe(1)

    const guard = queueGuard()
    await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
    await vi.waitFor(() => expect(_queuedNoteWatchCountForTests()).toBe(0))
  })

  it('shows the listed row once replay holds an edit typed over another queued one', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    expect(await useNoteStore.getState().updateNote(item.uid, { title: LATER_TITLE }, { base: { title: QUEUED_TITLE, content: BASE_BODY, revision: null } })).toBe(true)
    const later = storedNote(item.uid)
    expect([later.title, isQueuedNoteRecord(later), isQueuedNoteRecord(queued)]).toEqual([LATER_TITLE, true, true])
    const listed = rowOf(collection, item)
    useNoteStore.getState().syncFromRemote([listed])
    expect(storedNote(item.uid)).toBe(later)

    const record = await queuedRecord(item)
    expect(await casStub(record.id, record.rev!, { held: 'retry-exhausted' }, queueGuard())).toBe(true)

    await vi.waitFor(() => expect(storedNote(item.uid)).toBe(listed))
    expect([isQueuedNoteRecord(later), isQueuedNoteRecord(queued)]).toEqual([false, false])
  })

  /** Replay sends the note's queued edit; resolves to the revision the server took it at. */
  async function replaySent(account: any, collection: any, item: any) {
    const guard = queueGuard()
    const results = await replay((entry, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(entry, guard, checkpoint), guard)
    expect(results.map((result) => result.success)).toEqual([true])
    return (await account.getCollectionManager().getItemManager(collection).fetch(item.uid)).etag as string
  }

  it('takes the row of the edit replay just sent, even before the queue change is seen', async () => {
    const { account, collection, item } = await queueTitleEdit()
    const etag = await replaySent(account, collection, item)
    const listed = rowOf(collection, item, { title: QUEUED_TITLE, revision: etag })

    useNoteStore.getState().syncFromRemote([listed])

    expect(storedNote(item.uid)).toBe(listed)
  })

  it('takes another device\'s row over an edit that joined the waiting one after that row came in', async () => {
    const { collection, item } = await queueTitleEdit()
    // Another device's edit comes in while the user is still typing; the dirty editor keeps its text.
    const other = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })
    useNoteStore.getState().syncFromRemote([other])
    expect(storedNote(item.uid)).toBe(other)
    // The next save, typed on the waiting edit's text, joins the waiting edit.
    expect(await useNoteStore.getState().updateNote(item.uid, { title: LATER_TITLE }, { base: { title: QUEUED_TITLE, content: BASE_BODY, revision: null } })).toBe(true)
    const later = storedNote(item.uid)
    expect([later.title, isQueuedNoteRecord(later)]).toEqual([LATER_TITLE, true])
    expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])

    const again = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })
    useNoteStore.getState().syncFromRemote([again])

    expect(storedNote(item.uid)).toBe(again)
  })

  it('shows the listing kept over the first record once replay holds an edit typed after it', async () => {
    const { collection, item, queued } = await queueTitleEdit()
    const listed = rowOf(collection, item)
    useNoteStore.getState().syncFromRemote([listed])
    expect(storedNote(item.uid)).toBe(queued)
    // Typing more joins the waiting edit after the listing; no listing comes in between.
    expect(await useNoteStore.getState().updateNote(item.uid, { title: LATER_TITLE }, { base: { title: QUEUED_TITLE, content: BASE_BODY, revision: null } })).toBe(true)
    const later = storedNote(item.uid)
    expect([later.title, isQueuedNoteRecord(later)]).toEqual([LATER_TITLE, true])

    const record = await queuedRecord(item)
    expect(await casStub(record.id, record.rev!, { held: 'retry-exhausted' }, queueGuard())).toBe(true)

    await vi.waitFor(() => expect(storedNote(item.uid)).toBe(listed))
  })

  it('keeps a waiting edit of a blank-titled note over a listing that shows the title as Untitled', async () => {
    // The server lists a blank title as "Untitled" (noteFromEtebaseItem); the editor's base keeps it blank.
    const { account, collection, item } = await makeSavedNote('', BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook 265', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const listedBlank = rowOf(collection, item, { title: 'Untitled' })
    useNoteStore.setState({ notes: [listedBlank] })
    server.offline = true
    expect(await useNoteStore.getState().updateNote(item.uid, { content: LATER_BODY }, { base: { title: '', content: BASE_BODY, revision: null } })).toBe(true)
    const queued = storedNote(item.uid)
    expect([queued.content, isQueuedNoteRecord(queued)]).toEqual([LATER_BODY, true])
    expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])
    server.offline = false

    useNoteStore.getState().syncFromRemote([rowOf(collection, item, { title: 'Untitled' })])

    expect(storedNote(item.uid)).toBe(queued)
  })

  it('takes another device\'s row over an edit typed at the revision it replaced', async () => {
    const { item, collection } = await queueTitleEdit({ queue: false })
    // The editor was dirty at the saved revision when another device's row came in.
    const other = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })
    useNoteStore.getState().syncFromRemote([other])
    expect(storedNote(item.uid)).toBe(other)
    server.offline = true
    expect(await useNoteStore.getState().updateNote(item.uid, { title: LATER_TITLE }, { base: { title: BASE_TITLE, content: BASE_BODY, revision: item.etag } })).toBe(true)
    const later = storedNote(item.uid)
    expect([later.title, isQueuedNoteRecord(later)]).toEqual([LATER_TITLE, true])
    expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])
    server.offline = false

    const again = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })
    useNoteStore.getState().syncFromRemote([again])

    expect(storedNote(item.uid)).toBe(again)
  })

  it('takes the row of a note with no save of this page queued, as before', async () => {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    const shown = rowOf(collection, item)
    useNoteStore.setState({ notes: [shown] })
    const listed = rowOf(collection, item)

    useNoteStore.getState().syncFromRemote([listed])

    expect(storedNote(item.uid)).toBe(listed)
  })
})

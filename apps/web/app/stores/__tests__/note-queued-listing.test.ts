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

// Counts the replays a listing starts; the real one still runs.
const replayMock = vi.hoisted(() => ({ started: vi.fn() }))
vi.mock('@/app/stores/use-sync-store', async (importOriginal) => {
  const original = await importOriginal<typeof import('../use-sync-store')>()
  return {
    ...original,
    replayAfterServerAnswered: (...args: Parameters<typeof original.replayAfterServerAnswered>) => {
      replayMock.started()
      return original.replayAfterServerAnswered(...args)
    },
  }
})

import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '../use-etebase-store'
import { _queuedNoteWatchCountForTests, holdNoteDraft, isQueuedNoteRecord, releaseHeldNoteDraft, resetNoteLifecycle, useNoteStore, type StoredNote } from '../use-note-store'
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
const SAVING_TITLE = 'Typed while a sync ran 538'
const SECOND_TITLE = 'Typed over a save still running 538'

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
    replayMock.started.mockClear()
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

  describe('and a listing that comes in while a save of the note runs', () => {
    type Base = { title: string; content: string; revision: string | null }

    /** The first text typed on a note's saved row, and the text it is typed on. */
    const typedOnSaved = (item: any, revisionKnown = true): Base => ({ title: BASE_TITLE, content: BASE_BODY, revision: revisionKnown ? item.etag : null })
    /** Text typed on an edit this page has no server revision for. */
    const typedOn = (title: string): Base => ({ title, content: BASE_BODY, revision: null })

    /** Starts a save whose upload reaches the server and gets no answer until the test gives one. */
    async function startSave(item: any, patch: { title?: string; content?: string }, base: Base) {
      const upload = server.holdNext((method, path) => method === 'post' && path.endsWith('item/transaction'))
      const saving = useNoteStore.getState().updateNote(item.uid, patch, { base })
      const record = storedNote(item.uid)
      expect(record).toMatchObject({ ...patch, revision: null })
      await upload.arrived
      return {
        record,
        loseConnection: async () => {
          upload.release(true)
          expect(await saving).toBe(true)
          expect(isQueuedNoteRecord(record)).toBe(true)
          expect((await getAll(queueGuard())).map((entry: any) => [entry.type, entry.itemUid])).toEqual([['sealed-update', item.uid]])
        },
        land: async () => {
          upload.release(false)
          expect(await saving).toBe(true)
        },
      }
    }

    /** Starts a save typed on text the server does not have, which it refuses once `answer` lets its read of the note end. */
    async function startSaveToBeRefused(item: any, title: string, base: Base) {
      const read = server.holdNext((method, path) => method === 'get' && path.endsWith(`item/${item.uid}`))
      const refusals: unknown[] = []
      const saving = useNoteStore.getState().updateNote(item.uid, { title }, { base, onRefused: (reason) => { refusals.push(reason) } })
      const record = storedNote(item.uid)
      expect(record).toMatchObject({ title, revision: null })
      await read.arrived
      return {
        record,
        answer: async () => {
          read.release(false)
          expect(await saving).toBe(false)
          expect(refusals).toEqual(['changed'])
        },
      }
    }

    type SaveOptions = { onRefused?: (reason: string) => void; onSaved?: (etag: string, replaced?: string | null) => void; heldText?: { wanted: () => boolean } }
    /** Saves wait, in the order they started, until the test says how each one ends. */
    function scriptSaves() {
      const waiting: ((end: (options: SaveOptions) => unknown) => void)[] = []
      useEtebaseStore.setState({
        updateItem: async (_type: string, _id: string, _content: string, options: SaveOptions) => (
          (await new Promise<(options: SaveOptions) => unknown>((resolve) => { waiting.push(resolve) }))(options)
        ),
      } as any)
      return {
        async start(item: any, title: string, base: Base) {
          const at = waiting.length
          const saving = useNoteStore.getState().updateNote(item.uid, { title }, { base })
          const record = storedNote(item.uid)
          expect(record).toMatchObject({ title, revision: null })
          await vi.waitFor(() => expect(waiting.length).toBe(at + 1))
          return {
            record,
            end: async (how: (options: SaveOptions) => unknown) => {
              waiting[at]!(how)
              return await saving
            },
          }
        },
      }
    }
    const refused = (options: SaveOptions) => {
      options.onRefused?.('changed')
      return false
    }
    const thrown = () => { throw new Error('the save failed 538') }
    const accepted = (revision: string, replaced: string | null) => (options: SaveOptions) => {
      options.onSaved?.(revision, replaced)
      return 'remote'
    }

    /** Another tab of this browser discards the note's waiting edit; this page learns of it at a listing. */
    async function discardedInAnotherTab(collection: any, item: any, queued: StoredNote) {
      await removeWithoutNotice((await queuedRecord(item)).id)
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
      expect(storedNote(item.uid)).toBe(queued)
    }

    /** Another tab of this browser sends the note's waiting edit; this page is not told. Resolves to its revision. */
    async function sentByAnotherTab(account: any, collection: any, item: any, title = QUEUED_TITLE) {
      const manager = account.getCollectionManager().getItemManager(collection)
      const live = await manager.fetch(item.uid)
      live.setMeta({ ...live.getMeta(), name: title })
      await manager.transaction([live])
      await removeWithoutNotice((await queuedRecord(item)).id)
      return live.etag as string
    }

    it.each([['known', true], ['unknown', false]])('keeps the text of a save that is then queued because its connection is lost, with the revision it was typed on %s', async (_revision, revisionKnown) => {
      const { collection, item } = await queueTitleEdit({ queue: false, revisionKnown })
      const save = await startSave(item, { title: SAVING_TITLE }, typedOnSaved(item, revisionKnown))

      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      expect(storedNote(item.uid)).toBe(save.record)

      await save.loseConnection()
      expect(storedNote(item.uid)).toBe(save.record)
      // The listing after that keeps it too.
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      expect(storedNote(item.uid)).toBe(save.record)
    })

    it.each([
      ['refused', true, refused], ['refused', false, refused], ['failed', true, thrown], ['failed', false, thrown],
    ])('ends on the listed row, with its revision, once the save is %s (revision it was typed on known: %s)', async (_how, revisionKnown, how) => {
      const { collection, item } = await queueTitleEdit({ queue: false, revisionKnown })
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOnSaved(item, revisionKnown))
      const listed = rowOf(collection, item)
      useNoteStore.getState().syncFromRemote([listed])

      expect(await save.end(how)).toBe(false)

      expect(storedNote(item.uid)).toBe(listed)
    })

    it.each([['known', true], ['unknown', false]])('shows the saved text at its new revision once the save is accepted, with the revision it was typed on %s', async (_revision, revisionKnown) => {
      const { account, collection, item } = await queueTitleEdit({ queue: false, revisionKnown })
      const save = await startSave(item, { title: SAVING_TITLE }, typedOnSaved(item, revisionKnown))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])

      await save.land()

      const { etag } = await account.getCollectionManager().getItemManager(collection).fetch(item.uid)
      expect(etag).not.toBe(item.etag)
      expect(storedNote(item.uid)).toMatchObject({ title: SAVING_TITLE, revision: etag })
    })

    it.each(['first', 'second'])('shows the first save\'s text once it is queued and a second save typed over it is refused, when the %s ends first', async (endsFirst) => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const first = await startSave(item, { title: SAVING_TITLE }, typedOnSaved(item))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      const second = await startSaveToBeRefused(item, SECOND_TITLE, typedOn(SAVING_TITLE))

      if (endsFirst === 'first') {
        await first.loseConnection()
        await second.answer()
      } else {
        await second.answer()
        await first.loseConnection()
      }

      expect(storedNote(item.uid)).toBe(first.record)
      // The listed row was kept for it: it is shown once replay holds the edit after failed sends.
      const record = await queuedRecord(item)
      expect(await casStub(record.id, record.rev!, { held: 'retry-exhausted' }, queueGuard())).toBe(true)
      await vi.waitFor(() => expect(storedNote(item.uid)).toMatchObject({ title: BASE_TITLE, revision: item.etag }))
    })

    it('takes a row at a newer revision while the save runs, and stays on it once the save is refused', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOnSaved(item))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      const other = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })

      useNoteStore.getState().syncFromRemote([other])
      expect(storedNote(item.uid)).toBe(other)

      expect(await save.end(refused)).toBe(false)
      expect(storedNote(item.uid)).toBe(other)
    })

    it('with the revision unknown, takes a row with other text while the save runs', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false, revisionKnown: false })
      await scriptSaves().start(item, SAVING_TITLE, typedOnSaved(item, false))
      const other = rowOf(collection, item, { content: OTHER_BODY })

      useNoteStore.getState().syncFromRemote([other])

      expect(storedNote(item.uid)).toBe(other)
    })

    it('takes another device\'s row over a running save that was not typed on it', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      // The editor was dirty at the saved revision when another device's row came in.
      useNoteStore.getState().syncFromRemote([rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })])
      await scriptSaves().start(item, SAVING_TITLE, typedOnSaved(item))
      const again = rowOf(collection, item, { content: OTHER_BODY, revision: 'other-device-revision' })

      useNoteStore.getState().syncFromRemote([again])

      expect(storedNote(item.uid)).toBe(again)
    })

    it.each(['accepted', 'refused', 'failed', 'stopped by a discard', 'left by another account'])('takes the next listing over the record of a save that was %s', async (how) => {
      const { collection, item } = await queueTitleEdit({ queue: false, revisionKnown: false })
      const base = typedOnSaved(item, false)
      if (how === 'stopped by a discard') holdNoteDraft(item.uid, { draft: { title: SAVING_TITLE, content: BASE_BODY }, base, failed: 'error', notebookId: collection.uid })
      const save = await scriptSaves().start(item, SAVING_TITLE, base)
      if (how === 'accepted') expect(await save.end(accepted('accepted-revision', null))).toBe(true)
      else if (how === 'refused') expect(await save.end(refused)).toBe(false)
      else if (how === 'failed') expect(await save.end(thrown)).toBe(false)
      else if (how === 'stopped by a discard') {
        releaseHeldNoteDraft(item.uid)
        const wanted: (boolean | undefined)[] = []
        expect(await save.end((options) => {
          wanted.push(options.heldText?.wanted())
          return false
        })).toBe(false)
        expect(wanted).toEqual([false])
      } else {
        bumpAccountEpoch()
        expect(await save.end(accepted('accepted-revision', null))).toBe(false)
      }
      // The list shows the record again, as after a later save typed over it was refused.
      useNoteStore.setState({ notes: [save.record] })
      const listed = rowOf(collection, item)

      useNoteStore.getState().syncFromRemote([listed])

      expect(storedNote(item.uid)).toBe(listed)
    })

    it.each(['this tab', 'another tab'])('keeps text typed on an edit %s had sent, over a listing of that edit, when its save loses its connection', async (sender) => {
      const { account, collection, item, queued } = await queueTitleEdit()
      let etag: string
      if (sender === 'this tab') {
        etag = await replaySent(account, collection, item)
        await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
      } else {
        etag = await sentByAnotherTab(account, collection, item)
        expect(isQueuedNoteRecord(queued)).toBe(true)
      }
      expect(etag).not.toBe(item.etag)
      expect(storedNote(item.uid)).toBe(queued)
      const save = await startSave(item, { title: SAVING_TITLE }, typedOn(QUEUED_TITLE))

      // A sync reads the notebook's items into the item cache before it lists them; the queue takes
      // an edit only at the revision cached there.
      await useEtebaseStore.getState().refreshCollection('notes', collection.uid)
      useNoteStore.getState().syncFromRemote([rowOf(collection, item, { title: QUEUED_TITLE, revision: etag })])
      await save.loseConnection()

      expect(storedNote(item.uid)).toBe(save.record)
      useNoteStore.getState().syncFromRemote([rowOf(collection, item, { title: QUEUED_TITLE, revision: etag })])
      expect(storedNote(item.uid)).toBe(save.record)
    })

    it.each(['this tab', 'another tab'])('ends on the listed row of an edit %s had sent once a save typed on it is refused', async (sender) => {
      const { account, collection, item, queued } = await queueTitleEdit()
      const etag = sender === 'this tab' ? await replaySent(account, collection, item) : await sentByAnotherTab(account, collection, item)
      if (sender === 'this tab') await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))
      const listed = rowOf(collection, item, { title: QUEUED_TITLE, revision: etag })
      useNoteStore.getState().syncFromRemote([listed])

      expect(await save.end(refused)).toBe(false)

      expect(storedNote(item.uid)).toBe(listed)
    })

    it('ends on the sent edit, not on an older row kept while it waited, once a save typed on it is refused', async () => {
      const { account, collection, item, queued } = await queueTitleEdit()
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      await replaySent(account, collection, item)
      await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))

      expect(await save.end(refused)).toBe(false)

      expect(storedNote(item.uid)).toBe(queued)
    })

    it('ends on an edit sent while a save typed on it ran, not on an older row kept meanwhile, once that save is refused', async () => {
      const { account, collection, item, queued } = await queueTitleEdit()
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      expect(storedNote(item.uid)).toBe(save.record)
      await replaySent(account, collection, item)
      await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))

      expect(await save.end(refused)).toBe(false)

      expect(storedNote(item.uid)).toBe(queued)
    })

    it('keeps a running save over a waiting edit it was not typed on, and ends on that edit once the save is refused', async () => {
      const { collection, item, queued } = await queueTitleEdit()
      // The editor's base went back to the saved revision while the edit waited.
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOnSaved(item))

      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      expect(storedNote(item.uid)).toBe(save.record)

      expect(await save.end(refused)).toBe(false)
      expect(storedNote(item.uid)).toBe(queued)
    })

    it.each([['refused', refused], ['failed', thrown]])('ends on an edit another tab sent while a save typed on it ran, not on a row read before that, once the save is %s', async (_how, how) => {
      const { account, collection, item, queued } = await queueTitleEdit()
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))
      const older = rowOf(collection, item)
      await sentByAnotherTab(account, collection, item)
      useNoteStore.getState().syncFromRemote([older])
      expect(storedNote(item.uid)).toBe(save.record)
      await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))

      expect(await save.end(how)).toBe(false)

      expect(storedNote(item.uid)).toBe(queued)
    })

    it('ends on a waiting edit back to the saved text, still waiting, once a save typed on it fails', async () => {
      const { collection, item } = await queueTitleEdit()
      server.offline = true
      expect(await useNoteStore.getState().updateNote(item.uid, { title: BASE_TITLE }, { base: typedOn(QUEUED_TITLE) })).toBe(true)
      server.offline = false
      const back = storedNote(item.uid)
      expect(isQueuedNoteRecord(back)).toBe(true)
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(BASE_TITLE))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])

      expect(await save.end(thrown)).toBe(false)

      expect(storedNote(item.uid)).toBe(back)
      expect(isQueuedNoteRecord(back)).toBe(true)
    })

    it('ends on the edit of a save that was queued and then left the queue, not on the row listed while it ran, once a save typed on it fails', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const first = await startSave(item, { title: QUEUED_TITLE }, typedOnSaved(item))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      await first.loseConnection()
      const waiting = await queuedRecord(item)
      expect(await casStub(waiting.id, waiting.rev!, 'delete', queueGuard())).toBe(true)
      await vi.waitFor(() => expect(isQueuedNoteRecord(first.record)).toBe(false))
      const second = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))

      expect(await second.end(thrown)).toBe(false)

      expect(storedNote(item.uid)).toBe(first.record)
    })

    it('keeps an edit replay holds shown when the only row kept is older than the edit it was typed on, which replay sent', async () => {
      const { account, collection, item, queued } = await queueTitleEdit()
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      await replaySent(account, collection, item)
      await vi.waitFor(() => expect(isQueuedNoteRecord(queued)).toBe(false))
      // As a sync does before it lists: the queue takes an edit only at the revision cached here.
      await useEtebaseStore.getState().refreshCollection('notes', collection.uid)
      const save = await startSave(item, { title: SAVING_TITLE }, typedOn(QUEUED_TITLE))
      await save.loseConnection()
      const record = await queuedRecord(item)
      expect(await casStub(record.id, record.rev!, { held: 'retry-exhausted' }, queueGuard())).toBe(true)
      await vi.waitFor(() => expect(isQueuedNoteRecord(save.record)).toBe(false))

      expect(storedNote(item.uid)).toBe(save.record)
    })

    it('ends on the server\'s row, not on text another tab discarded, once a save typed on that text is refused', async () => {
      const { collection, item, queued } = await queueTitleEdit()
      await discardedInAnotherTab(collection, item, queued)
      const save = await startSaveToBeRefused(item, SAVING_TITLE, typedOn(QUEUED_TITLE))
      const listed = rowOf(collection, item)
      useNoteStore.getState().syncFromRemote([listed])

      await save.answer()

      expect(storedNote(item.uid)).toBe(listed)
    })

    it.each([['refused', refused], ['failed', thrown]])('ends on the edit it was typed on, not on a row kept before it started, once a save is %s', async (_how, how) => {
      const { collection, item, queued } = await queueTitleEdit()
      // The queue no longer holds the edit: another tab discarded or sent it, which this page cannot tell apart.
      await discardedInAnotherTab(collection, item, queued)
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))

      expect(await save.end(how)).toBe(false)

      expect(storedNote(item.uid)).toBe(queued)
    })

    it.each(['first', 'second'])('ends on a row listed before the second of two saves started, once both are refused, when the %s ends first', async (endsFirst) => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const saves = scriptSaves()
      const first = await saves.start(item, SAVING_TITLE, typedOnSaved(item))
      const listed = rowOf(collection, item)
      useNoteStore.getState().syncFromRemote([listed])
      const second = await saves.start(item, SECOND_TITLE, typedOn(SAVING_TITLE))

      for (const save of endsFirst === 'first' ? [first, second] : [second, first]) expect(await save.end(refused)).toBe(false)

      expect(storedNote(item.uid)).toBe(listed)
    })

    it.each(['first', 'second'])('ends on the server\'s row once two saves of the note are refused, when the %s ends first', async (endsFirst) => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const saves = scriptSaves()
      const first = await saves.start(item, SAVING_TITLE, typedOnSaved(item))
      const second = await saves.start(item, SECOND_TITLE, typedOn(SAVING_TITLE))
      const listed = rowOf(collection, item)
      useNoteStore.getState().syncFromRemote([listed])

      for (const save of endsFirst === 'first' ? [first, second] : [second, first]) expect(await save.end(refused)).toBe(false)

      expect(storedNote(item.uid)).toBe(listed)
    })

    it.each(['first', 'second'])('ends on the first save\'s accepted text once a second one is refused, not on an older listing, when the %s ends first', async (endsFirst) => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const saves = scriptSaves()
      const first = await saves.start(item, SAVING_TITLE, typedOnSaved(item))
      const second = await saves.start(item, SECOND_TITLE, typedOn(SAVING_TITLE))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])

      const acceptFirst = async () => expect(await first.end(accepted('accepted-revision', item.etag))).toBe(true)
      if (endsFirst === 'first') await acceptFirst()
      expect(await second.end(refused)).toBe(false)
      if (endsFirst === 'second') await acceptFirst()

      expect(storedNote(item.uid)).toMatchObject({ title: SAVING_TITLE, revision: 'accepted-revision' })
    })

    it('with the revision unknown, shows a row another device wrote over the save, listed before the save is accepted', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false, revisionKnown: false })
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOnSaved(item, false))
      // The save landed, then another device put the first text back: only the revision tells the two apart.
      const back = rowOf(collection, item, { revision: 'other-device-revision' })
      useNoteStore.getState().syncFromRemote([back])
      expect(storedNote(item.uid)).toBe(save.record)

      expect(await save.end(accepted('accepted-revision', item.etag))).toBe(true)

      expect(storedNote(item.uid)).toBe(back)
    })

    it('with the revision unknown, ends on a row another device wrote over the first save once a second one is refused', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false, revisionKnown: false })
      const saves = scriptSaves()
      const first = await saves.start(item, SAVING_TITLE, typedOnSaved(item, false))
      const second = await saves.start(item, SECOND_TITLE, typedOn(SAVING_TITLE))
      const back = rowOf(collection, item, { revision: 'other-device-revision' })
      useNoteStore.getState().syncFromRemote([back])

      expect(await first.end(accepted('accepted-revision', item.etag))).toBe(true)
      expect(storedNote(item.uid)).toBe(second.record)
      expect(await second.end(refused)).toBe(false)

      expect(storedNote(item.uid)).toBe(back)
    })

    it('shows the saved text, not an older row kept while an edit waited, once a save typed on that edit is accepted over it', async () => {
      const { collection, item } = await queueTitleEdit()
      const save = await scriptSaves().start(item, SAVING_TITLE, typedOn(QUEUED_TITLE))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])

      // Another tab had sent the waiting edit, so the save went over a revision this page never saw.
      expect(await save.end(accepted('accepted-revision', 'sent-by-another-tab'))).toBe(true)

      expect(storedNote(item.uid)).toMatchObject({ title: SAVING_TITLE, revision: 'accepted-revision' })
    })

    it('ends on the waiting edit, not on a failed save typed on it, once a save typed on that one fails too', async () => {
      const { collection, item, queued } = await queueTitleEdit()
      const saves = scriptSaves()
      // Typed back to the saved text, so the row listed below reads like this save.
      const back = await saves.start(item, BASE_TITLE, typedOn(QUEUED_TITLE))
      const last = await saves.start(item, SAVING_TITLE, typedOn(BASE_TITLE))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])

      expect(await back.end(thrown)).toBe(false)
      expect(await last.end(thrown)).toBe(false)

      expect(storedNote(item.uid)).toBe(queued)
      expect(isQueuedNoteRecord(queued)).toBe(true)
    })

    /** Two edits, the second typed on the first, both sent by another tab in turn; `list` lists the first one. */
    async function twoEditsSentByAnotherTab() {
      const { account, collection, item } = await queueTitleEdit()
      const sent = await sentByAnotherTab(account, collection, item)
      const second = await startSave(item, { title: SAVING_TITLE }, typedOn(QUEUED_TITLE))
      await useEtebaseStore.getState().refreshCollection('notes', collection.uid)
      const list = () => { useNoteStore.getState().syncFromRemote([rowOf(collection, item, { title: QUEUED_TITLE, revision: sent })]) }
      list()
      await second.loseConnection()
      return { account, collection, item, second, list, sendSecond: () => sentByAnotherTab(account, collection, item, SAVING_TITLE) }
    }

    it.each(['while the second one waited', 'while the save ran'])('shows the saved text, not the first of two edits another tab sent, listed %s, once a save typed on the second is accepted', async (listed) => {
      const { account, collection, item, list, sendSecond } = await twoEditsSentByAnotherTab()
      if (listed === 'while the second one waited') list()
      await sendSecond()
      const third = await startSave(item, { title: SECOND_TITLE }, typedOn(SAVING_TITLE))
      if (listed === 'while the save ran') list()

      await third.land()

      const { etag } = await account.getCollectionManager().getItemManager(collection).fetch(item.uid)
      expect(storedNote(item.uid)).toMatchObject({ title: SECOND_TITLE, revision: etag })
    })

    it.each(['before and after', 'only after'])('shows the saved text, not the first of two edits another tab sent, listed %s this page saw that the second one had left the queue, once a save typed on the second is accepted', async (listed) => {
      const { account, collection, item, second, list, sendSecond } = await twoEditsSentByAnotherTab()
      await sendSecond()
      const third = await startSave(item, { title: SECOND_TITLE }, typedOn(SAVING_TITLE))
      if (listed === 'before and after') {
        list()
      } else {
        // A queue change of another note makes this page look at the queue.
        await putWithoutNotice({ id: 'other-record', itemUid: 'other-note', collectionType: 'notes' })
        await remove('other-record', queueGuard())
      }
      await vi.waitFor(() => expect(isQueuedNoteRecord(second.record)).toBe(false))
      list()
      expect(storedNote(item.uid)).toBe(third.record)

      await third.land()

      const { etag } = await account.getCollectionManager().getItemManager(collection).fetch(item.uid)
      expect(storedNote(item.uid)).toMatchObject({ title: SECOND_TITLE, revision: etag })
    })

    it('ends on the second of two edits another tab sent, not on a listing of the first, once a save typed on the second fails', async () => {
      const { item, second, list, sendSecond } = await twoEditsSentByAnotherTab()
      await sendSecond()
      const third = await scriptSaves().start(item, SECOND_TITLE, typedOn(SAVING_TITLE))
      list()
      await vi.waitFor(() => expect(isQueuedNoteRecord(second.record)).toBe(false))

      expect(await third.end(thrown)).toBe(false)

      expect(storedNote(item.uid)).toBe(second.record)
    })

    it('keeps an edit of a note moved with a blank title over a listing that shows the title as Untitled', async () => {
      const { account, collection, item } = await makeSavedNote('', BASE_BODY)
      server.seed(collection, [item])
      installNoteAccount(account, collection, item)
      useNotebookStore.setState({ lists: [{ id: collection.uid, name: 'Notebook 265', color: '#fff', visible: true, accessLevel: 2 }] } as any)
      // What a move leaves until the first listing: the title as typed, and no revision.
      useNoteStore.setState({ notes: [rowOf(collection, item, { title: '', revision: null })] })
      const save = await startSave(item, { content: LATER_BODY }, { title: '', content: BASE_BODY, revision: null })

      useNoteStore.getState().syncFromRemote([rowOf(collection, item, { title: 'Untitled' })])
      expect(storedNote(item.uid)).toBe(save.record)

      await save.loseConnection()
      expect(storedNote(item.uid)).toBe(save.record)
    })

    it('hands the display cache the server\'s row, never the text of the running save', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const saves = scriptSaves()
      const first = await saves.start(item, SAVING_TITLE, typedOnSaved(item))
      const listed = rowOf(collection, item)
      expect(useNoteStore.getState().syncFromRemote([listed])).toEqual([listed])

      expect(await first.end(accepted('accepted-revision', item.etag))).toBe(true)
      await saves.start(item, SECOND_TITLE, { title: SAVING_TITLE, content: BASE_BODY, revision: 'accepted-revision' })
      // Read before the first save landed: the cache gets the saved text, not the text now being saved.
      expect(useNoteStore.getState().syncFromRemote([rowOf(collection, item)])).toMatchObject([{ title: SAVING_TITLE, revision: 'accepted-revision' }])
      const saved = rowOf(collection, item, { title: SAVING_TITLE, revision: 'accepted-revision' })
      expect(useNoteStore.getState().syncFromRemote([saved])).toEqual([saved])
    })

    it('starts no replay for a save that only runs, and one once it is queued', async () => {
      const { collection, item } = await queueTitleEdit({ queue: false })
      const save = await startSave(item, { title: SAVING_TITLE }, typedOnSaved(item))
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      await save.loseConnection()
      // A replay the first listing started would have been counted by now.
      await import('../use-sync-store')
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(replayMock.started).not.toHaveBeenCalled()

      useNoteStore.setState({ notes: [save.record] })
      useNoteStore.getState().syncFromRemote([rowOf(collection, item)])
      await vi.waitFor(() => expect(replayMock.started).toHaveBeenCalledTimes(1))
    })
  })
})

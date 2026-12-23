// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, casStub, getAll } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache, openQueuePayload } from '@/app/lib/data-cache'

/**
 * Text typed into a note stays reachable when the note is moved, deleted here or on another
 * device, or its held record is retried after that delete. Store level, with the real note
 * store, Etebase store, queue and SDK; the reference server is the transport. The banner's
 * Retry is handleRetryHeld (PendingSyncBanner.tsx): it clears the record's held mark, calls
 * heldEditRetried and runs a replay, and the tests here do exactly those steps.
 */

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import {
  openHeldNoteRecords,
  useEtebaseStore,
  writeHeldNoteRecord,
  type ReopenedHeldNote,
  type SealedNoteCopy,
} from '../use-etebase-store'
import { heldEditRetried, useSyncStore } from '../use-sync-store'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  getHeldNoteDraft,
  holdNoteDraft,
  noteIdsWithTextOnlyInPage,
  reopenHeldNoteText,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
  type HeldNoteDraft,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
  respond,
} from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title held text'
const BASE_BODY = 'BASE BODY R0 held text'
const DRAFT_TITLE = 'PRIVATE TITLE held text'
const DRAFT_BODY = 'PRIVATE BODY held text'
const LATER_BODY = 'PRIVATE BODY typed after Retry'
const MOVE_REFUSED_TOAST = 'Note not moved: its latest text is not saved yet.'
const DELETE_REFUSED_TOAST = 'Note not deleted: its latest text is not saved yet.'

describe('held note text stays reachable after Move, Delete and Retry', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer
  /** Every write the server was sent, as `method path`. */
  let writes: string[]

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    toastMock.showErrorToast.mockReset()
    server = new ReferenceServer()
    writes = []
    EtebaseRequest.default = (url: string, options: any) => {
      if (String(options?.method ?? 'get').toLowerCase() !== 'get') writes.push(`${String(options.method).toLowerCase()} ${new URL(url).pathname}`)
      return server.handle(url, options)
    }
    useAuthStore.setState({ canWrite: () => true } as any)
    const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    onTestFinished(() => {
      if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
      else delete (globalThis.navigator as any).onLine
    })
  })

  afterEach(async () => {
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  /** One saved note shown in its notebook, plus a second writable notebook to move to. */
  async function shownNote() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    const target = await account.getCollectionManager().create('etebase.md.note', { name: 'Target held text', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    server.seed(target, [])
    useEtebaseStore.setState((state) => ({ collections: { ...state.collections, notes: [...state.collections.notes, target] } }) as any)
    useNotebookStore.setState({
      lists: [
        { id: collection.uid, name: 'Notebook held text', color: '#fff', visible: true, accessLevel: 2 },
        { id: target.uid, name: 'Target held text', color: '#fff', visible: true, accessLevel: 2 },
      ],
    } as any)
    showServerRow(collection, item, BASE_BODY)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, collection, item, target, base }
  }

  function showServerRow(collection: any, item: any, content: string) {
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
  }

  const listed = () => useNoteStore.getState().notes.map((note) => [note.id, note.notebookId])

  async function queueSummary() {
    return (await getAll(queueGuard())).map((entry) => `${entry.type}:${entry.itemUid}:${entry.collectionUid}${entry.held ? `:held ${entry.held}` : ''}`)
  }

  /** The held note texts the queue gives back after a reload: what a restarted page reopens. */
  async function reopenableTexts() {
    const reopened = await openHeldNoteRecords()
    return reopened === 'not-ready' ? reopened : reopened.map((held) => held.draft.content)
  }

  /** The plaintext payload of the note's only queue record. */
  async function recordPayload(itemUid: string) {
    const [record] = (await getAll(queueGuard())).filter((entry) => entry.itemUid === itemUid)
    const opened = await openQueuePayload(record!.sealed as any, `${FINGERPRINT}|notes|${itemUid}`)
    return opened.kind === 'opened' ? JSON.parse(opened.plaintext) : opened.kind
  }

  /** Another device deletes the note: the server keeps a tombstone. */
  async function deletedElsewhere(account: any, collection: any, item: any) {
    const itemManager = account.getCollectionManager().getItemManager(collection)
    const tombstone = item._clone()
    await tombstone.delete()
    await itemManager.transaction([tombstone])
    const found = (await itemManager.list()).data.find((candidate: any) => candidate.uid === item.uid)
    expect(found?.isDeleted).toBe(true)
  }

  /** The banner's Retry on the note's held record. */
  async function retryHeld(itemUid: string) {
    const [record] = (await getAll(queueGuard())).filter((entry) => entry.itemUid === itemUid)
    const guard = queueGuard()
    expect(await casStub(record!.id, record!.rev, { held: undefined, retryCount: 0 }, guard)).toBe(true)
    heldEditRetried('notes', guard.accountEpoch)
    await useSyncStore.getState().replayOfflineQueue()
  }

  /** A reload: the page's own memory is gone, the server row is listed again and held text reopens. */
  async function reload(collection: any, item: any) {
    await settleNoteTextForCount()
    resetNoteLifecycle()
    showServerRow(collection, item, BASE_BODY)
    await reopenHeldNoteText()
  }

  /** Text whose save failed while the browser was online, held as the editor holds it. */
  function heldText(base: HeldNoteDraft['base'], content = DRAFT_BODY, notebookId?: string): HeldNoteDraft {
    return { draft: { title: DRAFT_TITLE, content }, base, failed: 'error', ...(notebookId ? { notebookId } : {}) }
  }

  describe('Move', () => {
    it('refuses to move a note whose text is held, with no editor open, and sends nothing', async () => {
      const { collection, item, target, base } = await shownNote()
      holdNoteDraft(item.uid, heldText(base))
      await settleNoteTextForCount()
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
      writes = []

      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()

      expect(writes).toEqual([])
      expect(listed()).toEqual([[item.uid, collection.uid]])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(MOVE_REFUSED_TOAST)
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
    })

    it('refuses to move a note while the last save of its closed editor runs, and sends nothing', async () => {
      const { collection, item, target } = await shownNote()
      beginClosingNoteSave(item.uid)
      onTestFinished(() => endClosingNoteSave(item.uid))
      writes = []

      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()

      expect(writes).toEqual([])
      expect(listed()).toEqual([[item.uid, collection.uid]])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(MOVE_REFUSED_TOAST)
    })
  })

  describe('Delete and sync', () => {
    it('refuses an offline delete while the last save of its closed editor runs, so nothing blocks that save\'s record', async () => {
      const { collection, item } = await shownNote()
      server.offline = true
      beginClosingNoteSave(item.uid)

      expect(await useNoteStore.getState().deleteNote(item.uid)).toBe(false)

      // Precondition: nothing reached the server, and no delete waits in the queue.
      expect(await queueSummary()).toEqual([])
      expect(listed()).toEqual([[item.uid, collection.uid]])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(DELETE_REFUSED_TOAST)
      // That save fails now: its text goes into a record, as no queued delete refuses it.
      const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
      holdNoteDraft(item.uid, heldText(base, DRAFT_BODY, collection.uid))
      endClosingNoteSave(item.uid)
      await settleNoteTextForCount()
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
    })

    it('refuses an offline delete of a note whose text is held, and says why', async () => {
      const { collection, item, base } = await shownNote()
      holdNoteDraft(item.uid, heldText(base))
      await settleNoteTextForCount()
      server.offline = true

      expect(await useNoteStore.getState().deleteNote(item.uid)).toBe(false)

      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
      expect(listed()).toEqual([[item.uid, collection.uid]])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(DELETE_REFUSED_TOAST)
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
    })

    it('keeps a note the server no longer lists while the last save of its closed editor runs', async () => {
      const { collection, item } = await shownNote()
      beginClosingNoteSave(item.uid)
      onTestFinished(() => endClosingNoteSave(item.uid))

      useNoteStore.getState().syncFromRemote([])

      expect(listed()).toEqual([[item.uid, collection.uid]])
    })

    it('writes the held record in the note\'s notebook when its last save fails after a sync removed its row', async () => {
      const { account, collection, item, base } = await shownNote()
      await deletedElsewhere(account, collection, item)
      // Precondition: the server no longer lists the note, so a sync removes its row.
      useNoteStore.getState().syncFromRemote([])
      expect(listed()).toEqual([])

      // The editor's last save of the typed text fails after that.
      holdNoteDraft(item.uid, heldText(base, DRAFT_BODY, collection.uid))
      await settleNoteTextForCount()

      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
    })
  })

  describe('held record writer', () => {
    it('takes the notebook carried with the held text when the page knows no record and lists no row', async () => {
      const { collection, item, base } = await shownNote()
      useNoteStore.setState({ notes: [] })

      holdNoteDraft(item.uid, heldText(base, DRAFT_BODY, collection.uid))
      await settleNoteTextForCount()

      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
    })

    it('writes nothing for held text with no record, no row and no notebook, and keeps it in this page', async () => {
      const { item, base } = await shownNote()
      useNoteStore.setState({ notes: [] })

      holdNoteDraft(item.uid, heldText(base))
      await settleNoteTextForCount()

      expect(await queueSummary()).toEqual([])
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(DRAFT_BODY)
    })
  })

  describe('Retry after the note was deleted on the server', () => {
    /** A save of the typed text fails with a server error (no refusal): the page holds it as retry-exhausted. */
    async function failedSave(item: any, base: HeldNoteDraft['base']) {
      let failWrite = true
      EtebaseRequest.default = async (url: string, options: any) => {
        if (failWrite && String(options?.method).toLowerCase() === 'post' && url.includes('item/transaction')) {
          failWrite = false
          return respond(500, { detail: 'Server error held text' })
        }
        return server.handle(url, options)
      }
      const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })
      EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
      holdNoteDraft(item.uid, heldText(base))
      await settleNoteTextForCount()
      expect(saved).toBe(false)
    }

    it('keeps held text reopenable after Retry finds the note deleted on the server and the page reloads', async () => {
      const { account, collection, item, base } = await shownNote()
      await failedSave(item, base)
      // Precondition: the record is held retry-exhausted and opens with the typed text.
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
      await deletedElsewhere(account, collection, item)

      await retryHeld(item.uid)

      // Precondition: the record is still in the queue, held again, now as target-missing.
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])
      await reload(collection, item)
      const reopened = await openHeldNoteRecords()
      expect(reopened).not.toBe('not-ready')
      expect((reopened as any[]).map((held) => [held.draft.content, held.reason])).toEqual([[DRAFT_BODY, 'target-missing']])
      // The page took it in as text that is not saved to its note on its own, with Save as a copy.
      expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'unproved' })
    })

    it('after that Retry, stores text typed in the same tab in the same record, and Save as a copy saves it', async () => {
      const { account, collection, item, base } = await shownNote()
      await failedSave(item, base)
      await deletedElsewhere(account, collection, item)
      await retryHeld(item.uid)
      const [record] = await getAll(queueGuard())
      expect(record?.held).toBe('target-missing')

      // More typing in the same tab, whose save fails too: the page holds the newer text.
      holdNoteDraft(item.uid, heldText(base, LATER_BODY))
      await settleNoteTextForCount()

      const after = await getAll(queueGuard())
      expect(after.map((entry) => entry.id)).toEqual([record!.id])
      // Still held as its note gone, so a reload reopens it as refused text, not as a failed save.
      expect(after.map((entry) => entry.held)).toEqual(['target-missing'])
      expect((await recordPayload(item.uid)).body.content).toBe(LATER_BODY)
      const copied = await useNoteStore.getState().saveNoteCopy(item.uid, getHeldNoteDraft(item.uid)!, collection.uid)
      expect(copied.kind).toBe('copied')
      const copyId = (copied as { id: string }).id
      expect(copyId).not.toBe(item.uid)
      const listedItems = (await account.getCollectionManager().getItemManager(collection).list()).data
      const copy = listedItems.find((candidate: any) => candidate.uid === copyId)
      expect(new TextDecoder().decode(await copy.getContent())).toBe(LATER_BODY)
    })

    it('keeps the target-missing mark on every later write of text held in the same tab', async () => {
      const { account, collection, item, base } = await shownNote()
      await failedSave(item, base)
      await deletedElsewhere(account, collection, item)
      await retryHeld(item.uid)
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])

      // Two more saves of typed text fail too; the second write goes in at the revision the first left.
      holdNoteDraft(item.uid, heldText(base, LATER_BODY))
      await settleNoteTextForCount()
      holdNoteDraft(item.uid, heldText(base, `${LATER_BODY} again`))
      await settleNoteTextForCount()

      expect((await recordPayload(item.uid)).body.content).toBe(`${LATER_BODY} again`)
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])
    })

    it('keeps the target-missing mark when text reopened after a reload is written again', async () => {
      const { account, collection, item, base } = await shownNote()
      await failedSave(item, base)
      await deletedElsewhere(account, collection, item)
      await retryHeld(item.uid)
      await reload(collection, item)
      const reopened = getHeldNoteDraft(item.uid)
      expect(reopened).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'unproved' })

      holdNoteDraft(item.uid, { ...reopened!, draft: { ...reopened!.draft, content: LATER_BODY } })
      await settleNoteTextForCount()

      expect((await recordPayload(item.uid)).body.content).toBe(LATER_BODY)
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])
      await reload(collection, item)
      expect(await reopenableTexts()).toEqual([LATER_BODY])
    })
  })

  describe('offline edits of a note deleted on another device', () => {
    /** An offline edit, queued as main's queueSealedNoteUpdate seals it (a v1 note record). */
    async function offlineEdit(item: any, base: HeldNoteDraft['base']) {
      server.offline = true
      const queued = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })
      server.offline = false
      expect(queued).toBe(true)
      expect((await recordPayload(item.uid)).v).toBe(1)
    }

    /** Another device saves other text in the note. */
    async function changedElsewhere(account: any, collection: any, item: any) {
      const peer = item._clone()
      await peer.setContent('PEER BODY held text')
      await account.getCollectionManager().getItemManager(collection).transaction([peer])
    }

    it('converts the edit replay holds as target-missing into note text that reopens after a reload', async () => {
      const { account, collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      await deletedElsewhere(account, collection, item)

      await useSyncStore.getState().replayOfflineQueue()

      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])
      expect(await recordPayload(item.uid)).toMatchObject({ v: 2, kind: 'note', body: { content: DRAFT_BODY } })
      await reload(collection, item)
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
      expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'unproved' })
    })

    it('reopens an offline edit already held as target-missing before this change', async () => {
      const { collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      // Held as main's replay held it: the v1 record, only its held mark changed.
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: 'target-missing' }, queueGuard())).toBe(true)

      await reload(collection, item)

      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
      expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'unproved' })
    })

    it('holds the edit as an offline edit when the note changed on another device, and converts it into note text that reopens after a reload', async () => {
      const { account, collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      await changedElsewhere(account, collection, item)

      await useSyncStore.getState().replayOfflineQueue()

      // Replay holds it as main does: the offline edit (v1), only its held mark changed.
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held base-changed`])
      expect(await recordPayload(item.uid)).toMatchObject({ v: 1, kind: 'note', body: { content: DRAFT_BODY } })
      await reload(collection, item)
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
      expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'unproved' })
      // The page that reopened it converted it into note text.
      expect(await recordPayload(item.uid)).toMatchObject({ v: 2, kind: 'note', body: { content: DRAFT_BODY } })
    })

    it('keeps text typed in the same editor after replay held the edit as base-changed in that record, and reopens it after a reload', async () => {
      const { account, collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      await changedElsewhere(account, collection, item)
      await useSyncStore.getState().replayOfflineQueue()
      const [record] = await getAll(queueGuard())
      // Precondition: replay held the offline edit, and the open editor's next save starts from it.
      expect(record?.held).toBe('base-changed')
      const typedBase = { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null }

      // More typing in that editor: its save goes into the held edit, as on main.
      const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: LATER_BODY }, { base: typedBase })
      expect(saved).toBe(true)
      await settleNoteTextForCount()

      // The newer text is in the note's one record, which waits as an offline edit again.
      expect((await getAll(queueGuard())).map((entry) => entry.id)).toEqual([record!.id])
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}`])
      expect((await recordPayload(item.uid)).body.content).toBe(LATER_BODY)
      // The next replay holds it again, and a reload reopens the newer text.
      await useSyncStore.getState().replayOfflineQueue()
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held base-changed`])
      await reload(collection, item)
      expect(await reopenableTexts()).toEqual([LATER_BODY])
      expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(LATER_BODY)
    })

    describe('after another tab of this browser converted the held edit', () => {
      const OTHER_TAB_BODY = 'PRIVATE BODY typed in another tab'
      const typedBase = { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null }

      /** The offline edit replay held as base-changed, converted into note text as another tab's page start does. */
      async function convertedElsewhere() {
        const shown = await shownNote()
        await offlineEdit(shown.item, shown.base)
        await changedElsewhere(shown.account, shown.collection, shown.item)
        await useSyncStore.getState().replayOfflineQueue()
        const opened = await openHeldNoteRecords()
        if (opened === 'not-ready') throw new Error('held record not opened')
        expect(opened.map((held) => held.draft.content)).toEqual([DRAFT_BODY])
        expect(await recordPayload(shown.item.uid)).toMatchObject({ v: 2, kind: 'note', body: { content: DRAFT_BODY } })
        const [record] = await getAll(queueGuard())
        return { ...shown, converted: opened[0]!, record: record! }
      }

      /** Another tab that took the record in stores its own text, or its copy, in it. */
      async function storedByOtherTab(converted: ReopenedHeldNote, content: string, copy?: SealedNoteCopy) {
        const recordBase = { title: '', content: '', revision: converted.base.revision, digestOnly: converted.base.digest }
        const draft = { title: DRAFT_TITLE, content }
        const written = await writeHeldNoteRecord(converted.itemUid, converted.collectionUid, draft, recordBase, copy, converted.ref)
        expect(written).toMatchObject({ id: converted.ref.id, rev: converted.ref.rev + 1 })
      }

      /** More typing in this tab's open editor, which never took that record in; it holds the text as the editor does (page.tsx). */
      async function typedInThisTab(item: any, collection: any, content = LATER_BODY) {
        // As the editor words a refusal: one with no reason could not be proved (page.tsx).
        let refusal: HeldNoteDraft['failed'] | undefined
        const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content }, {
          base: typedBase,
          onRefused: (reason) => { refusal = reason ?? 'unproved' },
        })
        expect(saved).toBe(false)
        expect(refusal).toBeDefined()
        holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content }, base: typedBase, failed: refusal!, notebookId: collection.uid })
        await settleNoteTextForCount()
      }

      it('stores text typed in the same editor in the note\'s record, which reopens it after a reload', async () => {
        const { collection, item, record, converted } = await convertedElsewhere()

        await typedInThisTab(item, collection)

        // The note's one record, updated in place, holds the newer text: it is not only in this page.
        expect((await getAll(queueGuard())).map((entry) => entry.id)).toEqual([record.id])
        expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held base-changed`])
        expect((await recordPayload(item.uid)).body.content).toBe(LATER_BODY)
        expect(noteIdsWithTextOnlyInPage().has(item.uid)).toBe(false)
        // It keeps the converted edit's base: the version that edit was typed on.
        expect((await recordPayload(item.uid)).base).toEqual(converted.base)
        await reload(collection, item)
        expect(await reopenableTexts()).toEqual([LATER_BODY])
        expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(LATER_BODY)
      })

      it('keeps the converted edit\'s base in the record when the same editor is typed on again', async () => {
        const { collection, item, record, converted } = await convertedElsewhere()
        await typedInThisTab(item, collection)

        await typedInThisTab(item, collection, `${LATER_BODY} again`)

        expect((await getAll(queueGuard())).map((entry) => entry.id)).toEqual([record.id])
        const now = await recordPayload(item.uid)
        expect(now.body.content).toBe(`${LATER_BODY} again`)
        expect(now.base).toEqual(converted.base)
      })

      it('stores text typed after a Retry of that record in it too, never taking it for another tab\'s', async () => {
        const { collection, item, record, converted } = await convertedElsewhere()
        await typedInThisTab(item, collection)
        const [stored] = await getAll(queueGuard())
        await retryHeld(item.uid)
        // Precondition: Retry and the replay that held it again moved the record on; its text is the same.
        const [heldAgain] = await getAll(queueGuard())
        expect([heldAgain!.id, heldAgain!.held]).toEqual([record.id, 'base-changed'])
        expect(heldAgain!.rev!).toBeGreaterThan(stored!.rev!)
        expect((await recordPayload(item.uid)).body.content).toBe(LATER_BODY)

        await typedInThisTab(item, collection, `${LATER_BODY} again`)

        expect((await getAll(queueGuard())).map((entry) => entry.id)).toEqual([record.id])
        expect((await recordPayload(item.uid)).body.content).toBe(`${LATER_BODY} again`)
        expect(noteIdsWithTextOnlyInPage().has(item.uid)).toBe(false)
        // The write after that one keeps the converted edit's base too.
        await typedInThisTab(item, collection, `${LATER_BODY} once more`)
        const now = await recordPayload(item.uid)
        expect(now.body.content).toBe(`${LATER_BODY} once more`)
        expect(now.base).toEqual(converted.base)
      })

      it('never replaces a record that holds another tab\'s text: the text stays only in this page', async () => {
        const { collection, item, converted } = await convertedElsewhere()
        await storedByOtherTab(converted, OTHER_TAB_BODY)

        await typedInThisTab(item, collection)

        expect((await recordPayload(item.uid)).body.content).toBe(OTHER_TAB_BODY)
        expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(LATER_BODY)
        expect(noteIdsWithTextOnlyInPage().has(item.uid)).toBe(true)
        expect(await reopenableTexts()).toEqual([OTHER_TAB_BODY])
      })

      it('never replaces a record that holds another tab\'s copy of the same text: the text stays only in this page', async () => {
        const { collection, item, converted } = await convertedElsewhere()
        await storedByOtherTab(converted, DRAFT_BODY, { uid: 'copy-uid', item: 'AAAA', revision: 'r1', sent: ['r1'] })

        await typedInThisTab(item, collection)

        expect(await recordPayload(item.uid)).toMatchObject({ body: { content: DRAFT_BODY }, copy: { uid: 'copy-uid' } })
        expect(getHeldNoteDraft(item.uid)?.draft.content).toBe(LATER_BODY)
        expect(noteIdsWithTextOnlyInPage().has(item.uid)).toBe(true)
        expect(await reopenableTexts()).toEqual([DRAFT_BODY])
      })
    })

    it('keeps the target-missing mark when text typed on that held edit is stored in its record by a page that knew no record', async () => {
      const { account, collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      await deletedElsewhere(account, collection, item)
      await useSyncStore.getState().replayOfflineQueue()
      const [record] = await getAll(queueGuard())
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])
      const typedBase = { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null }

      const written = await writeHeldNoteRecord(item.uid, collection.uid, { title: DRAFT_TITLE, content: LATER_BODY }, typedBase, undefined, undefined, 'base-changed')

      // The same record, updated in place: its note is gone, so it keeps reopening as refused text.
      expect(written).toMatchObject({ id: record!.id, rev: (record!.rev as number) + 1 })
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held target-missing`])
      expect((await recordPayload(item.uid)).body.content).toBe(LATER_BODY)
    })

    it('reopens an offline edit held as base-changed by main\'s replay', async () => {
      const { collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      // Held as main's replay held it: the v1 record, only its held mark changed.
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: 'base-changed' }, queueGuard())).toBe(true)

      await reload(collection, item)

      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
      expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: { content: DRAFT_BODY }, failed: 'unproved' })
      expect(await recordPayload(item.uid)).toMatchObject({ v: 2, kind: 'note', body: { content: DRAFT_BODY } })
    })

    it('leaves an offline edit held for any other reason as it is', async () => {
      const { collection, item, base } = await shownNote()
      await offlineEdit(item, base)
      const [record] = await getAll(queueGuard())
      expect(await casStub(record!.id, record!.rev, { held: 'retry-exhausted' }, queueGuard())).toBe(true)

      await reload(collection, item)

      expect(await reopenableTexts()).toEqual([])
      expect(getHeldNoteDraft(item.uid)).toBeUndefined()
      expect((await recordPayload(item.uid)).v).toBe(1)
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
    })
  })
})

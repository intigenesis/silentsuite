// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The queue's replaceStub, as is, except that a test can run something just before it: the replay,
// so the editor's queued save reads the record before replay holds it and replaces it after. A test
// can also make the next read of a note's outstanding records fail as this device's storage can.
const hook = vi.hoisted(() => ({
  beforeReplaceStub: null as null | (() => Promise<void>),
  beforeNextRead: null as null | (() => Promise<void>),
  failNextRead: null as null | string,
}))
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return {
    ...actual,
    replaceStub: async (...args: Parameters<typeof actual.replaceStub>) => {
      const before = hook.beforeReplaceStub
      hook.beforeReplaceStub = null
      if (before) await before()
      return actual.replaceStub(...args)
    },
    readOutstanding: async (...args: Parameters<typeof actual.readOutstanding>) => {
      const before = hook.beforeNextRead
      hook.beforeNextRead = null
      if (before) await before()
      const failure = hook.failNextRead
      hook.failNextRead = null
      if (failure) throw new DOMException('Synthetic storage failure', failure)
      return actual.readOutstanding(...args)
    },
  }
})
// The data cache's queue payload open, as is, except that a test can make the opens it names fail.
const opens = vi.hoisted(() => ({ plan: [] as ('pass' | 'fail')[] }))
vi.mock('@/app/lib/data-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/data-cache')>()
  return {
    ...actual,
    openQueuePayload: async (...args: Parameters<typeof actual.openQueuePayload>) => {
      if (opens.plan.shift() === 'fail') throw new DOMException('Synthetic open failure', 'OperationError')
      return actual.openQueuePayload(...args)
    },
  }
})
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { _resetForTests as resetOfflineQueue, casStub, getAll, replay } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { _resetDeletedNotebooksForTests, useEtebaseStore } from '../use-etebase-store'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  getHeldNoteDraft,
  holdNoteDraft,
  registerNoteEditor,
  releaseHeldNoteDraft,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { EtebaseRequest, FINGERPRINT, deleteDatabase, installNoteAccount, makeSavedNote, queueGuard, serverText } from './web744-sdk-fixture'
import { SharingServer, openRecordPayload } from './read-only-sharing-server'

// An editor's save of typing on its queued offline edit runs while replay holds that edit as this
// note's held text (the notebook turned read-only). The save is refused with that reason, and the
// typing is stored in the held record, from the record's base, whichever ends first.

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title'
const BASE_BODY = 'Base body'
const DRAFT_TITLE = 'Title typed offline'
const DRAFT_BODY = 'Text typed offline'
const TYPED_AFTER = 'Typed on the offline text while the replay ran'

describe('an editor save that runs across the replay holding its note as read-only', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  const unregister: (() => void)[] = []

  beforeEach(async () => {
    hook.beforeReplaceStub = null
    hook.beforeNextRead = null
    hook.failNextRead = null
    opens.plan = []
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    await _resetDeletedNotebooksForTests()
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    useAuthStore.setState({ canWrite: () => true } as any)
  })

  afterEach(async () => {
    while (unregister.length > 0) unregister.pop()!()
    await _resetDeletedNotebooksForTests()
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  /** A note in a shared notebook, with one edit queued offline on it. */
  async function queuedEdit() {
    const { account, collection: shared, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(shared, [item])
    installNoteAccount(account, shared, item)
    useNotebookStore.setState({ activeListId: 'all', lists: [{ id: shared.uid, name: 'Shared', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({ notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: shared.uid, created_at: at, updated_at: at, revision: item.etag }] } as any)
    server.offline = true
    expect(await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, {
      base: { title: BASE_TITLE, content: BASE_BODY, revision: item.etag },
    })).toBe(true)
    server.offline = false
    const [record] = await getAll(queueGuard())
    const payload = await openRecordPayload(record, FINGERPRINT)
    expect(payload?.v).toBe(1)
    return { account, shared, item, payload }
  }

  async function replayQueue() {
    const guard = queueGuard()
    return replay((queued, checkpoint) => useEtebaseStore.getState().replayQueuedMutation(queued, guard, checkpoint), guard)
  }

  async function recordNow() {
    const [record] = await getAll(queueGuard())
    return { record, payload: await openRecordPayload(record, FINGERPRINT) }
  }

  /** The editor's save of its typing, typed on the queued text; the replay runs inside it. */
  async function saveAcrossReplay(id: string, lineage: { base: any }, afterReplay?: () => void) {
    let refusedWith: string | null = null
    let replayed = false
    hook.beforeReplaceStub = async () => {
      await replayQueue()
      replayed = true
      afterReplay?.()
    }
    const draft = { title: DRAFT_TITLE, content: TYPED_AFTER }
    const saved = await useNoteStore.getState().updateNote(id, draft, {
      base: lineage.base,
      onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
    })
    // Precondition: the replay ran between the save's read of the record and its replace.
    expect(replayed).toBe(true)
    return { saved, refusedWith, draft }
  }

  it('T14: a mounted editor: the save is refused as read-only, and its typing goes into the record from its base', async () => {
    const { account, shared, item, payload } = await queuedEdit()
    const lineage: { base: any } = { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } }
    unregister.push(registerNoteEditor(item.uid, {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => false,
      base: () => lineage.base,
      draft: () => ({ title: DRAFT_TITLE, content: TYPED_AFTER }),
      rebase: (from, to) => {
        if (lineage.base !== from) return false
        lineage.base = to
        return true
      },
      flushAndWait: async () => {},
    }))
    server.readOnly.add(shared.uid)

    const { saved, refusedWith, draft } = await saveAcrossReplay(item.uid, lineage)
    // The editor's settle (page.tsx flush) holds the text on its lineage's base as it is now.
    holdNoteDraft(item.uid, { draft, base: lineage.base, failed: refusedWith as any })
    await settleNoteTextForCount()

    expect([saved, refusedWith]).toEqual([false, 'read-only'])
    const { record, payload: now } = await recordNow()
    expect([record.held, now.v, now.body.content]).toEqual(['retry-exhausted', 2, TYPED_AFTER])
    expect(now.base).toEqual(payload.base)
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })

  it('T14: a mounted editor: write access back before the save reads the notebook saves its typing, proved from the record\'s base', async () => {
    const { account, shared, item } = await queuedEdit()
    const lineage: { base: any } = { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } }
    unregister.push(registerNoteEditor(item.uid, {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => false,
      base: () => lineage.base,
      draft: () => ({ title: DRAFT_TITLE, content: TYPED_AFTER }),
      rebase: (from, to) => {
        if (lineage.base !== from) return false
        lineage.base = to
        return true
      },
      flushAndWait: async () => {},
    }))
    server.readOnly.add(shared.uid)

    // The owner gives write access back right after the replay held the record.
    const { saved, refusedWith } = await saveAcrossReplay(item.uid, lineage, () => { server.readOnly.delete(shared.uid) })

    // Precondition: the replay held the record as read-only text before the save went on.
    expect(server.writes().map((request) => request.status)).toEqual([403, 200])
    expect([saved, refusedWith]).toEqual([true, null])
    expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    // The editor's settle releases the text, and the record it took in is deleted.
    releaseHeldNoteDraft(item.uid)
    await settleNoteTextForCount()
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('T14: the replay holding the record before the save reads the queue: write access back saves the typing from the record\'s base', async () => {
    const { account, shared, item } = await queuedEdit()
    server.readOnly.add(shared.uid)
    let replayed = false
    hook.beforeNextRead = async () => {
      await replayQueue()
      replayed = true
      server.readOnly.delete(shared.uid)
    }
    let refusedWith: string | null = null
    const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: TYPED_AFTER }, {
      base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null },
      onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
    })

    // Precondition: the replay held the record as read-only text before the save read the queue.
    expect(replayed).toBe(true)
    expect(server.writes().map((request) => request.status)).toEqual([403, 200])
    expect([saved, refusedWith]).toEqual([true, null])
    expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    await settleNoteTextForCount()
    expect(await getAll(queueGuard())).toEqual([])
  })

  it('T14: a held record that moved on before the save landed is left as it is', async () => {
    const { account, shared, item } = await queuedEdit()
    server.readOnly.add(shared.uid)
    let gate: ReturnType<SharingServer['holdNextWrite']> | null = null
    hook.beforeNextRead = async () => {
      await replayQueue()
      server.readOnly.delete(shared.uid)
      gate = server.holdNextWrite()
    }
    const saving = useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: TYPED_AFTER }, {
      base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null },
    })
    await vi.waitFor(() => expect(gate).not.toBeNull())
    await gate!.arrived
    // While the save's write is on its way, the record moves on (as another tab's write would move it).
    const [held] = await getAll(queueGuard())
    expect(await casStub(held!.id, held!.rev, { retryCount: 1 }, queueGuard())).toBe(true)
    gate!.release()

    expect(await saving).toBe(true)
    expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    // Not deleted: it is no longer the record this save read.
    const { record, payload } = await recordNow()
    expect([record.id, record.rev, record.held, payload.body.content]).toEqual([held!.id, held!.rev! + 1, 'retry-exhausted', DRAFT_BODY])
  })

  it('T14: a held record that does not open a second time leaves the save as for the note\'s own held text, never merged into it', async () => {
    const { account, shared, item } = await queuedEdit()
    server.readOnly.add(shared.uid)
    hook.beforeNextRead = async () => {
      await replayQueue()
      // The save's first open of the record passes, its second fails.
      opens.plan = ['pass', 'fail']
    }
    let refusedWith: string | null = null
    const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: TYPED_AFTER }, {
      base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null },
      onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
    })

    // Precondition: both planned opens were used.
    expect(opens.plan).toEqual([])
    // Refused for its reason, the notebook still read-only; the record keeps the queued text, held.
    expect([saved, refusedWith]).toEqual([false, 'read-only'])
    expect(server.writes().map((request) => request.status)).toEqual([403])
    const { record, payload } = await recordNow()
    expect([record.held, payload.v, payload.body.content]).toEqual(['retry-exhausted', 2, DRAFT_BODY])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })

  /**
   * A save typed on queued text, when replay has held the note's record as read-only text and the
   * owner has given write access back: `openPlan` is how the save's opens of that record go.
   */
  async function saveOnQueuedTextOnceWritable(baseContent: string, openPlan: ('pass' | 'fail')[]) {
    const { account, shared, item } = await queuedEdit()
    server.readOnly.add(shared.uid)
    let replayed = false
    hook.beforeNextRead = async () => {
      await replayQueue()
      replayed = true
      server.readOnly.delete(shared.uid)
      opens.plan = [...openPlan]
    }
    let refusedWith: string | null = null
    const saved = await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: TYPED_AFTER }, {
      base: { title: DRAFT_TITLE, content: baseContent, revision: null },
      onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
    })
    // Preconditions: the replay held the record before the save read the queue, and the planned opens were used.
    expect(replayed).toBe(true)
    expect(opens.plan).toEqual([])
    return { account, shared, item, saved, refusedWith }
  }

  it.each([
    ['typed on other queued text than the record holds', 'Other text queued in another tab', ['pass']],
    ['whose second open of the record fails', DRAFT_BODY, ['pass', 'fail']],
  ] as const)('T14: a save on queued text %s, once write access is back, is refused unproved, never as changed', async (_case, baseContent, openPlan) => {
    const { account, shared, item, saved, refusedWith } = await saveOnQueuedTextOnceWritable(baseContent, [...openPlan])

    // Nothing proves the note moved on: its server text was never the queued text the save was typed on.
    expect([saved, refusedWith]).toEqual([false, 'unproved'])
    expect(server.writes().map((request) => request.status)).toEqual([403])
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
    const { record, payload } = await recordNow()
    expect([record.held, payload.v, payload.body.content]).toEqual(['retry-exhausted', 2, DRAFT_BODY])
  })

  it('T14: a closing save: write access back before the save reads the notebook saves its typing, and the record it superseded is deleted', async () => {
    const { account, shared, item } = await queuedEdit()
    beginClosingNoteSave(item.uid)
    server.readOnly.add(shared.uid)

    const { saved, refusedWith } = await saveAcrossReplay(
      item.uid,
      { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } },
      () => { server.readOnly.delete(shared.uid) },
    )
    // The closing editor's settle: the save was accepted, then the closing save ends.
    releaseHeldNoteDraft(item.uid)
    endClosingNoteSave(item.uid)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await settleNoteTextForCount()

    // Precondition: the replay held the record as read-only text before the save went on.
    expect(server.writes().map((request) => request.status)).toEqual([403, 200])
    expect([saved, refusedWith]).toEqual([true, null])
    expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    // Nothing older is left to come back: no record, and nothing taken in once the closing save ended.
    expect(await getAll(queueGuard())).toEqual([])
    expect(getHeldNoteDraft(item.uid)).toBeUndefined()
    expect(useNoteStore.getState().heldTextReopenedNotes).toEqual({})
  })

  it('T14: a closing save: its typing is taken into the record once it ends', async () => {
    const { shared, item, payload } = await queuedEdit()
    beginClosingNoteSave(item.uid)
    server.readOnly.add(shared.uid)

    const { saved, refusedWith, draft } = await saveAcrossReplay(item.uid, { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } })
    // The closing editor's settle: the text is held on the base it was typed on, then the save ends.
    holdNoteDraft(item.uid, { draft, base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null }, failed: refusedWith as any })
    endClosingNoteSave(item.uid)

    expect([saved, refusedWith]).toEqual([false, 'read-only'])
    await vi.waitFor(async () => {
      const { payload: now } = await recordNow()
      expect(now.body.content).toBe(TYPED_AFTER)
    })
    await settleNoteTextForCount()
    const { record, payload: now } = await recordNow()
    expect([record.held, now.v]).toEqual(['retry-exhausted', 2])
    expect(now.base).toEqual(payload.base)
    expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft, failed: 'read-only', base: { revision: payload.base.revision, digestOnly: payload.base.digest } })
  })

  it.each(['QuotaExceededError', 'AbortError'])('T14: storage that fails (%s) the read after the replay held the record fails the save, with no refusal', async (errorName) => {
    const { account, shared, item, payload } = await queuedEdit()
    server.readOnly.add(shared.uid)

    const { saved, refusedWith } = await saveAcrossReplay(
      item.uid,
      { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } },
      () => { hook.failNextRead = errorName },
    )

    // Precondition: the failure was used by the save's read, not left for a later one.
    expect(hook.failNextRead).toBeNull()
    expect([saved, refusedWith]).toEqual([false, null])
    // The record replay held keeps the queued text, held as read-only text; nothing reached the server.
    const { record, payload: now } = await recordNow()
    expect([record.held, now.v, now.body.content]).toEqual(['retry-exhausted', 2, DRAFT_BODY])
    expect(now.base).toEqual(payload.base)
    expect(await serverText(account, shared, item.uid)).toBe(BASE_BODY)
  })
})

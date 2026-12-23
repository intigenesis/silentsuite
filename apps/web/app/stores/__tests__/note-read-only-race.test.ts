// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The queue's replaceStub, as is, except that a test can run something just before it: the replay,
// so the editor's queued save reads the record before replay holds it and replaces it after. A test
// can also make the next read of a note's outstanding records fail as this device's storage can,
// and make the next write of held text wait before it reads or writes anything.
const hook = vi.hoisted(() => ({
  beforeReplaceStub: null as null | (() => Promise<void>),
  beforeNextRead: null as null | (() => Promise<void>),
  beforeHeldWrite: null as null | (() => Promise<void>),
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
// The data cache's queue payload open, as is, except that a test can count the opens and make those it names fail.
const opens = vi.hoisted(() => ({ plan: [] as ('pass' | 'fail')[], count: 0 }))
vi.mock('@/app/lib/data-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/data-cache')>()
  return {
    ...actual,
    openQueuePayload: async (...args: Parameters<typeof actual.openQueuePayload>) => {
      opens.count += 1
      if (opens.plan.shift() === 'fail') throw new DOMException('Synthetic open failure', 'OperationError')
      return actual.openQueuePayload(...args)
    },
    ensureEncryptedEnvelope: async (...args: Parameters<typeof actual.ensureEncryptedEnvelope>) => {
      const before = hook.beforeHeldWrite
      hook.beforeHeldWrite = null
      if (before) await before()
      return actual.ensureEncryptedEnvelope(...args)
    },
  }
})
// The page's listeners for held records other tabs change, as is, kept so that a test can tell the page of a change.
const otherTab = vi.hoisted(() => ({ tells: null as null | import('@/app/lib/note-text-in-other-tabs').HeldRecordListeners }))
vi.mock('@/app/lib/note-text-in-other-tabs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/note-text-in-other-tabs')>()
  return {
    ...actual,
    listenForHeldRecordChanges: (listeners: Parameters<typeof actual.listenForHeldRecordChanges>[0]) => {
      otherTab.tells = listeners
      actual.listenForHeldRecordChanges(listeners)
    },
  }
})
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { _resetForTests as resetOfflineQueue, casStub, getAll, replay } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache, sealQueuePayload } from '@/app/lib/data-cache'
import { _resetDeletedNotebooksForTests, _settleDeletedNotebookReconcileForTests, useEtebaseStore } from '../use-etebase-store'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  getHeldNoteDraft,
  getNoteObligation,
  heldNoteRecordReadOnly,
  holdNoteDraft,
  observeNoteCustody,
  registerNoteEditor,
  releaseHeldNoteDraft,
  reopenHeldNoteText,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { heldEditRetried, useSyncStore } from '../use-sync-store'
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
const SECOND_BODY = 'A second edit typed offline on the first'

describe('an editor save that runs across the replay holding its note as read-only', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  const unregister: (() => void)[] = []

  beforeEach(async () => {
    hook.beforeReplaceStub = null
    hook.beforeNextRead = null
    hook.beforeHeldWrite = null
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

  /** A note in a shared notebook, with one edit queued offline on it, typed at the note's revision unless told otherwise. */
  async function queuedEdit({ revisionKnown = true }: { revisionKnown?: boolean } = {}) {
    const { account, collection: shared, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(shared, [item])
    installNoteAccount(account, shared, item)
    useNotebookStore.setState({ activeListId: 'all', lists: [{ id: shared.uid, name: 'Shared', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({ notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: shared.uid, created_at: at, updated_at: at, revision: item.etag }] } as any)
    server.offline = true
    expect(await useNoteStore.getState().updateNote(item.uid, { title: DRAFT_TITLE, content: DRAFT_BODY }, {
      base: { title: BASE_TITLE, content: BASE_BODY, revision: revisionKnown ? item.etag : null },
    })).toBe(true)
    server.offline = false
    const [record] = await getAll(queueGuard())
    const payload = await openRecordPayload(record, FINGERPRINT)
    expect(payload?.v).toBe(1)
    expect(payload.base.revision).toBe(revisionKnown ? item.etag : null)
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

  /** The queued edit reaches the server, but its answer does not reach this device: it stays queued. */
  async function landWithItsAnswerLost({ account, shared, item }: Awaited<ReturnType<typeof queuedEdit>>) {
    const answered = EtebaseRequest.default
    let lost = 0
    EtebaseRequest.default = async (url: string, options: any) => {
      const answer = await answered(url, options)
      if (String(options?.method).toLowerCase() !== 'post' || !url.includes('/item/')) return answer
      lost += 1
      throw new TypeError('Network request failed')
    }
    await replayQueue()
    EtebaseRequest.default = answered
    // Preconditions: one write landed, and the edit is queued as before, not held.
    expect([lost, await serverText(account, shared, item.uid)]).toEqual([1, DRAFT_BODY])
    const { record, payload } = await recordNow()
    expect([record.held, payload.v, payload.body.content]).toEqual([undefined, 1, DRAFT_BODY])
  }

  /** A second offline edit, typed on the first: it takes the first one's place in the queue, and names it as replaced. */
  async function editedOfflineAgain(id: string) {
    server.offline = true
    expect(await useNoteStore.getState().updateNote(id, { title: DRAFT_TITLE, content: SECOND_BODY }, {
      base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null },
    })).toBe(true)
    server.offline = false
    const { payload } = await recordNow()
    expect([payload.v, payload.body.content, payload.prior.length]).toEqual([1, SECOND_BODY, 1])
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

  it.each([
    ['its typing', null, false],
    ['its typing on a second offline edit too', null, true],
    ['nothing when another device typed over it', 'Typed on another device', false],
  ] as const)('T14: a closing save on a queued edit that reached the server with its answer lost: write access back before the save reads the notebook saves %s', async (_case, elsewhere, editedAgain) => {
    const opened = await queuedEdit()
    const { account, shared, item } = opened
    await landWithItsAnswerLost(opened)
    if (editedAgain) await editedOfflineAgain(item.uid)
    beginClosingNoteSave(item.uid)
    server.readOnly.add(shared.uid)
    if (elsewhere !== null) {
      const items = account.getCollectionManager().getItemManager(shared)
      const landed = (await items.list()).data.find((candidate: any) => candidate.uid === item.uid)
      server.onRefusedWrite = async () => {
        server.readOnly.delete(shared.uid)
        await landed.setContent(elsewhere)
        await items.transaction([landed])
        server.readOnly.add(shared.uid)
      }
    }

    const { saved, refusedWith } = await saveAcrossReplay(
      item.uid,
      { base: { title: DRAFT_TITLE, content: editedAgain ? SECOND_BODY : DRAFT_BODY, revision: null } },
      () => { server.readOnly.delete(shared.uid) },
    )
    endClosingNoteSave(item.uid)
    await settleNoteTextForCount()

    expect([saved, refusedWith]).toEqual(elsewhere === null ? [true, null] : [false, 'unproved'])
    expect(await serverText(account, shared, item.uid)).toBe(elsewhere ?? TYPED_AFTER)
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

  // The closing save's end starts two things: its held text is written into the note's record, and that record is
  // taken in. The write can land first: the record then holds the newer text, and the page already knows it.
  // Usually the take-in ends first, and the text is stored from the record's base after it.
  describe.each([
    ['before the take-in', 'before'],
    ['inside the take-in, after its read of the record', 'inside'],
    ['after the take-in', 'after'],
  ] as const)('T14: a closing save whose text is stored %s', (_case, order) => {
    const TYPED_ON = { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null }
    const DRAFT = { title: DRAFT_TITLE, content: TYPED_AFTER }

    /** The closing editor's settle: the text is held on the queued text it was typed on, then the save ends. */
    async function holdThenEnd(id: string, failed: string | null, typedAgain?: string, typedOn: typeof TYPED_ON = TYPED_ON) {
      let landed = false
      const hold = (content: string) => holdNoteDraft(id, { draft: { title: DRAFT_TITLE, content }, base: typedOn, failed: failed as any })
      if (order === 'before') {
        hold(TYPED_AFTER)
        await settleNoteTextForCount()
        if (typedAgain !== undefined) {
          hold(typedAgain)
          await settleNoteTextForCount()
        }
        landed = true
        endClosingNoteSave(id)
      } else if (order === 'after') {
        hook.beforeHeldWrite = async () => {
          await vi.waitFor(() => expect(getHeldNoteDraft(id)?.base.digestOnly).toBeDefined())
          landed = true
        }
        hold(TYPED_AFTER)
        endClosingNoteSave(id)
        await settleNoteTextForCount()
      } else {
        // The write waits for the take-in's read of the record, and the take-in's next read waits for the write.
        let recordRead = () => {}
        const read = new Promise<void>((resolve) => { recordRead = resolve })
        hook.beforeHeldWrite = () => read
        hold(TYPED_AFTER)
        const stored = settleNoteTextForCount()
        hook.beforeNextRead = async () => {
          recordRead()
          await stored
          landed = true
        }
        endClosingNoteSave(id)
        await stored
        await vi.waitFor(() => expect(landed).toBe(true))
      }
      // Preconditions: the order was forced, and the record holds the newest text.
      expect([landed, hook.beforeHeldWrite, hook.beforeNextRead]).toEqual([true, null, null])
      expect((await recordNow()).payload.body.content).toBe(typedAgain ?? TYPED_AFTER)
    }

    /**
     * Runs the take-in to its end: the same one again, awaited. One the closing save's end started that is not done
     * yet is done by it, and one that is done leaves it nothing to do.
     */
    async function takeInEnded(id: string) {
      const { record } = await recordNow()
      await heldNoteRecordReadOnly(id, { id: record.id })
      await settleNoteTextForCount()
    }

    /** A closing save of typing on the queued edit, refused as read-only; its notebook stays read-only. */
    async function closedOverReadOnly({ landed = false, editedAgain = false, ...options }: { revisionKnown?: boolean; landed?: boolean; editedAgain?: boolean } = {}) {
      const opened = await queuedEdit(options)
      if (landed) await landWithItsAnswerLost(opened)
      if (editedAgain) await editedOfflineAgain(opened.item.uid)
      beginClosingNoteSave(opened.item.uid)
      server.readOnly.add(opened.shared.uid)
      const { saved, refusedWith } = await saveAcrossReplay(opened.item.uid, { base: editedAgain ? { ...TYPED_ON, content: SECOND_BODY } : TYPED_ON })
      expect([saved, refusedWith]).toEqual([false, 'read-only'])
      // Precondition: the save saw the queued edit, so the note owes a proof until its text moves on.
      expect(getNoteObligation(opened.item.uid)).toBeDefined()
      return { ...opened, refusedWith }
    }

    /** The banner's Retry (handleRetryHeld in PendingSyncBanner.tsx) on the note's record. */
    async function retryHeld() {
      const { record } = await recordNow()
      const guard = queueGuard()
      expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, guard)).toBe(true)
      heldEditRetried('notes', guard.accountEpoch)
      await useSyncStore.getState().replayOfflineQueue()
    }

    /** The owner gives write access back, and the notebook is listed so. */
    function writeAccessBack(sharedUid: string) {
      server.readOnly.delete(sharedUid)
      useNotebookStore.setState((state: any) => ({ lists: state.lists.map((list: any) => (list.id === sharedUid ? { ...list, accessLevel: 2 } : list)) }))
    }

    /** A reload: the page's own memory is gone, and held text reopens from its record. */
    async function reload() {
      await settleNoteTextForCount()
      resetNoteLifecycle()
      await reopenHeldNoteText()
    }

    /** A save of the note's held text as an editor that opens on it makes it. */
    async function saveHeld(id: string, content: string = TYPED_AFTER) {
      const held = getHeldNoteDraft(id)!
      expect(held.draft).toEqual({ title: DRAFT_TITLE, content })
      let refusedWith: string | null = null
      const saved = await useNoteStore.getState().updateNote(id, held.draft, {
        base: held.base,
        obligation: getNoteObligation(id),
        onRefused: (reason) => { refusedWith = reason ?? 'unproved' },
      })
      return { saved, refusedWith }
    }

    it('keeps the record on the queued edit\'s own base, with the newer text', async () => {
      const { item, payload, refusedWith } = await closedOverReadOnly()
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)

      const { record, payload: now } = await recordNow()
      expect([record.held, now.v, now.body.content]).toEqual(['retry-exhausted', 2, TYPED_AFTER])
      expect(now.base).toEqual(payload.base)
    })

    it('moves the page\'s held text onto that base, as read-only text that owes nothing', async () => {
      const { item, payload, refusedWith } = await closedOverReadOnly()
      await holdThenEnd(item.uid, refusedWith)

      await vi.waitFor(() => expect(getHeldNoteDraft(item.uid)).toMatchObject({
        draft: DRAFT, failed: 'read-only', base: { revision: payload.base.revision, digestOnly: payload.base.digest },
      }))
      expect(getNoteObligation(item.uid)).toBeUndefined()
    })

    it.each([['in the open page', false], ['after a reload', true]] as const)('saves the text once write access is back, %s', async (_when, reloaded) => {
      const { account, shared, item, refusedWith } = await closedOverReadOnly()
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)
      if (reloaded) await reload()
      writeAccessBack(shared.uid)

      expect(await saveHeld(item.uid)).toEqual({ saved: true, refusedWith: null })
      expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    })

    it.each([['in the open page', false], ['after a reload', true]] as const)('refuses the text when the note changed on another device, and keeps both texts, %s', async (_when, reloaded) => {
      const { account, shared, item, refusedWith } = await closedOverReadOnly()
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)
      if (reloaded) await reload()
      writeAccessBack(shared.uid)
      const peer = item._clone()
      await peer.setContent('Typed on another device')
      await account.getCollectionManager().getItemManager(shared).transaction([peer])

      expect((await saveHeld(item.uid)).saved).toBe(false)
      expect(await serverText(account, shared, item.uid)).toBe('Typed on another device')
      expect(getHeldNoteDraft(item.uid)?.draft).toEqual(DRAFT)
      expect((await recordNow()).payload.body.content).toBe(TYPED_AFTER)
    })

    it('sends the text with the banner\'s Retry when the queued edit had reached the server with its answer lost', async () => {
      const { account, shared, item, refusedWith } = await closedOverReadOnly({ landed: true })
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)
      writeAccessBack(shared.uid)

      await retryHeld()
      expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    })

    it.each([['in the open page', false], ['after a reload', true]] as const)('saves the text when the queued edit had reached the server with its answer lost, %s', async (_when, reloaded) => {
      const { account, shared, item, refusedWith } = await closedOverReadOnly({ landed: true })
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)
      if (reloaded) await reload()
      writeAccessBack(shared.uid)

      expect(await saveHeld(item.uid)).toEqual({ saved: true, refusedWith: null })
      expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    })

    it.each([['the banner\'s Retry', 'retry'], ['a save in the open page', 'page'], ['a save after a reload', 'reload']] as const)('sends the text when the first of two offline edits had reached the server with its answer lost: %s', async (_route, route) => {
      const { account, shared, item, refusedWith } = await closedOverReadOnly({ landed: true, editedAgain: true })
      await holdThenEnd(item.uid, refusedWith, undefined, { ...TYPED_ON, content: SECOND_BODY })
      await takeInEnded(item.uid)
      if (route === 'reload') await reload()
      writeAccessBack(shared.uid)

      if (route === 'retry') await retryHeld()
      else expect(await saveHeld(item.uid)).toEqual({ saved: true, refusedWith: null })
      expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    })

    it('still sends text typed after a reload on text whose queued edit had reached the server with its answer lost', async () => {
      const typedLater = 'Typed after the reload, the notebook still read-only'
      const { account, shared, item, refusedWith } = await closedOverReadOnly({ landed: true })
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)
      await reload()
      holdNoteDraft(item.uid, { ...getHeldNoteDraft(item.uid)!, draft: { title: DRAFT_TITLE, content: typedLater }, failed: 'read-only' })
      await settleNoteTextForCount()
      expect((await recordNow()).payload.body.content).toBe(typedLater)
      writeAccessBack(shared.uid)

      await retryHeld()
      expect(await serverText(account, shared, item.uid)).toBe(typedLater)
    })

    it.each([['the banner\'s Retry', 'retry'], ['a save in the open page', 'page'], ['a save after a reload', 'reload']] as const)('never overwrites text typed on another device over a queued edit whose answer was lost: %s', async (_route, route) => {
      const { account, shared, item, refusedWith } = await closedOverReadOnly({ landed: true })
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)
      if (route === 'reload') await reload()
      writeAccessBack(shared.uid)
      const items = account.getCollectionManager().getItemManager(shared)
      const landed = (await items.list()).data.find((candidate: any) => candidate.uid === item.uid)
      await landed.setContent('Typed on another device')
      await items.transaction([landed])

      if (route === 'retry') await retryHeld()
      else expect((await saveHeld(item.uid)).saved).toBe(false)
      expect(await serverText(account, shared, item.uid)).toBe('Typed on another device')
      expect((await recordNow()).payload.body.content).toBe(TYPED_AFTER)
    })

    // A take-in that ends first takes in both of the texts below.
    if (order !== 'after') {
      it('leaves the page\'s text on its own base when the queued edit had no server revision', async () => {
        const { item, payload, refusedWith } = await closedOverReadOnly({ revisionKnown: false })
        expect(payload.base.revision).toBeNull()
        await holdThenEnd(item.uid, refusedWith)
        const owed = getNoteObligation(item.uid)
        await takeInEnded(item.uid)

        // That text can still be compared with the server's; the record's base, a digest with no revision, cannot.
        expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: DRAFT, failed: 'read-only' })
        expect(getHeldNoteDraft(item.uid)?.base).toEqual(TYPED_ON)
        expect(getNoteObligation(item.uid)).toBe(owed)
      })
    }

    /** A closing save that owed a proof and lost its connection once replay had held the edit: refused as not proved. */
    async function closedNotProved() {
      const opened = await queuedEdit()
      await observeNoteCustody(opened.item.uid)
      beginClosingNoteSave(opened.item.uid)
      server.readOnly.add(opened.shared.uid)
      const { saved, refusedWith } = await saveAcrossReplay(opened.item.uid, { base: TYPED_ON }, () => { server.offline = true })
      server.offline = false
      expect([saved, refusedWith]).toEqual([false, 'unproved'])
      return { ...opened, refusedWith }
    }

    it('takes in text refused as not proved too: it is held as read-only text, and saves by itself after a reload', async () => {
      const { account, shared, item, payload, refusedWith } = await closedNotProved()
      await holdThenEnd(item.uid, refusedWith)
      await takeInEnded(item.uid)

      expect(getHeldNoteDraft(item.uid)).toMatchObject({
        draft: DRAFT, failed: 'read-only', base: { revision: payload.base.revision, digestOnly: payload.base.digest },
      })
      expect(getNoteObligation(item.uid)).toBeUndefined()
      const { record, payload: now } = await recordNow()
      expect([record.held, now.body.content]).toEqual(['retry-exhausted', TYPED_AFTER])
      expect(now.base).toEqual(payload.base)

      await reload()
      // An editor that opens on failed text saves it by itself; refused text would wait for an edit.
      expect(getHeldNoteDraft(item.uid)?.failed).toBe('error')
      writeAccessBack(shared.uid)
      expect(await saveHeld(item.uid)).toEqual({ saved: true, refusedWith: null })
      expect(await serverText(account, shared, item.uid)).toBe(TYPED_AFTER)
    })

    if (order !== 'after') {
      it('never takes in text refused because the note changed: it stays so, here and in its record', async () => {
        const { item } = await closedOverReadOnly()
        await holdThenEnd(item.uid, 'changed')
        await takeInEnded(item.uid)

        expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: DRAFT, failed: 'changed' })
        expect((await recordNow()).record.held).toBe('base-changed')
      })
    }

    if (order === 'before') {
      it.each([['before its write', false], ['after its write', true]] as const)('moves the page\'s text onto that base when the note is typed on again while the take-in runs, which ends %s', async (_when, stored) => {
        const typedAgain = 'Typed again while the take-in runs'
        const { item, payload, refusedWith } = await closedOverReadOnly()
        // The take-in has read the record, with the text before this one, and reads the queue once more.
        let heldAgain = false
        const again = () => holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: typedAgain }, base: TYPED_ON, failed: refusedWith as any })
        holdNoteDraft(item.uid, { draft: DRAFT, base: TYPED_ON, failed: refusedWith as any })
        await settleNoteTextForCount()
        hook.beforeNextRead = async () => {
          again()
          if (stored) await settleNoteTextForCount()
          heldAgain = true
        }
        endClosingNoteSave(item.uid)
        await vi.waitFor(() => expect(heldAgain).toBe(true))

        await vi.waitFor(() => expect(getHeldNoteDraft(item.uid)).toMatchObject({
          draft: { content: typedAgain }, failed: 'read-only', base: { revision: payload.base.revision, digestOnly: payload.base.digest },
        }))
        expect(getNoteObligation(item.uid)).toBeUndefined()
        await settleNoteTextForCount()
        const { record, payload: now } = await recordNow()
        expect([record.held, now.body.content]).toEqual(['retry-exhausted', typedAgain])
        expect(now.base).toEqual(payload.base)
      })

      it('moves an editor that opened on the held text before the take-in onto that base too', async () => {
        const { item, payload, refusedWith } = await closedOverReadOnly()
        holdNoteDraft(item.uid, { draft: DRAFT, base: TYPED_ON, failed: refusedWith as any })
        await settleNoteTextForCount()
        const lineage: { base: any } = { base: getHeldNoteDraft(item.uid)!.base }
        unregister.push(registerNoteEditor(item.uid, {
          periodGen: () => 0,
          isClean: () => true,
          chainIdle: () => true,
          base: () => lineage.base,
          draft: () => DRAFT,
          rebase: (from, to) => {
            if (lineage.base !== from) return false
            lineage.base = to
            return true
          },
          flushAndWait: async () => {},
        }))
        expect(lineage.base).toEqual(TYPED_ON)
        endClosingNoteSave(item.uid)
        await takeInEnded(item.uid)

        expect(lineage.base).toMatchObject({ revision: payload.base.revision, digestOnly: payload.base.digest })
        expect(lineage.base).toEqual(getHeldNoteDraft(item.uid)?.base)
      })

      it('takes nothing from a record held because the note changed in a page that did not write it', async () => {
        const { item } = await closedOverReadOnly()
        await holdThenEnd(item.uid, 'changed')
        const { record } = await recordNow()
        expect(record.held).toBe('base-changed')
        // Another tab, which holds no text of the note and knows no record of it.
        resetNoteLifecycle()
        await heldNoteRecordReadOnly(item.uid, { id: record.id })

        expect(getHeldNoteDraft(item.uid)).toBeUndefined()
        expect((await recordNow()).record).toEqual(record)
      })

      it('still sends text typed on again before the take-in after a reload, when the queued edit had reached the server with its answer lost', async () => {
        const typedAgain = 'Typed again before the take-in'
        const { account, shared, item, refusedWith } = await closedOverReadOnly({ landed: true })
        await holdThenEnd(item.uid, refusedWith, typedAgain)
        await takeInEnded(item.uid)
        await reload()
        writeAccessBack(shared.uid)

        expect(await saveHeld(item.uid, typedAgain)).toEqual({ saved: true, refusedWith: null })
        expect(await serverText(account, shared, item.uid)).toBe(typedAgain)
      })

      it('keeps that base when another tab stored the same text again and a save read it before the take-in', async () => {
        const typedAgain = 'Typed again before the take-in'
        const { account, shared, item, payload, refusedWith } = await closedOverReadOnly()
        holdNoteDraft(item.uid, { draft: DRAFT, base: TYPED_ON, failed: refusedWith as any })
        await settleNoteTextForCount()
        // The list shows the notebook read-only by now, as the refusal's reconcile makes it.
        await _settleDeletedNotebookReconcileForTests()
        expect(useNotebookStore.getState().lists.find((list) => list.id === shared.uid)?.accessLevel).toBe(0)
        // Another tab's failed Save as a copy writes the record again, with the same text, and tells this page.
        const { record } = await recordNow()
        expect(await casStub(record.id, record.rev, { sealed: record.sealed }, queueGuard())).toBe(true)
        otherTab.tells!.written(item.uid, record.id, record.rev! + 1)
        // An editor that opened on the text saves it. Precondition: the page heard of that write, so the save opens the
        // record again at once; a page that did not hear of it would read the queue first.
        let readQueue = false
        hook.beforeNextRead = async () => { readQueue = true }
        const before = opens.count
        expect(await saveHeld(item.uid)).toEqual({ saved: false, refusedWith: 'read-only' })
        expect([opens.count - before, readQueue]).toEqual([1, false])
        hook.beforeNextRead = null
        holdNoteDraft(item.uid, { draft: { title: DRAFT_TITLE, content: typedAgain }, base: TYPED_ON, failed: refusedWith as any })
        await settleNoteTextForCount()

        const { payload: now } = await recordNow()
        expect([now.body.content, now.base]).toEqual([typedAgain, payload.base])
        endClosingNoteSave(item.uid)
        await takeInEnded(item.uid)
        writeAccessBack(shared.uid)
        expect(await saveHeld(item.uid, typedAgain)).toEqual({ saved: true, refusedWith: null })
        expect(await serverText(account, shared, item.uid)).toBe(typedAgain)
      })

      it.each([['this page made', 'page'], ['another tab stored in the record', 'record']] as const)('never moves text with a Save as a copy that may have reached the server, which %s: it waits for the user', async (_whose, whose) => {
        const { item, refusedWith } = await closedOverReadOnly()
        holdNoteDraft(item.uid, { draft: DRAFT, base: TYPED_ON, failed: refusedWith as any })
        await settleNoteTextForCount()
        const copy = whose === 'page' ? { copy: 'unconfirmed' as const } : {}
        if (whose === 'page') {
          holdNoteDraft(item.uid, { draft: DRAFT, base: TYPED_ON, failed: refusedWith as any, ...copy })
          await settleNoteTextForCount()
        } else {
          // A tab that never tells of it, as in a browser without BroadcastChannel.
          const { record, payload: now } = await recordNow()
          const withCopy = JSON.stringify({ ...now, copy: { uid: 'copy-uid', item: 'QUJD', revision: 'copy-revision', sent: ['copy-revision'] } })
          const sealed = await sealQueuePayload(withCopy, `${FINGERPRINT}|notes|${item.uid}`)
          expect(await casStub(record.id, record.rev, { sealed: sealed! }, queueGuard())).toBe(true)
        }
        const owed = getNoteObligation(item.uid)
        let taking = false
        hook.beforeNextRead = async () => { taking = true }
        endClosingNoteSave(item.uid)
        // Precondition: the take-in found the record, as only then does it read the queue once more.
        await vi.waitFor(() => expect(taking).toBe(true))
        await takeInEnded(item.uid)

        expect(getHeldNoteDraft(item.uid)).toMatchObject({ draft: DRAFT, failed: 'read-only', ...copy })
        expect(getHeldNoteDraft(item.uid)?.base).toEqual(TYPED_ON)
        expect(getNoteObligation(item.uid)).toBe(owed)
      })

      it('keeps that base when the note is typed on again before the take-in', async () => {
        const typedAgain = 'Typed again before the take-in'
        const { item, payload, refusedWith } = await closedOverReadOnly()
        await holdThenEnd(item.uid, refusedWith, typedAgain)

        const { record, payload: now } = await recordNow()
        expect([record.held, now.body.content]).toEqual(['retry-exhausted', typedAgain])
        expect(now.base).toEqual(payload.base)
        await takeInEnded(item.uid)
        expect((await recordNow()).payload.base).toEqual(payload.base)
        expect(getHeldNoteDraft(item.uid)).toMatchObject({
          draft: { content: typedAgain }, failed: 'read-only', base: { revision: payload.base.revision, digestOnly: payload.base.digest },
        })
      })
    }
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

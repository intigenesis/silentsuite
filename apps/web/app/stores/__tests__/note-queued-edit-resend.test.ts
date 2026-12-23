// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { _resetForTests as resetOfflineQueue, casStub, getAll } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { _resetDeletedNotebooksForTests, useEtebaseStore } from '../use-etebase-store'
import * as noteStore from '../use-note-store'
import { resetNoteLifecycle, settleNoteTextForCount, useNoteStore } from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import { _resetOwedReplayForTests, isFullRefreshPending, replayAfterServerAnswered, useSyncStore } from '../use-sync-store'
import { Etebase, EtebaseRequest, deleteDatabase, installNoteAccount, makeSavedNote, queueGuard, serverText } from './web744-sdk-fixture'
import { SharingServer } from './read-only-sharing-server'

// An edit typed offline waits in the queue, and the reconnect replays it once. That replay can leave
// the edit waiting: a save of more typing replaced the record it read, or it could not reach the
// server. No online event follows, so the tab owes the queue another replay.

vi.setConfig({ testTimeout: 30_000 })

const BASE = { title: 'Base title', content: 'Base body' }
const DRAFT = 'Typed offline'

describe('a waiting note edit after a replay that could not send it', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  let saves = 0

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    _resetOwedReplayForTests()
    await _resetDeletedNotebooksForTests()
    saves = 0
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    useAuthStore.setState({ canWrite: () => true } as any)
    useSyncStore.setState({ isOnline: true })
  })

  afterEach(async () => {
    // The refresh that follows a confirmed automatic send ends before the next case: while it runs, no poll replays.
    await vi.waitFor(() => expect(isFullRefreshPending(queueGuard().accountEpoch)).toBe(false), { timeout: 10_000 })
    _resetOwedReplayForTests()
    await _resetDeletedNotebooksForTests()
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  async function editTypedOffline() {
    const { account, collection, item } = await makeSavedNote(BASE.title, BASE.content)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    useNotebookStore.setState({ activeListId: 'all', lists: [{ id: collection.uid, name: 'Shared', color: '#fff', visible: true, accessLevel: 2 }] } as any)
    const at = new Date(1000)
    useNoteStore.setState({ notes: [{ id: item.uid, uid: item.uid, ...BASE, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }] } as any)
    server.offline = true
    expect(await useNoteStore.getState().updateNote(item.uid, { title: BASE.title, content: DRAFT }, { base: { ...BASE, revision: item.etag } })).toBe(true)
    server.offline = false
    // Typed offline: nothing is owed until the browser is back online.
    _resetOwedReplayForTests()
    const note = { uid: item.uid as string, notebook: collection.uid as string, text: () => serverText(account, collection, item.uid) }
    return note
  }

  /** The next save of the note: it joins the waiting edit it is typed on. */
  async function typeMore(uid: string, on: string): Promise<string> {
    const [before] = await getAll(queueGuard())
    const next = `${DRAFT} and more ${++saves}`
    expect(await useNoteStore.getState().updateNote(uid, { title: BASE.title, content: next }, { base: { title: BASE.title, content: on, revision: null } })).toBe(true)
    const [after] = await getAll(queueGuard())
    expect([after?.id, after?.rev, after?.held]).toEqual([before!.id, before!.rev! + 1, undefined])
    return next
  }

  /** Runs `replay` and joins one save while it lists the notebook, before it checks the queue again. */
  async function overtaken(note: { uid: string; notebook: string }, on: string, replay: () => Promise<number>) {
    const listing = server.holdNext((method, path) => method === 'get' && path === `api/v1/collection/${note.notebook}/item`)
    const running = replay()
    await listing.arrived
    const text = await typeMore(note.uid, on)
    listing.release(false)
    expect(await running).toBe(0)
    return text
  }

  const reconnect = () => useSyncStore.getState().replayOfflineQueue()
  const poll = async () => {
    const sent = await replayAfterServerAnswered(queueGuard().accountEpoch)
    await vi.waitFor(() => expect(isFullRefreshPending(queueGuard().accountEpoch)).toBe(false), { timeout: 10_000 })
    return sent
  }
  const queued = async () => (await getAll(queueGuard())).map((entry) => entry.held ?? 'waiting')

  /** Stops the next encryption (`setContent`) or decryption (`getContent`) of a note's text, as in a tab frozen there. */
  function holdNextText(step: 'setContent' | 'getContent') {
    const proto = Etebase.Item.prototype
    const original = proto[step]
    let arrived = () => {}
    const arrivedPromise = new Promise<void>((resolve) => { arrived = resolve })
    let release = () => {}
    const open = new Promise<void>((resolve) => { release = resolve })
    proto[step] = async function (...args: unknown[]) {
      proto[step] = original
      arrived()
      await open
      return original.apply(this, args)
    }
    return { arrived: arrivedPromise, release }
  }

  /** The waiting edit leaves the shared queue, as after a Discard in another tab. */
  async function discardInAnotherTab() {
    const [record] = await getAll(queueGuard())
    expect(await casStub(record!.id, record!.rev, 'delete', queueGuard())).toBe(true)
  }

  it('sends the newer text at the next poll when a save joined the edit before its write', async () => {
    const note = await editTypedOffline()
    const newer = await overtaken(note, DRAFT, reconnect)
    expect([await note.text(), server.writes().length]).toEqual([BASE.content, 0])
    expect(await poll()).toBe(1)
    expect([await note.text(), await queued()]).toEqual([newer, []])
  })

  it('sends the newer text at the next poll when a save joined the edit while the older text was on its way', async () => {
    const note = await editTypedOffline()
    const write = server.holdNextWrite()
    const running = reconnect()
    await write.arrived
    const newer = await typeMore(note.uid, DRAFT)
    write.release()
    expect(await running).toBe(0)
    expect([await note.text(), await queued()]).toEqual([DRAFT, ['waiting']])
    expect(await poll()).toBe(1)
    expect([await note.text(), await queued()]).toEqual([newer, []])
  })

  it.each([['stays read-only', false], ['is writable again', true]] as const)('a save that joined the edit during a 403 is sent once more: the notebook %s', async (_name, back) => {
    const note = await editTypedOffline()
    server.readOnly.add(note.notebook)
    let newer = ''
    server.onRefusedWrite = async () => { newer = await typeMore(note.uid, DRAFT) }
    expect(await reconnect()).toBe(0)
    expect([server.writes().map((write) => write.status), await queued()]).toEqual([[403], ['waiting']])
    if (back) server.readOnly.delete(note.notebook)
    for (let n = 0; n < 5; n += 1) await poll()
    // Refused once more, then held: it is not sent in a loop.
    expect(server.writes().map((write) => write.status)).toEqual(back ? [403, 200] : [403, 403])
    expect([await note.text(), await queued()]).toEqual(back ? [newer, []] : [BASE.content, ['retry-exhausted']])
  })

  it('a send overtaken by typing at five polls in a row does not use up the tries: the sixth sends', async () => {
    const note = await editTypedOffline()
    let text = await overtaken(note, DRAFT, reconnect)
    for (let n = 0; n < 5; n += 1) text = await overtaken(note, text, () => replayAfterServerAnswered(queueGuard().accountEpoch))
    expect(await poll()).toBe(1)
    expect([await note.text(), await queued()]).toEqual([text, []])
  })

  it('tries at most three times automatically after a join; the next reconnect sends', async () => {
    const note = await editTypedOffline()
    const newer = await overtaken(note, DRAFT, reconnect)
    server.offline = true
    const before = server.requests.length
    for (let n = 0; n < 6; n += 1) expect(await poll()).toBe(0)
    expect(server.requests.slice(before).filter((request) => request.status === 'network')).toHaveLength(3)
    expect(await queued()).toEqual(['waiting'])
    // The server answers again: the tries are spent, so a poll sends nothing.
    server.offline = false
    expect(await poll()).toBe(0)
    expect(server.writes()).toEqual([])
    expect(await reconnect()).toBe(1)
    expect([await note.text(), await queued()]).toEqual([newer, []])
  })

  it.each(['delete', 'held'] as const)('an edit another tab took out during the replay (%s) owes nothing', async (kind) => {
    const note = await editTypedOffline()
    const listing = server.holdNext((method, path) => method === 'get' && path === `api/v1/collection/${note.notebook}/item`)
    const running = reconnect()
    await listing.arrived
    const [record] = await getAll(queueGuard())
    expect(await casStub(record!.id, record!.rev, kind === 'delete' ? 'delete' : { held: 'base-changed' }, queueGuard())).toBe(true)
    listing.release(false)
    expect(await running).toBe(0)
    const before = server.requests.length
    for (let n = 0; n < 4; n += 1) expect(await poll()).toBe(0)
    expect([server.requests.length, server.writes().length]).toEqual([before, 0])
  })

  it.each(['the reconnect', 'a later poll'] as const)('does not send an edit discarded while %s prepared its write', async (sender) => {
    const note = await editTypedOffline()
    if (sender === 'a later poll') {
      server.offline = true
      expect(await reconnect()).toBe(0)
      server.offline = false
    }
    const encryption = holdNextText('setContent')
    const running = sender === 'a later poll' ? replayAfterServerAnswered(queueGuard().accountEpoch) : reconnect()
    await encryption.arrived
    await discardInAnotherTab()
    encryption.release()
    expect(await running).toBe(0)
    expect([await note.text(), server.writes().length, await queued()]).toEqual([BASE.content, 0, []])
    for (let n = 0; n < 4; n += 1) expect(await poll()).toBe(0)
    expect(server.writes()).toEqual([])
  })

  it('sends nothing when the account changed while the reconnect prepared its write', async () => {
    const note = await editTypedOffline()
    const encryption = holdNextText('setContent')
    const running = reconnect().catch(() => 0)
    await encryption.arrived
    bumpAccountEpoch()
    encryption.release()
    expect(await running).toBe(0)
    expect([await note.text(), server.writes().length, await queued()]).toEqual([BASE.content, 0, ['waiting']])
  })

  it('sends only the newer text when a save joined the edit while the reconnect prepared its write', async () => {
    const note = await editTypedOffline()
    const encryption = holdNextText('setContent')
    const running = reconnect()
    await encryption.arrived
    const newer = await typeMore(note.uid, DRAFT)
    encryption.release()
    expect(await running).toBe(0)
    expect([await note.text(), server.writes().length]).toEqual([BASE.content, 0])
    expect(await poll()).toBe(1)
    expect([await note.text(), server.writes().length, await queued()]).toEqual([newer, 1, []])
  })

  it('does not count an edit the server already has as sent when a save joined it while the replay read the note', async () => {
    const note = await editTypedOffline()
    // The write lands and its answer is lost, so the edit still waits.
    EtebaseRequest.default = async (url: string, options: any) => {
      const answer = await server.handle(url, options)
      if (url.includes('item/transaction')) throw new TypeError('Network request failed')
      return answer
    }
    expect(await reconnect()).toBe(0)
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    expect([await note.text(), await queued()]).toEqual([DRAFT, ['waiting']])
    // The offline copy is on and its first refresh is done: the replay recognizes its own text on the server.
    useEtebaseStore.setState({ offlineReplayBlocked: false, retireOfflineBase: vi.fn() })
    const accepted = vi.spyOn(noteStore, 'noteReplayAccepted')
    try {
      const read = holdNextText('getContent')
      const running = reconnect()
      await read.arrived
      const newer = await typeMore(note.uid, DRAFT)
      read.release()
      expect(await running).toBe(0)
      expect([accepted.mock.calls.length, server.writes().length]).toEqual([0, 1])
      expect(await reconnect()).toBe(1)
      expect([await note.text(), await queued(), accepted.mock.calls.length]).toEqual([newer, [], 1])
    } finally {
      accepted.mockRestore()
    }
  })

  it('sends at the next poll an edit whose reconnect could not reach the server', async () => {
    const note = await editTypedOffline()
    server.offline = true
    expect(await reconnect()).toBe(0)
    expect(await queued()).toEqual(['waiting'])
    server.offline = false
    expect(await poll()).toBe(1)
    expect([await note.text(), await queued()]).toEqual([DRAFT, []])
  })

  it('tries at most three times automatically after a reconnect that could not reach the server', async () => {
    await editTypedOffline()
    server.offline = true
    expect(await reconnect()).toBe(0)
    const before = server.requests.length
    for (let n = 0; n < 6; n += 1) expect(await poll()).toBe(0)
    expect(server.requests.slice(before).filter((request) => request.status === 'network')).toHaveLength(3)
    expect(await queued()).toEqual(['waiting'])
  })

  it('holds the edit once the server answered the reconnect and two polls with an error', async () => {
    const note = await editTypedOffline()
    server.failingReads.add(note.notebook)
    expect(await reconnect()).toBe(0)
    expect(await queued()).toEqual(['waiting'])
    for (let n = 0; n < 5; n += 1) expect(await poll()).toBe(0)
    const refused = server.requests.filter((request) => request.status === 500)
    expect([refused.length, server.writes().length, await queued()]).toEqual([3, 0, ['retry-exhausted']])
  })
})

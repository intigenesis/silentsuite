// The pending-changes banner when the offline queue's IndexedDB work fails on storage (a full
// disk, an I/O error): a list that cannot be read and a row action that did not finish are said,
// never shown as an empty list or a click that did nothing. The queue is the real one, on
// fake-indexeddb, with its commits failed the way a browser fails them.
import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '@/messages/en.json'
import { AccountBoundaryChangedError, bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { failCommits, failRequests } from '@/app/lib/__tests__/idb-commit-failure'
import { logger } from '@/app/lib/logger'
import { _resetKeptChangesForTests, useKeptChangesStore } from '@/app/lib/kept-changes'

const FP = 'banner-storage-account'

const syncState = vi.hoisted(() => ({
  pendingQueueCount: 0,
  failedQueueCount: 0,
  isOnline: true,
  replayOfflineQueue: vi.fn(),
  simulateSyncCycle: vi.fn(),
}))

const etebaseState = vi.hoisted(() => ({
  account: {},
  accountFingerprint: 'banner-storage-account',
  collections: { notes: [] },
  domainLoadState: { notes: 'loaded' },
}))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
  isNotebookKnownDeleted: () => false,
}))

// The real queue; the banner's reads and actions are wrapped only to read their outcomes.
vi.mock('@/app/lib/offline-queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/lib/offline-queue')>()
  return { ...actual, getAll: vi.fn(actual.getAll), casStub: vi.fn(actual.casStub), retryFailed: vi.fn(actual.retryFailed), clearFailed: vi.fn(actual.clearFailed) }
})

import { PendingSyncBanner } from '../PendingSyncBanner'
import {
  _resetForTests as resetOfflineQueue,
  casStub,
  clearFailed,
  enqueue,
  getAll,
  insertIfNoOutstanding,
  remove,
  replay,
  retryFailed,
} from '@/app/lib/offline-queue'

const text = messages.SharedSync
const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: FP })

let failure: ReturnType<typeof failCommits> | null = null
const unhandled = vi.fn()

beforeEach(async () => {
  await resetOfflineQueue()
  await _resetKeptChangesForTests()
  for (const name of ['silentsuite-offline-queue', 'silentsuite-kept-changes']) {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
      request.onblocked = () => resolve()
    })
  }
  syncState.pendingQueueCount = 0
  syncState.failedQueueCount = 0
  syncState.replayOfflineQueue.mockReset()
  syncState.simulateSyncCycle.mockReset()
  vi.mocked(getAll).mockClear()
  vi.mocked(casStub).mockClear()
  vi.mocked(retryFailed).mockClear()
  vi.mocked(clearFailed).mockClear()
  unhandled.mockReset()
  process.on('unhandledRejection', unhandled)
})

afterEach(() => {
  failure?.restore()
  failure = null
  process.off('unhandledRejection', unhandled)
  vi.restoreAllMocks()
})

/** A sealed contact edit kept on this device after the server refused it. */
async function heldContactRecord(): Promise<string> {
  expect(await insertIfNoOutstanding(
    { type: 'sealed-update', collectionType: 'contacts', collectionUid: 'book-1', itemUid: 'contact-1', sealed: { iv: [1, 2, 3], ct: [4, 5, 6] }, rev: 1 },
    guard(),
  )).toBe(true)
  const [record] = await getAll(guard())
  expect(await casStub(record!.id, 1, { held: 'base-changed' }, guard())).toBe(true)
  vi.mocked(getAll).mockClear()
  vi.mocked(casStub).mockClear()
  return record!.id
}

/**
 * Changes kept at a session end (#1267) that the banner lists for this account, written as the
 * kept-changes store writes them; nothing in them is read.
 */
async function keptChangesListed(ids: string[], which: 'unreadable' | 'changed'): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-kept-changes', 1)
    request.onupgradeneeded = () => { request.result.createObjectStore('changes', { keyPath: 'id' }) }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('changes', 'readwrite')
    for (const id of ids) tx.objectStore('changes').put({ id, accountFingerprint: FP, keptAt: Date.now(), size: 3, sealed: new Uint8Array([1, 2, 3]) })
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  useKeptChangesStore.setState({ [which]: { accountFingerprint: FP, ids, summary: { count: ids.length, keptUntil: Date.now() + 1000 } } })
}

/** The ids still in the kept-changes store. */
async function keptIds(): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-kept-changes', 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const ids = await new Promise<string[]>((resolve, reject) => {
    const request = db.transaction('changes', 'readonly').objectStore('changes').getAllKeys()
    request.onsuccess = () => resolve((request.result as string[]).sort())
    request.onerror = () => reject(request.error)
  })
  db.close()
  return ids
}

describe('PendingSyncBanner when the queue cannot be read', () => {
  it('says held changes cannot be listed, and its Retry reads again and clears the row once the read works', async () => {
    failure = failCommits('UnknownError', { storeName: 'mutations', includeReadOnlyWork: true, count: 1 })
    const { container } = renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(text.heldUnlisted)).toBeInTheDocument()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('UnknownError')
    expect(vi.mocked(getAll)).toHaveBeenCalledTimes(1)

    // Announced, and its Retry says what it retries.
    expect(screen.getByRole('status')).toHaveTextContent(text.heldUnlisted)
    expect(screen.getByRole('button', { name: text.retry })).toHaveAccessibleDescription(text.heldUnlisted)

    fireEvent.click(screen.getByRole('button', { name: text.retry }))

    await waitFor(() => expect(screen.queryByText(text.heldUnlisted)).not.toBeInTheDocument())
    expect(vi.mocked(getAll)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(getAll).mock.settledResults[1]).toEqual({ type: 'fulfilled', value: [] })
    expect(container).toBeEmptyDOMElement()
  })

  it('control: shows nothing when the read ends because the account changed', async () => {
    // The account changes while the read runs: the queue's commit guard aborts it with no error.
    const originalGetAll = IDBObjectStore.prototype.getAll
    vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
      bumpAccountEpoch()
      return originalGetAll.apply(this, args)
    })
    const { container } = renderWithIntl(<PendingSyncBanner />)

    await waitFor(() => expect(vi.mocked(getAll).mock.settledResults[0]?.type).toBe('rejected'))
    expect(vi.mocked(getAll)).toHaveBeenCalledOnce()
    expect(vi.mocked(getAll).mock.settledResults[0]!.value).toBeInstanceOf(AccountBoundaryChangedError)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText(text.heldUnlisted)).not.toBeInTheDocument()
    expect(container).toBeEmptyDOMElement()
  })
})

describe('PendingSyncBanner when a row action does not finish', () => {
  it('says a Discard of a kept record did not finish when the delete does not commit on a full disk, and keeps the record listed', async () => {
    const id = await heldContactRecord()
    renderWithIntl(<PendingSyncBanner />)
    expect(await screen.findByText(text.heldBaseChanged)).toBeInTheDocument()
    failure = failCommits('QuotaExceededError', { storeName: 'mutations', count: 1 })

    fireEvent.click(screen.getByRole('button', { name: text.discard }))

    expect(await screen.findByText(text.queueActionFailed)).toBeInTheDocument()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(vi.mocked(casStub)).toHaveBeenCalledOnce()
    expect(vi.mocked(casStub).mock.settledResults[0]).toMatchObject({ type: 'rejected', value: { name: 'QuotaExceededError' } })
    expect(screen.getByRole('alert')).toHaveTextContent(text.queueActionFailed)
    expect(screen.getByText(text.heldBaseChanged)).toBeInTheDocument()
    expect((await getAll(guard())).map((entry) => entry.id)).toEqual([id])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('says a Retry of failed changes did not finish when the queue write does not commit on a full disk', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'cal-1', tempId: 'temp-1' }, guard())
    for (let attempt = 0; attempt < 3; attempt++) await replay(async () => { throw new Error('server said no') }, guard())
    expect((await getAll(guard()))[0]!.status).toBe('failed')
    syncState.failedQueueCount = 1
    renderWithIntl(<PendingSyncBanner />)
    failure = failCommits('QuotaExceededError', { storeName: 'mutations', count: 1 })

    fireEvent.click(screen.getByRole('button', { name: text.retry }))

    expect(await screen.findByText(text.queueActionFailed)).toBeInTheDocument()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(vi.mocked(retryFailed).mock.settledResults[0]).toMatchObject({ type: 'rejected', value: { name: 'QuotaExceededError' } })
    expect(syncState.replayOfflineQueue).not.toHaveBeenCalled()
    expect((await getAll(guard()))[0]!.status).toBe('failed')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
  })

  it.each([
    ['unreadable', "2 changes kept when a session ended can't be read on this device and won't be sent."],
    ['changed', "2 changes kept when a session ended won't be sent: their items changed or were deleted on the server since."],
  ] as const)('says a Discard of %s changes kept at a session end did not finish when the delete does not commit, and keeps them listed', async (which, rowText) => {
    // Nothing is pending, failed or held: the kept changes are all the banner lists.
    await keptChangesListed(['kept-1', 'kept-2'], which)
    renderWithIntl(<PendingSyncBanner />)
    expect(screen.getByText(rowText)).toBeInTheDocument()
    failure = failCommits('UnknownError', { storeName: 'changes', count: 1 })

    fireEvent.click(screen.getByRole('button', { name: text.discard }))

    expect(await screen.findByText(text.queueActionFailed)).toBeInTheDocument()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('UnknownError')
    expect(screen.getByRole('alert')).toHaveTextContent(text.queueActionFailed)
    expect(screen.getByText(rowText)).toBeInTheDocument()
    expect(await keptIds()).toEqual(['kept-1', 'kept-2'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('control: a Discard of kept changes that finishes says nothing failed and lists them no more', async () => {
    await keptChangesListed(['kept-1', 'kept-2'], 'unreadable')
    const view = renderWithIntl(<PendingSyncBanner />)

    fireEvent.click(screen.getByRole('button', { name: text.discard }))

    await waitFor(() => expect(view.container).toBeEmptyDOMElement())
    expect(await keptIds()).toEqual([])
    expect(screen.queryByText(text.queueActionFailed)).not.toBeInTheDocument()
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('says a Discard of failed changes did not finish when the delete does not commit, and keeps them', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'cal-1', tempId: 'temp-1' }, guard())
    for (let attempt = 0; attempt < 3; attempt++) await replay(async () => { throw new Error('server said no') }, guard())
    expect((await getAll(guard()))[0]!.status).toBe('failed')
    syncState.failedQueueCount = 1
    renderWithIntl(<PendingSyncBanner />)
    failure = failCommits('UnknownError', { storeName: 'mutations', count: 1 })

    fireEvent.click(screen.getByRole('button', { name: text.discard }))

    expect(await screen.findByText(text.queueActionFailed)).toBeInTheDocument()
    expect(failure.log).toHaveLength(1)
    expect(failure.log[0]!.transactionErrorName).toBe('UnknownError')
    expect(vi.mocked(clearFailed).mock.settledResults[0]).toMatchObject({ type: 'rejected', value: { name: 'UnknownError' } })
    expect((await getAll(guard()))[0]!.status).toBe('failed')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('stops saying an action did not finish once nothing is listed', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'cal-1', tempId: 'temp-1' }, guard())
    for (let attempt = 0; attempt < 3; attempt++) await replay(async () => { throw new Error('server said no') }, guard())
    syncState.failedQueueCount = 1
    const view = renderWithIntl(<PendingSyncBanner />)
    failure = failCommits('QuotaExceededError', { storeName: 'mutations', count: 1 })
    fireEvent.click(screen.getByRole('button', { name: text.retry }))
    expect(await screen.findByText(text.queueActionFailed)).toBeInTheDocument()
    failure.restore()

    // The failed change is sent later on its own: nothing is listed any more.
    syncState.failedQueueCount = 0
    view.rerender(<PendingSyncBanner />)

    await waitFor(() => expect(screen.queryByText(text.queueActionFailed)).not.toBeInTheDocument())
    expect(view.container).toBeEmptyDOMElement()

    // A later pending change does not bring back the old alert.
    syncState.pendingQueueCount = 1
    view.rerender(<PendingSyncBanner />)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByText(text.queueActionFailed)).not.toBeInTheDocument()
  })

  it('does not bring back an action that failed after the list had emptied', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'cal-1', tempId: 'temp-1' }, guard())
    for (let attempt = 0; attempt < 3; attempt++) await replay(async () => { throw new Error('server said no') }, guard())
    syncState.failedQueueCount = 1
    let failReplay: (err: unknown) => void = () => {}
    syncState.replayOfflineQueue.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failReplay = reject }))
    const warn = vi.spyOn(logger, 'warn')
    onTestFinished(() => warn.mockRestore())
    const view = renderWithIntl(<PendingSyncBanner />)
    fireEvent.click(screen.getByRole('button', { name: text.retry }))
    await waitFor(() => expect(syncState.replayOfflineQueue).toHaveBeenCalledTimes(1))

    // The replay sends the change and the list empties while the action is still awaited.
    syncState.failedQueueCount = 0
    view.rerender(<PendingSyncBanner />)
    expect(view.container).toBeEmptyDOMElement()
    failReplay(new DOMException('The offline queue could not be written.', 'QuotaExceededError'))
    await waitFor(() => expect(warn).toHaveBeenCalledWith('[pending-sync] A pending-changes action did not finish', expect.anything()))

    // A later pending change does not bring back the alert of the action that ended with nothing listed.
    syncState.pendingQueueCount = 1
    view.rerender(<PendingSyncBanner />)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(view.container).not.toBeEmptyDOMElement()
    expect(screen.queryByText(text.queueActionFailed)).not.toBeInTheDocument()
  })

  it('never shows the alert of an action that failed with nothing listed, even beside a list it cannot read', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'cal-1', tempId: 'temp-1' }, guard())
    for (let attempt = 0; attempt < 3; attempt++) await replay(async () => { throw new Error('server said no') }, guard())
    syncState.failedQueueCount = 1
    let failReplay: (err: unknown) => void = () => {}
    syncState.replayOfflineQueue.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failReplay = reject }))
    const warn = vi.spyOn(logger, 'warn')
    onTestFinished(() => warn.mockRestore())
    const view = renderWithIntl(<PendingSyncBanner />)
    fireEvent.click(screen.getByRole('button', { name: text.retry }))
    await waitFor(() => expect(syncState.replayOfflineQueue).toHaveBeenCalledTimes(1))

    // The failed change is sent, so nothing is listed, and the next read of the list fails.
    syncState.failedQueueCount = 0
    view.rerender(<PendingSyncBanner />)
    // The queue's own count refresh reads first; the banner's read after it fails.
    const requests = failRequests('getAll', 'UnknownError', 1, 1)
    onTestFinished(() => requests.restore())
    await remove('no such record', guard())
    expect(await screen.findByText(text.heldUnlisted)).toBeInTheDocument()
    expect(requests.failed()).toBe(1)

    // Every alert the banner mounts from here on is recorded, even one a later render removes.
    const alertsMounted: string[] = []
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && (node.getAttribute('role') === 'alert' || node.querySelector('[role="alert"]'))) alertsMounted.push(node.textContent ?? '')
        }
      }
    })
    observer.observe(view.container, { childList: true, subtree: true })
    onTestFinished(() => observer.disconnect())
    failReplay(new DOMException('The offline queue could not be written.', 'QuotaExceededError'))
    await waitFor(() => expect(warn).toHaveBeenCalledWith('[pending-sync] A pending-changes action did not finish', expect.anything()))
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(alertsMounted).toEqual([])
    expect(screen.getByText(text.heldUnlisted)).toBeInTheDocument()
    expect(screen.queryByText(text.queueActionFailed)).not.toBeInTheDocument()
  })
})

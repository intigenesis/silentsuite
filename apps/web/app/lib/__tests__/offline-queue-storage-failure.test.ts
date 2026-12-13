// A storage failure of the offline queue (a full disk, an I/O error, a closed
// connection) rejects with its own error. Only an abort with no error, which the
// account guards cause, reads as an account change.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import 'fake-indexeddb/auto'
import { AccountBoundaryChangedError, bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import {
  enqueue,
  insertIfNoOutstanding,
  replaceStub,
  casStub,
  getAll,
  dismissLegacy,
  remove,
  removeItemMutations,
  retryFailed,
  replay,
  onCountChange,
  isOfflineError,
  isStorageError,
  isQueueStorageFailure,
  putKeptEntries,
  removeKeptEntries,
  holdQueueForSessionEnd,
  clearExpiredSessionEnded,
  clearAll,
  clearOtherAccounts,
  _resetForTests,
  _setEncryptedQueuePersistenceAvailableForTests,
} from '../offline-queue'
import { logger } from '@/app/lib/logger'
import { failCommits, failPutRequests, failRequests } from './idb-commit-failure'
import { installLocks } from './web-locks-test-utils'

const FP = 'storage-failure-account'
const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: FP })
const sealed = { iv: [1, 2, 3], ct: [4, 5, 6] }

async function settle<T>(promise: Promise<T>): Promise<string> {
  try {
    const value = await promise
    return `resolved ${JSON.stringify(value)}`
  } catch (err) {
    return `rejected ${err === null ? 'null' : err instanceof Error || err instanceof DOMException ? (err as Error).name : String(err)}`
  }
}

let failure: ReturnType<typeof failCommits> | null = null
const onLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine')

beforeEach(async () => {
  await _resetForTests()
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase('silentsuite-offline-queue')
    request.onsuccess = () => resolve()
    request.onerror = () => resolve()
  })
})

afterEach(() => {
  failure?.restore()
  failure = null
  if (onLine) Object.defineProperty(window.navigator, 'onLine', onLine)
  else delete (window.navigator as { onLine?: boolean }).onLine
  vi.restoreAllMocks()
})

function arm(errorName: string, options: Parameters<typeof failCommits>[1] = {}) {
  failure = failCommits(errorName, { storeName: 'mutations', ...options })
  return failure
}

function setOnline(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value })
}

describe('offline queue: a storage abort is not an account change', () => {
  it('enqueue rejects with the storage error and writes nothing', async () => {
    const epoch = getAccountEpoch()
    const { log } = arm('QuotaExceededError')
    const outcome = await settle(enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard()))
    failure!.restore()
    expect(log).toHaveLength(1)
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(getAccountEpoch()).toBe(epoch)
    expect(outcome).toBe('rejected QuotaExceededError')
    expect(await getAll(guard())).toEqual([])
  })

  it('insertIfNoOutstanding rejects with the storage error', async () => {
    const { log } = arm('QuotaExceededError')
    const outcome = await settle(insertIfNoOutstanding({ type: 'sealed-update', collectionType: 'notes', itemUid: 'n1', sealed, rev: 1 }, guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(outcome).toBe('rejected QuotaExceededError')
    expect(await getAll(guard())).toEqual([])
  })

  it('insertIfNoOutstanding rejects with what its admission check threw, not as an account change', async () => {
    const outcome = await settle(insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', itemUid: 'n1', sealed, rev: 1 },
      guard(),
      () => { throw new RangeError('admission failed') },
    ))
    expect(outcome).toBe('rejected RangeError')
    expect(await getAll(guard())).toEqual([])
  })

  it('replaceStub rejects with the storage error and keeps the record', async () => {
    await insertIfNoOutstanding({ type: 'sealed-update', collectionType: 'notes', itemUid: 'n1', sealed, rev: 1 }, guard())
    const [stub] = await getAll(guard())
    const { log } = arm('QuotaExceededError')
    const outcome = await settle(replaceStub({ collectionType: 'notes', itemUid: 'n1' }, { id: stub!.id, rev: 1 }, { iv: [9], ct: [9, 9] }, guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(outcome).toBe('rejected QuotaExceededError')
    expect((await getAll(guard()))[0]).toMatchObject({ id: stub!.id, rev: 1, sealed })
  })

  it('casStub rejects with the storage error and keeps the record', async () => {
    await insertIfNoOutstanding({ type: 'sealed-update', collectionType: 'notes', itemUid: 'n1', sealed, rev: 1 }, guard())
    const [stub] = await getAll(guard())
    const { log } = arm('QuotaExceededError')
    const outcome = await settle(casStub(stub!.id, 1, { sealed: { iv: [7], ct: [7, 7] } }, guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(outcome).toBe('rejected QuotaExceededError')
    expect((await getAll(guard()))[0]).toMatchObject({ id: stub!.id, rev: 1, sealed })
  })

  it('dismissLegacy rejects with the storage error and keeps the entry', async () => {
    await enqueue({ type: 'update', collectionType: 'notes', collectionUid: 'nb', itemUid: 'legacy-1' }, guard())
    const [legacy] = await getAll(guard())
    const { log } = arm('UnknownError')
    const outcome = await settle(dismissLegacy(legacy!.id, guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('UnknownError')
    expect(outcome).toBe('rejected UnknownError')
    expect((await getAll(guard())).map((entry) => entry.id)).toEqual([legacy!.id])
  })

  it('remove rejects with the storage error and keeps the entry', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const [entry] = await getAll(guard())
    const { log } = arm('UnknownError')
    const outcome = await settle(remove(entry!.id, guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('UnknownError')
    expect(outcome).toBe('rejected UnknownError')
    expect((await getAll(guard())).map((e) => e.id)).toEqual([entry!.id])
  })

  it('removeItemMutations rejects with the storage error', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const { log } = arm('UnknownError')
    const outcome = await settle(removeItemMutations('calendar', 't1', guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('UnknownError')
    expect(outcome).toBe('rejected UnknownError')
    expect(await getAll(guard())).toHaveLength(1)
  })

  it('updateEntry, through retryFailed, rejects with the storage error and leaves the entry failed', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    for (let attempt = 0; attempt < 3; attempt++) await replay(async () => { throw new Error('server said no') }, guard())
    expect((await getAll(guard()))[0]!.status).toBe('failed')
    const { log } = arm('QuotaExceededError')
    const outcome = await settle(retryFailed(guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(outcome).toBe('rejected QuotaExceededError')
    expect((await getAll(guard()))[0]!.status).toBe('failed')
  })

  it('clearAll rejects with a failed clear\'s own error, not null, and keeps the queue', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const requests = failRequests('clear', 'UnknownError')
    const outcome = await settle(clearAll())
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(outcome).toBe('rejected UnknownError')
    expect(await getAll(guard())).toHaveLength(1)
  })

  it('clearing other accounts\' changes rejects with a failed read\'s own error, not null, and keeps them', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const requests = failRequests('openCursor', 'UnknownError')
    const outcome = await settle(clearOtherAccounts('another account'))
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(outcome).toBe('rejected UnknownError')
    expect(await getAll(guard())).toHaveLength(1)
  })

  it('clearAll reads its own boundary turning false during the clear as an account change, not as storage', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    // True when the clear starts, false by the time its transaction can write.
    let checks = 0
    const outcome = clearAll(() => checks++ === 0)
    const err = await outcome.catch((e: unknown) => e)
    expect(checks).toBeGreaterThan(1)
    expect(err).toBeInstanceOf(AccountBoundaryChangedError)
    expect(isQueueStorageFailure(err)).toBe(false)
    expect(await getAll(guard())).toHaveLength(1)
  })

  it('opens the queue again after an open that failed, so trying again works', async () => {
    const open = vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => { throw new DOMException('The open failed', 'UnknownError') })
    expect(await settle(getAll(guard()))).toBe('rejected UnknownError')
    expect(open).toHaveBeenCalledTimes(1)
    expect(await settle(getAll(guard()))).toBe('resolved []')
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('opens the queue again after the browser closed its connection, so trying again works', async () => {
    const realOpen = indexedDB.open.bind(indexedDB)
    let opened: IDBOpenDBRequest | null = null
    vi.spyOn(indexedDB, 'open').mockImplementation((...args: Parameters<IDBFactory['open']>) => {
      opened = realOpen(...args)
      return opened
    })
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const first = opened!.result
    // The browser closes a connection when site data is cleared: it is closed, then told so.
    first.close()
    first.onclose?.call(first, new Event('close'))
    expect(await settle(getAll(guard()))).toMatch(/^resolved \[\{/)
    expect(opened!.result).not.toBe(first)
  })

  it('getAll rejects with the error of a connection the browser closed', async () => {
    const { log } = arm('AbortError', { includeReadOnlyWork: true })
    const outcome = await settle(getAll(guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('AbortError')
    expect(outcome).toBe('rejected AbortError')
  })

  it('a put request that fails on its own rejects with its error, not null', async () => {
    const requests = failPutRequests('QuotaExceededError')
    const outcome = await settle(enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard()))
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(outcome).toBe('rejected QuotaExceededError')
    expect(await getAll(guard())).toEqual([])
  })

  it('an account change inside the transaction still reads as one', async () => {
    const accountGuard = guard()
    // The admission check runs inside the transaction; the commit guard after the put then sees a
    // later epoch and aborts with no error.
    const outcome = await settle(insertIfNoOutstanding(
      { type: 'sealed-update', collectionType: 'notes', itemUid: 'n1', sealed, rev: 1 },
      accountGuard,
      () => { bumpAccountEpoch(); return true },
    ))
    expect(getAccountEpoch()).toBe(accountGuard.accountEpoch + 1)
    expect(outcome).toBe('rejected AccountBoundaryChangedError')
    expect(await getAll(guard())).toEqual([])
  })

  it('an account change that aborts while requests are still pending reads as one, not as their AbortError', async () => {
    // Legacy plaintext rows are purged inside the read; their deletes are still pending when the
    // commit guard sees the later epoch and aborts.
    await getAll(guard())
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('silentsuite-offline-queue')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('mutations', 'readwrite')
      for (const id of ['legacy-1', 'legacy-2']) {
        tx.objectStore('mutations').put({ id, type: 'update', collectionType: 'tasks', collectionUid: 'tasks', itemUid: id, content: 'BEGIN:VTODO', createdAt: Date.now(), retryCount: 0, status: 'pending', accountFingerprint: FP })
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()
    const accountGuard = guard()
    const originalGetAll = IDBObjectStore.prototype.getAll
    const getAllSpy = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['getAll']>) {
      bumpAccountEpoch()
      return originalGetAll.apply(this, args)
    })
    // The precondition: the purge deletes were still pending, so each failed with AbortError before the abort event.
    const deleteRequests: IDBRequest[] = []
    const originalDelete = IDBObjectStore.prototype.delete
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['delete']>) {
      const request = originalDelete.apply(this, args)
      deleteRequests.push(request)
      return request
    })
    _setEncryptedQueuePersistenceAvailableForTests(false)
    try {
      const read = getAll(accountGuard)
      const outcome = await settle(read)
      expect(getAllSpy).toHaveBeenCalled()
      expect(getAccountEpoch()).toBe(accountGuard.accountEpoch + 1)
      expect(deleteRequests.map((request) => request.error?.name)).toEqual(['AbortError', 'AbortError'])
      expect(outcome).toBe('rejected AccountBoundaryChangedError')
    } finally {
      deleteSpy.mockRestore()
      _setEncryptedQueuePersistenceAvailableForTests(true)
    }
    // Rolled back: both legacy rows are still there for the next read to purge.
    const raw = await new Promise<unknown[]>((resolve, reject) => {
      const request = indexedDB.open('silentsuite-offline-queue')
      request.onsuccess = () => {
        const all = request.result.transaction('mutations', 'readonly').objectStore('mutations').getAll()
        all.onsuccess = () => { request.result.close(); resolve(all.result) }
        all.onerror = () => reject(all.error)
      }
      request.onerror = () => reject(request.error)
    })
    expect(raw.map((entry) => (entry as { id: string }).id).sort()).toEqual(['legacy-1', 'legacy-2'])
  })
})

describe('offline queue: session-end writes (#1267) fail with their own error', () => {
  const keptRecord = (id: string) => ({
    id, type: 'delete' as const, collectionType: 'tasks' as const, collectionUid: 'list-1', itemUid: `item-${id}`,
    createdAt: 1, retryCount: 0, status: 'pending' as const, accountFingerprint: FP,
  })
  let requests: ReturnType<typeof failRequests> | null = null
  afterEach(() => {
    requests?.restore()
    requests = null
  })

  it('putKeptEntries rejects with a failed put\'s own error, not null, and queues nothing', async () => {
    requests = failRequests('put', 'QuotaExceededError')
    const outcome = await settle(putKeptEntries([keptRecord('kept-1'), keptRecord('kept-2')], guard()))
    requests.restore()
    expect(requests.failed()).toBe(2)
    expect(outcome).toBe('rejected QuotaExceededError')
    expect(await getAll(guard())).toEqual([])
  })

  it('control: putKeptEntries still rejects a commit the disk refused with its error, and an account change as one', async () => {
    const { log } = arm('QuotaExceededError', { count: 1 })
    const refused = await settle(putKeptEntries([keptRecord('kept-1')], guard()))
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(refused).toBe('rejected QuotaExceededError')
    // The commit guard sees the boundary turn false and aborts with no error.
    const changed = await settle(putKeptEntries([keptRecord('kept-1')], guard(), () => false))
    expect(changed).toBe('rejected AccountBoundaryChangedError')
    expect(await getAll(guard())).toEqual([])
  })

  it('removeKeptEntries rejects with a failed read\'s own error, not null, and keeps the records', async () => {
    await putKeptEntries([keptRecord('kept-1')], guard())
    const [queued] = await getAll(guard())
    requests = failRequests('getAll', 'UnknownError')
    const outcome = await settle(removeKeptEntries([queued!]))
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(outcome).toBe('rejected UnknownError')
    expect((await getAll(guard())).map((entry) => entry.id)).toEqual(['kept-1'])
  })

  it('a session end\'s hold rejects with a failed write\'s own error, not null, and lets go of the queue', async () => {
    const uninstall = installLocks()
    try {
      requests = failRequests('put', 'QuotaExceededError')
      const outcome = await settle(holdQueueForSessionEnd(FP, 1000))
      requests.restore()
      expect(requests.failed()).toBe(1)
      expect(outcome).toBe('rejected QuotaExceededError')
      // Nothing marks the session as ended, and the replay lock was let go: a write still queues.
      expect(await settle(enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard()))).toMatch(/^resolved /)
    } finally {
      uninstall()
    }
  })

  it('clearExpiredSessionEnded rejects with a failed read\'s own error, not null', async () => {
    requests = failRequests('openCursor', 'UnknownError')
    const outcome = await settle(clearExpiredSessionEnded(0))
    requests.restore()
    expect(requests.failed()).toBe(1)
    expect(outcome).toBe('rejected UnknownError')
  })
})

describe('replay: a local write that fails after the server confirmed is reported', () => {
  it('a failed removal after a confirmed send is a failed result, and the entry stays queued', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const execute = vi.fn(async () => {
      arm('UnknownError', { count: 1 })
      return { remoteMutationConfirmed: true as const, itemUid: 'server-1' }
    })
    const outcome = await replay(execute, guard())
    const log = failure!.log
    failure!.restore()
    expect(execute).toHaveBeenCalledTimes(1)
    expect(log[0]!.transactionErrorName).toBe('UnknownError')
    expect(outcome).toHaveLength(1)
    expect(outcome[0]).toMatchObject({ success: false })
    expect(outcome[0]!.entry.tempId).toBe('t1')
    const [queued] = await getAll(guard())
    // Not counted against the retry budget: the server already has it.
    expect(queued).toMatchObject({ tempId: 't1', status: 'pending', retryCount: 0 })
  })

  it('a failed checkpoint write is a failed result, not an empty run', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    let log: { errorName: string; transactionErrorName: string | null }[] = []
    const outcome = await replay(async (_entry, checkpoint) => {
      log = arm('QuotaExceededError', { count: 1 }).log
      await checkpoint({ replayPhase: 'target-confirmed', confirmedTargetUid: 'server-1' })
      return { remoteMutationConfirmed: true as const }
    }, guard())
    failure!.restore()
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(outcome).toHaveLength(1)
    expect(outcome[0]).toMatchObject({ success: false })
  })
})

describe('replay: a local write that fails before the server confirmed anything', () => {
  it('stops the run, reports the entry and counts no retry', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't2' }, guard())
    let log: { errorName: string; transactionErrorName: string | null }[] = []
    const execute = vi.fn(async (_entry: unknown, checkpoint: (progress: Record<string, unknown>) => Promise<void>) => {
      log = arm('QuotaExceededError', { count: 1 }).log
      // A progress checkpoint before any target was confirmed.
      await checkpoint({ createRequestId: 'request-1' })
      return { remoteMutationConfirmed: true as const }
    })
    const outcome = await replay(execute as never, guard())
    failure!.restore()

    expect(log).toHaveLength(1)
    expect(log[0]!.transactionErrorName).toBe('QuotaExceededError')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(outcome).toHaveLength(1)
    expect(outcome[0]).toMatchObject({ success: false })
    expect(outcome[0]!.entry.tempId).toBe('t1')
    const entries = await getAll(guard())
    expect(entries.map((entry) => [entry.tempId, entry.status, entry.retryCount])).toEqual([['t1', 'pending', 0], ['t2', 'pending', 0]])
  })
})

describe('count listeners', () => {
  it('a count refresh whose read fails is logged', async () => {
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't1' }, guard())
    const warn = vi.spyOn(logger, 'warn')
    const listener = vi.fn()
    onCountChange(listener)
    await enqueue({ type: 'create', collectionType: 'calendar', collectionUid: 'c', tempId: 't2' }, guard())
    const armedLog = arm('AbortError', { includeReadOnlyWork: true, count: 1 }).log
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('OfflineQueue', 'Listener count refresh failed', expect.objectContaining({ errorName: expect.any(String) })))
    failure!.restore()
    expect(armedLog[0]?.transactionErrorName).toBe('AbortError')
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('isQueueStorageFailure', () => {
  it('reads storage refusals and a closed connection as storage failures, and nothing else', () => {
    expect(isQueueStorageFailure(new DOMException('full', 'QuotaExceededError'))).toBe(true)
    expect(isQueueStorageFailure(new DOMException('closed', 'AbortError'))).toBe(true)
    expect(isQueueStorageFailure({ name: 'UnknownError' })).toBe(true)
    expect(isQueueStorageFailure(new AccountBoundaryChangedError())).toBe(false)
    expect(isQueueStorageFailure(new TypeError('Failed to fetch'))).toBe(false)
    expect(isQueueStorageFailure(null)).toBe(false)
  })
})

describe('isOfflineError', () => {
  it('never calls a storage failure offline, even while offline', () => {
    setOnline(false)
    for (const name of ['QuotaExceededError', 'UnknownError', 'ConstraintError', 'DataError', 'DataCloneError', 'InvalidStateError', 'TransactionInactiveError', 'ReadOnlyError', 'VersionError']) {
      const err = new DOMException('storage failed', name)
      expect(isStorageError(err)).toBe(true)
      expect(isOfflineError(err)).toBe(false)
    }
  })

  it('still calls other errors offline while offline, a cancelled fetch included', () => {
    setOnline(false)
    expect(isOfflineError(new DOMException('cancelled', 'AbortError'))).toBe(true)
    expect(isOfflineError(new Error('anything'))).toBe(true)
    expect(isStorageError(new DOMException('cancelled', 'AbortError'))).toBe(false)
  })

  it('reads a fetch failure online as offline and a storage failure online as not', () => {
    setOnline(true)
    expect(isOfflineError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isOfflineError(new DOMException('full', 'QuotaExceededError'))).toBe(false)
    expect(isOfflineError(new AccountBoundaryChangedError())).toBe(false)
  })
})

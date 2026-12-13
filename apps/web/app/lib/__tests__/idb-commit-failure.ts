import 'fake-indexeddb/auto'

/**
 * Makes fake-indexeddb fail a readwrite commit the way a browser does when the
 * disk is full or the storage layer fails: the transaction aborts at commit
 * with its own error (for example QuotaExceededError), its writes roll back,
 * and only the abort event fires. fake-indexeddb has no quota, so this hooks
 * its transaction loop at the point where it would otherwise commit.
 */
export interface ForcedCommitFailure {
  storeNames: string[]
  errorName: string
  /** The transaction's own error once the abort ran, read back to show the trigger happened. */
  transactionErrorName: string | null
}

interface FakeTransaction {
  _start(): void
  _abort(errorName: string | null): void
  _state: string
  _requests: { request: { readyState: string } }[]
  _rollbackLog: unknown[]
  error: DOMException | null
  mode: IDBTransactionMode
  objectStoreNames: DOMStringList
}

export interface CommitFailureOptions {
  /** Only transactions on this object store fail. */
  storeName?: string
  /** How many commits fail before writes succeed again; every commit when omitted. */
  count?: number
  /** Also fail a readwrite transaction that wrote nothing (a connection the browser closed). */
  includeReadOnlyWork?: boolean
}

/**
 * Makes the next `put` requests fail on their own with a named error, the way
 * Firefox reports a full disk on the request: the error event reaches the
 * transaction before `tx.error` is set. Counts the requests it failed.
 */
export function failPutRequests(errorName: string): { failed: () => number; restore: () => void } {
  return failRequests('put', errorName)
}

/**
 * Makes the next requests of one object store method fail on their own with a
 * named error (a read the storage layer could not serve, a write it refused):
 * the error event reaches the transaction before `tx.error` is set. Fails
 * `count` requests after letting `after` through, and counts those it failed.
 */
export function failRequests(
  method: 'put' | 'delete' | 'clear' | 'getAll' | 'openCursor',
  errorName: string,
  count = Number.POSITIVE_INFINITY,
  after = 0,
): { failed: () => number; restore: () => void } {
  const storeProto = IDBObjectStore.prototype as unknown as Record<typeof method, (...args: unknown[]) => unknown>
  const txProto = IDBTransaction.prototype as unknown as { _execRequestAsync: (obj: { operation: () => unknown }) => unknown }
  const originalMethod = storeProto[method]
  const originalExec = txProto._execRequestAsync
  let failNext = false
  let failed = 0
  let passed = 0
  storeProto[method] = function failingRequest(this: unknown, ...args: unknown[]) {
    failNext = true
    try { return originalMethod.apply(this, args) } finally { failNext = false }
  }
  txProto._execRequestAsync = function failingExec(this: unknown, obj) {
    if (failNext && passed < after) {
      passed += 1
    } else if (failNext && failed < count) {
      failed += 1
      obj = { ...obj, operation: () => { throw new DOMException('The request failed', errorName) } }
    }
    return originalExec.call(this, obj)
  }
  return {
    failed: () => failed,
    restore: () => {
      storeProto[method] = originalMethod
      txProto._execRequestAsync = originalExec
    },
  }
}

export function failCommits(errorName: string, options: CommitFailureOptions = {}): { log: ForcedCommitFailure[]; restore: () => void } {
  const prototype = IDBTransaction.prototype as unknown as FakeTransaction
  const originalStart = prototype._start
  const log: ForcedCommitFailure[] = []
  let remaining = options.count ?? Number.POSITIVE_INFINITY
  prototype._start = function failingStart(this: FakeTransaction) {
    const atCommit = this._state !== 'finished'
      && !this.error
      && this.mode === 'readwrite'
      && (options.includeReadOnlyWork || this._rollbackLog.length > 0)
      && this._requests.every(({ request }) => request.readyState === 'done')
      && (!options.storeName || Array.from(this.objectStoreNames).includes(options.storeName))
    if (atCommit && remaining > 0) {
      remaining -= 1
      this._abort(errorName)
      log.push({ storeNames: Array.from(this.objectStoreNames), errorName, transactionErrorName: this.error?.name ?? null })
      return
    }
    originalStart.call(this)
  }
  return {
    log,
    restore: () => { prototype._start = originalStart },
  }
}

/**
 * Background sync probe (Android debug builds, off by default).
 *
 * Measures whether the web app's sync code can run while the app is closed. It reads only: one bounded
 * pass over calendar, contacts and tasks from the probe's own cursors, decrypted and parsed in memory.
 * It returns counts, timing, a fixed code and the new cursors; never content. It must not import the
 * offline copy, edit queue or reminder modules: the probe changes nothing the web home relies on.
 */

export const PROBE_TYPES = { calendar: 'etebase.vevent', contacts: 'etebase.vcard', tasks: 'etebase.vtodo' } as const
export type ProbeType = keyof typeof PROBE_TYPES
export type ProbeCode = 'ok' | 'partial' | 'timeout' | 'aborted' | 'unauthorized' | 'network' | 'failed'
export interface TypeCounts { collections: number; items: number; bytes: number; parseFailures: number }
export interface ProbeResult {
  code: ProbeCode
  wallMs: number
  types: Record<ProbeType, TypeCounts>
  cursors: Record<string, string>
  /** The collection a capped run stopped at; the next run starts there. */
  next?: string
}

/** The few SDK calls the probe needs, so tests can supply a fake account. */
export interface ProbeItem { isDeleted: boolean; getContent(format: 1): Promise<string> }
export interface ProbeCollection { uid: string; isDeleted: boolean }
export interface ProbePage<T> { data: T[]; stoken: string | null; done: boolean }
export interface ProbeAccount {
  listCollections(type: string, limit: number): Promise<ProbePage<ProbeCollection>>
  listItems(collection: ProbeCollection, stoken: string | undefined, limit: number): Promise<ProbePage<ProbeItem>>
}
export type Parsers = Record<ProbeType, (text: string) => unknown>

export const MAX_COLLECTIONS = 64
export const ITEMS_PER_PAGE = 50
/** The host refuses a report with more cursors (SyncProbePolicy.MAX_CURSORS): one per listed collection. */
export const MAX_CURSORS = MAX_COLLECTIONS * Object.keys(PROBE_TYPES).length
const CURSOR = /^[A-Za-z0-9_-]{1,256}$/
const UID = /^[A-Za-z0-9_-]{1,128}$/
const utf8 = new TextEncoder()

class Stop extends Error {
  constructor(readonly code: ProbeCode) { super(code) }
}

function classify(error: unknown): ProbeCode {
  if (error instanceof Stop) return error.code
  const name = (error as { name?: unknown } | null)?.name
  if (name === 'UnauthorizedError') return 'unauthorized'
  if (name === 'NetworkError' || name === 'TemporaryServerError' || name === 'ServerError') return 'network'
  return 'failed'
}

export async function runProbe(options: {
  account: ProbeAccount
  parsers: Parsers
  cursors: Record<string, string>
  next?: string
  maxPages: number
  deadlineMs: number
  signal: AbortSignal
  now?: () => number
}): Promise<ProbeResult> {
  const now = options.now ?? (() => performance.now())
  const started = now()
  const types = Object.fromEntries(Object.keys(PROBE_TYPES).map((type) =>
    [type, { collections: 0, items: 0, bytes: 0, parseFailures: 0 }])) as Record<ProbeType, TypeCounts>
  // Collections not reached this run keep their earlier cursor.
  let cursors = Object.fromEntries(Object.entries(options.cursors)
    .filter(([uid, stoken]) => UID.test(uid) && CURSOR.test(stoken)).slice(0, MAX_CURSORS))
  let pages = 0
  let complete = true

  // Every request races the remaining time and the abort signal, so a stuck read cannot hold the run.
  const guarded = <T>(work: Promise<T>): Promise<T> => {
    if (options.signal.aborted) return Promise.reject(new Stop('aborted'))
    const remaining = options.deadlineMs - (now() - started)
    if (remaining <= 0) return Promise.reject(new Stop('timeout'))
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Stop('timeout')), remaining)
      const abort = () => reject(new Stop('aborted'))
      options.signal.addEventListener('abort', abort, { once: true })
      work.then(resolve, reject).finally(() => {
        clearTimeout(timer)
        options.signal.removeEventListener('abort', abort)
      })
    })
  }

  let code: ProbeCode = 'ok'
  let next: string | undefined
  let current: string | undefined
  try {
    const queue: { type: ProbeType; collection: ProbeCollection }[] = []
    for (const type of Object.keys(PROBE_TYPES) as ProbeType[]) {
      const listed = await guarded(options.account.listCollections(PROBE_TYPES[type], MAX_COLLECTIONS))
      if (!listed.done) complete = false
      for (const collection of listed.data) {
        if (collection.isDeleted || !UID.test(collection.uid)) continue
        types[type].collections++
        queue.push({ type, collection })
      }
    }
    // Only listed collections are ever read, so the cursors of deleted or unlisted ones are dropped;
    // kept, they would pile up past the host's limit and every later report would be refused.
    const listed = new Set(queue.map(({ collection }) => collection.uid))
    cursors = Object.fromEntries(Object.entries(cursors).filter(([uid]) => listed.has(uid)))
    // Every collection costs a page, so a capped run that always began at the first one would
    // never reach the later ones: each run starts where the last one stopped and wraps around.
    const start = Math.max(0, queue.findIndex(({ collection }) => collection.uid === options.next))
    for (let index = 0; index < queue.length && next === undefined; index++) {
      const { type, collection } = queue[(start + index) % queue.length]
      current = collection.uid
      let stoken: string | undefined = cursors[collection.uid]
      for (;;) {
        if (pages >= options.maxPages) { complete = false; next = collection.uid; break }
        pages++
        const page: ProbePage<ProbeItem> = await guarded(options.account.listItems(collection, stoken, ITEMS_PER_PAGE))
        for (const item of page.data) {
          if (item.isDeleted) continue
          types[type].items++
          try {
            const text = await guarded(item.getContent(1))
            // Encoded bytes, not UTF-16 code units: "ü" is two bytes.
            types[type].bytes += utf8.encode(text).length
            options.parsers[type](text)
          } catch (error) {
            if (error instanceof Stop) throw error
            types[type].parseFailures++
          }
        }
        // The cursor advances only after the whole page was read, so a cut-off page is read again.
        // It is stored at once: a run cut short later in this collection must not lose the pages it
        // finished, or a slow collection would restart from the same cursor on every run.
        if (page.stoken && CURSOR.test(page.stoken)) cursors[collection.uid] = stoken = page.stoken
        if (page.done) break
      }
    }
    if (!complete) code = 'partial'
  } catch (error) {
    code = classify(error)
    // A run cut short also resumes at the collection it was reading.
    next = current
  }
  return { code, wallMs: Math.round(now() - started), types, cursors, ...(next ? { next } : {}) }
}

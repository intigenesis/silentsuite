import { describe, expect, it } from 'vitest'
import { MAX_CURSORS, runProbe, type ProbeAccount, type ProbeItem, type Parsers } from '../sync-probe'

const item = (text: string, isDeleted = false): ProbeItem => ({ isDeleted, getContent: async () => text })
const parsers: Parsers = {
  calendar: (text) => { if (text === 'bad') throw new Error('parse') },
  contacts: () => undefined,
  tasks: () => undefined,
}

function account(pages: Record<string, { data: ProbeItem[]; stoken: string; done: boolean }[]>, seen: string[] = []): ProbeAccount {
  return {
    listCollections: async (type) => ({
      data: type === 'etebase.vevent' ? [{ uid: 'cal1', isDeleted: false }, { uid: 'gone', isDeleted: true }]
        : type === 'etebase.vcard' ? [{ uid: 'book1', isDeleted: false }] : [],
      stoken: null, done: true,
    }),
    listItems: async (collection, stoken) => {
      seen.push(`${collection.uid}:${stoken ?? '-'}`)
      return pages[collection.uid].shift()!
    },
  }
}

const base = { parsers, maxPages: 10, deadlineMs: 10_000, signal: new AbortController().signal }

describe('sync probe run', () => {
  it('counts items, parse failures and bytes, and returns the new cursors', async () => {
    const seen: string[] = []
    const result = await runProbe({ ...base, cursors: { book1: 'old' }, account: account({
      cal1: [{ data: [item('ok'), item('bad'), item('x', true)], stoken: 's1', done: false }, { data: [item('ok')], stoken: 's2', done: true }],
      book1: [{ data: [item('card')], stoken: 'b2', done: true }],
    }, seen) })
    expect(result.code).toBe('ok')
    expect(result.types.calendar).toEqual({ collections: 1, items: 3, bytes: 7, parseFailures: 1 })
    expect(result.types.contacts).toEqual({ collections: 1, items: 1, bytes: 4, parseFailures: 0 })
    expect(result.types.tasks.collections).toBe(0)
    expect(result.cursors).toEqual({ cal1: 's2', book1: 'b2' })
    expect(seen).toEqual(['cal1:-', 'cal1:s1', 'book1:old'])
  })

  it('stops at the page cap, reports partial and keeps cursors of unread collections', async () => {
    const result = await runProbe({ ...base, maxPages: 1, cursors: { book1: 'old' }, account: account({
      cal1: [{ data: [item('ok')], stoken: 's1', done: false }],
      book1: [],
    }) })
    expect(result.code).toBe('partial')
    expect(result.cursors).toEqual({ cal1: 's1', book1: 'old' })
    expect(result.next).toBe('cal1')
  })

  it('starts each capped run where the last one stopped, so consecutive runs reach every collection', async () => {
    const uids = ['c1', 'c2', 'c3', 'c4', 'c5']
    const seen: string[] = []
    const many: ProbeAccount = {
      listCollections: async (type) => ({
        data: type === 'etebase.vevent' ? uids.map((uid) => ({ uid, isDeleted: false })) : [], stoken: null, done: true,
      }),
      listItems: async (collection) => {
        seen.push(collection.uid)
        return { data: [item('ok')], stoken: `${collection.uid}-s`, done: true }
      },
    }
    let state: { cursors: Record<string, string>; next?: string } = { cursors: {} }
    const runs: string[][] = []
    for (let run = 0; run < 3; run++) {
      seen.length = 0
      const result = await runProbe({ ...base, maxPages: 2, account: many, ...state })
      expect(result.code).toBe('partial')
      runs.push([...seen])
      state = { cursors: result.cursors, next: result.next }
    }
    // The third run wraps around to the start once the last collection is read.
    expect(runs).toEqual([['c1', 'c2'], ['c3', 'c4'], ['c5', 'c1']])
    expect(state.next).toBe('c2')
    expect(Object.keys(state.cursors).sort()).toEqual(uids)
  })

  it('reports no resume point after a complete run, and an unknown one starts at the first collection', async () => {
    const seen: string[] = []
    const result = await runProbe({ ...base, cursors: {}, next: 'gone', account: account({
      cal1: [{ data: [item('ok')], stoken: 's1', done: true }],
      book1: [{ data: [item('card')], stoken: 'b1', done: true }],
    }, seen) })
    expect(result.code).toBe('ok')
    expect(result.next).toBeUndefined()
    expect(seen).toEqual(['cal1:-', 'book1:-'])
  })

  it('counts UTF-8 bytes, not UTF-16 code units', async () => {
    const result = await runProbe({ ...base, cursors: {}, account: account({
      cal1: [{ data: [item('ü'), item('€'), item('😀')], stoken: 's1', done: true }],
      book1: [{ data: [], stoken: 'b1', done: true }],
    }) })
    expect(result.types.calendar.bytes).toBe(2 + 3 + 4)
  })

  it('ends with "timeout" when a read does not settle in time', async () => {
    const stuck: ProbeAccount = { listCollections: () => new Promise(() => {}), listItems: () => new Promise(() => {}) }
    const result = await runProbe({ ...base, deadlineMs: 20, cursors: {}, account: stuck })
    expect(result.code).toBe('timeout')
  })

  it('keeps each finished page after a mid-collection timeout, so the next run moves on', async () => {
    const seen: string[] = []
    // cal1 has three pages; the second read of every run never settles, as a slow server would.
    const pages: Record<string, { data: ProbeItem[]; stoken: string; done: boolean }> = {
      '-': { data: [item('ok')], stoken: 's1', done: false },
      s1: { data: [item('ok')], stoken: 's2', done: false },
      s2: { data: [item('ok')], stoken: 's3', done: true },
    }
    let reads = 0
    const slow: ProbeAccount = {
      listCollections: async (type) => ({
        data: type === 'etebase.vevent' ? [{ uid: 'cal1', isDeleted: false }]
          : type === 'etebase.vcard' ? [{ uid: 'book1', isDeleted: false }] : [],
        stoken: null, done: true,
      }),
      listItems: (collection, stoken) => {
        seen.push(`${collection.uid}:${stoken ?? '-'}`)
        if (collection.uid === 'book1') return Promise.resolve({ data: [], stoken: 'b1', done: true })
        return ++reads % 2 === 0 ? new Promise(() => {}) : Promise.resolve(pages[stoken ?? '-'])
      },
    }
    const first = await runProbe({ ...base, deadlineMs: 20, cursors: {}, account: slow })
    expect(first.code).toBe('timeout')
    expect(first.cursors).toEqual({ cal1: 's1' })
    expect(first.next).toBe('cal1')
    const second = await runProbe({ ...base, deadlineMs: 20, cursors: first.cursors, next: first.next, account: slow })
    expect(second.cursors).toEqual({ cal1: 's2' })
    expect(seen).toEqual(['cal1:-', 'cal1:s1', 'cal1:s1', 'cal1:s2'])
  })

  it('drops cursors of deleted or no longer listed collections and bounds the map', async () => {
    const result = await runProbe({ ...base, cursors: { cal1: 'c', gone: 'g', removed: 'r' }, account: account({
      cal1: [{ data: [], stoken: 'c', done: true }],
      book1: [{ data: [], stoken: 'b1', done: true }],
    }) })
    expect(result.cursors).toEqual({ cal1: 'c', book1: 'b1' })
    const many = Object.fromEntries(Array.from({ length: MAX_CURSORS + 5 }, (_, i) => [`u${i}`, 's']))
    const stuck: ProbeAccount = { listCollections: () => new Promise(() => {}), listItems: () => new Promise(() => {}) }
    const cut = await runProbe({ ...base, deadlineMs: 20, cursors: many, account: stuck })
    expect(Object.keys(cut.cursors)).toHaveLength(MAX_CURSORS)
  })

  it('ends with "aborted" when the host tears the page down', async () => {
    const controller = new AbortController()
    const stuck: ProbeAccount = { listCollections: () => new Promise(() => {}), listItems: () => new Promise(() => {}) }
    const running = runProbe({ ...base, signal: controller.signal, cursors: {}, account: stuck })
    controller.abort()
    expect((await running).code).toBe('aborted')
  })

  it('classifies an expired session as "unauthorized" and drops malformed cursors', async () => {
    const error = Object.assign(new Error('x'), { name: 'UnauthorizedError' })
    const result = await runProbe({ ...base, cursors: { 'bad uid': 'x', ok: 'bad stoken!' },
      account: { listCollections: async () => { throw error }, listItems: async () => { throw error } } })
    expect(result.code).toBe('unauthorized')
    expect(result.cursors).toEqual({})
  })
})

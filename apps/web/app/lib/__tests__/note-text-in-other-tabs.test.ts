// @vitest-environment node
// The held record messages to other tabs (#1113 D1): a Discard, a record write, a removal
// of several and a record replay held as read-only, what each carries, what a listener accepts, and what happens without
// BroadcastChannel or outside a page.
// Each "tab" is its own copy of the module, sharing an in-memory BroadcastChannel.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installBroadcastChannels, type BroadcastChannels } from './web-locks-test-utils'

const CHANNEL = 'silentsuite-held-note-records'

async function openTab() {
  vi.resetModules()
  return import('@/app/lib/note-text-in-other-tabs')
}

async function tasks() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Listeners that record what they hear. */
function heard() {
  const discarded = vi.fn()
  const written = vi.fn()
  const removed = vi.fn()
  const readOnly = vi.fn()
  return { listeners: { discarded, written, removed, readOnly }, discarded, written, removed, readOnly }
}

describe('telling other tabs that a held note record was discarded or written', () => {
  let channels: BroadcastChannels
  let hadWindow: PropertyDescriptor | undefined

  beforeEach(() => {
    channels = installBroadcastChannels()
    hadWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    // A page: the module only opens a channel where a window exists.
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: {} })
  })

  afterEach(() => {
    channels.restore()
    if (hadWindow) Object.defineProperty(globalThis, 'window', hadWindow)
    else delete (globalThis as { window?: unknown }).window
  })

  it('posts its type, for one record its note id, record id and for a write its revision, and nothing else', async () => {
    const tab = await openTab()

    tab.postHeldRecordDiscarded('note-1', 'record-1')
    tab.postHeldRecordWritten('note-1', 'record-1', 3)
    tab.postHeldRecordsRemoved()
    tab.postHeldRecordReadOnly('note-1', 'record-1')

    expect(channels.posted).toEqual([
      { name: CHANNEL, data: { type: 'held-record-discarded', noteId: 'note-1', recordId: 'record-1' } },
      { name: CHANNEL, data: { type: 'held-record-written', noteId: 'note-1', recordId: 'record-1', rev: 3 } },
      { name: CHANNEL, data: { type: 'held-records-removed' } },
      { name: CHANNEL, data: { type: 'held-record-read-only', noteId: 'note-1', recordId: 'record-1' } },
    ])
  })

  it('hands a message from another tab to the listener, and never this tab\'s own', async () => {
    const a = await openTab()
    const inA = heard()
    a.listenForHeldRecordChanges(inA.listeners)
    const b = await openTab()
    const inB = heard()
    b.listenForHeldRecordChanges(inB.listeners)

    a.postHeldRecordDiscarded('note-1', 'record-1')
    a.postHeldRecordWritten('note-2', 'record-2', 4)
    a.postHeldRecordsRemoved()
    a.postHeldRecordReadOnly('note-3', 'record-3')
    await tasks()

    expect(inB.discarded.mock.calls).toEqual([['note-1', 'record-1']])
    expect(inB.written.mock.calls).toEqual([['note-2', 'record-2', 4]])
    expect(inB.removed).toHaveBeenCalledTimes(1)
    expect(inB.readOnly.mock.calls).toEqual([['note-3', 'record-3']])
    expect(inA.discarded).not.toHaveBeenCalled()
    expect(inA.written).not.toHaveBeenCalled()
    expect(inA.removed).not.toHaveBeenCalled()
    expect(inA.readOnly).not.toHaveBeenCalled()
  })

  it('ignores a message that is not exactly a removal, or a discard or a write with string ids and a revision', async () => {
    const tab = await openTab()
    const { listeners, discarded, written, removed, readOnly } = heard()
    tab.listenForHeldRecordChanges(listeners)
    const other = new BroadcastChannel(CHANNEL)

    for (const data of [
      null,
      'held-record-discarded',
      { type: 'held-record-discarded', noteId: 'note-1' },
      { type: 'held-record-discarded', recordId: 'record-1' },
      { type: 'held-record-discarded', noteId: 'note-1', recordId: 7 },
      { type: 'held-record-discarded', noteId: ['note-1'], recordId: 'record-1' },
      { type: 'held-record-discarded', noteId: '', recordId: 'record-1' },
      { type: 'held-record-discarded', noteId: 'note-1', recordId: '' },
      { type: 'request', noteId: 'note-1', recordId: 'record-1' },
      'held-records-removed',
      { kind: 'held-records-removed' },
      { type: 'held-record-written', noteId: 'note-1', recordId: 'record-1' },
      { type: 'held-record-written', noteId: 'note-1', recordId: 'record-1', rev: '3' },
      { type: 'held-record-written', noteId: 'note-1', recordId: 'record-1', rev: 0 },
      { type: 'held-record-written', noteId: 'note-1', recordId: 'record-1', rev: 2.5 },
      { type: 'held-record-written', noteId: 'note-1', recordId: 'record-1', rev: Number.MAX_SAFE_INTEGER + 1 },
      { type: 'held-record-written', noteId: 7, recordId: 'record-1', rev: 3 },
      { type: 'held-record-read-only', noteId: 'note-1' },
      { type: 'held-record-read-only', recordId: 'record-1' },
      { type: 'held-record-read-only', noteId: '', recordId: 'record-1' },
      { type: 'held-record-read-only', noteId: 'note-1', recordId: '' },
      { type: 'held-record-read-only', noteId: 'note-1', recordId: 7 },
      { type: 'held-record-read-only', noteId: ['note-1'], recordId: 'record-1' },
      { kind: 'held-record-read-only', noteId: 'note-1', recordId: 'record-1' },
    ]) other.postMessage(data)
    await tasks()
    expect(discarded).not.toHaveBeenCalled()
    expect(written).not.toHaveBeenCalled()
    expect(removed).not.toHaveBeenCalled()
    expect(readOnly).not.toHaveBeenCalled()

    // Control: the same channel delivers well-formed ones.
    other.postMessage({ type: 'held-record-discarded', noteId: 'note-1', recordId: 'record-1' })
    other.postMessage({ type: 'held-record-written', noteId: 'note-1', recordId: 'record-1', rev: 3 })
    other.postMessage({ type: 'held-record-read-only', noteId: 'note-1', recordId: 'record-1' })
    await tasks()
    expect(discarded.mock.calls).toEqual([['note-1', 'record-1']])
    expect(written.mock.calls).toEqual([['note-1', 'record-1', 3]])
    expect(readOnly.mock.calls).toEqual([['note-1', 'record-1']])
    other.close()
  })

  it('keeps one channel for the page\'s life, however often it is asked to listen', async () => {
    const tab = await openTab()

    tab.listenForHeldRecordChanges(heard().listeners)
    tab.listenForHeldRecordChanges(heard().listeners)
    tab.postHeldRecordDiscarded('note-1', 'record-1')
    tab.postHeldRecordWritten('note-1', 'record-1', 2)

    expect(channels.open().filter((channel) => channel.name === CHANNEL)).toHaveLength(1)
  })

  it('without BroadcastChannel, sends and hears nothing and never throws', async () => {
    channels.restore()
    const original = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')
    delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
    try {
      const tab = await openTab()
      expect(() => tab.listenForHeldRecordChanges(heard().listeners)).not.toThrow()
      expect(() => tab.postHeldRecordDiscarded('note-1', 'record-1')).not.toThrow()
      expect(() => tab.postHeldRecordWritten('note-1', 'record-1', 2)).not.toThrow()
      expect(() => tab.postHeldRecordsRemoved()).not.toThrow()
      expect(() => tab.postHeldRecordReadOnly('note-1', 'record-1')).not.toThrow()
    } finally {
      if (original) Object.defineProperty(globalThis, 'BroadcastChannel', original)
      channels = installBroadcastChannels()
    }
    expect(channels.posted).toEqual([])
  })

  it('opens no channel outside a page', async () => {
    delete (globalThis as { window?: unknown }).window
    const tab = await openTab()

    tab.listenForHeldRecordChanges(heard().listeners)
    tab.postHeldRecordDiscarded('note-1', 'record-1')
    tab.postHeldRecordWritten('note-1', 'record-1', 2)
    tab.postHeldRecordReadOnly('note-1', 'record-1')

    expect(channels.open()).toEqual([])
    expect(channels.posted).toEqual([])
  })
})

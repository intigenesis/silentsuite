import { act, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import type { EnqueuedEntry } from '@/app/lib/offline-queue'

const queue = vi.hoisted(() => ({ listeners: new Set<(entry: EnqueuedEntry) => void>() }))
vi.mock('@/app/lib/offline-queue', () => ({
  onEnqueue: (fn: (entry: EnqueuedEntry) => void) => {
    queue.listeners.add(fn)
    return () => { queue.listeners.delete(fn) }
  },
}))

import { OfflineToast } from '../OfflineToast'
import { quietOfflineToastFor } from '@/app/lib/offline-save-notice'

const TOAST = 'Saved offline, will sync when connected'

function enqueued(entry: EnqueuedEntry) {
  act(() => {
    for (const listener of queue.listeners) listener(entry)
  })
}

/** Lets a shown toast run out, so the next entry starts from no toast. */
function toastRunsOut() {
  act(() => { vi.advanceTimersByTime(3000) })
  expect(screen.queryByText(TOAST)).toBeNull()
}

describe('OfflineToast', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    queue.listeners.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows the toast for a change queued on any page, as before', () => {
    renderWithIntl(<OfflineToast />)
    for (const entry of [
      { type: 'update', collectionType: 'calendar', itemUid: 'event-1' },
      { type: 'create', collectionType: 'tasks', itemUid: 'task-1' },
      { type: 'sealed-update', collectionType: 'contacts', itemUid: 'contact-1' },
      { type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' },
      { type: 'delete', collectionType: 'notes', itemUid: 'note-1' },
    ] satisfies EnqueuedEntry[]) {
      enqueued(entry)
      expect(screen.getByRole('status')).toHaveTextContent(TOAST)
      toastRunsOut()
    }
  })

  it('stays quiet only for an edit of the item an open editor shows itself, while it does', () => {
    renderWithIntl(<OfflineToast />)
    const release = quietOfflineToastFor('notes', 'note-1')

    enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })
    enqueued({ type: 'update', collectionType: 'notes', itemUid: 'note-1' })
    expect(screen.queryByText(TOAST)).toBeNull()

    // Another note, another kind of change to this note, or the same id in another list: shown.
    for (const entry of [
      { type: 'sealed-update', collectionType: 'notes', itemUid: 'note-2' },
      { type: 'delete', collectionType: 'notes', itemUid: 'note-1' },
      { type: 'move', collectionType: 'notes', itemUid: 'note-1' },
      { type: 'sealed-update', collectionType: 'contacts', itemUid: 'note-1' },
    ] satisfies EnqueuedEntry[]) {
      enqueued(entry)
      expect(screen.getByRole('status')).toHaveTextContent(TOAST)
      toastRunsOut()
    }

    release()
    enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })
    expect(screen.getByRole('status')).toHaveTextContent(TOAST)
  })

  it('stays quiet while any of two overlapping claims holds, and a release counts once', () => {
    renderWithIntl(<OfflineToast />)
    const first = quietOfflineToastFor('notes', 'note-1')
    const second = quietOfflineToastFor('notes', 'note-1')
    first()
    first()

    enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })
    expect(screen.queryByText(TOAST)).toBeNull()

    second()
    enqueued({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1' })
    expect(screen.getByRole('status')).toHaveTextContent(TOAST)
  })
})

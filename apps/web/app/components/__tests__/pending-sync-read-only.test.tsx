import { screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import messages from '../../../messages/en.json'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { markDisplayOnlyNotebook } from '@/app/lib/display-only-notebooks'

// A held note record whose notebook the list shows read-only for this account says so. The reason
// comes from the notebook as listed, as for a deleted one; the record's body is never read.

const syncState = { pendingQueueCount: 0, failedQueueCount: 0, isOnline: true, replayOfflineQueue: vi.fn(), simulateSyncCycle: vi.fn() }
const etebaseState = {
  account: {},
  accountFingerprint: 'account-read-only',
  collections: { notes: [] as { uid: string; accessLevel?: number }[] },
  domainLoadState: { notes: 'loaded' },
}
const queue = vi.hoisted(() => ({ records: [] as unknown[] }))

vi.mock('@/app/stores/use-sync-store', () => ({
  useSyncStore: (selector: (state: typeof syncState) => unknown) => selector(syncState),
}))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
  isNotebookKnownDeleted: () => false,
}))
vi.mock('@/app/lib/offline-queue', () => ({
  MAX_QUEUE_SIZE: 100,
  clearFailed: vi.fn(),
  retryFailed: vi.fn(),
  getStaleEntries: vi.fn().mockResolvedValue([]),
  getAll: vi.fn(async () => queue.records),
  onCountChange: vi.fn(() => () => {}),
  isLegacyEntry: () => false,
  casStub: vi.fn(),
  dismissLegacy: vi.fn(),
}))

import { PendingSyncBanner } from '../PendingSyncBanner'

const { heldReadOnly, heldRetryExhausted, heldBaseChanged, heldTargetMissing } = messages.SharedSync

function heldRecord(collectionType: 'notes' | 'contacts', held: string, collectionUid: string) {
  return {
    id: `${collectionType}-${held}-${collectionUid}`,
    type: 'sealed-update',
    collectionType,
    collectionUid,
    itemUid: `${collectionType}-item`,
    sealed: { iv: [1], ct: [1] },
    rev: 1,
    held,
    createdAt: 1,
    retryCount: 0,
    status: 'pending',
    accountFingerprint: 'account-read-only',
  }
}

describe('PendingSyncBanner, note text held because its notebook turned read-only', () => {
  beforeEach(() => {
    etebaseState.collections.notes = [
      { uid: 'read-only', accessLevel: 0 },
      { uid: 'writable', accessLevel: 2 },
    ]
  })

  it('U6: a list restored from the offline copy, before the server answered, names no notebook read-only', async () => {
    // The offline copy lists every notebook at access level 0 until discovery answers.
    markDisplayOnlyNotebook(etebaseState.collections.notes[0])
    queue.records = [heldRecord('notes', 'retry-exhausted', 'read-only')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldRetryExhausted)).toBeInTheDocument()
    expect(screen.queryByText(heldReadOnly)).not.toBeInTheDocument()
  })

  it('U6: names the read-only notebook as the reason for a held note edit kept after its save was refused', async () => {
    queue.records = [heldRecord('notes', 'retry-exhausted', 'read-only')]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldReadOnly)).toBeInTheDocument()
    expect(screen.queryByText(heldRetryExhausted)).not.toBeInTheDocument()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Retry', 'Discard'])
  })

  it('U6: keeps every other row as it was', async () => {
    queue.records = [
      // A note edit the server did not confirm, in a notebook this account can still edit.
      heldRecord('notes', 'retry-exhausted', 'writable'),
      // Another reason, in the read-only notebook.
      heldRecord('notes', 'base-changed', 'read-only'),
      // A note edit whose notebook is no longer listed at all.
      heldRecord('notes', 'retry-exhausted', 'gone'),
      // A contact row, even under the same collection id.
      heldRecord('contacts', 'retry-exhausted', 'read-only'),
    ]
    renderWithIntl(<PendingSyncBanner />)

    expect(await screen.findByText(heldBaseChanged)).toBeInTheDocument()
    expect(screen.getAllByText(heldRetryExhausted)).toHaveLength(2)
    expect(screen.getByText(heldTargetMissing)).toBeInTheDocument()
    expect(screen.queryByText(heldReadOnly)).not.toBeInTheDocument()
  })
})

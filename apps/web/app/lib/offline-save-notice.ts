import type { EnqueuedEntry } from '@/app/lib/offline-queue'

/**
 * Items whose open editor says itself when an edit of them is queued on this device. The shared
 * "Saved offline" toast skips those edits, so the same message is not shown twice; any other
 * queued change still shows it. In memory, this tab only.
 */
const quietItems = new Map<string, number>()

function itemKey(collectionType: EnqueuedEntry['collectionType'], itemUid: string): string {
  return `${collectionType}/${itemUid}`
}

/** Claims the item while its editor is open; the returned function lets go, once. */
export function quietOfflineToastFor(collectionType: EnqueuedEntry['collectionType'], itemUid: string): () => void {
  const key = itemKey(collectionType, itemUid)
  quietItems.set(key, (quietItems.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (quietItems.get(key) ?? 1) - 1
    if (left > 0) quietItems.set(key, left)
    else quietItems.delete(key)
  }
}

/** Whether an editor claimed this queued edit: an update of a claimed item, not a create, move or delete. */
export function isOfflineToastQuietFor(entry: EnqueuedEntry): boolean {
  if (entry.type !== 'update' && entry.type !== 'sealed-update') return false
  return entry.itemUid !== undefined && quietItems.has(itemKey(entry.collectionType, entry.itemUid))
}

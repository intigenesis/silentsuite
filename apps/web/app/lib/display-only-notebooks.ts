/**
 * Notebooks restored from the offline copy for display only. Such a notebook is listed at access
 * level 0 until discovery replaces it with the server's (use-etebase-store.ts, the offline copy's
 * restore), which is not its owner making it read-only. Discovery lists new objects, so a notebook
 * listed from the server is never in this set.
 */
const displayOnly = new WeakSet<object>()

export function markDisplayOnlyNotebook(collection: object): void {
  displayOnly.add(collection)
}

/** Whether this listed notebook is the offline copy's, not yet replaced by the server's. */
export function isDisplayOnlyNotebook(collection: object | null | undefined): boolean {
  return collection != null && displayOnly.has(collection)
}

/**
 * The notebooks whose notebook-list entry was built from the offline copy's collections. Discovery
 * puts the server's collections in the store before it rebuilds the notebook list from them, so the
 * list can still hold the copy's level 0 for a moment after the collections no longer do.
 */
let listedFromCopy = new Set<string>()

/** Called as the notebook list is built from these collections (use-etebase-store.ts). */
export function recordNotebookListSource(collections: readonly { uid: string }[]): void {
  listedFromCopy = new Set(collections.filter((collection) => displayOnly.has(collection)).map((collection) => collection.uid))
}

/** Whether the notebook list's entry for this notebook comes from the offline copy: its level 0 is not the owner's choice. */
export function notebookListedFromCopy(id: string | undefined): boolean {
  return id !== undefined && listedFromCopy.has(id)
}

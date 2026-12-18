import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { registerScopedStore, tabScopedStateStorage } from '@/app/lib/session-scope'
import { compareNotebookNames } from '@/app/lib/notebook-order'

export interface Notebook {
  id: string
  name: string
  color: string
  visible: boolean
  /** Etebase access: 0 read-only, 1 admin, 2 read/write. Missing fails closed. */
  accessLevel?: number
}

export const DEFAULT_NOTEBOOK_COLORS = [
  '#f59e0b', // amber
  '#3b82f6', // blue
  '#10b981', // emerald
  '#ef4444', // red
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#f97316', // orange
]

/**
 * Shown before the account's note collections are known, and again when the
 * server reports none. It has no access level, so nothing can be written to it.
 */
export const PLACEHOLDER_NOTEBOOKS: Notebook[] = [
  { id: 'default', name: 'Personal Notes', color: '#f59e0b', visible: true },
]

/** Notes can only be written to notebooks the account has admin or read/write access to. */
export function canWriteNotebook(notebook: Pick<Notebook, 'accessLevel'> | null | undefined): boolean {
  return notebook?.accessLevel === 1 || notebook?.accessLevel === 2
}

/**
 * Notebook that should receive a new note. With notebooks selected in the list, it is one of
 * them: the starred default, else the notebook of the note being read, else the first by name.
 * Otherwise, or when none of them can take a note: the starred default, the notebook of the
 * note being read, and finally the first shown writable notebook by name, so the outcome never
 * depends on the order the server lists collections in. Hidden and read-only notebooks are
 * skipped at every step.
 */
export function newNoteNotebook(
  lists: Notebook[],
  activeListId: string,
  context: { filterIds?: readonly string[]; openNotebookId?: string } = {},
): Notebook | undefined {
  const usable = (id: string | undefined) => {
    const notebook = id ? lists.find((list) => list.id === id) : undefined
    return notebook && notebook.visible && canWriteNotebook(notebook) ? notebook : undefined
  }
  const selected = (context.filterIds ?? []).flatMap((id) => usable(id) ?? [])
  if (selected.length > 0) {
    return selected.find((notebook) => notebook.id === activeListId)
      ?? selected.find((notebook) => notebook.id === context.openNotebookId)
      ?? selected.sort(compareNotebookNames)[0]
  }
  for (const id of [activeListId, context.openNotebookId]) {
    const notebook = usable(id)
    if (notebook) return notebook
  }
  return lists
    .filter((list) => list.visible && canWriteNotebook(list))
    .sort(compareNotebookNames)[0]
}

const NONE_NARROWED: readonly string[] = []

/** The same array while nothing changes, so subscribers do not render again. */
function keepNarrowed(ids: readonly string[], keep: (id: string) => boolean): readonly string[] {
  const kept = ids.filter(keep)
  return kept.length === ids.length ? ids : kept
}

/**
 * Notebooks mirror the account's note collections. Creating, renaming,
 * recolouring and deleting go through the Etebase store, which then calls
 * replaceListsFromRemote; only visibility and the starred default live here.
 */
interface NotebookState {
  lists: Notebook[]
  /** Starred notebook that receives new notes; 'all' means none is starred. Visibility filters the list. */
  activeListId: string
  /**
   * The notebooks the Notes list is narrowed to; empty means all of them. A view of this visit:
   * the Notes page clears it on the way out, and it is never written to storage.
   */
  narrowedListIds: readonly string[]
  narrowTo: (id: string) => void
  toggleNarrowed: (id: string) => void
  /**
   * Adds a notebook to a narrowed list. With all notebooks listed it does nothing, and so it does
   * for a notebook that is hidden or gone, such as one hidden while its new note was being created.
   */
  addToNarrowing: (id: string) => void
  clearNarrowing: () => void
  setActiveList: (id: string) => void
  toggleVisibility: (id: string) => void
  replaceListsFromRemote: (lists: Notebook[]) => void
  getNextColor: () => string
}

export const useNotebookStore = create<NotebookState>()(
  persist(
    (set, get) => ({
      lists: PLACEHOLDER_NOTEBOOKS,
      activeListId: 'all',
      narrowedListIds: NONE_NARROWED,

      setActiveList: (id) => set({ activeListId: id }),

      narrowTo: (id) => set((state) => (
        state.narrowedListIds.length === 1 && state.narrowedListIds[0] === id ? state : { narrowedListIds: [id] }
      )),

      toggleNarrowed: (id) => set((state) => ({
        narrowedListIds: state.narrowedListIds.includes(id)
          ? state.narrowedListIds.filter((other) => other !== id)
          : [...state.narrowedListIds, id],
      })),

      addToNarrowing: (id) => set((state) => (
        state.narrowedListIds.length === 0 || state.narrowedListIds.includes(id)
          || !state.lists.some((list) => list.id === id && list.visible)
          ? state
          : { narrowedListIds: [...state.narrowedListIds, id] }
      )),

      clearNarrowing: () => set((state) => (state.narrowedListIds.length === 0 ? state : { narrowedListIds: NONE_NARROWED })),

      toggleVisibility: (id) => {
        set((state) => ({
          lists: state.lists.map((l) =>
            l.id === id ? { ...l, visible: !l.visible } : l,
          ),
          // A hidden notebook's notes are not listed, so it cannot stay selected.
          narrowedListIds: state.lists.some((l) => l.id === id && l.visible)
            ? keepNarrowed(state.narrowedListIds, (other) => other !== id)
            : state.narrowedListIds,
        }))
      },

      replaceListsFromRemote: (lists) => {
        // Callers pass the account's full collection inventory, so an empty
        // one means every notebook is gone: none of the old ones may linger.
        if (lists.length === 0) {
          set({ lists: PLACEHOLDER_NOTEBOOKS, activeListId: 'all', narrowedListIds: NONE_NARROWED })
          return
        }
        const current = get()
        const remoteIds = new Set(lists.map((list) => list.id))
        const currentById = new Map(current.lists.map((list) => [list.id, list]))
        const merged = lists.map((list) => ({
          ...list,
          visible: currentById.get(list.id)?.visible ?? list.visible,
        }))
        set({
          lists: merged,
          // A default that is gone leaves none, never one the user did not choose.
          activeListId: current.activeListId === 'all' || remoteIds.has(current.activeListId) ? current.activeListId : 'all',
          narrowedListIds: keepNarrowed(current.narrowedListIds, (id) => remoteIds.has(id)),
        })
      },

      getNextColor: () => {
        const { lists } = get()
        const usedColors = new Set(lists.map((l) => l.color))
        return DEFAULT_NOTEBOOK_COLORS.find((c) => !usedColors.has(c)) || DEFAULT_NOTEBOOK_COLORS[lists.length % DEFAULT_NOTEBOOK_COLORS.length]
      },
    }),
    {
      name: 'silentsuite-notebooks',
      partialize: (state) => ({ lists: state.lists, activeListId: state.activeListId }),
      // Decrypted names stay in the tab when this device is not remembered.
      storage: createJSONStorage(() => tabScopedStateStorage),
    },
  ),
)

registerScopedStore(() => useNotebookStore.persist.rehydrate())

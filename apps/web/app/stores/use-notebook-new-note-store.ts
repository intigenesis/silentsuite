import { create } from 'zustand'

/**
 * How a notebook's row starts a note in that notebook. The notebook list renders in the sidebar
 * and in the phone sheet, outside the Notes page, while the create path and its one-at-a-time
 * guard live in the page. The page offers this while a note can be started; null turns the row
 * buttons off.
 */
interface NotebookNewNoteState {
  createInNotebook: ((notebookId: string) => void) | null
}

export const useNotebookNewNoteStore = create<NotebookNewNoteState>()(() => ({ createInNotebook: null }))

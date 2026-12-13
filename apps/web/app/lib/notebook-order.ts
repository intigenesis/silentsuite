import type { Notebook } from '@/app/stores/use-notebook-store'

type NamedNotebook = Pick<Notebook, 'id' | 'name'>

const notebookNames = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

/** By name, with numbers in number order. Equal names go by id, never by the server's listing order. */
export function compareNotebookNames(a: NamedNotebook, b: NamedNotebook): number {
  return notebookNames.compare(a.name, b.name) || (a.id < b.id ? -1 : 1)
}

/** The order Notes lists notebooks in: the starred default first, then by name. Returns a copy. */
export function sortNotebooksForDisplay<T extends NamedNotebook>(lists: T[], defaultId: string): T[] {
  return [...lists].sort((a, b) =>
    Number(b.id === defaultId) - Number(a.id === defaultId) || compareNotebookNames(a, b))
}

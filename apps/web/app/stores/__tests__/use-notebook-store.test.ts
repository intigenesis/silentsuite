import { beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { setSessionScope } from '@/app/lib/session-scope'
import { canWriteNotebook, newNoteNotebook, PLACEHOLDER_NOTEBOOKS, useNotebookStore } from '../use-notebook-store'

const notebooks = [
  { id: 'notes-a', name: 'A', color: '#111', visible: true, accessLevel: 1 },
  { id: 'notes-b', name: 'B', color: '#222', visible: false, accessLevel: 2 },
]

describe('useNotebookStore', () => {
  beforeEach(() => {
    useNotebookStore.setState({ lists: notebooks, activeListId: 'all', narrowedListIds: [] })
  })

  it('only admin and read/write Etebase access can receive notes', () => {
    expect(canWriteNotebook({ accessLevel: 0 })).toBe(false)
    expect(canWriteNotebook({ accessLevel: 1 })).toBe(true)
    expect(canWriteNotebook({ accessLevel: 2 })).toBe(true)
    expect(canWriteNotebook({})).toBe(false)
    expect(canWriteNotebook(undefined)).toBe(false)
  })

  it('keeps local visibility and clears a stale default when notebooks arrive from the server', () => {
    useNotebookStore.setState({ activeListId: 'missing' })

    useNotebookStore.getState().replaceListsFromRemote([
      { id: 'notes-b', name: 'B renamed', color: '#333', visible: true, accessLevel: 2 },
      { id: 'notes-c', name: 'C', color: '#444', visible: true, accessLevel: 0 },
    ])

    expect(useNotebookStore.getState().lists).toEqual([
      { id: 'notes-b', name: 'B renamed', color: '#333', visible: false, accessLevel: 2 },
      { id: 'notes-c', name: 'C', color: '#444', visible: true, accessLevel: 0 },
    ])
    expect(useNotebookStore.getState().activeListId).toBe('all')
  })

  it('drops stale notebooks and the stale default when the account has no note collections', () => {
    useNotebookStore.setState({ activeListId: 'notes-a' })

    useNotebookStore.getState().replaceListsFromRemote([])

    expect(useNotebookStore.getState().lists).toEqual(PLACEHOLDER_NOTEBOOKS)
    expect(useNotebookStore.getState().activeListId).toBe('all')
    // The placeholder is not a real collection, so nothing can be written to it.
    expect(canWriteNotebook(useNotebookStore.getState().lists[0])).toBe(false)
  })

  it('toggles visibility and picks the default notebook', () => {
    useNotebookStore.getState().toggleVisibility('notes-b')
    expect(useNotebookStore.getState().lists[1]!.visible).toBe(true)

    useNotebookStore.getState().setActiveList('notes-b')
    expect(useNotebookStore.getState().activeListId).toBe('notes-b')
  })

  it('chooses where a new note goes: filter, then star, then open note, then first by name', () => {
    const lists = [
      { id: 'z', name: 'Zulu', color: '#1', visible: true, accessLevel: 2 },
      { id: 'a', name: 'Alpha', color: '#2', visible: true, accessLevel: 2 },
      { id: 'hidden', name: 'Hidden', color: '#3', visible: false, accessLevel: 2 },
      { id: 'shared', name: 'Shared', color: '#4', visible: true, accessLevel: 0 },
    ]
    expect(newNoteNotebook(lists, 'all')?.id).toBe('a')
    expect(newNoteNotebook(lists, 'z')?.id).toBe('z')
    expect(newNoteNotebook(lists, 'all', { openNotebookId: 'z' })?.id).toBe('z')
    expect(newNoteNotebook(lists, 'a', { openNotebookId: 'z' })?.id).toBe('a')
    expect(newNoteNotebook(lists, 'a', { filterIds: ['z'], openNotebookId: 'a' })?.id).toBe('z')
    // Hidden, read-only and unknown candidates are skipped at every step.
    expect(newNoteNotebook(lists, 'hidden', { filterIds: ['shared'], openNotebookId: 'missing' })?.id).toBe('a')
    expect(newNoteNotebook([lists[3]!], 'all')).toBeUndefined()
  })

  it('takes the target from several selected notebooks: the default, the open note\'s, then by name', () => {
    const lists = [
      { id: 'z', name: 'Zulu', color: '#1', visible: true, accessLevel: 2 },
      { id: 'a', name: 'Alpha', color: '#2', visible: true, accessLevel: 2 },
      { id: 'm', name: 'Mike', color: '#3', visible: true, accessLevel: 2 },
      { id: 'hidden', name: 'Aardvark', color: '#4', visible: false, accessLevel: 2 },
      { id: 'shared', name: 'Abacus', color: '#5', visible: true, accessLevel: 0 },
    ]
    const target = (activeListId: string, filterIds: string[], openNotebookId?: string) =>
      newNoteNotebook(lists, activeListId, { filterIds, openNotebookId })?.id
    // The default, when it is one of them.
    expect(target('z', ['m', 'z'], 'm')).toBe('z')
    // Else the open note's, when it is one of them.
    expect(target('a', ['m', 'z'], 'z')).toBe('z')
    // Else the first of them by name, not the default outside the selection.
    expect(target('a', ['z', 'm'], 'a')).toBe('m')
    // Hidden and read-only selections are skipped.
    expect(target('all', ['hidden', 'shared', 'z'])).toBe('z')
    // None of them can take a note: the order without a selection.
    expect(target('z', ['hidden', 'shared'])).toBe('z')
    expect(target('all', ['shared'], 'm')).toBe('m')
  })

  it('narrows the list to one or several notebooks and back to all', () => {
    const state = () => useNotebookStore.getState()
    state().toggleVisibility('notes-b')
    // With all notebooks listed there is nothing to add to.
    state().addToNarrowing('notes-a')
    expect(state().narrowedListIds).toEqual([])
    state().narrowTo('notes-a')
    expect(state().narrowedListIds).toEqual(['notes-a'])
    const same = state().narrowedListIds
    state().narrowTo('notes-a')
    state().addToNarrowing('notes-a')
    expect(state().narrowedListIds).toBe(same)

    state().addToNarrowing('notes-b')
    expect(state().narrowedListIds).toEqual(['notes-a', 'notes-b'])
    state().toggleNarrowed('notes-a')
    expect(state().narrowedListIds).toEqual(['notes-b'])
    state().toggleNarrowed('notes-a')
    expect(state().narrowedListIds).toEqual(['notes-b', 'notes-a'])
    state().narrowTo('notes-a')
    expect(state().narrowedListIds).toEqual(['notes-a'])
    state().clearNarrowing()
    expect(state().narrowedListIds).toEqual([])
    // Selecting never moves the star.
    expect(state().activeListId).toBe('all')
  })

  it('drops a notebook from the selection when it is hidden, and does not take it back', () => {
    const state = () => useNotebookStore.getState()
    state().narrowTo('notes-a')
    state().toggleVisibility('notes-a')
    expect(state().narrowedListIds).toEqual([])
    state().toggleVisibility('notes-a')
    expect(state().narrowedListIds).toEqual([])
  })

  it('drops notebooks the account no longer has from the selection, and all of them with no notebook left', () => {
    const state = () => useNotebookStore.getState()
    state().toggleVisibility('notes-b')
    state().narrowTo('notes-a')
    state().addToNarrowing('notes-b')
    state().replaceListsFromRemote([{ id: 'notes-b', name: 'B', color: '#222', visible: true, accessLevel: 2 }])
    expect(state().narrowedListIds).toEqual(['notes-b'])
    const same = state().narrowedListIds
    state().replaceListsFromRemote([{ id: 'notes-b', name: 'B', color: '#222', visible: true, accessLevel: 2 }])
    expect(state().narrowedListIds).toBe(same)
    state().replaceListsFromRemote([])
    expect(state().narrowedListIds).toEqual([])
  })

  it('takes no hidden or unknown notebook into the selection', () => {
    const state = () => useNotebookStore.getState()
    state().narrowTo('notes-a')
    state().addToNarrowing('notes-b')
    state().addToNarrowing('gone')
    expect(state().narrowedListIds).toEqual(['notes-a'])
  })

  it('never writes the selection to storage', () => {
    // Only a signed-in account's notebooks are saved.
    setSessionScope('device')
    onTestFinished(() => setSessionScope(null))
    useNotebookStore.getState().narrowTo('notes-a')
    const stored = [localStorage, sessionStorage].flatMap((storage) =>
      Object.keys(storage).filter((key) => key.includes('silentsuite-notebooks')).map((key) => storage.getItem(key)!))
    expect(stored.length).toBeGreaterThan(0)
    for (const json of stored) {
      expect(Object.keys(JSON.parse(json).state).sort()).toEqual(['activeListId', 'lists'])
    }
  })
})

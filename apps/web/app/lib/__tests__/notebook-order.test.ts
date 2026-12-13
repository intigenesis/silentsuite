import { describe, expect, it } from 'vitest'
import { sortNotebooksForDisplay } from '../notebook-order'
import { newNoteNotebook } from '@/app/stores/use-notebook-store'

const named = (...names: string[]) => names.map((name) => ({ id: name, name }))
const order = (lists: { id: string; name: string }[], defaultId = 'all') =>
  sortNotebooksForDisplay(lists, defaultId).map((list) => list.name)

describe('sortNotebooksForDisplay', () => {
  it('puts the default first and the rest by name', () => {
    expect(order(named('Work', 'Archive', 'Personal', 'Ideas'), 'Personal')).toEqual(['Personal', 'Archive', 'Ideas', 'Work'])
  })

  it('goes by name alone without a default, or with one that is not listed', () => {
    expect(order(named('Work', 'Archive'))).toEqual(['Archive', 'Work'])
    expect(order(named('Work', 'Archive'), 'gone')).toEqual(['Archive', 'Work'])
  })

  it('orders numbers in names by value', () => {
    expect(order(named('Test10', 'Test2', 'Test1'))).toEqual(['Test1', 'Test2', 'Test10'])
  })

  it('ignores case and accents', () => {
    expect(order(named('fig', 'Zulu', '\u00c9clair', 'apple', 'Dates'))).toEqual(['apple', 'Dates', '\u00c9clair', 'fig', 'Zulu'])
  })

  it('orders equal names by id, whatever order they arrive in', () => {
    const lists = [{ id: 'b', name: 'work' }, { id: 'a', name: 'Work' }]
    expect(sortNotebooksForDisplay(lists, 'all').map((list) => list.id)).toEqual(['a', 'b'])
    expect(sortNotebooksForDisplay([...lists].reverse(), 'all').map((list) => list.id)).toEqual(['a', 'b'])
  })

  it('returns a copy and leaves the given list in its order', () => {
    const lists = named('B', 'A')
    expect(order(lists)).toEqual(['A', 'B'])
    expect(lists.map((list) => list.name)).toEqual(['B', 'A'])
    expect(sortNotebooksForDisplay([], 'all')).toEqual([])
  })

  it('gives New note the same name order when nothing else chooses', () => {
    const writable = named('Test10', 'Test2').map((list) => ({ ...list, color: '#111', visible: true, accessLevel: 1 }))
    expect(newNoteNotebook(writable, 'all')?.name).toBe('Test2')
  })
})

import { act, fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotebookListPanel, NotebookSheetCloseContext } from '../NotebookListPanel'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'

// Narrowing the Notes list from the notebook rows, on the real notebook store. The page tests
// cover what the list then shows.

const etebase = vi.hoisted(() => ({ createCollection: vi.fn() }))

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: object) => unknown) => selector(etebase),
}))

vi.mock('@/app/stores/use-note-store', () => ({
  useNoteStore: (selector: (state: { notes: [] }) => unknown) => selector({ notes: [] }),
}))

const PERSONAL: Notebook = { id: 'personal', name: 'Personal', color: '#f59e0b', visible: true, accessLevel: 1 }
const WORK: Notebook = { id: 'work', name: 'Work', color: '#3b82f6', visible: true, accessLevel: 2 }
const IDEAS: Notebook = { id: 'ideas', name: 'Ideas', color: '#8b5cf6', visible: false, accessLevel: 2 }

const narrowed = () => useNotebookStore.getState().narrowedListIds
const visible = (id: string) => useNotebookStore.getState().lists.find((list) => list.id === id)!.visible
const name = (text: string) => screen.getByRole('button', { name: text })
const all = () => name('All notebooks')
const pressed = (text: string) => name(text).getAttribute('aria-pressed')
const menu = (notebook: string, item: string) => {
  fireEvent.click(screen.getByRole('button', { name: `Open ${notebook} actions` }))
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}

beforeEach(() => {
  localStorage.clear()
  useNotebookStore.setState({ lists: [WORK, IDEAS, PERSONAL], activeListId: 'personal', narrowedListIds: [] })
})

describe('All notebooks', () => {
  it('is the first row, pressed while nothing is selected, with no "+" and no menu', () => {
    const { container } = renderWithIntl(<NotebookListPanel />)
    const rows = within(container).getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))
    expect(rows.indexOf('All notebooks')).toBe(1) // after "Add notebook" in the header
    expect(pressed('All notebooks')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Open All notebooks actions' })).not.toBeInTheDocument()

    fireEvent.click(name('Work'))
    expect(pressed('All notebooks')).toBe('false')
  })

  it('clears the selection', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Work'))
    fireEvent.click(name('Personal'), { ctrlKey: true })
    fireEvent.click(all())
    expect(narrowed()).toEqual([])
    expect(pressed('All notebooks')).toBe('true')
  })
})

describe('a notebook name', () => {
  it('selects only that notebook, and clears on the one selected name', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Work'))
    expect(narrowed()).toEqual(['work'])
    expect(pressed('Work')).toBe('true')
    expect(pressed('Personal')).toBe('false')

    fireEvent.click(name('Personal'))
    expect(narrowed()).toEqual(['personal'])
    fireEvent.click(name('Personal'))
    expect(narrowed()).toEqual([])
    expect(pressed('Personal')).toBe('false')
  })

  it('selects only that one again when several were selected', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Work'))
    fireEvent.click(name('Personal'), { metaKey: true })
    fireEvent.click(name('Work'))
    expect(narrowed()).toEqual(['work'])
  })

  it('adds or removes with Ctrl or Cmd, and from the menu', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Work'))
    fireEvent.click(name('Personal'), { ctrlKey: true })
    expect(narrowed()).toEqual(['work', 'personal'])
    expect([pressed('Work'), pressed('Personal')]).toEqual(['true', 'true'])
    fireEvent.keyDown(name('Work'), { key: 'Enter', ctrlKey: true })
    expect(narrowed()).toEqual(['personal'])
    menu('Work', 'Add to selection')
    expect(narrowed()).toEqual(['personal', 'work'])
    menu('Work', 'Remove from selection')
    expect(narrowed()).toEqual(['personal'])
  })

  it('shows a hidden notebook before selecting it, and never moves the star', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Ideas'))
    expect(visible('ideas')).toBe(true)
    expect(narrowed()).toEqual(['ideas'])
    expect(useNotebookStore.getState().activeListId).toBe('personal')
  })

  it('shows a hidden notebook added from the menu', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Work'))
    menu('Ideas', 'Add to selection')
    expect(visible('ideas')).toBe(true)
    expect(narrowed()).toEqual(['work', 'ideas'])
  })

  it('drops a notebook hidden from the menu out of the selection', () => {
    renderWithIntl(<NotebookListPanel />)
    fireEvent.click(name('Work'))
    menu('Work', 'Hide notebook')
    expect(visible('work')).toBe(false)
    expect(narrowed()).toEqual([])
  })

  it('follows the store when the selection changes elsewhere', () => {
    renderWithIntl(<NotebookListPanel />)
    act(() => useNotebookStore.getState().narrowTo('work'))
    expect(pressed('Work')).toBe('true')
  })
})

describe('in the phone notebooks sheet', () => {
  function renderInSheet() {
    const close = vi.fn()
    renderWithIntl(
      <NotebookSheetCloseContext.Provider value={close}>
        <NotebookListPanel />
      </NotebookSheetCloseContext.Provider>,
    )
    return close
  }

  it('closes the sheet after a plain choice of a name or All notebooks', () => {
    const close = renderInSheet()
    fireEvent.click(name('Work'))
    expect(close).toHaveBeenCalledTimes(1)
    fireEvent.click(all())
    expect(close).toHaveBeenCalledTimes(2)
    // Clearing from the one selected name is a plain choice too.
    fireEvent.click(name('Work'))
    fireEvent.click(name('Work'))
    expect(close).toHaveBeenCalledTimes(4)
  })

  // Closing the sheet fires no blur, so a name in a field would be dropped.
  it('stays open on a choice while a name is typed or kept in the add field', async () => {
    etebase.createCollection.mockRejectedValue(new Error('refused'))
    const close = renderInSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const field = screen.getByRole('textbox', { name: 'Notebook name' })
    fireEvent.change(field, { target: { value: 'Travel' } })

    // Being typed: a browser may leave focus in the field on a tap.
    fireEvent.click(name('Work'))
    expect(close).not.toHaveBeenCalled()
    expect(narrowed()).toEqual(['work'])

    // Kept in the field after a create that failed.
    await act(async () => { field.blur() })
    expect(field).toHaveValue('Travel')
    fireEvent.click(all())
    expect(close).not.toHaveBeenCalled()
    expect(narrowed()).toEqual([])
  })

  // A tap blurs the field, which empties it and starts the create before the choice is read.
  it('stays open on a choice while a notebook is still being created', async () => {
    let refuse = (_error: Error) => {}
    etebase.createCollection.mockReturnValue(new Promise((_resolve, reject) => { refuse = reject }))
    const close = renderInSheet()
    fireEvent.click(screen.getByRole('button', { name: 'Add notebook' }))
    const field = screen.getByRole('textbox', { name: 'Notebook name' })
    fireEvent.change(field, { target: { value: 'Travel' } })
    act(() => field.blur())
    expect(field).toHaveValue('')

    fireEvent.click(name('Work'))
    fireEvent.click(all())
    expect(close).not.toHaveBeenCalled()

    // So a create that fails can still give the name back.
    await act(async () => { refuse(new Error('refused')) })
    expect(field).toHaveValue('Travel')
  })

  it('marks All notebooks with the bar a selected row has', () => {
    renderInSheet()
    expect(all().className).toContain('border-l-[3px] border-[rgb(var(--primary-text))]')
  })

  it('stays open for adding, hiding and showing', () => {
    const close = renderInSheet()
    fireEvent.click(name('Work'), { ctrlKey: true })
    menu('Personal', 'Add to selection')
    menu('Personal', 'Hide notebook')
    fireEvent.click(screen.getByRole('button', { name: 'Show Personal' }))
    expect(close).not.toHaveBeenCalled()
  })
})

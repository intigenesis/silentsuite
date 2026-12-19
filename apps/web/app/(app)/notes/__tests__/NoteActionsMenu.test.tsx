import { createRef } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { NoteActionsMenu, type NoteAction } from '../NoteActionsMenu'

function setup(actions: NoteAction[], disabled = false) {
  const buttonRef = createRef<HTMLButtonElement>()
  const view = render(
    <div>
      <button type="button">Before</button>
      <NoteActionsMenu actions={actions} label="Note actions" disabled={disabled} buttonRef={buttonRef} />
      <button type="button">After</button>
    </div>,
  )
  return { ...view, buttonRef, button: screen.getByRole('button', { name: 'Note actions' }) }
}

const link = (onSelect = vi.fn()): NoteAction => ({ id: 'link', label: 'Link contacts…', onSelect })
const del = (onSelect = vi.fn()): NoteAction => ({ id: 'delete', label: 'Delete note…', onSelect, danger: true, separatorBefore: true })

describe('NoteActionsMenu', () => {
  it('is a menu button that holds menuitems and nothing else but a separator', () => {
    const { button } = setup([link(), del()])
    expect(button).toHaveAttribute('aria-haspopup', 'menu')
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).toHaveClass('touch-target')
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    const menu = screen.getByRole('menu', { name: 'Note actions' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Link contacts…', 'Delete note…'])
    // Items take focus by arrow keys, not by Tab.
    for (const item of within(menu).getAllByRole('menuitem')) expect(item).toHaveAttribute('tabindex', '-1')
    // The one child that is not an item is the separator, which carries no text.
    for (const child of Array.from(menu.children)) {
      const roles = Array.from(child.children).map((node) => node.getAttribute('role') ?? node.tagName.toLowerCase())
      expect(roles.every((role) => role === 'menuitem' || role === 'separator' || role === 'button')).toBe(true)
    }
    expect(within(menu).getAllByRole('separator')).toHaveLength(1)
  })

  it('opens on the first item with Enter, Space or ArrowDown, and on the last with ArrowUp', () => {
    const { button } = setup([link(), del()])
    fireEvent.click(button) // what Enter and Space do on a button
    expect(screen.getByRole('menuitem', { name: 'Link contacts…' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()

    button.focus()
    fireEvent.keyDown(button, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Link contacts…' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    button.focus()
    fireEvent.keyDown(button, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: 'Delete note…' })).toHaveFocus()
  })

  it('moves with the arrows, wraps, and goes to the ends with Home and End', () => {
    const { button } = setup([link(), del()])
    fireEvent.click(button)
    const menu = screen.getByRole('menu')
    const [first, last] = within(menu).getAllByRole('menuitem')
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(last).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(last).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'End' })
    expect(last).toHaveFocus()
  })

  it('closes on Escape and gives focus back to the button', () => {
    const { button } = setup([link(), del()])
    fireEvent.click(button)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes when Tab moves focus out, and on a press outside', () => {
    const { button } = setup([link(), del()])
    fireEvent.click(button)
    // What Tab does from an item: focus lands on the next control outside the menu.
    act(() => screen.getByRole('button', { name: 'After' }).focus())
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(button)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('closes on Shift+Tab from an item and puts focus on the button', () => {
    const { button } = setup([link(), del()])
    button.focus()
    fireEvent.keyDown(button, { key: 'ArrowDown' })
    const first = screen.getByRole('menuitem', { name: 'Link contacts…' })
    expect(first).toHaveFocus()
    // Items are out of the Tab order, so the browser would move focus back to the button inside the wrapper.
    const tab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    act(() => { first.dispatchEvent(tab) })
    expect(tab.defaultPrevented).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes on Escape pressed on the button while the menu is open', () => {
    const { button } = setup([link(), del()])
    fireEvent.click(button)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    act(() => button.focus())
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { button.dispatchEvent(escape) })
    expect(escape.defaultPrevented).toBe(true)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
    expect(button).toHaveAttribute('aria-expanded', 'false')
    // With the menu closed, Escape on the button is left alone.
    const again = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => { button.dispatchEvent(again) })
    expect(again.defaultPrevented).toBe(false)
  })

  it('runs the chosen item once, closes, and leaves focus for the dialog it opens', () => {
    const onLink = vi.fn()
    const onDelete = vi.fn()
    const { button } = setup([link(onLink), del(onDelete)])
    fireEvent.click(button)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete note…' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(onLink).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('is turned off while a move or copy runs, and closes if it was open', () => {
    const { button, rerender, buttonRef } = setup([link(), del()])
    fireEvent.click(button)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    rerender(
      <div>
        <button type="button">Before</button>
        <NoteActionsMenu actions={[link(), del()]} label="Note actions" disabled buttonRef={buttonRef} />
        <button type="button">After</button>
      </div>,
    )
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.getByRole('button', { name: 'Note actions' })).toBeDisabled()
  })

  it('shows a turned-off item with its sentence and never runs it', () => {
    const onSelect = vi.fn()
    const { button } = setup([
      { id: 'link', label: 'Link contacts…', tag: 'Premium', description: 'Link notes to contacts with Premium.', disabled: true, onSelect },
    ])
    fireEvent.click(button)
    const item = screen.getByRole('menuitem', { name: /Link contacts…/ })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveTextContent('Premium')
    expect(item).toHaveTextContent('Link notes to contacts with Premium.')
    fireEvent.click(item)
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })

  it('shows a link item as a menuitem that goes to its address', () => {
    const { button } = setup([{ id: 'link', label: 'Link contacts…', tag: 'Premium', href: '/settings/subscription' }])
    fireEvent.click(button)
    const item = screen.getByRole('menuitem', { name: /Link contacts…/ })
    expect(item).toHaveAttribute('href', '/settings/subscription')
    expect(item).toHaveAttribute('tabindex', '-1')
    expect(item).toHaveTextContent('Premium')
  })

  it('passes its button to the owner, so a dialog can send focus back to it', () => {
    const { button, buttonRef } = setup([link()])
    expect(buttonRef.current).toBe(button)
  })

  it('keeps focus in the open menu when the focused item leaves', () => {
    const view = (actions: NoteAction[]) => (
      <div>
        <NoteActionsMenu actions={actions} label="Note actions" disabled={false} buttonRef={createRef<HTMLButtonElement>()} />
        <button type="button">After</button>
      </div>
    )
    const { rerender } = render(view([link(), del()]))
    const button = screen.getByRole('button', { name: 'Note actions' })
    button.focus()
    fireEvent.keyDown(button, { key: 'ArrowUp' })
    expect(screen.getByRole('menuitem', { name: 'Delete note…' })).toHaveFocus()
    // The note's notebook became read-only: the page passes no onDelete, so Delete note leaves while it has focus.
    rerender(view([link()]))
    expect(screen.getByRole('menuitem', { name: 'Link contacts…' })).toHaveFocus()
    // Arrow keys and Escape still reach the menu.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Link contacts…' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('closes the open menu and focuses the button when the last item leaves', () => {
    const view = (actions: NoteAction[]) => (
      <NoteActionsMenu actions={actions} label="Note actions" disabled={false} buttonRef={createRef<HTMLButtonElement>()} />
    )
    const { rerender } = render(view([del()]))
    const button = screen.getByRole('button', { name: 'Note actions' })
    button.focus()
    fireEvent.keyDown(button, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Delete note…' })).toHaveFocus()
    rerender(view([]))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('leaves focus alone when the actions change while it is outside the menu', () => {
    const view = (actions: NoteAction[]) => (
      <div>
        <NoteActionsMenu actions={actions} label="Note actions" disabled={false} buttonRef={createRef<HTMLButtonElement>()} />
        <button type="button">After</button>
      </div>
    )
    const { rerender } = render(view([link(), del()]))
    fireEvent.click(screen.getByRole('button', { name: 'Note actions' }))
    const after = screen.getByRole('button', { name: 'After' })
    after.focus()
    rerender(view([link()]))
    expect(after).toHaveFocus()
  })
})

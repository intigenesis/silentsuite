import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { CollectionListItem } from '../CollectionListItem'

// Class checks record the intended mobile hit area. They are not measured geometry.

function expectMobileSquare(element: HTMLElement) {
  expect(element.className).toContain('max-md:min-h-[44px]')
  expect(element.className).toContain('max-md:min-w-[44px]')
  expect(element.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
}

function renderItem(onDelete = vi.fn(), isAdmin?: boolean, onColorChange = vi.fn()) {
  renderWithIntl(
    <CollectionListItem
      name="Personal"
      color="#f59e0b"
      visible
      isDefault={false}
      canDelete
      isAdmin={isAdmin}
      itemLabel="notebook"
      defaultLabel="Default notebook"
      deleteLabel="Delete notebook"
      onToggleVisibility={vi.fn()}
      onRename={vi.fn()}
      onSetDefault={vi.fn()}
      onColorChange={onColorChange}
      onDelete={onDelete}
    />,
  )
  return onDelete
}

describe('CollectionListItem mobile targets', () => {
  it('uses mobile-only 44px classes on the toggle, actions button, and menu items', () => {
    renderItem()
    expectMobileSquare(screen.getByRole('button', { name: 'Hide Personal' }))
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expectMobileSquare(actions)
    expect(actions.parentElement?.className).toContain('w-10')
    expect(actions.parentElement?.className).toContain('max-md:w-auto')

    fireEvent.click(actions)
    for (const name of ['Rename', 'Set as default', 'Change color', 'Delete notebook']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.className).toContain('max-md:min-h-[44px]')
      expect(item.className).not.toMatch(/(^|\s)min-h-\[44px\](\s|$)/)
    }
  })

  it('focuses the actions button before calling onDelete', () => {
    const onDelete = renderItem()
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete notebook' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(actions)
  })

  it('disables Delete and says why when the user is not an admin of a shared collection', () => {
    const onDelete = renderItem(vi.fn(), false)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const del = screen.getByRole('menuitem', { name: 'Delete notebook' })
    expect(del).toBeDisabled()
    expect(screen.getByText('Only an admin of this shared notebook can delete it.')).toBeInTheDocument()
    fireEvent.click(del)
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('uses the collection kind for the delete hints, so translations can follow its grammar', () => {
    render(
      <CollectionListItem
        name="Einkauf"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete={false}
        itemLabel="Aufgabenliste"
        kind="tasks"
        defaultLabel="Standard-Aufgabenliste"
        deleteLabel="Aufgabenliste löschen"
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
      {
        wrapper: ({ children }) => (
          <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}>{children}</NextIntlClientProvider>
        ),
      },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Aktionen für Einkauf öffnen' }))
    expect(screen.getByText('Erstelle vor dem Löschen eine weitere Aufgabenliste.')).toBeInTheDocument()
  })
})

describe('CollectionListItem keyboard focus', () => {
  const FOCUS_OUTLINE = 'focus-visible:outline-[rgb(var(--focus-ring))]'

  it('is one Tab stop per action: the swatch toggles, so the name button is out of the Tab order', () => {
    renderItem()
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('tabindex')
    // The name button repeats the swatch's action; a pointer click on it still toggles.
    const name = screen.getByText('Personal').closest('button')!
    expect(name).toHaveAttribute('tabindex', '-1')

    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getByLabelText('Change Personal color')).toHaveAttribute('tabindex', '-1')
  })

  it('closes the menu when focus moves to an element outside the row', () => {
    renderWithIntl(
      <>
        <CollectionListItem
          name="Personal"
          color="#f59e0b"
          visible
          isDefault={false}
          canDelete
          itemLabel="notebook"
          defaultLabel="Default notebook"
          deleteLabel="Delete notebook"
          onToggleVisibility={vi.fn()}
          onRename={vi.fn()}
          onSetDefault={vi.fn()}
          onColorChange={vi.fn()}
          onDelete={vi.fn()}
        />
        <button type="button">Outside</button>
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    const rename = screen.getByRole('menuitem', { name: 'Rename' })
    // Moving within the row keeps the menu open.
    fireEvent.blur(rename, { relatedTarget: screen.getByRole('menuitem', { name: 'Set as default' }) })
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.blur(rename, { relatedTarget: screen.getByRole('button', { name: 'Outside' }) })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('keeps the menu open when the window loses focus, so a color choice still arrives', () => {
    const onColorChange = vi.fn()
    renderItem(vi.fn(), undefined, onColorChange)
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change color' }))
    // The native color dialog takes focus away from the page: a blur with no new focus.
    fireEvent.blur(screen.getByRole('menuitem', { name: 'Change color' }), { relatedTarget: null })
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Change Personal color'), { target: { value: '#ff0000' } })
    expect(onColorChange).toHaveBeenCalledWith('#ff0000')
  })

  // The menu first, then the row's button: when both do not fit, the last scroll wins and the row stays.
  it('scrolls the whole menu into view when it opens, for lists that scroll', async () => {
    const scrolled: Array<[Element, unknown]> = []
    // jsdom has no scrollIntoView; define it for this test only.
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) { scrolled.push([this, options]) }
    onTestFinished(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView })
    renderItem()
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus())
    expect(scrolled).toEqual([
      [screen.getByRole('menu'), { block: 'nearest' }],
      [screen.getByRole('button', { name: 'Open Personal actions' }), { block: 'nearest' }],
    ])
  })

  it('adds no extra classes to the rename field unless the caller passes some', () => {
    renderItem()
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByLabelText('Rename Personal')
    expect(input.className).toContain('text-xs')
    expect(input.className).not.toContain('text-base')
    expect(input.className).not.toContain('undefined')
    expect(input.className).not.toMatch(/\s$/)
  })

  it('draws focus in the focus-ring color on the row controls and every menu item', () => {
    renderItem()
    const toggle = screen.getByRole('button', { name: 'Hide Personal' })
    expect(toggle.className).toContain('focus-visible:ring-[rgb(var(--focus-ring))]')
    // A click must not leave a ring behind: buttons ring for keyboard focus only.
    expect(toggle.className).not.toMatch(/(^|\s)focus:ring/)
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expect(actions.className).toContain('focus-visible:ring-[rgb(var(--focus-ring))]')
    expect(actions.className).not.toMatch(/(^|\s)focus:ring/)

    fireEvent.click(actions)
    for (const name of ['Rename', 'Set as default', 'Change color', 'Delete notebook']) {
      const item = screen.getByRole('menuitem', { name })
      expect(item.className).toContain(FOCUS_OUTLINE)
      expect(item.className).toContain('focus-visible:-outline-offset-2')
      expect(item.className).not.toMatch(/(^|\s)focus:outline-none(\s|$)/)
    }

    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByLabelText('Rename Personal')
    expect(input.className).toContain('focus:ring-[rgb(var(--focus-ring))]')
  })
})

describe('CollectionListItem new item button', () => {
  function renderWith(newItem?: { label: string; disabled: boolean; onClick: () => void } | null) {
    return renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        newItem={newItem}
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
  }
  const actions = () => screen.getByRole('button', { name: 'Open Personal actions' })

  // Calendar, Contacts and Tasks pass nothing: their rows must stay as they were.
  it('leaves a row without it as it was', () => {
    renderWith()
    expect(screen.getAllByRole('button')).toHaveLength(3)
    expect(actions().parentElement).toHaveClass('w-10')
    expect(actions().parentElement).not.toHaveClass('w-14')
    expect(actions().previousElementSibling).toBeNull()
  })

  it('keeps the room, and adds no button, on a row that cannot take a new item', () => {
    renderWith(null)
    expect(screen.getAllByRole('button')).toHaveLength(3)
    expect(actions().parentElement).toHaveClass('w-14')
  })

  it('sits before the actions button with a 44px phone target and a token-colored focus ring', () => {
    const onClick = vi.fn()
    renderWith({ label: 'New note in Personal', disabled: false, onClick })
    const add = screen.getByRole('button', { name: 'New note in Personal' })

    expect(actions().previousElementSibling).toBe(add)
    expectMobileSquare(add)
    expect(add.className).toContain('focus-visible:ring-[rgb(var(--focus-ring))]')
    expect(add.className).not.toMatch(/(^|\s)focus:ring/)
    fireEvent.click(add)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('closes an open actions menu', () => {
    renderWith({ label: 'New note in Personal', disabled: false, onClick: vi.fn() })
    fireEvent.click(actions())
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'New note in Personal' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('does nothing while turned off', () => {
    const onClick = vi.fn()
    renderWith({ label: 'New note in Personal', disabled: true, onClick })
    const add = screen.getByRole('button', { name: 'New note in Personal' })
    expect(add).toBeDisabled()
    fireEvent.click(add)
    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('CollectionListItem with a selection', () => {
  function renderRow({ selected = false, visible = true, isDefault = false } = {}) {
    const onSelect = vi.fn()
    const onToggleVisibility = vi.fn()
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible={visible}
        isDefault={isDefault}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        selection={{
          selected,
          onSelect,
          addLabel: 'Add to selection',
          removeLabel: 'Remove from selection',
          hideLabel: 'Hide notebook',
          showLabel: 'Show notebook',
        }}
        onToggleVisibility={onToggleVisibility}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    const name = screen.getByRole('button', { name: 'Personal' })
    return { name, onSelect, onToggleVisibility }
  }

  // A mouse click focuses a button in Chromium and Firefox. The ring must not stay on the name after
  // one, where it reads as a rename field, and a keyboard ring needs room around the name.
  it('rings the name for keyboard focus only, with room around the text', () => {
    const { name } = renderRow()
    expect(name.className).toContain('focus-visible:ring-2')
    expect(name.className).toContain('focus-visible:ring-[rgb(var(--focus-ring))]')
    expect(name.className).not.toMatch(/(^|\s)focus:ring/)
    // The inset and the matching negative margin leave the name where it was.
    expect(name.className).toMatch(/(^|\s)px-1(\s|$)/)
    expect(name.className).toMatch(/(^|\s)-mx-1(\s|$)/)
    expect(name.className).toMatch(/(^|\s)py-0\.5(\s|$)/)
    expect(name.className).toMatch(/(^|\s)-my-0\.5(\s|$)/)
    // Still as wide as the row plus the two insets, so the count stays at the right edge and a long name truncates.
    expect(name.className).toContain('w-[calc(100%+0.5rem)]')
  })

  it('selects on a click of the name, adding with Ctrl or Cmd, and never hides', () => {
    const { name, onSelect, onToggleVisibility } = renderRow()
    fireEvent.click(name)
    expect(onSelect).toHaveBeenLastCalledWith(false)
    fireEvent.click(name, { ctrlKey: true })
    expect(onSelect).toHaveBeenLastCalledWith(true)
    fireEvent.click(name, { metaKey: true })
    expect(onSelect).toHaveBeenLastCalledWith(true)
    expect(onSelect).toHaveBeenCalledTimes(3)
    expect(onToggleVisibility).not.toHaveBeenCalled()
  })

  // A double-click on a name would otherwise select it and clear it again.
  it('ignores the second click of a double-click on a plain choice, and takes a keyboard press', () => {
    const { name, onSelect } = renderRow()
    fireEvent.click(name, { detail: 1 })
    fireEvent.click(name, { detail: 2 })
    expect(onSelect.mock.calls).toEqual([[false]])
    fireEvent.click(name, { detail: 0 })
    expect(onSelect.mock.calls).toEqual([[false], [false]])
  })

  it('does not take a tap that follows a tap on another row for a double-click', () => {
    // Touch screens count taps close together, whichever row they land on.
    const { name, onSelect } = renderRow()
    fireEvent.click(name, { detail: 2 })
    expect(onSelect.mock.calls).toEqual([[false]])
  })

  it('does not repeat a plain Enter while the key is held', () => {
    const { name, onSelect } = renderRow()
    // The first press is left to the button, which clicks; the repeats are canceled.
    expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(true)
    expect(fireEvent.keyDown(name, { key: 'Enter', repeat: true })).toBe(false)
    expect(onSelect).not.toHaveBeenCalled()
  })

  // main's contrast test no longer allows amber-500 on the selection tint, so every row's star darkens.
  it('draws the default star dark enough on the selection tint, with or without a selection', () => {
    renderRow({ selected: true, isDefault: true })
    expect(screen.getByLabelText('Default notebook')).toHaveClass('text-amber-800', 'dark:text-amber-400')
    cleanup()
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault
        canDelete
        itemLabel="calendar"
        defaultLabel="Default calendar"
        deleteLabel="Delete calendar"
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    expect(screen.getByLabelText('Default calendar')).toHaveClass('text-amber-800', 'dark:text-amber-400')
  })

  it('adds with Ctrl or Cmd and Enter, once, and leaves a plain Enter to the button', () => {
    const { name, onSelect } = renderRow()
    // false: the default action, the click a browser makes of Enter, is canceled.
    expect(fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })).toBe(false)
    expect(fireEvent.keyDown(name, { key: 'Enter', metaKey: true })).toBe(false)
    expect(onSelect.mock.calls).toEqual([[true], [true]])
    expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(true)
    // A held key must not add and remove over and over.
    fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true, repeat: true })
    expect(onSelect).toHaveBeenCalledTimes(2)
  })

  it('makes the name the Tab stop, with its pressed state, and takes the square out of it', () => {
    const { name, onToggleVisibility } = renderRow()
    expect(name).not.toHaveAttribute('tabindex')
    expect(name).toHaveAttribute('aria-pressed', 'false')
    const square = screen.getByRole('button', { name: 'Hide Personal' })
    expect(square).toHaveAttribute('tabindex', '-1')
    fireEvent.click(square)
    expect(onToggleVisibility).toHaveBeenCalledTimes(1)
  })

  it('marks the selected row by more than color, with a 44px name on phones', () => {
    const { name } = renderRow({ selected: true })
    expect(name).toHaveAttribute('aria-pressed', 'true')
    const row = name.closest('.relative') as HTMLElement
    expect(row.className).toContain('bg-[rgb(var(--primary))]/10')
    expect(row.className).toContain('border-l-[3px]')
    // --primary is under 3:1 on a light page. The text color of the accent is not.
    expect(row.className).toContain('border-[rgb(var(--primary-text))]')
    const text = screen.getByText('Personal')
    expect(text.className).toContain('text-[rgb(var(--primary-text))]')
    expect(text.className).toContain('font-medium')
    expect(name.className).toContain('max-md:min-h-[44px]')
  })

  it('offers adding or removing, and hiding or showing, in the menu', () => {
    const { onSelect, onToggleVisibility } = renderRow()
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    fireEvent.click(actions)
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename', 'Add to selection', 'Hide notebook', 'Set as default', 'Change color', 'Delete notebook',
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to selection' }))
    expect(onSelect).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(actions).toHaveFocus()

    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide notebook' }))
    expect(onToggleVisibility).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(actions).toHaveFocus()
  })

  it('says on the name, the Tab stop, that a hidden collection is hidden', () => {
    const shown = renderRow()
    expect(shown.name).not.toHaveAccessibleDescription()
    cleanup()
    const hidden = renderRow({ visible: false })
    expect(hidden.name).toHaveAccessibleDescription('Show Personal')
  })

  it('names the menu items for a selected and a hidden notebook', () => {
    renderRow({ selected: true, visible: false })
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getByRole('menuitem', { name: 'Remove from selection' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Show notebook' })).toBeInTheDocument()
  })

  it('leaves a row without it exactly as it was', () => {
    const onToggleVisibility = vi.fn()
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete
        itemLabel="calendar"
        defaultLabel="Default calendar"
        deleteLabel="Delete calendar"
        onToggleVisibility={onToggleVisibility}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    const name = screen.getByRole('button', { name: 'Personal' })
    expect(name).toHaveAttribute('tabindex', '-1')
    expect(name).not.toHaveAttribute('aria-pressed')
    expect(name.className).not.toContain('max-md:min-h-[44px]')
    fireEvent.click(name, { ctrlKey: true })
    expect(onToggleVisibility).toHaveBeenCalledTimes(1)
    expect(fireEvent.keyDown(name, { key: 'Enter', ctrlKey: true })).toBe(true)
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('tabindex')
    expect(screen.getByRole('button', { name: 'Hide Personal' })).not.toHaveAttribute('id')
    expect(name).not.toHaveAttribute('aria-describedby')
    const row = name.closest('.relative') as HTMLElement
    expect(row.className).not.toContain('border-l')
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename', 'Set as default', 'Change color', 'Delete calendar',
    ])
  })
})


describe('CollectionListItem open menu and its row', () => {
  // Class checks record the intended layout and tint. They are not measured geometry.
  const TINT = /(^|\s)bg-\[rgb\(var\(--border\)\)\]\/\[var\(--open-row-alpha\)\](\s|$)/
  // Any hover background would paint over the tint: the pointer is on the row, and after a tap hover sticks.
  const HOVER = /(^|\s)(md:)?hover:bg-/
  const actions = () => screen.getByRole('button', { name: 'Open Personal actions' })
  const row = () => actions().closest('.relative') as HTMLElement

  it('puts the menu on its own line in the row below md, and floats it from md up', () => {
    renderItem()
    expect(row()).toHaveClass('max-md:flex-wrap')
    // Nothing is added to a closed row.
    expect(row().children).toHaveLength(3)

    fireEvent.click(actions())
    const menu = screen.getByRole('menu')
    expect(menu.className).not.toMatch(/(^|\s)(absolute|right-0|top-full)(\s|$)/)
    expect(menu).toHaveClass('md:absolute', 'md:right-0', 'md:top-full', 'z-[120]', 'mt-1')
    const line = menu.parentElement as HTMLElement
    expect(line.parentElement).toBe(row())
    expect(line).toHaveClass('flex', 'basis-full', 'justify-end', 'md:contents')
    expect(row().lastElementChild).toBe(line)
  })

  it('tints the row while its menu is open, and not once it closes', () => {
    renderItem()
    expect(row().className).not.toMatch(TINT)
    expect(row().className).toMatch(HOVER)

    fireEvent.click(actions())
    expect(row().className).toMatch(TINT)
    expect(row().className).not.toMatch(HOVER)
    // The menu keeps its own background, border and shadow, so it stands out from the row.
    expect(screen.getByRole('menu')).toHaveClass('bg-[rgb(var(--background))]', 'border', 'shadow-lg')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(row().className).not.toMatch(TINT)
    expect(row().className).toMatch(HOVER)
  })

  it('closes on a press in the blank space beside the menu, not on one in the row', () => {
    renderItem()
    fireEvent.click(actions())
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: 'Rename' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByRole('menu').parentElement!)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('leaves a selected row its own tint while the menu is open', () => {
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        selection={{
          selected: true,
          onSelect: vi.fn(),
          addLabel: 'Add to selection',
          removeLabel: 'Remove from selection',
          hideLabel: 'Hide notebook',
          showLabel: 'Show notebook',
        }}
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    const closed = row().className
    fireEvent.click(actions())
    expect(row().className).toBe(closed)
    expect(row()).toHaveClass('bg-[rgb(var(--primary))]/10')
    expect(row().className).not.toMatch(TINT)
  })
})

describe('CollectionListItem desktop row buttons', () => {
  // WCAG 2.2 criterion 2.5.8 (Target Size, Minimum): 24 x 24 CSS px, or spacing that keeps a 24 px circle
  // around each smaller target clear of the next. The class names record the intended size.
  function renderWithNewItem(onRename = vi.fn(), isDefault = true) {
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={isDefault}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        newItem={{ label: 'New note in Personal', disabled: false, onClick: vi.fn() }}
        onToggleVisibility={vi.fn()}
        onRename={onRename}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    return onRename
  }

  it('makes the New note and actions buttons 24 x 24 from md up, with a gap between them', () => {
    renderWithNewItem()
    const add = screen.getByRole('button', { name: 'New note in Personal' })
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    for (const button of [add, actions]) {
      expect(button.className).toMatch(/(^|\s)md:h-6(\s|$)/)
      expect(button.className).toMatch(/(^|\s)md:w-6(\s|$)/)
      // The 2 px of vertical margin on each side keep the row at the height its 20 px swatch gives it.
      expect(button.className).toMatch(/(^|\s)md:-my-0\.5(\s|$)/)
      // The phone hit area stays 44 px.
      expectMobileSquare(button)
    }
    expect(actions.parentElement?.className).toMatch(/(^|\s)md:gap-1(\s|$)/)
  })

  it('boxes the buttons at 56 px for two, and at 72 px only on the row with the default star', () => {
    renderWithNewItem(vi.fn(), true)
    // 12 px star + 24 + 24 + two 4 px gaps = 68 px; 4.5rem is 72 px.
    const box = screen.getByRole('button', { name: 'Open Personal actions' }).parentElement
    expect(box?.className).toMatch(/(^|\s)w-14(\s|$)/)
    expect(box?.className).toMatch(/(^|\s)md:w-\[4\.5rem\](\s|$)/)
  })

  it('does not widen the default row of a read-only notebook, which draws no New note button', () => {
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        newItem={null}
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    // 12 px star + 4 px gap + 24 px button = 40 px, which the 56 px box already holds.
    expect(screen.queryByRole('button', { name: /New note/ })).not.toBeInTheDocument()
    const box = screen.getByRole('button', { name: 'Open Personal actions' }).parentElement
    expect(box?.className).toMatch(/(^|\s)w-14(\s|$)/)
    expect(box?.className).not.toContain('md:w-[')
  })

  it('does not widen a Notes row without the star: 24 + 4 + 24 = 52 px fits the 56 px box', () => {
    renderWithNewItem(vi.fn(), false)
    const box = screen.getByRole('button', { name: 'Open Personal actions' }).parentElement
    expect(box?.className).toMatch(/(^|\s)w-14(\s|$)/)
    expect(box?.className).not.toContain('md:w-[')
  })

  it('makes the actions button 24 x 24 on a row without a New note button too', () => {
    renderItem()
    const actions = screen.getByRole('button', { name: 'Open Personal actions' })
    expect(actions.className).toMatch(/(^|\s)md:h-6(\s|$)/)
    expect(actions.className).toMatch(/(^|\s)md:w-6(\s|$)/)
  })
})

describe('CollectionListItem focus after a rename', () => {
  const actions = () => screen.getByRole('button', { name: 'Open Personal actions' })

  function startRename(onRename = vi.fn()) {
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={false}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        onToggleVisibility={vi.fn()}
        onRename={onRename}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    fireEvent.click(actions())
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByRole('textbox', { name: 'Rename Personal' })
    return { onRename, field }
  }

  it('returns focus to the actions button after Enter, and renames once', async () => {
    const { onRename, field } = startRename()
    await waitFor(() => expect(document.activeElement).toBe(field))
    fireEvent.change(field, { target: { value: 'Work' } })
    // fireEvent returns false when the keydown's default was prevented. The default matters: Chromium
    // and Firefox would send the Enter keypress to the actions button that now holds focus and open its menu.
    expect(fireEvent.keyDown(field, { key: 'Enter' })).toBe(false)

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(actions())
    expect(onRename).toHaveBeenCalledTimes(1)
    expect(onRename).toHaveBeenCalledWith('Work')
  })

  it('ignores the auto-repeat of a held Enter on the actions button, so a held Enter cannot reopen the menu', async () => {
    const { field } = startRename()
    await waitFor(() => expect(document.activeElement).toBe(field))
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(document.activeElement).toBe(actions())

    // The repeats of a held Enter go to the button that now has focus. A prevented keydown stops the
    // browser from pressing the button, which would open the menu and then pick its first item.
    expect(fireEvent.keyDown(actions(), { key: 'Enter', repeat: true })).toBe(false)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    // The first Enter keydown on the button is not touched, so Enter still opens the menu.
    expect(fireEvent.keyDown(actions(), { key: 'Enter' })).toBe(true)
  })

  it('returns focus to the actions button after Enter with no change', async () => {
    const { onRename, field } = startRename()
    await waitFor(() => expect(document.activeElement).toBe(field))
    fireEvent.keyDown(field, { key: 'Enter' })

    expect(document.activeElement).toBe(actions())
    expect(onRename).not.toHaveBeenCalled()
  })

  it('returns focus to the actions button after Escape, and renames nothing', async () => {
    const { onRename, field } = startRename()
    await waitFor(() => expect(document.activeElement).toBe(field))
    fireEvent.change(field, { target: { value: 'Work' } })
    fireEvent.keyDown(field, { key: 'Escape' })

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(actions())
    expect(onRename).not.toHaveBeenCalled()
    expect(screen.getByText('Personal')).toBeInTheDocument()
  })

  it('leaves focus where the user clicked when the field loses focus to another control', async () => {
    renderWithIntl(
      <>
        <CollectionListItem
          name="Personal"
          color="#f59e0b"
          visible
          isDefault={false}
          canDelete
          itemLabel="notebook"
          defaultLabel="Default notebook"
          deleteLabel="Delete notebook"
          onToggleVisibility={vi.fn()}
          onRename={vi.fn()}
          onSetDefault={vi.fn()}
          onColorChange={vi.fn()}
          onDelete={vi.fn()}
        />
        <button type="button">Elsewhere</button>
      </>,
    )
    fireEvent.click(actions())
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByRole('textbox', { name: 'Rename Personal' })
    await waitFor(() => expect(document.activeElement).toBe(field))

    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
    elsewhere.focus()
    fireEvent.blur(field, { relatedTarget: elsewhere })

    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(elsewhere)
  })
})

describe('CollectionListItem default star in the menu', () => {
  // The row's own star and the Contacts favorites already use this pair. amber-500 on the menu surface
  // is about 2:1 in light mode, under the 3:1 a meaningful icon needs (WCAG 1.4.11).
  function openMenu(isDefault: boolean) {
    renderWithIntl(
      <CollectionListItem
        name="Personal"
        color="#f59e0b"
        visible
        isDefault={isDefault}
        canDelete
        itemLabel="notebook"
        defaultLabel="Default notebook"
        deleteLabel="Delete notebook"
        onToggleVisibility={vi.fn()}
        onRename={vi.fn()}
        onSetDefault={vi.fn()}
        onColorChange={vi.fn()}
        onDelete={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
  }

  it('draws the default star in the app amber pair', () => {
    openMenu(true)
    const star = screen.getByRole('menuitem', { name: 'Default notebook' }).querySelector('svg')
    expect(star).toHaveClass('fill-current', 'text-amber-800', 'dark:text-amber-400')
    expect(star).not.toHaveClass('text-amber-500')
  })

  it('leaves the star of a notebook that can be made the default muted', () => {
    openMenu(false)
    const star = screen.getByRole('menuitem', { name: 'Set as default' }).querySelector('svg')
    expect(star?.getAttribute('class')).toContain('text-[rgb(var(--muted))]')
    expect(star).not.toHaveClass('fill-current')
    expect(star?.getAttribute('class')).not.toContain('amber')
  })
})

describe('CollectionListItem rename field', () => {
  it('keeps the browser writing aids without the Notes-only setting', () => {
    renderItem()
    fireEvent.click(screen.getByRole('button', { name: 'Open Personal actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = screen.getByLabelText('Rename Personal')
    for (const attribute of ['spellcheck', 'writingsuggestions', 'autocomplete', 'data-gramm']) expect(field).not.toHaveAttribute(attribute)
  })
})

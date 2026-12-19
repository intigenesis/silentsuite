import { fireEvent, screen, within } from '@testing-library/react'

type Root = Pick<typeof screen, 'getByRole'>

/** Opens the open note's "..." menu, if it is not open, and returns the menu. */
export function openNoteActions(root: Root = screen, buttonName = 'Note actions'): HTMLElement {
  const button = root.getByRole('button', { name: buttonName })
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button)
  return root.getByRole('menu', { name: buttonName })
}

/** The names of the items the open note's "..." menu offers, then closes it again. */
export function noteActionNames(): string[] {
  const menu = openNoteActions()
  const names = within(menu).getAllByRole('menuitem').map((item) => item.textContent ?? '')
  fireEvent.keyDown(menu, { key: 'Escape' })
  return names
}

/** Chooses one item of the open note's "..." menu. */
export function chooseNoteAction(name: string | RegExp, root: Root = screen, buttonName = 'Note actions'): void {
  fireEvent.click(within(openNoteActions(root, buttonName)).getByRole('menuitem', { name }))
}

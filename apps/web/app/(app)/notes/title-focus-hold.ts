/**
 * iOS opens the on-screen keyboard only for a focus made during a tap, and a new note's title is
 * not on the page at the tap: the note is created on the server first. So a field made and focused
 * in the tap brings up the keyboard, and the title takes focus from it when the note opens.
 */
export interface TitleHold {
  /**
   * Removes the field and returns what was typed in it: the title, on one line, and whether Enter
   * came last. Later calls return nothing typed.
   */
  take: () => { title: string; enter: boolean }
  /**
   * As `take`, where no title is there to take the focus. Only a field that still has it passes it
   * back, to what had it at the tap, else to `otherwise`.
   */
  drop: (otherwise: HTMLElement | null) => { title: string; enter: boolean }
  /** Whether the field has the focus. */
  hasFocus: () => boolean
}

/** Whether the field of another note's create has the focus, and so the keyboard, rather than `own`. */
export function laterTitleHeld(own: TitleHold | undefined): boolean {
  return document.activeElement?.hasAttribute('data-note-title-hold') === true && !own?.hasFocus()
}

/** iPhone, iPad and iPod, and an iPad that says it is a Mac. */
function isIos(): boolean {
  const { userAgent, maxTouchPoints } = navigator
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
}

/** Call inside the tap, before anything is awaited. Null where focus can wait for the title. */
export function holdTitleFocus(label: string): TitleHold | null {
  if (!isIos()) return null
  const before = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
    ? document.activeElement
    : null
  const field = document.createElement('textarea')
  field.setAttribute('data-note-title-hold', '')
  // Named as the title is, so a screen reader hears the field it stands in for.
  field.setAttribute('aria-label', label)
  field.setAttribute('aria-multiline', 'false')
  field.setAttribute('enterkeyhint', 'done')
  // The note title field's writing-aid settings (NoteTitleField.tsx).
  field.setAttribute('spellcheck', 'false')
  field.setAttribute('writingsuggestions', 'false')
  field.setAttribute('autocomplete', 'off')
  field.setAttribute('data-gramm', 'false')
  field.setAttribute('translate', 'no')
  field.tabIndex = -1
  // Unseen at the top of the screen. Under 16px iOS Safari zooms in on a focused field.
  Object.assign(field.style, {
    position: 'fixed', top: '0', left: '0', width: '1px', height: '1px',
    opacity: '0', fontSize: '16px', border: '0', padding: '0', resize: 'none', overflow: 'hidden',
  })
  document.body.appendChild(field)
  field.focus({ preventScroll: true })

  const take = () => {
    const value = field.value
    field.value = ''
    field.remove()
    // Enter puts a line break in the field; a title has none.
    const title = value.split(/[\r\n]+/).filter(Boolean).join(' ')
    return { title: title.trim() ? title : '', enter: /[\r\n]$/.test(value) }
  }
  const hasFocus = () => document.activeElement === field
  return {
    take,
    hasFocus,
    drop: (otherwise) => {
      const hadFocus = hasFocus()
      const typed = take()
      if (hadFocus) {
        if (before?.isConnected) before.focus()
        // Nothing had focus, or what did cannot take it any more.
        if (document.activeElement === document.body) otherwise?.focus()
      }
      return typed
    },
  }
}

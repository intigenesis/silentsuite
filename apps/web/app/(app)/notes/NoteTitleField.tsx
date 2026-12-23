'use client'

import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type RefObject } from 'react'
import { visibleTop } from './visible-area'

const LINE_BREAKS = /[\r\n]+/g

/** Makes the open field as tall as its text; the CSS max-height holds it to the room there is. */
function fitHeight(field: HTMLTextAreaElement) {
  field.style.height = 'auto'
  field.style.height = `${field.scrollHeight}px`
}

function isCompositionKey(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

/**
 * The note's title. At rest it is one line that ends in an ellipsis when the title is longer.
 * Focusing it, which is what a tap does, opens it over the row below, so no control moves, and
 * shows the whole title; it scrolls inside itself when the title is taller than the space left
 * above the keyboard. Focus leaving it, or a tap anywhere else, closes it again. Read-only
 * notes open the same way, since a tap still focuses a read-only field.
 *
 * It is one textarea at rest and open, so focus, selection and the keyboard never change
 * element. Escape and Enter close it and keep focus on it; typing or a tap opens it again. A title
 * is never given a line break: Enter closes it and hands over to the text (onEnter) where there is
 * one, and pasted or typed breaks become spaces. An Enter that ends an input method composition
 * only ends it.
 */
export function NoteTitleField({ fieldRef, value, readOnly, dim = false, label, describedBy, placeholder, onValueChange, onEnter, onReturn }: {
  fieldRef: RefObject<HTMLTextAreaElement | null>
  value: string
  readOnly: boolean
  /** Draws the title at rest in the dimmed read-only style; the open field is always drawn in full. */
  dim?: boolean
  label: string
  /** The id of text that describes the field, such as why it is read-only. */
  describedBy?: string
  placeholder: string
  onValueChange: (value: string) => void
  /** Enter, also with Shift, moves on to the note's text. Without it, or while read-only, Enter only closes the open title. */
  onEnter?: () => void
  /** The person came back to the field: it took focus, or was tapped while it kept focus. */
  onReturn?: () => void
}) {
  // The listener below is added once; this is the handler of the latest render.
  const onEnterRef = useRef(onEnter)
  const [focused, setFocused] = useState(false)
  // Escape folds the field back to one line while it keeps focus.
  const [folded, setFolded] = useState(false)
  const open = focused && !folded
  // Room between the top of the open field and the bottom of what can be seen.
  const [maxHeight, setMaxHeight] = useState<number>()

  useEffect(() => {
    if (!open) {
      setMaxHeight(undefined)
      return
    }
    const viewport = window.visualViewport
    const update = () => {
      const field = fieldRef.current
      if (!field) return
      const visibleBottom = viewport ? visibleTop(viewport) + viewport.height : window.innerHeight
      // Below md the app's bottom nav (bottom-nav.tsx) is fixed over the page, and the open field must stop above it.
      // No nav on the screen, or display: none from md up, has no height.
      const nav = field.ownerDocument.querySelector('.bottom-nav-safe')?.getBoundingClientRect()
      const bottom = nav?.height ? Math.min(visibleBottom, nav.top) : visibleBottom
      setMaxHeight(Math.max(88, Math.floor(bottom - field.getBoundingClientRect().top - 12)))
      // A width-only resize changes neither the value nor the room above the keyboard, so the
      // layout effect below does not run: the lines the new width needs are fitted here.
      fitHeight(field)
    }
    update()
    // Something can move the field with no event for it: a save-failure notice grows the page and the pinned
    // bar (NoteBar) then shifts by a transform. The room above the bottom edge is measured again when the field's
    // top has moved, so the open field never reaches under the nav it was fitted above.
    let top = fieldRef.current?.getBoundingClientRect().top
    let frame = requestAnimationFrame(function follow() {
      const moved = fieldRef.current?.getBoundingClientRect().top
      if (moved !== top) {
        top = moved
        update()
      }
      frame = requestAnimationFrame(follow)
    })
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    // One tap outside closes it, also where the browser keeps focus on the field for a tap on text.
    const closeOnOutsidePress = (event: PointerEvent) => {
      const field = fieldRef.current
      if (field && event.target !== field) field.blur()
    }
    document.addEventListener('pointerdown', closeOnOutsidePress, true)
    return () => {
      cancelAnimationFrame(frame)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      document.removeEventListener('pointerdown', closeOnOutsidePress, true)
    }
  }, [open, fieldRef])

  useLayoutEffect(() => {
    const field = fieldRef.current
    if (!field) return
    if (!open) {
      field.style.height = ''
      // Back to the first line, which is the one the mirror shows.
      field.scrollTop = 0
      return
    }
    fitHeight(field)
  }, [open, value, maxHeight, fieldRef])

  useEffect(() => {
    onEnterRef.current = readOnly ? undefined : onEnter
  }, [onEnter, readOnly])

  // A keyboard can send Enter as a composition key that keydown does not name, so the line
  // break is also refused where the browser reports what it is about to insert, and that Enter
  // moves on too. A browser sends no beforeinput for a keydown that was prevented, so one Enter
  // never moves twice. React's onBeforeInput is built from other events and never sees this,
  // hence the native listener. Done on such a keyboard arrives only as this line break, so it
  // folds the title and hands over as Enter does.
  useEffect(() => {
    const field = fieldRef.current
    if (!field) return
    const refuseBreak = (event: Event) => {
      const input = event as InputEvent
      if (input.inputType !== 'insertLineBreak' && input.inputType !== 'insertParagraph') return
      // The break stays refused while an input method is composing, but that Enter belongs to the input method: it moves nothing.
      event.preventDefault()
      if (input.isComposing) return
      setFolded(true)
      onEnterRef.current?.()
    }
    field.addEventListener('beforeinput', refuseBreak)
    return () => field.removeEventListener('beforeinput', refuseBreak)
  }, [fieldRef])

  // Rewriting a value the browser just changed moves the caret to the end, which a paste with a
  // line break in the middle of a title would do. The caret is put back where the text it follows ends.
  const caretAfterRewrite = useRef<number | null>(null)
  useLayoutEffect(() => {
    const caret = caretAfterRewrite.current
    caretAfterRewrite.current = null
    if (caret !== null && document.activeElement === fieldRef.current) fieldRef.current?.setSelectionRange(caret, caret)
  })

  const change = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setFolded(false)
    const typed = event.target.value
    const clean = typed.replace(LINE_BREAKS, ' ')
    const caret = clean !== typed ? typed.slice(0, event.target.selectionEnd).replace(LINE_BREAKS, ' ').length : null
    if (caret !== null && clean === value) {
      // The cleaned text is the title already shown, so nothing renders: React only puts the old
      // value back, which sends the caret to the end. It is put back after that, and nothing is kept
      // for a later render, where it would move the next keystroke.
      caretAfterRewrite.current = null
      const field = event.target
      queueMicrotask(() => {
        if (document.activeElement === field) field.setSelectionRange(caret, caret)
      })
    } else {
      caretAfterRewrite.current = caret
    }
    onValueChange(clean)
  }

  return (
    // The row keeps its one-line height whatever the field does.
    <div className="relative h-7">
      {!open && value && (
        <span aria-hidden="true" className={`pointer-events-none absolute inset-x-0 top-0 block overflow-hidden text-ellipsis whitespace-pre text-lg font-semibold leading-7 text-[rgb(var(--foreground))]${dim ? ' opacity-60' : ''}`}>
          {value.replace(LINE_BREAKS, ' ')}
        </span>
      )}
      <textarea
        ref={fieldRef}
        rows={1}
        value={value}
        onChange={change}
        onFocus={() => { setFocused(true); setFolded(false); onReturn?.() }}
        onBlur={() => { setFocused(false); setFolded(false) }}
        onClick={() => { setFolded(false); onReturn?.() }}
        onKeyDown={(event) => {
          // Enter that commits an input method's word, and Escape that cancels one, belong to the input method.
          // (On Safari the committing Enter has keyCode 229 while isComposing is already false.)
          if (isCompositionKey(event)) return
          if (event.key === 'Enter') {
            // The keyboard's Done key sends Enter: it closes the title like Escape does, never adds a line, and hands over to the text where there is one.
            event.preventDefault()
            if (open) setFolded(true)
            if (!event.ctrlKey && !event.metaKey && !event.altKey) onEnterRef.current?.()
          } else if (event.key === 'Escape' && open) {
            event.preventDefault()
            setFolded(true)
          }
        }}
        style={open && maxHeight ? { maxHeight } : undefined}
        placeholder={placeholder}
        aria-label={label}
        aria-describedby={describedBy}
        aria-multiline="false"
        // Not "next": Chrome for Android answers the Next action by moving focus to the next field itself, with no Enter key.
        enterKeyHint="done"
        readOnly={readOnly}
        // Browser spellcheck and writing suggestions can send text to third-party
        // services; the body editor disables them too.
        spellCheck={false}
        // Not in React's attribute types yet.
        {...{ writingsuggestions: 'false' }}
        autoComplete="off"
        data-gramm="false"
        data-note-title
        className={`absolute -left-1.5 -top-1.5 block w-[calc(100%+0.75rem)] resize-none p-1.5 text-lg font-semibold leading-7 placeholder:text-[rgb(var(--muted))] ${
          open
            ? 'z-30 overflow-y-auto rounded-md bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] shadow-lg ring-2 ring-[rgb(var(--focus-ring))]'
            : `h-10 overflow-hidden bg-transparent text-transparent ${
              // Folded with focus kept: the caret could sit on a line the one-line view does not show, so a ring says where focus is.
              focused ? 'caret-transparent rounded-md ring-2 ring-[rgb(var(--focus-ring))]' : 'caret-[rgb(var(--foreground))]'
            }${dim ? ' opacity-60' : ''}`
        }`}
      />
    </div>
  )
}

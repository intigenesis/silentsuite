import { useLayoutEffect } from 'react'

/**
 * The top edge of what the person can see, in the coordinates getBoundingClientRect returns. What
 * can be seen ends viewport.height below it.
 *
 * viewport.offsetTop is that edge only where rects are measured from the layout viewport, as the
 * specification says and Chrome for Android does. An iPhone was recorded moving a bar twice as far
 * as the page had moved: its rects already held the move that offsetTop reported again. The place
 * of the page's root in the same rects, plus how far down the page the visible part starts, gives
 * the edge in both cases, and equals offsetTop in the first.
 */
export function visibleTop(viewport: VisualViewport): number {
  return document.documentElement.getBoundingClientRect().top + viewport.pageTop
}

/** Whether an on-screen keyboard is up: it covers part of the page without resizing it. */
export function keyboardOpen(viewport: VisualViewport): boolean {
  // innerHeight counts a horizontal scrollbar, which the visual viewport does not, so a desktop page that
  // scrolls sideways would read as a keyboard. clientHeight leaves the scrollbar out.
  const layoutHeight = document.documentElement.clientHeight || window.innerHeight
  return layoutHeight - viewport.height > 1
}

/** Less than this is no keyboard to type on: the shortcut bar an iPad shows with a hardware keyboard is about 55 px. */
const LEAST_KEYBOARD_HEIGHT = 120

/**
 * With less than this above the keyboard, as on a small iPhone held sideways, an open note is not fitted: the
 * title bar would cover the caret (measured up to 200 px). Safari then moves the page as it does elsewhere.
 */
const LEAST_FITTED_HEIGHT = 220

/**
 * Whether useNoteAboveKeyboard is in charge. Where the note is beside the list it is not: from 768 px
 * across, or 1024 px with the sidebar open. An iPhone held sideways can be on either side of 768 px.
 */
let fitsNotes = false

/** Whether an open note is fitted into the space above the keyboard (useNoteAboveKeyboard). */
export function noteFitsAboveKeyboard(viewport: VisualViewport): boolean {
  if (!fitsNotes || viewport.height < LEAST_FITTED_HEIGHT || Math.abs(viewport.scale - 1) >= 0.01) return false
  const layoutHeight = document.documentElement.clientHeight || window.innerHeight
  return layoutHeight - viewport.height > LEAST_KEYBOARD_HEIGHT
}

type NoteFitListener = (shorterBy: number) => void
const fitListeners = new Set<NoteFitListener>()

/**
 * Calls the listener when a note is fitted, and when its height changes while it is, with how much shorter it
 * became in px: Infinity for a note just fitted, less than 0 when it became taller. Returns the way to stop.
 */
export function onNoteFit(listener: NoteFitListener): () => void {
  fitListeners.add(listener)
  return () => { fitListeners.delete(listener) }
}

/** This many tries in a row that move the page no nearer to its place, and it is left where it is. */
const PUT_BACK_LIMIT = 5

/**
 * Keeps an open note in the space above the keyboard of an iPhone or iPad while `active`, so the title bar, the
 * notebook row and the text stay in their places and every line can be scrolled to.
 *
 * Safari does not make the page shorter for the keyboard. It moves the whole page up, unless the
 * focused field already fits above the keyboard. Following that move does not work: Safari reports
 * it before it draws it, and the way back about 0.4 s late, so what follows is in a wrong place at
 * both ends (measured in a recording, iOS 27.3). So the page is made as tall as the visible part
 * (--note-fit-height, read by the app shell), a finger cannot move it (data-note-fit in globals.css), and a move
 * that happens anyway is taken back.
 *
 * A dialog over the note is left alone: there Safari moves the page to show the dialog's own field.
 *
 * Only in WebKit, which moves the whole page up for a focused field; GestureEvent exists in no other engine.
 *
 * A page that does not go back is not fought over: after five tries it is left alone until it moves
 * nearer by itself or the person types or touches it. The note stays fitted all the while: without that,
 * its last lines would be behind the keyboard.
 */
export function useNoteAboveKeyboard(active: boolean) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!active || !viewport || !('GestureEvent' in window)) return
    fitsNotes = true
    const root = document.documentElement
    let fittedHeight = 0
    let fingerDown = false
    let tries = 0
    let lastMoved = 0
    const unfit = () => root.style.removeProperty('--note-fit-height')
    const update = () => {
      if (!noteFitsAboveKeyboard(viewport)) {
        delete root.dataset.noteFit
        unfit()
        tries = 0
        return
      }
      const before = root.dataset.noteFit === 'on' ? fittedHeight : Infinity
      fittedHeight = Math.floor(viewport.height)
      if (fittedHeight !== before) {
        root.dataset.noteFit = 'on'
        root.style.setProperty('--note-fit-height', `${fittedHeight}px`)
        fitListeners.forEach((listener) => listener(before - fittedHeight))
      }
      const moved = Math.max(viewport.pageTop, viewport.offsetTop)
      if (moved <= 0.5) {
        tries = 0
        return
      }
      if (fingerDown || document.activeElement?.closest('[aria-modal="true"]')) return
      if (moved < lastMoved - 0.5) tries = 0
      lastMoved = moved
      if (tries >= PUT_BACK_LIMIT) return
      tries += 1
      window.scrollTo(0, 0)
    }
    // Safari can finish a move without a last event (see NoteBar), so each event is followed by two later reads.
    let later: ReturnType<typeof setTimeout>[] = []
    const onChange = () => {
      update()
      later.forEach(clearTimeout)
      later = [setTimeout(update, 140), setTimeout(update, 500)]
    }
    // The text scrolls inside its own box, which moves nothing else.
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Element && event.target.classList.contains('cm-scroller'))) onChange()
    }
    const onInput = () => { tries = 0 }
    const onTouchStart = () => {
      fingerDown = true
      tries = 0
    }
    const onTouchEnd = () => {
      fingerDown = false
      update()
    }
    const passive = { capture: true, passive: true }
    update()
    viewport.addEventListener('resize', onChange)
    viewport.addEventListener('scroll', onChange)
    window.addEventListener('resize', onChange)
    document.addEventListener('scroll', onScroll, passive)
    document.addEventListener('beforeinput', onInput, passive)
    document.addEventListener('focusin', onInput, passive)
    document.addEventListener('touchstart', onTouchStart, passive)
    document.addEventListener('touchend', onTouchEnd, passive)
    document.addEventListener('touchcancel', onTouchEnd, passive)
    return () => {
      fitsNotes = false
      later.forEach(clearTimeout)
      viewport.removeEventListener('resize', onChange)
      viewport.removeEventListener('scroll', onChange)
      window.removeEventListener('resize', onChange)
      document.removeEventListener('scroll', onScroll, passive)
      document.removeEventListener('beforeinput', onInput, passive)
      document.removeEventListener('focusin', onInput, passive)
      document.removeEventListener('touchstart', onTouchStart, passive)
      document.removeEventListener('touchend', onTouchEnd, passive)
      document.removeEventListener('touchcancel', onTouchEnd, passive)
      delete root.dataset.noteFit
      unfit()
    }
  }, [active])
}

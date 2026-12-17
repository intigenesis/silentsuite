'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'

/**
 * The classes and parts that turn the top of an open note into one bar on a phone: Back beside
 * the title, with New note moved down beside Link contacts. The page builds it from its LAYOUT
 * entry, so the breakpoint follows the sidebar, and passes it to the editor.
 */
export type OnePaneBar = {
  /** The Back button, drawn at the left edge of the bar. */
  back: ReactNode
  /** Where Back sits: hidden once the list and the note share the screen. */
  backSlot: string
  /** Where Back's slot starts: below the bar's top padding. It ends above the 8px bottom padding (`bottom-2`), so Back is centered on the title's line. */
  backTop: string
  /** Keeps the bar at the top of the scroll area below the one-pane breakpoint. */
  bar: string
  /** Room for Back to the left of the title. */
  inset: string
  /** The row of notebook picker, save state, Preview and Delete stops wrapping. */
  pickerRow: string
  /** Caps the notebook picker's width so the row fits at 320 px. */
  picker: string
  /** New note beside Link contacts: shown only below the breakpoint. */
  newNoteSlot: string
  /** The New note button for that slot; null from the breakpoint up, where the header has it. */
  newNote: ReactNode
}

/** Whether a media query matches now; false where the browser has no matchMedia. */
export function useMatchMedia(query: string): boolean {
  // One subscribe function per query, so a render does not drop and add the listener again.
  const subscribe = useCallback((notify: () => void) => {
    if (typeof window.matchMedia !== 'function') return () => {}
    const list = window.matchMedia(query)
    list.addEventListener('change', notify)
    return () => list.removeEventListener('change', notify)
  }, [query])
  return useSyncExternalStore(
    subscribe,
    () => typeof window.matchMedia === 'function' && window.matchMedia(query).matches,
    () => false,
  )
}

/**
 * Keeps an element at the top of what the person can see while the on-screen keyboard is up.
 * Sticky positioning follows the layout viewport, and with the keyboard up the browser pans the
 * visual viewport down the page when the caret is near the end of a long note, which leaves a
 * sticky bar above the screen (measured on Chrome for Android: offsetTop 259 px of a 439 px page).
 * This shifts the bar down by the difference. Nothing happens where the bar is not sticky, with
 * no keyboard, or while the page is pinch zoomed.
 */
function usePinnedToVisualTop(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = ref.current
    const viewport = window.visualViewport
    if (!element || !viewport) return
    let shift = 0
    const update = () => {
      const pinned = getComputedStyle(element).position === 'sticky' && Math.abs(viewport.scale - 1) < 0.01
      // Where the bar sits without the shift, so the next shift is measured from there.
      const natural = element.getBoundingClientRect().top - shift
      const next = pinned ? Math.max(0, Math.round(viewport.offsetTop - natural)) : 0
      if (next === shift) return
      shift = next
      element.style.transform = next > 0 ? `translateY(${next}px)` : ''
    }
    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)
    // Scrolling of the page or of #main-content moves the sticky position too.
    document.addEventListener('scroll', update, { capture: true, passive: true })
    window.addEventListener('resize', update)
    return () => {
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
      document.removeEventListener('scroll', update, { capture: true })
      window.removeEventListener('resize', update)
      element.style.transform = ''
    }
  }, [ref])
}

/**
 * The line under the top of a note: its title, and Back beside it on a phone. The title is drawn
 * into titleHost by whichever of the editor or the closing view is showing, so the bar and Back
 * outlive both.
 */
export function NoteBar({ onePane, titleHost }: { onePane: OnePaneBar; titleHost: HTMLElement | null }) {
  const ref = useRef<HTMLDivElement>(null)
  const slotRef = useRef<HTMLDivElement>(null)
  usePinnedToVisualTop(ref)
  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || !titleHost) return
    slot.appendChild(titleHost)
    return () => titleHost.remove()
  }, [titleHost])
  return (
    <div
      ref={ref}
      data-testid="note-bar"
      data-pinned-bar
      className={`relative shrink-0 border-b border-[rgb(var(--border))] pb-2 ${onePane.bar} ${onePane.inset}`}
    >
      <div className={`absolute bottom-2 left-0 flex items-center ${onePane.backTop} ${onePane.backSlot}`}>{onePane.back}</div>
      <div ref={slotRef} />
    </div>
  )
}

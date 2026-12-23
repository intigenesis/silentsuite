'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { keyboardOpen, noteFitsAboveKeyboard, visibleTop } from './visible-area'

/**
 * The classes and parts that turn the top of an open note into one bar on a phone: Back beside
 * the title and the Preview toggle, with New note moved down beside Link contacts. The page builds it from its LAYOUT
 * entry, so the breakpoint follows the sidebar, and passes it to the editor.
 */
export type OnePaneBar = {
  /** The Back button, drawn at the left edge of the bar. */
  back: ReactNode
  /** Where Back sits: hidden once the list and the note share the screen. */
  backSlot: string
  /** Where Back's slot starts: below the bar's top padding. It ends above the 8px bottom padding (`bottom-2`), so Back is centered on the title's line. */
  backTop: string
  /** Whether the page is below the breakpoint now: Preview is drawn in the bar then, and in the editor's row otherwise. */
  phone: boolean
  /** Where the Preview toggle is drawn below the breakpoint: a host element the editor portals it into, at the right end of the bar. */
  previewHost: HTMLElement | null
  /** Where Preview's slot sits: hidden from the breakpoint up. */
  previewSlot: string
  /** Room for Preview to the right of the title. */
  previewInset: string
  /** Keeps the bar at the top of the scroll area below the one-pane breakpoint. */
  bar: string
  /**
   * The least height of the title's row: that of the buttons centered on it (Back, Preview, the actions menu).
   * The title field is 28px, and a row of that height lets a 44px button hang 8px past it, the bar's bottom padding,
   * onto the underline. Empty from the breakpoint up, where the bar holds only the title.
   */
  titleRow: string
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
 * This shifts the bar down by the difference. Where the bar is not sticky, or while the page is
 * pinch zoomed, nothing happens.
 * On an iPhone the whole note is fitted above the keyboard instead (useNoteAboveKeyboard), and the
 * bar does not move alone: it would cover the notebook row under it.
 * With no keyboard the visible part is not followed: the header, the bar and the text move as one
 * page, also when it is dragged past its end.
 * The bar is never shifted above the top of its scroll area, though, which sits below the app
 * header. A sticky bar leaves with its containing block when the end of a long column has scrolled
 * past, so with no keyboard it can be above that edge and under the header. The shift then holds it
 * at the top of the scroll area.
 * Chrome for Android can finish moving the visual viewport without a last event: after Preview
 * hid the editor with the keyboard up, the bar kept a 368 px shift for over five seconds with
 * offsetTop back at 0. So each event is followed by two later reads (140 ms and 500 ms), which
 * end on the settled position.
 */
function usePinnedToVisualTop(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = ref.current
    const viewport = window.visualViewport
    if (!element || !viewport) return
    let shift = 0
    // The nearest ancestor that scrolls: the bar sticks to the top of its padding box.
    let scrollArea: HTMLElement | null = null
    for (let node = element.parentElement; node; node = node.parentElement) {
      const overflowY = getComputedStyle(node).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll') {
        scrollArea = node
        break
      }
    }
    const update = () => {
      const pinned = getComputedStyle(element).position === 'sticky' && Math.abs(viewport.scale - 1) < 0.01
      // Where the bar sits without the shift, so the next shift is measured from there.
      const natural = element.getBoundingClientRect().top - shift
      const areaTop = scrollArea ? scrollArea.getBoundingClientRect().top + scrollArea.clientTop : -Infinity
      const holdAt = keyboardOpen(viewport) && !noteFitsAboveKeyboard(viewport) ? Math.max(visibleTop(viewport), areaTop) : areaTop
      const next = pinned ? Math.max(0, Math.round(holdAt - natural)) : 0
      if (next === shift) return
      shift = next
      element.style.transform = next > 0 ? `translateY(${next}px)` : ''
    }
    let later: ReturnType<typeof setTimeout>[] = []
    const onChange = () => {
      update()
      later.forEach(clearTimeout)
      later = [setTimeout(update, 140), setTimeout(update, 500)]
    }
    update()
    viewport.addEventListener('resize', onChange)
    viewport.addEventListener('scroll', onChange)
    // Scrolling of the page or of #main-content moves the sticky position too.
    document.addEventListener('scroll', onChange, { capture: true, passive: true })
    window.addEventListener('resize', onChange)
    return () => {
      later.forEach(clearTimeout)
      viewport.removeEventListener('resize', onChange)
      viewport.removeEventListener('scroll', onChange)
      document.removeEventListener('scroll', onChange, { capture: true })
      window.removeEventListener('resize', onChange)
      element.style.transform = ''
    }
  }, [ref])
}

/**
 * Where the notebook row of an open note is drawn on a computer: just above the bar, so Tab
 * reaches the notebook, Preview and the note's menu before the title and the title is followed
 * by the text. The editor draws the row into host by a portal; the host is empty, and takes no
 * space, while no editor is showing (the closing view) and on a phone, where the row follows the
 * bar. It stays in the page on a phone too, so a row that moves in at the breakpoint is drawn
 * into a host that is already there. The wrapper is no box of its own, so the host is a child of
 * the page column.
 */
export function NoteRowSlot({ host }: { host: HTMLElement | null }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const slot = ref.current
    if (!slot || !host) return
    slot.appendChild(host)
    return () => host.remove()
  }, [host])
  return <div ref={ref} className="contents" data-testid="note-row-slot" />
}

/**
 * The line under the top of a note: its title, and Back beside it on a phone. The title is drawn
 * into titleHost by whichever of the editor or the closing view is showing, so the bar and Back
 * outlive both.
 */
export function NoteBar({ onePane, titleHost }: { onePane: OnePaneBar; titleHost: HTMLElement | null }) {
  const ref = useRef<HTMLDivElement>(null)
  const slotRef = useRef<HTMLDivElement>(null)
  const previewSlotRef = useRef<HTMLDivElement>(null)
  usePinnedToVisualTop(ref)
  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || !titleHost) return
    slot.appendChild(titleHost)
    return () => titleHost.remove()
  }, [titleHost])
  const previewHost = onePane.previewHost
  useLayoutEffect(() => {
    const slot = previewSlotRef.current
    if (!slot || !previewHost) return
    slot.appendChild(previewHost)
    return () => previewHost.remove()
  }, [previewHost])
  return (
    <div
      ref={ref}
      data-testid="note-bar"
      data-pinned-bar
      className={`relative shrink-0 border-b border-[rgb(var(--border))] pb-2 ${onePane.bar} ${onePane.inset} ${onePane.previewInset}`}
    >
      <div className={`absolute bottom-2 left-0 flex items-center ${onePane.backTop} ${onePane.backSlot}`}>{onePane.back}</div>
      {/* minmax(0,1fr): a bare grid column sizes to its content, and a long title of the closing view (one nowrap line) would widen the bar instead of ending in an ellipsis. */}
      <div ref={slotRef} data-testid="note-title-row" className={`grid grid-cols-[minmax(0,1fr)] content-center ${onePane.titleRow}`} />
      <div ref={previewSlotRef} className={`absolute bottom-2 right-0 flex items-center ${onePane.backTop} ${onePane.previewSlot}`} />
    </div>
  )
}

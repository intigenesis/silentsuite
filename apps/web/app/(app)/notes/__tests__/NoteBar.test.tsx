import { act, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoteBar, NoteRowSlot, type OnePaneBar } from '../NoteBar'
import { useNoteAboveKeyboard } from '../visible-area'

// jsdom lays nothing out, so the test says where the bar would sit without a shift and how the
// visual viewport has been panned, as Chrome for Android reports it with the keyboard open.
const NATURAL_TOP = 60
// The page's height, and what is left of it above the keyboard, as measured on a 320 x 568 phone.
const PAGE_HEIGHT = 439
const ABOVE_KEYBOARD = 180

type Listener = () => void

function stubViewport(state: { offsetTop: number; scale: number; height?: number }) {
  const listeners = new Map<string, Set<Listener>>()
  const viewport = {
    get offsetTop() { return state.offsetTop },
    get scale() { return state.scale },
    get height() { return state.height ?? ABOVE_KEYBOARD },
    // The page itself is not scrolled in these tests, so the two tops are one.
    get pageTop() { return state.offsetTop },
    addEventListener: (name: string, listener: Listener) => {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name)!.add(listener)
    },
    removeEventListener: (name: string, listener: Listener) => { listeners.get(name)?.delete(listener) },
  }
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
  return { fire: (name: string) => act(() => listeners.get(name)?.forEach((listener) => listener())), listeners }
}

const previewHostElement = document.createElement('div')

const onePane = (bar: string): OnePaneBar => ({
  back: <button type="button">Back</button>,
  backSlot: 'md:hidden',
  backTop: 'top-3',
  bar,
  inset: 'pl-12',
  phone: true,
  previewHost: previewHostElement,
  previewSlot: 'md:hidden',
  previewInset: 'pr-12',
  pickerRow: '',
  picker: '',
  newNoteSlot: '',
  newNote: null,
  titleRow: 'min-h-11',
})

const rectAt = (top: number) => ({ top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect)

// `scrollAreaTop` puts the bar in a scroll area (overflow-y: auto) whose top edge is there, as
// #main-content sits below the app header; `naturalTop` is where the sticky bar would be without a shift.
function mount(bar = 'pinned-sticky', { naturalTop = NATURAL_TOP, scrollAreaTop }: { naturalTop?: number; scrollAreaTop?: number } = {}) {
  const host = document.createElement('div')
  let container: HTMLElement | undefined
  if (scrollAreaTop !== undefined) {
    container = document.createElement('div')
    container.style.overflowY = 'auto'
    container.getBoundingClientRect = () => rectAt(scrollAreaTop)
    document.body.append(container)
  }
  const view = render(<NoteBar onePane={onePane(bar)} titleHost={host} />, container ? { container } : undefined)
  const element = view.getByTestId('note-bar')
  // Where a browser would draw it: the sticky position, moved by whatever shift it carries.
  element.getBoundingClientRect = () => {
    const shift = Number(/translateY\((\d+)px\)/.exec(element.style.transform)?.[1] ?? 0)
    return rectAt(naturalTop + shift)
  }
  return { ...view, element, host }
}

let style: HTMLStyleElement

beforeEach(() => {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: PAGE_HEIGHT })
  style = document.createElement('style')
  style.textContent = '.pinned-sticky { position: sticky; } .plain { position: relative; }'
  document.head.append(style)
})

afterEach(() => {
  style.remove()
  Reflect.deleteProperty(window, 'visualViewport')
})

describe('NoteBar with the on-screen keyboard open', () => {
  it('moves a sticky bar down to the top of the visible part of the page', () => {
    const state = { offsetTop: 160, scale: 1 }
    const { fire } = stubViewport(state)
    const { element } = mount()
    fire('scroll')
    expect(element.style.transform).toBe('translateY(100px)')
  })

  it('reads again after the last event, when the viewport finished moving without one', () => {
    vi.useFakeTimers()
    try {
      const state = { offsetTop: 160, scale: 1 }
      const { fire } = stubViewport(state)
      const { element } = mount()
      fire('scroll')
      expect(element.style.transform).toBe('translateY(100px)')
      // The keyboard closes and the browser moves the viewport back, with no event after this one:
      // first a moment later (the 140 ms read), and again if it is slower (the 500 ms read).
      state.offsetTop = 0
      expect(element.style.transform).toBe('translateY(100px)')
      act(() => { vi.advanceTimersByTime(200) })
      expect(element.style.transform).toBe('')
      state.offsetTop = 160
      fire('scroll')
      expect(element.style.transform).toBe('translateY(100px)')
      act(() => { vi.advanceTimersByTime(300) })
      state.offsetTop = 0
      act(() => { vi.advanceTimersByTime(300) })
      expect(element.style.transform).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops its later reads when it unmounts', () => {
    vi.useFakeTimers()
    try {
      const state = { offsetTop: 160, scale: 1 }
      const { fire } = stubViewport(state)
      const { element, unmount } = mount()
      fire('scroll')
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      unmount()
      expect(vi.getTimerCount()).toBe(0)
      state.offsetTop = 300
      act(() => { vi.advanceTimersByTime(600) })
      expect(element.style.transform).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })

  it('follows the visual viewport as it is panned, and settles instead of drifting', () => {
    const state = { offsetTop: 160, scale: 1 }
    const { fire } = stubViewport(state)
    const { element } = mount()
    fire('scroll')
    fire('scroll')
    fire('resize')
    expect(element.style.transform).toBe('translateY(100px)')
    state.offsetTop = 259
    fire('scroll')
    expect(element.style.transform).toBe('translateY(199px)')
    state.offsetTop = 40
    fire('scroll')
    // Above where the sticky bar already is: nothing to add.
    expect(element.style.transform).toBe('')
    state.offsetTop = 0
    fire('scroll')
    expect(element.style.transform).toBe('')
  })

  it('also follows a scroll of the page or of the scroll area', () => {
    const state = { offsetTop: 0, scale: 1 }
    stubViewport(state)
    const { element } = mount()
    expect(element.style.transform).toBe('')
    // A scroll event does not bubble, so the bar listens for it in the capture phase, from any scroll area.
    const inner = document.createElement('div')
    document.body.append(inner)
    state.offsetTop = 160
    act(() => { inner.dispatchEvent(new Event('scroll')) })
    expect(element.style.transform).toBe('translateY(100px)')
    inner.remove()
  })

  it('keeps the bar below the top of its scroll area when the end of the note has scrolled past', () => {
    // No keyboard: the sticky bar left with its column, so its natural top is above the scroll area's top edge (48 px, under the app header).
    const state = { offsetTop: 0, scale: 1, height: PAGE_HEIGHT }
    const { fire } = stubViewport(state)
    const { element } = mount('pinned-sticky', { naturalTop: -100, scrollAreaTop: 48 })
    fire('scroll')
    expect(element.style.transform).toBe('translateY(148px)')
  })

  it('still follows the visual viewport when the keyboard pans it below the top of the scroll area', () => {
    const state = { offsetTop: 259, scale: 1 }
    const { fire } = stubViewport(state)
    const { element } = mount('pinned-sticky', { scrollAreaTop: 48 })
    fire('scroll')
    expect(element.style.transform).toBe('translateY(199px)')
  })

  it('leaves a bar alone that is not sticky, as from md up', () => {
    const state = { offsetTop: 160, scale: 1 }
    const { fire } = stubViewport(state)
    const { element } = mount('plain')
    fire('scroll')
    expect(element.style.transform).toBe('')
  })

  it('leaves the bar alone while the page is pinch zoomed', () => {
    const state = { offsetTop: 160, scale: 2 }
    const { fire } = stubViewport(state)
    const { element } = mount()
    fire('scroll')
    expect(element.style.transform).toBe('')
  })

  it('clears the shift when the keyboard goes, also while offsetTop still says the page is moved', () => {
    const state = { offsetTop: 160, scale: 1, height: ABOVE_KEYBOARD }
    const { fire } = stubViewport(state)
    const { element } = mount()
    fire('scroll')
    expect(element.style.transform).not.toBe('')
    state.height = PAGE_HEIGHT
    fire('resize')
    expect(element.style.transform).toBe('')
  })

  it('clears the shift when the page is moved back', () => {
    const state = { offsetTop: 160, scale: 1 }
    const { fire } = stubViewport(state)
    const { element } = mount()
    fire('scroll')
    expect(element.style.transform).not.toBe('')
    state.offsetTop = 0
    fire('resize')
    expect(element.style.transform).toBe('')
  })

  it('does nothing in a browser without a visual viewport', () => {
    const { element } = mount()
    expect(element.style.transform).toBe('')
  })

  it('lets go of its listeners and its shift when it unmounts', () => {
    const state = { offsetTop: 160, scale: 1 }
    const { listeners, fire } = stubViewport(state)
    const { element, unmount } = mount()
    fire('scroll')
    expect(listeners.get('scroll')!.size).toBe(1)
    unmount()
    expect(listeners.get('scroll')!.size).toBe(0)
    expect(listeners.get('resize')!.size).toBe(0)
    expect(element.style.transform).toBe('')
  })

  it('spans Back over the title\'s line, between the bar\'s top and bottom padding', () => {
    const { getByRole } = mount()
    const slot = getByRole('button', { name: 'Back' }).parentElement!
    expect(slot).toHaveClass('top-3', 'bottom-2', 'items-center')
    expect(slot).not.toHaveClass('inset-y-0', 'bottom-0')
  })

  it('makes the title\'s row as tall as the controls beside it, with the title centered in it', () => {
    // The title field is 28px and Back, Preview and the actions menu are 44px. Their slots span the
    // row between the bar's paddings and center a button in it, so a row of 28px lets each button
    // hang 8px past it, onto the bar's underline.
    const { host } = mount()
    const row = host.parentElement!
    expect(row).toHaveAttribute('data-testid', 'note-title-row')
    expect(row).toHaveClass('min-h-11', 'grid', 'grid-cols-[minmax(0,1fr)]', 'content-center')
  })

  it('draws Preview into the host it is given, at the right end of the bar, on the title\'s line', () => {
    const { element } = mount()
    const slot = previewHostElement.parentElement!
    expect(element).toContainElement(slot)
    expect(slot).toHaveClass('absolute', 'right-0', 'top-3', 'bottom-2', 'items-center', 'md:hidden')
    expect(element).toHaveClass('pr-12')
  })

  it('draws the title into the host it is given, beside Back', () => {
    const { host, element, getByRole } = mount()
    expect(element).toContainElement(host)
    expect(getByRole('button', { name: 'Back' })).toBeInTheDocument()
  })
})

// The two ways a browser can report positions once the page has moved up under the keyboard.
// 'layout': rects are measured from the layout viewport, so they do not include the visual
// viewport's own offset (Chrome for Android, and the specification).
// 'visual': rects are measured from what the person sees, and offsetTop reports the same move
// again (inferred from a recording of an iPhone, where the bar moved down twice as far).
type Rects = 'layout' | 'visual'

/**
 * A page where the bar's natural place is `natural` px below the top of the document, the window has
 * scrolled `scrollY` and the visual viewport has moved `moved` px further. Rects, offsetTop and
 * pageTop are what that kind of browser would report.
 */
function stubPage(rects: Rects, { scrollY = 0, moved = 0, scale = 1, natural = 71, scrollAreaTop, keyboard = true, visible = ABOVE_KEYBOARD }: { scrollY?: number; moved?: number; scale?: number; natural?: number; scrollAreaTop?: number; keyboard?: boolean; visible?: number } = {}) {
  const state = { scrollY, moved, scale, keyboard }
  // Where the rects are measured from, in document coordinates.
  const origin = () => (rects === 'layout' ? state.scrollY : state.scrollY + state.moved)
  const listeners = new Map<string, Set<Listener>>()
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      get scale() { return state.scale },
      get height() { return state.keyboard ? visible : PAGE_HEIGHT },
      get offsetTop() { return state.moved },
      get pageTop() { return state.scrollY + state.moved },
      addEventListener: (name: string, listener: Listener) => {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name)!.add(listener)
      },
      removeEventListener: (name: string, listener: Listener) => { listeners.get(name)?.delete(listener) },
    },
  })
  document.documentElement.getBoundingClientRect = () => rectAt(-origin())
  const mounted = mount('pinned-sticky', scrollAreaTop === undefined ? {} : { scrollAreaTop })
  const { element } = mounted
  element.getBoundingClientRect = () => {
    const shift = Number(/translateY\((\d+)px\)/.exec(element.style.transform)?.[1] ?? 0)
    return rectAt(natural - origin() + shift)
  }
  const scrollArea = element.closest<HTMLElement>('div[style*="overflow-y"]')
  if (scrollArea && scrollAreaTop !== undefined) scrollArea.getBoundingClientRect = () => rectAt(scrollAreaTop - origin())
  const fire = () => act(() => listeners.get('scroll')?.forEach((listener) => listener()))
  fire()
  return { ...mounted, state, fire, seenTop: () => element.getBoundingClientRect().top + origin() - state.scrollY - state.moved }
}

describe.each<Rects>(['layout', 'visual'])('NoteBar where rects are measured from the %s viewport', (rects) => {
  afterEach(() => { Reflect.deleteProperty(document.documentElement, 'getBoundingClientRect') })

  it('stays at the top of what can be seen with the keyboard open', () => {
    // The numbers of the settled frame of the iPhone recording: the page moved 256 px, the bar rests 71 px down.
    const { element, seenTop } = stubPage(rects, { moved: 256, scrollAreaTop: 48 })
    expect(element.style.transform).toBe('translateY(185px)')
    expect(seenTop()).toBe(0)
  })

  it('stays there when the window has scrolled too', () => {
    const { element, seenTop } = stubPage(rects, { scrollY: 120, moved: 80 })
    expect(element.style.transform).toBe('translateY(129px)')
    expect(seenTop()).toBe(0)
  })

  it('follows the page back and forth, and lets go when the keyboard closes', () => {
    const { element, state, fire } = stubPage(rects, { moved: 256 })
    fire()
    fire()
    expect(element.style.transform).toBe('translateY(185px)')
    state.moved = 40
    fire()
    expect(element.style.transform).toBe('')
    state.moved = 200
    fire()
    expect(element.style.transform).toBe('translateY(129px)')
    state.keyboard = false
    fire()
    expect(element.style.transform).toBe('')
  })

  it.each([
    ['the visible part moved', { moved: 200 }],
    ['the window scrolled', { scrollY: 200 }],
  ])('moves nothing when a short note is dragged with the keyboard closed: %s', (_, drag) => {
    // The header, the bar, the notebook row and the text move as one page and spring back together.
    const { element } = stubPage(rects, { ...drag, keyboard: false, scrollAreaTop: 48 })
    expect(element.style.transform).toBe('')
  })

  it('moves nothing when text is scrolled inside the note box, with the keyboard open or closed', () => {
    // The box is its own scroll area under the bar: its scroll events reach the bar's listener, and nothing has moved.
    const box = document.createElement('div')
    document.body.append(box)
    const { element, state } = stubPage(rects, { keyboard: false, scrollAreaTop: 48 })
    for (const keyboard of [false, true]) {
      state.keyboard = keyboard
      act(() => { box.dispatchEvent(new Event('scroll')) })
      expect(element.style.transform).toBe('')
    }
    box.remove()
  })

  it('keeps its place when text is scrolled inside the note box on a moved page', () => {
    const box = document.createElement('div')
    document.body.append(box)
    const { element } = stubPage(rects, { moved: 256, scrollAreaTop: 48 })
    act(() => { box.dispatchEvent(new Event('scroll')) })
    expect(element.style.transform).toBe('translateY(185px)')
    box.remove()
  })

  it('moves nothing while the page is at rest with the keyboard closed', () => {
    const { element } = stubPage(rects, { keyboard: false, scrollAreaTop: 48 })
    expect(element.style.transform).toBe('')
  })

  it('holds the bar at the top of its scroll area at the end of a long note, keyboard closed and the page dragged', () => {
    const { element } = stubPage(rects, { keyboard: false, moved: 200, natural: -100, scrollAreaTop: 48 })
    expect(element.style.transform).toBe('translateY(148px)')
  })

  it('holds the bar at the top of its scroll area when the end of a long note has scrolled past', () => {
    // The column has left: the bar's natural place is above the scroll area's top edge.
    const { element } = stubPage(rects, { natural: -100, scrollAreaTop: 48 })
    expect(element.style.transform).toBe('translateY(148px)')
  })

  it('holds the bar at the top of the view at the end of a long note with the keyboard open', () => {
    const { element, seenTop } = stubPage(rects, { moved: 259, natural: -100, scrollAreaTop: 48 })
    expect(element.style.transform).toBe('translateY(359px)')
    expect(seenTop()).toBe(0)
  })

  it('does not move alone in WebKit, where the whole note is fitted above the keyboard', () => {
    // Moved alone it covers the notebook row under it: an iPhone moved the page 124 px, the row sits 121 px down.
    vi.stubGlobal('GestureEvent', class {})
    vi.stubGlobal('scrollTo', vi.fn())
    vi.useFakeTimers()
    try {
      const { element, state, fire } = stubPage(rects, { moved: 124, scrollAreaTop: 48, visible: 290 })
      renderHook(() => useNoteAboveKeyboard(true))
      fire()
      expect(element.style.transform).toBe('')
      // Nor when the page does not go back: the note stays fitted (visible-area.ts).
      for (let i = 0; i < 10; i += 1) {
        act(() => { vi.advanceTimersByTime(110) })
        fire()
      }
      expect(element.style.transform).toBe('')
      state.keyboard = false
      fire()
      expect(element.style.transform).toBe('')
    } finally {
      delete document.documentElement.dataset.noteFit
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('leaves the bar alone while the page is pinch zoomed', () => {
    const { element } = stubPage(rects, { moved: 256, scale: 2 })
    expect(element.style.transform).toBe('')
  })
})

describe('NoteRowSlot', () => {
  it('holds the notebook row\'s host just above the bar, and takes it back out on unmount', () => {
    const host = document.createElement('div')
    const { getByTestId, unmount } = render(<NoteRowSlot host={host} />)
    expect(getByTestId('note-row-slot')).toContainElement(host)
    // The slot adds no box of its own: the host is the page column's own flex child.
    expect(getByTestId('note-row-slot')).toHaveClass('contents')
    unmount()
    // Taken out of the slot, not only left in a slot that is gone: the page reuses the host for the next note.
    expect(host.parentElement).toBeNull()
  })

  it('draws nothing while there is no host', () => {
    const { getByTestId } = render(<NoteRowSlot host={null} />)
    expect(getByTestId('note-row-slot')).toBeEmptyDOMElement()
  })
})

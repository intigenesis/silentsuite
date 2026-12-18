import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoteBar, NoteRowSlot, type OnePaneBar } from '../NoteBar'

// jsdom lays nothing out, so the test says where the bar would sit without a shift and how the
// visual viewport has been panned, as Chrome for Android reports it with the keyboard open.
const NATURAL_TOP = 60

type Listener = () => void

function stubViewport(state: { offsetTop: number; scale: number }) {
  const listeners = new Map<string, Set<Listener>>()
  const viewport = {
    get offsetTop() { return state.offsetTop },
    get scale() { return state.scale },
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
    const state = { offsetTop: 0, scale: 1 }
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

  it('clears the shift when the keyboard goes', () => {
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

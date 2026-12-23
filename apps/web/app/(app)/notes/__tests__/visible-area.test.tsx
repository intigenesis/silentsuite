import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteFitsAboveKeyboard, onNoteFit, useNoteAboveKeyboard } from '../visible-area'

// jsdom lays nothing out and has no keyboard, so each test states what Safari would report. The
// heights are those of an iPhone 393 px wide: a page of 694 px, of which about 391 px stay above the keyboard.
const PAGE = 694
const ABOVE_KEYBOARD = 391

type State = { height: number; moved: number; scale: number }
type Listener = () => void

const root = document.documentElement
let state: State
let listeners: Map<string, Set<Listener>>
let scrollTo: ReturnType<typeof vi.fn>

const fire = (name: 'resize' | 'scroll') => act(() => listeners.get(name)?.forEach((listener) => listener()))
const listenerCount = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0)
const fitHeight = () => root.style.getPropertyValue('--note-fit-height')

beforeEach(() => {
  vi.useFakeTimers()
  state = { height: PAGE, moved: 0, scale: 1 }
  listeners = new Map()
  // By default the browser does as it is told: the page goes back to its top.
  scrollTo = vi.fn(() => { state.moved = 0 })
  vi.stubGlobal('GestureEvent', class {})
  vi.stubGlobal('scrollTo', scrollTo)
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: PAGE })
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      get height() { return state.height },
      get offsetTop() { return state.moved },
      get pageTop() { return state.moved },
      get scale() { return state.scale },
      addEventListener: (name: string, listener: Listener) => {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name)!.add(listener)
      },
      removeEventListener: (name: string, listener: Listener) => { listeners.get(name)?.delete(listener) },
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, 'visualViewport')
})

const openKeyboard = (moved = 0) => {
  state.height = ABOVE_KEYBOARD
  state.moved = moved
  fire('resize')
}

describe('useNoteAboveKeyboard', () => {
  it('makes the page as tall as what is left above the keyboard, and lets go when it closes', () => {
    renderHook(() => useNoteAboveKeyboard(true))
    expect(root.dataset.noteFit).toBeUndefined()
    openKeyboard()
    expect(root.dataset.noteFit).toBe('on')
    expect(fitHeight()).toBe('391px')
    // The row of word suggestions comes and goes.
    state.height = 364.5
    fire('resize')
    expect(fitHeight()).toBe('364px')
    state.height = PAGE
    fire('resize')
    expect(root.dataset.noteFit).toBeUndefined()
    expect(fitHeight()).toBe('')
  })

  it('fits a note opened while the keyboard is already up', () => {
    state.height = ABOVE_KEYBOARD
    renderHook(() => useNoteAboveKeyboard(true))
    expect(root.dataset.noteFit).toBe('on')
  })

  it('puts the page back when Safari has moved it', () => {
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard(124)
    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    fire('scroll')
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })

  it('looks again after the last event, when the page moved without one', () => {
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard()
    state.moved = 124
    act(() => { vi.advanceTimersByTime(200) })
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })

  it('leaves the page to a finger that is dragging it, and puts it back afterwards', () => {
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard()
    act(() => { document.dispatchEvent(new Event('touchstart')) })
    state.moved = 80
    fire('scroll')
    expect(scrollTo).not.toHaveBeenCalled()
    act(() => { document.dispatchEvent(new Event('touchend')) })
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })

  it('leaves the page to a field in a dialog over the note, and puts it back once the dialog is gone', () => {
    const dialog = document.createElement('div')
    dialog.setAttribute('aria-modal', 'true')
    const field = document.createElement('input')
    dialog.append(field)
    document.body.append(dialog)
    try {
      renderHook(() => useNoteAboveKeyboard(true))
      field.focus()
      // Safari moved the page to show the field above the keyboard.
      openKeyboard(90)
      act(() => { vi.advanceTimersByTime(600) })
      expect(scrollTo).not.toHaveBeenCalled()
      dialog.remove()
      fire('scroll')
      expect(scrollTo).toHaveBeenCalledTimes(1)
    } finally {
      dialog.remove()
    }
  })

  it('stops trying when the page does not go back, and keeps the note fitted', () => {
    scrollTo.mockImplementation(() => {})
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard(124)
    for (let i = 0; i < 50; i += 1) {
      act(() => { vi.advanceTimersByTime(110) })
      fire('scroll')
    }
    expect(scrollTo).toHaveBeenCalledTimes(5)
    expect(root.dataset.noteFit).toBe('on')
    expect(fitHeight()).toBe('391px')
    expect(noteFitsAboveKeyboard(window.visualViewport!)).toBe(true)
  })

  it.each([
    ['types', () => { document.dispatchEvent(new Event('beforeinput')); fire('scroll') }],
    ['touches the page', () => act(() => {
      document.dispatchEvent(new Event('touchstart'))
      document.dispatchEvent(new Event('touchend'))
    })],
  ])('tries again once the person %s', (_, doIt) => {
    scrollTo.mockImplementation(() => {})
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard(124)
    for (let i = 0; i < 10; i += 1) fire('scroll')
    expect(scrollTo).toHaveBeenCalledTimes(5)
    doIt()
    expect(scrollTo).toHaveBeenCalledTimes(6)
  })

  it('goes on while each try brings the page nearer', () => {
    scrollTo.mockImplementation(() => { state.moved -= 10 })
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard(124)
    for (let i = 0; i < 20; i += 1) fire('scroll')
    expect(scrollTo).toHaveBeenCalledTimes(13)
    expect(state.moved).toBeLessThanOrEqual(0)
  })

  it('puts the page back each time Safari moves it, however often', () => {
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard()
    for (let i = 0; i < 50; i += 1) {
      act(() => { vi.advanceTimersByTime(110) })
      state.moved = 47
      fire('scroll')
      fire('scroll')
    }
    expect(scrollTo).toHaveBeenCalledTimes(50)
    expect(root.dataset.noteFit).toBe('on')
  })

  it('keeps the note fitted while the page goes on moving after a finger scroll', () => {
    scrollTo.mockImplementation(() => {})
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard()
    act(() => {
      document.dispatchEvent(new Event('touchstart'))
      document.dispatchEvent(new Event('touchend'))
    })
    state.moved = 60
    for (let passed = 0; passed < 1000; passed += 16) {
      fire('scroll')
      act(() => { vi.advanceTimersByTime(16) })
    }
    expect(root.dataset.noteFit).toBe('on')
    expect(fitHeight()).toBe('391px')
  })

  it('looks when the page scrolls or the window changes its size, but not when the text scrolls', () => {
    const text = document.createElement('div')
    text.className = 'cm-scroller'
    document.body.append(text)
    try {
      renderHook(() => useNoteAboveKeyboard(true))
      openKeyboard()
      act(() => { vi.advanceTimersByTime(600) })
      state.moved = 30
      text.dispatchEvent(new Event('scroll'))
      act(() => { vi.advanceTimersByTime(600) })
      expect(scrollTo).not.toHaveBeenCalled()
      document.dispatchEvent(new Event('scroll'))
      expect(scrollTo).toHaveBeenCalledTimes(1)
      state.moved = 30
      window.dispatchEvent(new Event('resize'))
      expect(scrollTo).toHaveBeenCalledTimes(2)
    } finally {
      text.remove()
    }
  })

  it('tells when the note is fitted and when its height changes, and at no other time', () => {
    const listener = vi.fn()
    const stop = onNoteFit(listener)
    renderHook(() => useNoteAboveKeyboard(true))
    openKeyboard()
    expect(listener.mock.calls).toEqual([[Infinity]])
    fire('resize')
    fire('scroll')
    expect(listener).toHaveBeenCalledTimes(1)
    state.height = 364
    fire('resize')
    expect(listener.mock.calls).toEqual([[Infinity], [27]])
    stop()
    state.height = ABOVE_KEYBOARD
    fire('resize')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['no note is open on a phone', () => {}, false],
    ['the browser is not WebKit, as Chrome for Android', () => { vi.unstubAllGlobals(); Reflect.deleteProperty(window, 'GestureEvent') }, true],
    ['the page is pinch zoomed', () => { state.scale = 2 }, true],
    ['only the shortcut bar of a hardware keyboard shows', () => { state.height = PAGE - 55 }, true],
    ['the keyboard is closed and the page is dragged', () => { state.height = PAGE; state.moved = 200 }, true],
  ])('does nothing while %s', (_, arrange, active) => {
    state.height = ABOVE_KEYBOARD
    arrange()
    renderHook(() => useNoteAboveKeyboard(active))
    fire('resize')
    fire('scroll')
    expect(root.dataset.noteFit).toBeUndefined()
    expect(fitHeight()).toBe('')
    expect(scrollTo).not.toHaveBeenCalled()
  })

  // 667 px across, so the note fills the screen, as it does upright.
  it('leaves the page to Safari on a small iPhone held sideways, and fits the note once it is upright', () => {
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 325 })
    state.height = 325
    renderHook(() => useNoteAboveKeyboard(true))
    state.height = 125
    state.moved = 90
    fire('resize')
    fire('scroll')
    expect(noteFitsAboveKeyboard(window.visualViewport!)).toBe(false)
    expect(root.dataset.noteFit).toBeUndefined()
    expect(fitHeight()).toBe('')
    expect(scrollTo).not.toHaveBeenCalled()
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: PAGE })
    openKeyboard()
    expect(fitHeight()).toBe('391px')
  })

  // The title bar was measured over the caret at up to 200 px.
  it.each([[200, ''], [219, ''], [220, '220px']])('with %i px above the keyboard, sets the height "%s"', (height, expected) => {
    renderHook(() => useNoteAboveKeyboard(true))
    state.height = height
    fire('resize')
    expect(fitHeight()).toBe(expected)
    expect(noteFitsAboveKeyboard(window.visualViewport!)).toBe(expected !== '')
  })

  it('leaves nothing behind when the note closes with the keyboard up', () => {
    const { rerender } = renderHook(({ active }) => useNoteAboveKeyboard(active), { initialProps: { active: true } })
    openKeyboard()
    rerender({ active: false })
    expect(root.dataset.noteFit).toBeUndefined()
    expect(fitHeight()).toBe('')
    expect(listenerCount()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  // Each look at the page sets two timers for the later ones, so a listener left on the page shows as timers.
  it.each([
    ['the window changes its size', () => window.dispatchEvent(new Event('resize'))],
    ['the page scrolls', () => document.dispatchEvent(new Event('scroll'))],
  ])('no longer looks when %s once the note is closed', (_, happen) => {
    const { rerender } = renderHook(({ active }) => useNoteAboveKeyboard(active), { initialProps: { active: true } })
    openKeyboard()
    act(() => { vi.advanceTimersByTime(600) })
    expect(vi.getTimerCount()).toBe(0)
    happen()
    expect(vi.getTimerCount()).toBe(2)
    rerender({ active: false })
    expect(vi.getTimerCount()).toBe(0)
    happen()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the page while a note is fitted (globals.css)', () => {
  // jsdom knows neither property, so the rules are pinned. Swiped on an iPhone: with them the page stayed in its place.
  const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')
  const fitted = 'html[data-note-fit="on"]:not(:has([aria-modal="true"]))'

  it('is not moved by a finger outside the text', () => {
    const places = ['', ' body', ' #main-content', ' textarea[data-note-title]'].map((place) => fitted + place)
    expect(css).toContain(`${places.join(',\n')} {\n  touch-action: pinch-zoom;\n}`)
  })

  it('is not moved from the end of the text, also when the text fits its box', () => {
    expect(css).toContain(`${fitted} .cm-scroller {\n  overscroll-behavior: contain;\n}`)
    expect(css).toContain(`${fitted} .cm-content {\n  min-height: calc(100% + 1px);\n}`)
  })

  it('has no such rule without a fitted note', () => {
    expect(css.match(/(touch-action|overscroll-behavior):/g)).toHaveLength(2)
  })
})

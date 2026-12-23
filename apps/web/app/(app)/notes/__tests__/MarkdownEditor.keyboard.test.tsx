import { render, renderHook } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MarkdownEditor, revealCaretAboveKeyboard } from '../MarkdownEditor'
import { useNoteAboveKeyboard } from '../visible-area'

// jsdom lays nothing out, so each test states the visible part of the screen and where the caret is.
// On a 320 x 568 phone the layout viewport stays 439 tall when the keyboard opens and the visual
// viewport shrinks to 180, as measured on Chrome for Android. More is left above an iPhone's keyboard.
function mount({ keyboard = true, visible = 180, scale = 1, caret = { top: 300, bottom: 320 } as { top: number; bottom: number } | null, offsetTop = 0, focused = true, bar = 0, barBottom = 0 } = {}) {
  const viewport = {
    scale,
    offsetTop,
    // The window itself is not scrolled in these tests.
    pageTop: offsetTop,
    height: keyboard ? visible : 439,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  vi.stubGlobal('visualViewport', viewport)
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 439 })

  if (bar) {
    const element = document.createElement('div')
    element.setAttribute('data-pinned-bar', '')
    element.style.position = 'sticky'
    Object.defineProperty(element, 'offsetHeight', { value: bar })
    // Where the bar ends on screen: at the top of what can be seen, unless the test says it sits lower.
    const bottom = barBottom || offsetTop + bar
    element.getBoundingClientRect = () => ({ top: bottom - bar, bottom, left: 0, right: 0, width: 0, height: bar, x: 0, y: bottom - bar, toJSON: () => ({}) }) as DOMRect
    document.body.append(element)
  }

  const { container, unmount } = render(<MarkdownEditor value="Hello" onChange={() => {}} ariaLabel="Note body" />)
  const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)!
  view.contentDOM.tabIndex = 0
  if (focused) view.contentDOM.focus()
  view.coordsAtPos = () => (caret ? { left: 0, right: 0, ...caret } : null)
  const cursor = document.createElement('div')
  cursor.className = 'cm-cursor cm-cursor-primary'
  const scrollIntoView = vi.fn()
  cursor.scrollIntoView = scrollIntoView
  view.dom.append(cursor)
  return { view, cursor, scrollIntoView, viewport, unmount }
}

beforeEach(() => {
  document.querySelectorAll('[data-pinned-bar]').forEach((element) => element.remove())
})

afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window, 'visualViewport')
})

describe('MarkdownEditor with the on-screen keyboard open', () => {
  it('brings a caret hidden behind the keyboard into view, with room under it', () => {
    const { view, cursor, scrollIntoView } = mount()
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(cursor.style.scrollMarginBottom).toBe('12px')
    expect(cursor.style.scrollMarginTop).toBe('8px')
  })

  it('moves nothing when the caret is already in view', () => {
    const { view, scrollIntoView } = mount({ caret: { top: 100, bottom: 120 } })
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('counts the part below the visible bottom as hidden, with 8px kept clear', () => {
    const edge = mount({ caret: { top: 150, bottom: 172 } })
    revealCaretAboveKeyboard(edge.view)
    expect(edge.scrollIntoView).not.toHaveBeenCalled()
    const over = mount({ caret: { top: 155, bottom: 173 } })
    revealCaretAboveKeyboard(over.view)
    expect(over.scrollIntoView).toHaveBeenCalled()
  })

  it('works from where the visual viewport has been panned to', () => {
    const { view, scrollIntoView } = mount({ offsetTop: 160, caret: { top: 300, bottom: 320 } })
    revealCaretAboveKeyboard(view)
    // The visible part is 160 to 340 now, and the caret is in it.
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('keeps the caret out from under the bar pinned at the top', () => {
    const { view, cursor, scrollIntoView } = mount({ offsetTop: 160, bar: 49, caret: { top: 170, bottom: 190 } })
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(cursor.style.scrollMarginTop).toBe('57px')
  })

  it('keeps the caret out from under a bar that sits below the header, not at the top of the view', () => {
    // Not panned, a 56 px header above a 49 px bar: the bar covers 56 to 105.
    const { view, scrollIntoView } = mount({ offsetTop: 0, bar: 49, barBottom: 105, caret: { top: 60, bottom: 80 } })
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).toHaveBeenCalled()
  })

  describe('in WebKit, where the note is fitted above the keyboard', () => {
    beforeEach(() => { vi.stubGlobal('GestureEvent', class {}) })
    const boxAt = (view: EditorView, top: number, bottom: number) => {
      view.scrollDOM.getBoundingClientRect = () => ({ top, bottom }) as DOMRect
    }

    it('scrolls the text box, not the page, to a caret the shorter box left out', () => {
      const { view, scrollIntoView } = mount({ visible: 290, caret: { top: 300, bottom: 320 } })
      renderHook(() => useNoteAboveKeyboard(true))
      boxAt(view, 100, 170)
      const dispatch = vi.spyOn(view, 'dispatch')
      revealCaretAboveKeyboard(view, Infinity)
      expect(scrollIntoView).not.toHaveBeenCalled()
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch.mock.calls[0]![0]).toHaveProperty('effects')
    })

    it.each([
      ['follows a caret the shorter box has just cut off', { top: 170, bottom: 190 }, 1],
      ['leaves the text where the person scrolled it, past the caret', { top: -400, bottom: -380 }, 0],
      ['leaves the text where the person scrolled it, before the caret', { top: 600, bottom: 620 }, 0],
    ])('%s', (_, caret, expected) => {
      const frames: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
      const runFrames = () => frames.splice(0).forEach((callback) => callback(0))
      const { view, viewport } = mount({ visible: 290, caret })
      renderHook(() => useNoteAboveKeyboard(true))
      boxAt(view, 100, 170)
      runFrames()
      const dispatch = vi.spyOn(view, 'dispatch')
      const scrolls = () => dispatch.mock.calls.filter(([spec]) => spec && 'effects' in (spec as object)).length
      const resize = () => viewport.addEventListener.mock.calls.filter(([name]) => name === 'resize').forEach(([, listener]) => (listener as () => void)())
      // Safari reports a new size without one, and the focus or the text can change too.
      resize()
      view.dispatch({ selection: { anchor: 2 } })
      runFrames()
      expect(scrolls()).toBe(0)
      // From 290 px to 260: the box ended at 200 before.
      viewport.height = 260
      resize()
      runFrames()
      expect(scrolls()).toBe(expected)
    })

    it('moves nothing when the caret is inside the box', () => {
      const { view, scrollIntoView } = mount({ visible: 290, caret: { top: 110, bottom: 130 } })
      renderHook(() => useNoteAboveKeyboard(true))
      boxAt(view, 100, 170)
      const dispatch = vi.spyOn(view, 'dispatch')
      revealCaretAboveKeyboard(view, Infinity)
      expect(scrollIntoView).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
    })

    it('takes back the room for the bottom nav under the text', () => {
      render(<MarkdownEditor value="Hello" onChange={() => {}} ariaLabel="Note body" />)
      // At the top level: inside an at-rule the editor's own class is not put in, and browsers drop the rule.
      const rules = [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])].flatMap((sheet) => [...sheet.cssRules])
      const fitted = rules.filter((rule): rule is CSSStyleRule => (
        'selectorText' in rule && /^\[data-note-fit="?on"?\] \.\S+ \.cm-content$/.test((rule as CSSStyleRule).selectorText)
      ))
      expect(fitted.map((rule) => rule.style.getPropertyValue('padding-bottom'))).toEqual(['0.75rem'])
    })

    it('still brings the caret above the keyboard beside the list, where the note is not fitted', () => {
      // An iPad, or an iPhone held sideways: the box goes on behind the keyboard, so inside the box is not in view.
      const { view, scrollIntoView } = mount({ visible: 290, caret: { top: 300, bottom: 320 } })
      renderHook(() => useNoteAboveKeyboard(false))
      boxAt(view, 100, 430)
      revealCaretAboveKeyboard(view)
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    })
  })

  describe('where rects are measured from what the person sees, as on an iPhone', () => {
    // The page moved up 160 px: offsetTop and pageTop say so, and the rects already include it.
    beforeEach(() => { document.documentElement.getBoundingClientRect = () => ({ top: -160 }) as DOMRect })
    afterEach(() => { Reflect.deleteProperty(document.documentElement, 'getBoundingClientRect') })

    it('brings a caret behind the keyboard into view', () => {
      // 180 px can be seen, from 0: the caret is under the keyboard, not inside 160 to 340.
      const { view, scrollIntoView } = mount({ offsetTop: 160, caret: { top: 200, bottom: 220 } })
      revealCaretAboveKeyboard(view)
      expect(scrollIntoView).toHaveBeenCalled()
    })

    it('leaves a caret in view alone', () => {
      const { view, scrollIntoView } = mount({ offsetTop: 160, caret: { top: 100, bottom: 120 } })
      revealCaretAboveKeyboard(view)
      expect(scrollIntoView).not.toHaveBeenCalled()
    })

    it('keeps the caret out from under the pinned bar, and leaves one just below it alone', () => {
      // The bar covers 0 to 49.
      const under = mount({ offsetTop: 160, bar: 49, barBottom: 49, caret: { top: 20, bottom: 40 } })
      revealCaretAboveKeyboard(under.view)
      expect(under.scrollIntoView).toHaveBeenCalled()
      const below = mount({ offsetTop: 160, bar: 49, barBottom: 49, caret: { top: 60, bottom: 80 } })
      revealCaretAboveKeyboard(below.view)
      expect(below.scrollIntoView).not.toHaveBeenCalled()
    })
  })

  it('scrolls to the main cursor when a secondary one comes first', () => {
    const { view, cursor, scrollIntoView } = mount({ caret: { top: 430, bottom: 450 } })
    const secondary = document.createElement('div')
    secondary.className = 'cm-cursor cm-cursor-secondary'
    const other = vi.fn()
    secondary.scrollIntoView = other
    view.dom.insertBefore(secondary, cursor)
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).toHaveBeenCalled()
    expect(other).not.toHaveBeenCalled()
  })

  it('ignores a bar that is not pinned', () => {
    const { view, scrollIntoView } = mount({ bar: 0, caret: { top: 10, bottom: 30 } })
    const element = document.createElement('div')
    element.setAttribute('data-pinned-bar', '')
    element.style.position = 'relative'
    Object.defineProperty(element, 'offsetHeight', { value: 80 })
    element.getBoundingClientRect = () => ({ top: 0, bottom: 80, left: 0, right: 0, width: 0, height: 80, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    document.body.append(element)
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('does not take a horizontal scrollbar for a keyboard', () => {
    // A desktop window 15px of whose height is a scrollbar: innerHeight counts it, the visual viewport does not.
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 424 })
    try {
      const { view, viewport, scrollIntoView } = mount({ keyboard: false, caret: { top: 430, bottom: 450 } })
      viewport.height = 424
      revealCaretAboveKeyboard(view)
      expect(scrollIntoView).not.toHaveBeenCalled()
    } finally {
      Reflect.deleteProperty(document.documentElement, 'clientHeight')
    }
  })

  it('moves nothing without a keyboard, while zoomed, without focus, or without a caret on screen', () => {
    // Each caret would need a lift where the keyboard is up: it is past the bottom of what can be seen.
    const hidden = { top: 430, bottom: 450 }
    for (const options of [{ keyboard: false, caret: hidden }, { scale: 2, caret: hidden }, { focused: false, caret: hidden }, { caret: null }]) {
      const { view, scrollIntoView } = mount(options)
      revealCaretAboveKeyboard(view)
      expect(scrollIntoView).not.toHaveBeenCalled()
    }
  })

  it('does nothing where the browser has no visual viewport', () => {
    const { view, scrollIntoView } = mount()
    Reflect.deleteProperty(window, 'visualViewport')
    revealCaretAboveKeyboard(view)
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('reveals the caret after a selection change, and after the keyboard opens', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const { view, scrollIntoView, viewport } = mount()
    frames.length = 0
    view.dispatch({ selection: { anchor: 3 } })
    expect(frames).toHaveLength(1)
    frames.shift()!(0)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    const resize = viewport.addEventListener.mock.calls.find(([name]) => name === 'resize')?.[1] as () => void
    resize()
    frames.shift()!(0)
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
  })

  it('lets go of the viewport when the editor goes', () => {
    const { viewport, unmount } = mount()
    const added = viewport.addEventListener.mock.calls.find(([name]) => name === 'resize')?.[1]
    expect(added).toBeTypeOf('function')
    unmount()
    expect(viewport.removeEventListener).toHaveBeenCalledWith('resize', added)
  })
})

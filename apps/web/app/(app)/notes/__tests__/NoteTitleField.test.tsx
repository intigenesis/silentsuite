import { useRef, useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoteTitleField } from '../NoteTitleField'

function Harness({ initial = 'A title that is long enough to wrap onto more lines' }: { initial?: string }) {
  const fieldRef = useRef<HTMLTextAreaElement | null>(null)
  const [value, setValue] = useState(initial)
  return <NoteTitleField fieldRef={fieldRef} value={value} readOnly={false} label="Note title" placeholder="Title" onValueChange={setValue} />
}

const titleBox = () => screen.getByRole('textbox', { name: 'Note title' }) as HTMLTextAreaElement

// jsdom lays nothing out, so the test says how tall the text is.
function stubScrollHeight(field: HTMLTextAreaElement, initial: number) {
  const state = { height: initial }
  Object.defineProperty(field, 'scrollHeight', { configurable: true, get: () => state.height })
  return state
}

describe('NoteTitleField', () => {
  it('keeps runs of spaces and the ellipsis in the closed title', () => {
    const spaced = `x${' '.repeat(10)}y`
    render(<Harness initial={spaced} />)
    const mirror = titleBox().parentElement!.querySelector('span[aria-hidden="true"]')!
    // jsdom lays nothing out: the classes are what a browser draws from. `truncate` is nowrap, which folds a run of spaces into one.
    expect(mirror).toHaveClass('whitespace-pre', 'overflow-hidden', 'text-ellipsis')
    expect(mirror).not.toHaveClass('truncate')
    expect(mirror.textContent).toBe(spaced)
  })

  it('draws a title that arrived with line breaks on one line in the closed view', () => {
    // Other clients can write a title with line breaks; `whitespace-pre` would keep them and grow the mirror over the rows below.
    render(<Harness initial={'First\nSecond'} />)
    const mirror = titleBox().parentElement!.querySelector('span[aria-hidden="true"]')!
    expect(mirror).toHaveClass('whitespace-pre')
    expect(mirror.textContent).toBe('First Second')
    expect(mirror.textContent).not.toMatch(/[\r\n]/)
  })

  it('closes the title when a keyboard sends Done only as a line break', () => {
    render(<Harness />)
    const field = titleBox()
    act(() => field.focus())
    expect(field).toHaveClass('z-30')
    // Some Android keyboards send Done as keydown 229 (which the key handler leaves to the input method) and a beforeinput line break.
    const keydown = new KeyboardEvent('keydown', { keyCode: 229, bubbles: true, cancelable: true })
    act(() => { field.dispatchEvent(keydown) })
    expect(field).toHaveClass('z-30')
    const lineBreak = new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true })
    act(() => { field.dispatchEvent(lineBreak) })
    expect(lineBreak.defaultPrevented).toBe(true)
    expect(field).not.toHaveClass('z-30')
    expect(field).toHaveFocus()
    expect(field).toHaveValue('A title that is long enough to wrap onto more lines')
    // Typing opens it again, as after Enter.
    fireEvent.change(field, { target: { value: 'A title that is long enough to wrap onto more lines!' } })
    expect(field).toHaveClass('z-30')
    // A break on a title that is already folded is refused too and changes nothing else.
    act(() => { field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true })) })
    expect(field).not.toHaveClass('z-30')
    const folded = new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true })
    act(() => { field.dispatchEvent(folded) })
    expect(folded.defaultPrevented).toBe(true)
    expect(field).not.toHaveClass('z-30')
    expect(field).toHaveFocus()
  })

  it('refits the open title after a resize that changes only the width', () => {
    render(<Harness />)
    const field = titleBox()
    const text = stubScrollHeight(field, 56)
    act(() => field.focus())
    expect(field.style.height).toBe('56px')
    // The window gets narrower: the same title needs more lines, and nothing else about the field changed.
    text.height = 84
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(field.style.height).toBe('84px')
    // And wider again.
    text.height = 56
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(field.style.height).toBe('56px')
  })

  describe('room above the bottom navigation', () => {
    afterEach(() => {
      vi.restoreAllMocks()
      delete (window as { visualViewport?: unknown }).visualViewport
      document.querySelectorAll('.bottom-nav-safe').forEach((nav) => nav.remove())
    })

    // jsdom lays nothing out: the viewport, the field and the nav are stubbed with the rects a phone would report.
    function openWithRoom({ viewportHeight, navTop, navHeight, moved = 0 }: { viewportHeight: number; navTop: number; navHeight: number; moved?: number }) {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: { offsetTop: moved, pageTop: moved, height: viewportHeight, addEventListener: () => {}, removeEventListener: () => {} },
      })
      const nav = document.createElement('nav')
      nav.className = 'bottom-nav-safe'
      nav.getBoundingClientRect = () => ({ top: navTop, height: navHeight, bottom: navTop + navHeight, left: 0, right: 0, width: 0, x: 0, y: navTop, toJSON: () => ({}) })
      document.body.appendChild(nav)
      render(<Harness />)
      const field = titleBox()
      field.getBoundingClientRect = () => ({ top: 100, height: 40, bottom: 140, left: 0, right: 0, width: 0, x: 0, y: 100, toJSON: () => ({}) })
      act(() => field.focus())
      return field
    }

    it('stops the open title 12 px above the nav when the nav is the lowest edge', () => {
      expect(openWithRoom({ viewportHeight: 800, navTop: 700, navHeight: 64 }).style.maxHeight).toBe('588px')
    })

    it('stops at the keyboard when the keyboard is higher than the nav', () => {
      expect(openWithRoom({ viewportHeight: 500, navTop: 700, navHeight: 64 }).style.maxHeight).toBe('388px')
    })

    it('stops at the keyboard on a moved page whose rects already include the move, as on an iPhone', () => {
      document.documentElement.getBoundingClientRect = () => ({ top: -256 }) as DOMRect
      try {
        // 500 px can be seen, from 0, not from 256: the field at 100 has 388 px of room.
        expect(openWithRoom({ viewportHeight: 500, navTop: 700, navHeight: 64, moved: 256 }).style.maxHeight).toBe('388px')
      } finally {
        Reflect.deleteProperty(document.documentElement, 'getBoundingClientRect')
      }
    })

    it('ignores a nav that is not shown', () => {
      expect(openWithRoom({ viewportHeight: 800, navTop: 700, navHeight: 0 }).style.maxHeight).toBe('688px')
    })

    it('follows the field when something moves it down after it opened, with no resize or scroll', () => {
      // A save-failure notice grows the page and the pinned bar (NoteBar) shifts by a transform after
      // the title opened. Neither fires a resize or a scroll event on the window or the visual viewport.
      const frames: FrameRequestCallback[] = []
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback))
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
      const events: string[] = []
      const record = (event: Event) => events.push(event.type)
      for (const name of ['resize', 'scroll']) window.addEventListener(name, record)
      const field = openWithRoom({ viewportHeight: 800, navTop: 700, navHeight: 64 })
      expect(field.style.maxHeight).toBe('588px')
      let top = 100
      field.getBoundingClientRect = () => ({ top, height: 40, bottom: top + 40, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) })
      top = 206
      // The trigger: the field now sits 106 px lower and no event was sent for it.
      expect(field.getBoundingClientRect().top).toBe(206)
      expect(events).toEqual([])
      act(() => { frames.splice(0).forEach((callback) => callback(0)) })
      // The room is what is left between the field's new top and the nav, not the old 588 px that now reaches under it.
      expect(field.style.maxHeight).toBe('482px')
      // The same frame loop keeps watching: a second move is followed too, and a frame with no move changes nothing.
      act(() => { frames.splice(0).forEach((callback) => callback(0)) })
      expect(field.style.maxHeight).toBe('482px')
      top = 150
      act(() => { frames.splice(0).forEach((callback) => callback(0)) })
      expect(field.style.maxHeight).toBe('538px')
      for (const name of ['resize', 'scroll']) window.removeEventListener(name, record)
    })

    it('stops watching for a moved field once it closes', () => {
      const frames: FrameRequestCallback[] = []
      let lastId = 0
      const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { frames.push(callback); return ++lastId })
      const field = openWithRoom({ viewportHeight: 800, navTop: 700, navHeight: 64 })
      // Each frame asks for the next, so the id to cancel is the latest one, not the first.
      act(() => { frames.splice(0).forEach((callback) => callback(0)) })
      act(() => { frames.splice(0).forEach((callback) => callback(0)) })
      expect(lastId).toBe(3)
      act(() => field.blur())
      expect(cancel).toHaveBeenLastCalledWith(3)
      expect(field.style.maxHeight).toBe('')
    })
  })
})

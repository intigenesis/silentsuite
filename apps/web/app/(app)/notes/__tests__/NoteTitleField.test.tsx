import { useRef, useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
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
      delete (window as { visualViewport?: unknown }).visualViewport
      document.querySelectorAll('.bottom-nav-safe').forEach((nav) => nav.remove())
    })

    // jsdom lays nothing out: the viewport, the field and the nav are stubbed with the rects a phone would report.
    function openWithRoom({ viewportHeight, navTop, navHeight }: { viewportHeight: number; navTop: number; navHeight: number }) {
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: { offsetTop: 0, height: viewportHeight, addEventListener: () => {}, removeEventListener: () => {} },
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

    it('ignores a nav that is not shown', () => {
      expect(openWithRoom({ viewportHeight: 800, navTop: 700, navHeight: 0 }).style.maxHeight).toBe('688px')
    })
  })
})

import { useRef, useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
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
})

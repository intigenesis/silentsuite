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

import { act, render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { MarkdownEditor } from '../MarkdownEditor'

// In Chrome on Android, CodeMirror takes text from an EditContext and not from the page. It reads
// the browser when its module loads, so this runs before the imports.
vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',
    configurable: true,
  })
})

let context: ComposingContext

/**
 * An EditContext with a word being composed, as Chrome 133 on Android was measured to behave: each
 * step replaces the composed range, and `updateText` does not move that range.
 */
class ComposingContext extends EventTarget {
  text: string
  selectionStart: number
  selectionEnd: number
  private composed: { from: number; to: number } | null = null

  constructor(init: { text: string; selectionStart: number; selectionEnd: number }) {
    super()
    this.text = init.text
    this.selectionStart = init.selectionStart
    this.selectionEnd = init.selectionEnd
    context = this
  }

  updateText(from: number, to: number, text: string) {
    this.text = this.text.slice(0, from) + text + this.text.slice(to)
  }

  updateSelection(from: number, to: number) {
    this.selectionStart = from
    this.selectionEnd = to
  }

  updateSelectionBounds() {}

  updateCharacterBounds() {}

  compose(word: string) {
    if (!this.composed) {
      this.composed = { from: this.selectionStart, to: this.selectionEnd }
      this.dispatchEvent(new Event('compositionstart'))
    }
    const { from, to } = this.composed
    this.text = this.text.slice(0, from) + word + this.text.slice(to)
    this.composed.to = from + word.length
    this.updateSelection(this.composed.to, this.composed.to)
    this.dispatchEvent(Object.assign(new Event('textupdate'), {
      updateRangeStart: from,
      updateRangeEnd: to,
      text: word,
      selectionStart: this.selectionStart,
      selectionEnd: this.selectionEnd,
    }))
  }

  endComposition() {
    this.composed = null
    this.dispatchEvent(new Event('compositionend'))
  }
}

beforeAll(() => {
  Object.assign(window, { EditContext: ComposingContext })
  // jsdom performs no layout; CodeMirror measures text through these ranges.
  Range.prototype.getClientRects = () => Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect
})

describe('MarkdownEditor with an EditContext', () => {
  // "|" is where the word is composed.
  it.each([
    ['a line added at the end, with text below the word', 'Milk\nCall |\nEggs', 'Milk\nCall |\nEggs\nBread'],
    ['a line added right below the word', 'Milk\nCall |', 'Milk\nCall |\nBread'],
  ])('takes a version that arrives while a word is being composed: %s', (_name, before, after) => {
    const onChange = vi.fn()
    const editor = (value: string) => <MarkdownEditor value={value} onChange={onChange} ariaLabel="Note body" />
    const { container, rerender } = render(editor(before.replaceAll('|', '')))
    const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)!
    act(() => view.dispatch({ selection: { anchor: before.indexOf('|') } }))

    const word = 'Anastasiavill'
    for (let length = 1; length <= 3; length++) act(() => context.compose(word.slice(0, length)))
    expect(view.compositionStarted).toBe(true)
    rerender(editor(after.replaceAll('|', 'Ana')))
    expect(view.compositionStarted).toBe(true)
    expect(view.state.selection.main).toMatchObject({ from: after.indexOf('|') + 3, to: after.indexOf('|') + 3 })
    for (let length = 4; length <= word.length; length++) act(() => context.compose(word.slice(0, length)))
    expect(onChange).toHaveBeenLastCalledWith(after.replaceAll('|', word))

    // The next word goes where the first one ended.
    act(() => context.endComposition())
    act(() => context.compose(' now'))
    expect(onChange).toHaveBeenLastCalledWith(after.replaceAll('|', `${word} now`))
    expect(context.text).toBe(view.state.doc.toString())
  })
})

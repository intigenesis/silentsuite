import { StrictMode } from 'react'
import { act, render, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { insertNewlineContinueMarkup, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { redoDepth, undoDepth } from '@codemirror/commands'
import { closeSearchPanel, gotoLine, openSearchPanel } from '@codemirror/search'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MarkdownEditor } from '../MarkdownEditor'

beforeAll(() => {
  // jsdom performs no layout; CodeMirror measures text through these ranges.
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect
  const emptyRects = () => Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getClientRects = emptyRects
  Range.prototype.getBoundingClientRect = () => rect
})

function viewOf(container: HTMLElement): EditorView {
  const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)
  if (!view) throw new Error('editor did not mount')
  return view
}

/**
 * Presses Ctrl with a letter the way a browser reports it: with Shift the key
 * is the uppercase letter. A lowercase key with Shift reads as the unshifted
 * shortcut, so "z" with Shift would undo instead of redo.
 */
function pressCtrl(view: EditorView, letter: string, { shift = false } = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: shift ? letter.toUpperCase() : letter,
    keyCode: letter.toUpperCase().charCodeAt(0),
    ctrlKey: true,
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    view.contentDOM.dispatchEvent(event)
  })
  return event
}

/**
 * Presses Ctrl and Shift with a letter while Caps Lock is on. Windows and Linux
 * browsers then report the letter in lowercase, since Caps Lock and Shift
 * cancel out.
 */
function pressCtrlShiftWithCapsLock(view: EditorView, letter: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: letter.toLowerCase(),
    keyCode: letter.toUpperCase().charCodeAt(0),
    ctrlKey: true,
    shiftKey: true,
    modifierCapsLock: true,
    bubbles: true,
    cancelable: true,
  })
  act(() => {
    view.contentDOM.dispatchEvent(event)
  })
  return event
}

function setDoc(view: EditorView, text: string) {
  act(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })
  })
}

function select(view: EditorView, anchor: number, head = anchor) {
  act(() => {
    view.dispatch({ selection: { anchor, head } })
  })
}

function type(view: EditorView, text: string) {
  act(() => {
    view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: 'input.type' }))
  })
}

function selectedText(view: EditorView): string {
  const { from, to } = view.state.selection.main
  return view.state.sliceDoc(from, to)
}

/** [ids, classes, types] for a single selector (no selector lists). */
function specificity(selector: string): number[] {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = selector.match(/\.[^\s.#>+~:[]+|\[[^\]]*\]|:(?!:)[\w-]+/g)?.length ?? 0
  const types = selector.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g)?.length ?? 0
  return [ids, classes, types]
}

/** The media query the theme uses for phones and touch screens (see editorTheme). */
const TOUCH_MEDIA = /^not all and \(min-width: 768px\), \(pointer: coarse\)$/

/**
 * Resolves the cascade for one property by specificity and then source order.
 * jsdom's getComputedStyle ignores specificity, which is what the selection
 * colour bug was about. jsdom matches no media query that has a feature, so
 * the rules inside the touch query are walked here: they count only when
 * `phone` says the page is below md or on a coarse pointer.
 */
function winningStyle(element: Element, properties: string[], { phone = false } = {}): string | undefined {
  const sheets = [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]
  let best: { rank: number[]; value: string } | undefined
  let order = 0
  const visit = (rules: CSSRuleList) => {
    for (const rule of [...rules]) {
      order += 1
      if ('media' in rule && 'cssRules' in rule) {
        const query = (rule as CSSMediaRule).media.mediaText.trim().replace(/\s+/g, ' ')
        if (phone && TOUCH_MEDIA.test(query)) visit((rule as CSSMediaRule).cssRules)
        continue
      }
      if (!('selectorText' in rule)) continue
      const style = (rule as CSSStyleRule).style
      const property = properties.find((name) => style.getPropertyValue(name))
      if (!property) continue
      const value = style.getPropertyValue(property)
      const important = style.getPropertyPriority(property) ? 1 : 0
      for (const selector of (rule as CSSStyleRule).selectorText.split(',').map((part) => part.trim())) {
        if (selector.includes('::') || !element.matches(selector)) continue
        const rank = [important, ...specificity(selector), order]
        const differing = best ? rank.findIndex((n, i) => n !== best!.rank[i]) : 0
        if (!best || rank[differing] > best.rank[differing]) best = { rank, value }
      }
    }
  }
  for (const sheet of sheets) visit(sheet.cssRules)
  return best?.value
}

function winningBackground(element: Element): string | undefined {
  return winningStyle(element, ['background-color', 'background'])
}

/** The font size a rule sets on the element itself; an inherited size is read from the ancestor. */
function winningFontSize(element: Element, phone: boolean): string | undefined {
  return winningStyle(element, ['font-size'], { phone })
}

describe('MarkdownEditor', () => {
  it('renders the value as a labelled multiline textbox with Markdown highlighting', () => {
    const { container } = render(
      <MarkdownEditor value={'# Title\n\nSome **bold** text'} onChange={() => {}} ariaLabel="Note body" />,
    )
    const textbox = screen.getByRole('textbox', { name: 'Note body' })
    expect(textbox).toHaveAttribute('aria-multiline', 'true')
    expect(viewOf(container).state.doc.toString()).toBe('# Title\n\nSome **bold** text')
    // Highlighting wraps tokens in styled spans; plain text would render bare lines.
    expect(container.querySelector('.cm-line span')).not.toBeNull()
  })

  it('reports edits made in the document exactly, without transforming them', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="Hello" onChange={onChange} ariaLabel="Note body" />)

    act(() => {
      viewOf(container).dispatch({ changes: { from: 5, insert: ' <b>world</b>  ' } })
    })

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith('Hello <b>world</b>  ')
  })

  it('adopts a new value from props without reporting it as an edit', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="first" onChange={onChange} ariaLabel="Note body" />)

    rerender(<MarkdownEditor value="edited elsewhere" onChange={onChange} ariaLabel="Note body" />)

    expect(viewOf(container).state.doc.toString()).toBe('edited elsewhere')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps an adopted value out of undo: Ctrl-z cannot bring back the text it replaced', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="local" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 5)
    type(view, ' text')
    expect(onChange).toHaveBeenLastCalledWith('local text')
    expect(undoDepth(view.state)).toBeGreaterThan(0)

    rerender(<MarkdownEditor value="text from another device" onChange={onChange} ariaLabel="Note body" />)
    expect(view.state.doc.toString()).toBe('text from another device')
    const editsBefore = onChange.mock.calls.length

    pressCtrl(view, 'z')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('text from another device')
    // Nothing reaches onChange, so the page has nothing to save over the adopted version.
    expect(onChange).toHaveBeenCalledTimes(editsBefore)
  })

  it('ignores a browser undo after an adoption, as sent from the Edit menu', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="local" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    // With the focus elsewhere the editor drops the event before the history sees it.
    act(() => view.focus())
    expect(document.activeElement).toBe(view.contentDOM)
    select(view, 5)
    type(view, ' text')
    expect(undoDepth(view.state)).toBeGreaterThan(0)
    rerender(<MarkdownEditor value="text from another device" onChange={onChange} ariaLabel="Note body" />)
    const editsBefore = onChange.mock.calls.length

    for (const inputType of ['historyUndo', 'historyRedo']) {
      const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
      act(() => {
        view.contentDOM.dispatchEvent(event)
      })
      // CodeMirror takes the event, so the browser does not undo in the page on its own.
      expect(event.defaultPrevented).toBe(true)
    }
    expect(view.state.doc.toString()).toBe('text from another device')
    expect(onChange).toHaveBeenCalledTimes(editsBefore)
  })

  it('mixes no undone deletion into an adopted value', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="keep this. drop this." onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    // Undoing a deletion inserts text; a step kept across the replacement would put it into the adopted text.
    select(view, 10, 21)
    type(view, '')
    expect(view.state.doc.toString()).toBe('keep this.')
    expect(undoDepth(view.state)).toBeGreaterThan(0)
    rerender(<MarkdownEditor value="text from another device" onChange={onChange} ariaLabel="Note body" />)
    const editsBefore = onChange.mock.calls.length

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('text from another device')
    expect(onChange).toHaveBeenCalledTimes(editsBefore)
  })

  // Without the history reset this passes too: the adoption was an undo step of its own, which
  // cleared the redo. It guards against keeping the old history and leaving only the replacement
  // out of it, which maps the waiting redo through the replacement into the adopted text.
  it('drops a redo that was waiting when a new value is adopted', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="text from this device" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0)
    type(view, 'My ')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('text from this device')
    expect(redoDepth(view.state)).toBeGreaterThan(0)
    rerender(<MarkdownEditor value="text from another device" onChange={onChange} ariaLabel="Note body" />)
    const editsBefore = onChange.mock.calls.length

    pressCtrl(view, 'y')
    pressCtrl(view, 'z', { shift: true })
    expect(view.state.doc.toString()).toBe('text from another device')
    expect(onChange).toHaveBeenCalledTimes(editsBefore)
  })

  it('undoes and redoes typing and formatting after an adoption, back to the adopted value and no further', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="mine" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 4)
    type(view, ' typed here')
    expect(undoDepth(view.state)).toBeGreaterThan(0)
    rerender(<MarkdownEditor value="adopted words" onChange={onChange} ariaLabel="Note body" />)

    select(view, 13)
    type(view, ' then mine')
    select(view, 0, 7)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('**adopted** words then mine')

    // Each format press stays its own undo step, and typing after the adoption still undoes.
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('adopted words then mine')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('adopted words')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('adopted words')
    expect(onChange).toHaveBeenLastCalledWith('adopted words')

    pressCtrl(view, 'y')
    expect(view.state.doc.toString()).toBe('adopted words then mine')
    pressCtrl(view, 'z', { shift: true })
    expect(view.state.doc.toString()).toBe('**adopted** words then mine')
  })

  describe('the selection when a value from outside is adopted', () => {
    // In these texts "[" and "]" are the ends of the selection, or "{" and "}" where a task has a box, and "|" is a cursor.
    const placed = (marked: string) => {
      const [open, close] = /\[[ x|]+\]/.test(marked) ? ['{', '}'] : ['[', ']']
      const text = [open, close, '|'].reduce((left, mark) => left.replaceAll(mark, ''), marked)
      const cursor = marked.indexOf('|')
      return cursor >= 0
        ? { text: marked.replaceAll('|', ''), from: cursor, to: cursor }
        : { text, from: marked.indexOf(open), to: marked.indexOf(close) - 1 }
    }
    // One UTF-16 half is the same in both of each pair: the first half, then the second.
    const [GRINNING, SMILING] = [String.fromCodePoint(0x1f600), String.fromCodePoint(0x1f603)]
    const NEUTRAL_KING = String.fromCodePoint(0x1fa00)
    // A letter that takes two UTF-16 units.
    const RARE_LETTER = String.fromCodePoint(0x20bb7)
    // Emoji made of several characters: a skin tone, two emoji with a joiner between them, and flags of two letters.
    const [THUMB, TONE] = [String.fromCodePoint(0x1f44d), String.fromCodePoint(0x1f3fd)]
    const [WOMAN, JOINER, LAPTOP] = [String.fromCodePoint(0x1f469), String.fromCodePoint(0x200d), String.fromCodePoint(0x1f4bb)]
    const flag = (letters: string) => String.fromCodePoint(...Array.from(letters, (letter) => 0x1f1e6 + letter.charCodeAt(0) - 65))

    it.each([
      // The selected text is outside the change: it stays selected.
      ['text added after it', 'Buy [rice] and eggs\nCall Ana', 'Buy [rice] and eggs\nCall Ana\nAdded elsewhere'],
      ['text added before it', 'Buy [rice] and eggs\nCall Ana', 'Added elsewhere\nBuy [rice] and eggs\nCall Ana'],
      ['text removed before it', 'Old line\nBuy [rice] and eggs', 'Buy [rice] and eggs'],
      ['a word added right before it', 'Buy [rice] and eggs', 'Buy brown [rice] and eggs'],
      ['a word added right after it', 'Buy [rice]', 'Buy [rice], milk'],
      ['a line added below a selected part of a word', 'Buy r[ic]e', 'Buy r[ic]e\nCall Ana'],
      ['a line added above a whole selected note','[Buy rice]', 'Added elsewhere\n[Buy rice]'],
      ['a line added below a whole selected note', '[Buy rice]', '[Buy rice]\nAdded elsewhere'],
      // The added or removed text begins or ends like the selected text, so it could also be read as inside it.
      ['a list line added above it', '- milk\n[- rice]', '- milk\n- eggs\n[- rice]'],
      ['a list line added below it', '[- milk]\n- rice', '[- milk]\n- eggs\n- rice'],
      ['a line added below a line selected with its line end', '[Buy rice\n]Call Ana', '[Buy rice\n]Eggs\nCall Ana'],
      ['a list line removed above it', '- milk\n- eggs\n[- rice]', '- milk\n[- rice]'],
      ['a list line removed below it', '[- milk]\n- eggs\n- rice', '[- milk]\n- rice'],
      ['words added before it that begin as it does', 'Buy [red] wine', 'Buy rose and [red] wine'],
      ['words added after it that end as it does', 'Buy [rice, ]eggs', 'Buy [rice, ]milk, eggs'],
      ['words removed before it that begin as it does', 'Buy rose and [red] wine', 'Buy [red] wine'],
      // The added line ends as the selected text does, so that text is in the note twice.
      ['a line added below it that ends as it does', 'Buy [rice]', 'Buy [rice]\nCheck price'],
      ['a list line added below it that ends with the same word', '- [milk]', '- [milk]\n- oat milk'],
      ['a list line added above it that begins with the same word', '- [oat] milk', '- oat bread\n- [oat] milk'],
      ['a heading replaced by one with the same word', 'Food\nBuy [rice]', 'All rice\nBuy [rice]'],
      ['its line removed, with the same text left above', 'Buy rice\nCheck p[rice]', 'Buy rice|'],
      // The same text was added on another line: the line of the selection is as it was.
      ['the same word added at the end of a line below it', 'Buy [rice]\nCall Ana', 'Buy [rice]\nCall Ana about rice'],
      ['the same word added at the end of a line above it', 'Call Ana\nBuy [rice]', 'Call Ana about rice\nBuy [rice]'],
      ['words within a line below it replaced by the same word', 'Buy [rice]\nCall Ana now', 'Buy [rice]\nCall about rice now'],
      ['words within a line above it replaced by the same word', 'Call Ana now\nBuy [rice]', 'Call about rice now\nBuy [rice]'],
      ['an equal line added beside its line', '- [rice]\n- eggs', '- rice\n- [rice]\n- eggs'],
      ['its line split before it', 'Buy milk and [rice] today', 'Buy milk and\n[rice] today'],
      ['its list line split before it', '- milk and [rice]', '- milk and\n- [rice]'],
      ['a line added above it and a word at the start of its line', 'Buy [rice]', 'Call Ana\nPlease Buy [rice]'],
      ['a word added at the end of its line and a line below it', 'Buy [rice]', 'Buy [rice] today\nEggs'],
      ['a numbered item added above it', '1. milk\n2. [rice]', '1. milk\n2. eggs\n3. [rice]'],
      ['a numbered item added above the only one', '1. [rice]', '1. eggs\n2. [rice]'],
      ['a numbered item added above it that begins with the same word', '1. [oat] milk', '1. oat bread\n2. [oat] milk'],
      ['a numbered item added above it in a quote', '> 1. milk\n> 2. [rice]', '> 1. milk\n> 2. eggs\n> 3. [rice]'],
      ['a numbered item removed above it in a quote', '> 1. milk\n> 2. eggs\n> 3. [rice]', '> 1. milk\n> 2. [rice]'],
      ['a numbered item removed above it', '1. milk\n2. eggs\n3. [rice]', '1. milk\n2. [rice]'],
      ['its numbered line split before it', '1. milk and [rice]', '1. milk and\n2. [rice]'],
      ['its numbered line joined to the one above it', '1. milk and\n2. [rice]', '1. milk and [rice]'],
      ['its checked line split before it', '- [x] milk and {rice}', '- [x] milk and\n- [x] {rice}'],
      ['its checked numbered line split before it', '1. [x] milk and {rice}', '1. [x] milk and\n2. [x] {rice}'],
      ['its checked numbered line joined to the one above it in a quote', '> 1. [x] milk and\n> 2. [x] {rice}', '> 1. [x] milk and {rice}'],
      ['its quoted line split before it', '> milk and [rice]', '> milk and\n> [rice]'],
      ['a word added at the end of its line and the line below it removed', '- [rice]\n- eggs', '- [rice] and milk'],
      ['a line removed above it and the word at the start of its line', 'Call Ana\nPlease Buy [rice]', 'Buy [rice]'],
      ['an equal line added beside a line selected with its line end', '[rice\n]eggs', 'rice\n[rice\n]eggs'],
      ['a line that ends with the same word added below a line selected with its line end', '- [rice\n]- eggs', '- [rice\n]- oat rice\n- eggs'],
      ['one of two equal lines removed below a line selected with its line end', '[- eggs\n]- rice\n- rice', '[- eggs\n]- rice'],
      ['a word added at the start of its line and the line above it replaced by two', 'Eggs\nBuy [rice]', 'Milk\nCall Ana\nPlease Buy [rice]'],
      ['the end of its line and the line below it replaced', 'Buy [rice] today\nEggs', 'Buy [rice] now\nMilk'],
      ['a checked item removed above an equal one that is not checked', '- [x] rice\n- [ ] {rice}', '- [ ] {rice}'],
      ['a line below it parted with other words', 'Buy [rice]\nCall Ana', 'Buy [rice]\nCall Bob\nMeet Ana'],
      // The same text was added and it is not known which one was selected: a cursor at the change.
      ['the same word added on its line', 'Buy [rice] today', 'Buy| rice and rice today'],
      ['one of two such words removed on its line', 'Buy rice and [rice] today', 'Buy| rice today'],
      ['one of two such words removed before a word with the same first letter', 'Buy [rice], rice, rolls', 'Buy rice|, rolls'],
      ['one of three such words removed, two of them selected', 'Buy [rice, rice], rice, rolls', 'Buy rice, rice|, rolls'],
      ['a third such word added, two of them selected', '[rice rice] today', '|rice rice rice today'],
      ['a line changed above it and the same word added below it', 'List\nBuy [rice]', '|Food\nBuy rice\nCheck rice'],
      ['a line changed below it and the same word added above it', '[rice] first\nBuy eggs', 'rice |last\nrice first\nBuy milk'],
      ['the line below it replaced by the same word on its line', 'Buy [rice]\nEggs', 'Buy rice| and rice'],
      ['the same word after it replaced on its line', 'Buy [rice] and rice', 'Buy rice and |eggs'],
      ['the same word after it replaced by a line below it', 'Buy [rice] and rice', 'Buy rice|\nEggs'],
      ['the line above it replaced by the same word on its line', 'Eggs\n[rice]', '|Check rice and rice'],
      ['the same word before it replaced by a line above it', 'Check rice and [rice]', '|Eggs\nrice'],
      ['one of two equal lines removed, the first one selected', '- [rice]\n- rice\n- eggs', '- |rice\n- eggs'],
      ['one of two equal lines removed, the second one selected', '- rice\n- [rice]\n- eggs', '- |rice\n- eggs'],
      ['one of two equal lines removed, the second one selected with a part of the next', '- rice\n- [rice\n- eggs]', '- |rice\n- eggs'],
      ['one of two equal lines removed, the first one selected with the line above it', '[- eggs\n- rice]\n- rice', '|- eggs\n- rice'],
      ['one of three equal lines removed, two of them selected', '[- rice\n- rice]\n- rice', '|- rice\n- rice'],
      ['one of two equal pairs of lines removed, the last line selected', '- rice\n- eggs\n- rice\n- [eggs]', '- rice\n- |eggs'],
      ['one of two equal numbered items removed, the first one selected', '1. [rice]\n2. rice\n3. eggs', '1. |rice\n2. eggs'],
      ['one of two equal numbered items removed at the end, the first one selected', '1. eggs\n2. [rice]\n3. rice', '1. eggs\n2. |rice'],
      ['one of two equal numbered items removed, the second one selected', '1. rice\n2. [rice]\n3. eggs', '1. rice\n2. |eggs'],
      // One line became two, or two became one, with other words: the same text may be on the other line.
      ['the selected word replaced and a line added that ends with the same word', 'Buy [rice]', 'Buy| milk\nCheck rice'],
      ['the selected word replaced and a line added that begins with the same word', '[rice] today', 'rice| first\nmilk today'],
      ['its line removed and the same word put in a line above it', 'Buy milk\nCheck [rice]', 'Buy| rice'],
      ['its line removed and the same word added to the end of a line above it', 'Buy\nCheck [rice]', 'Buy| rice'],
      ['the selected word replaced, another word too, and a line added that ends with the same word', 'Buy [rice]', '|Get milk\nCheck rice'],
      ['a task checked, its selected word replaced and a task added that ends with the same word', '- [ ] Buy {rice}', '- [|x] Buy milk\n- [ ] Check rice'],
      ['the selected word replaced, another word too, and a line added with only the same word', 'Buy [rice]', '|Get milk\nrice'],
      ['the selected word replaced, another word too, and a line added above with only the same word', '[rice] today', 'rice|\nmilk tonight'],
      ['its line removed and the same word put in a line above it that changed', 'Get milk\nCheck [rice]', '|Buy rice'],
      ['the selected word replaced, another word too, and a line added that begins with the same word', '[rice] today', 'rice |first\nmilk tonight'],
      ['words added after the selected word and a list line added with the same word', '[rice]\nCall Ana', '|rice and eggs\n- rice\nCall Ana'],
      ['words added to the end of the line above it that end with its line', 'Buy\nand [rice]', 'Buy| oats and rice'],
      ['its line split and a line added between the two parts', 'Buy oats and [rice]', 'Buy|\nMilk\noats and rice'],
      ['the line above it replaced by two, the last one with its line at the end', 'Buy milk\n[rice]', 'Buy|\nTea\nEggs rice'],
      ['words replaced on the line above it by others that end with its line', 'Buy milk\nand [rice]', 'Buy |oats and rice'],
      // The selected word is now the start or the end of a longer word, which may be another one: a cursor at the change.
      ['the selected word replaced and a line added with a longer word that ends as it does', 'Buy [rice]', 'Buy |milk\nCheck price'],
      ['the selected word replaced by a longer one that ends as it does', 'Buy [rice] today', 'Buy |no price today'],
      ['the selected word replaced by a longer one that begins as it does', '[rice] today', 'rice|cakes today'],
      ['a letter of two halves added right before it', 'Buy [rice] today', `Buy |${RARE_LETTER}rice today`],
      ['a letter of two halves added right after it', 'Buy [rice] today', `Buy rice|${RARE_LETTER} today`],
      // Any of the selected text changed: a cursor at the change.
      ['text added within it', 'Buy [rice and eggs] today', 'Buy rice|, milk and eggs today'],
      ['a line changed within a whole selected note', '[One\nTwo\nThree]', 'One\n|2\nThree'],
      ['a selected line removed from a list', '- milk\n[- eggs]\n- rice', '- milk\n|- rice'],
      ['a whole selected note replaced by one with the same last character', '[Buy rice.]', '|Call Ana tomorrow.'],
      ['the selected line replaced by one with the same first characters', '- milk\n[- rice]', '- milk\n- |call Ana'],
      ['the selected word replaced by one with the same ending', 'Buy [rice] and eggs', 'Buy |mice and eggs'],
      ['the selected word replaced', 'Buy [rice] and eggs', 'Buy |pasta and eggs'],
      ['the selected word removed', 'Buy [rice ]and eggs', 'Buy |and eggs'],
      ['the selected word removed before one with the same first letter', 'Buy [red ]rice', 'Buy |rice'],
      ['a change that reaches into its start', 'List\nBuy [rice and] eggs', 'List\n|Get milk and eggs'],
      ['a change that reaches into its end', 'Buy [rice and] eggs', 'Buy rice |or milk'],
      ['a whole selected note replaced', '[Buy rice]', '|Call Ana'],
      ['the note emptied', 'Buy [rice] and eggs', '|'],
      // A cursor stays with its text, or goes to the change it was in.
      ['text added before a cursor', 'Buy rice| and eggs', 'Added elsewhere\nBuy rice| and eggs'],
      ['text removed before a cursor', 'Old line\nBuy rice| and eggs', 'Buy rice| and eggs'],
      ['text added after a cursor', 'Buy rice| and eggs', 'Buy rice| and eggs\nAdded elsewhere'],
      ['text added below a cursor at the end', 'Call Ana|', 'Call Ana|\nAdded elsewhere'],
      ['the word around a cursor replaced', 'Buy bro|wn rice', 'Buy |white rice'],
      ['changes on both sides of a cursor', 'List\nOne\nBuy| rice\nTwo', 'List\n|1\nBuy rice\n2'],
      ['text in a note that was empty', '|', '|Added elsewhere'],
      ['a list line added above a cursor', '- milk\n- |rice', '- milk\n- eggs\n- |rice'],
      ['a list line added below a cursor at the end of its line', '- milk|\n- rice', '- milk|\n- eggs\n- rice'],
      ['a list line added below a cursor that ends as its line does', '- |milk', '- |milk\n- oat milk'],
      ['one of two equal lines removed, a cursor in the first one', '- r|ice\n- rice\n- eggs', '- r|ice\n- eggs'],
      ['the line of a cursor removed from a list', '- milk\n- eg|gs\n- rice', '- milk\n|- rice'],
      ['a list line removed above a cursor', '- milk\n- eggs\n- |rice', '- milk\n- |rice'],
      ['words replaced before a cursor on its line', 'Buy milk and A|na', 'Get oat milk and A|na'],
      // The change never starts or ends in the middle of an emoji.
      ['an emoji replaced by one with the same first half', `a ${GRINNING} o|n b`, `a |${SMILING} off b`],
      ['a selected emoji replaced by one with the same second half', `a [${GRINNING}] b`, `a |${NEUTRAL_KING} b`],
      ['an emoji added after one with the same second half', `[${GRINNING}z]`, `${GRINNING}|${NEUTRAL_KING}z`],
      // Nor inside an emoji made of several characters.
      ['a skin tone added to a selected emoji', `OK [${THUMB}] b`, `OK |${THUMB}${TONE} b`],
      ['a skin tone removed from a selected emoji', `OK [${THUMB}${TONE}] b`, `OK |${THUMB} b`],
      ['a skin tone added to an emoji before a cursor', `OK ${THUMB}| b`, `OK ${THUMB}${TONE}| b`],
      ['a selected emoji joined to one added after it', `OK [${WOMAN}]`, `OK |${WOMAN}${JOINER}${LAPTOP}`],
      ['a selected emoji joined to one added before it', `[${LAPTOP}] b`, `|${WOMAN}${JOINER}${LAPTOP} b`],
      ['a flag replaced by one with the same first letter', `a ${flag('FR')} o|n b`, `a |${flag('FI')} off b`],
      ['a letter of a flag removed, so that the selected flag is now read as two others', `${flag('US')}[${flag('DE')}]`, `|${flag('SDE')}`],
    ])('%s', (_name, before, after) => {
      const start = placed(before)
      const expected = placed(after)
      for (const backward of start.from === start.to ? [false] : [false, true]) {
        const onChange = vi.fn()
        const { container, rerender, unmount } = render(<MarkdownEditor value={start.text} onChange={onChange} ariaLabel="Note body" />)
        const view = viewOf(container)
        select(view, backward ? start.to : start.from, backward ? start.from : start.to)

        rerender(<MarkdownEditor value={expected.text} onChange={onChange} ariaLabel="Note body" />)

        const { from, to, anchor, head } = view.state.selection.main
        expect(view.state.doc.toString()).toBe(expected.text)
        expect({ from, to }).toEqual({ from: expected.from, to: expected.to })
        if (from !== to) expect(anchor > head).toBe(backward)
        expect(onChange).not.toHaveBeenCalled()

        type(view, 'x')
        expect(onChange).toHaveBeenLastCalledWith(`${expected.text.slice(0, expected.from)}x${expected.text.slice(expected.to)}`)
        unmount()
      }
    })

    it('leaves the word that is being composed in the page as it is', () => {
      const { container, rerender } = render(<MarkdownEditor value={'Milk\nCall Ana\nEggs'} onChange={() => {}} ariaLabel="Note body" />)
      const view = viewOf(container)
      select(view, 13)
      act(() => {
        view.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      })
      expect(view.compositionStarted).toBe(true)
      const composed = container.querySelectorAll('.cm-line')[1].firstChild
      expect(composed?.textContent).toBe('Call Ana')

      rerender(<MarkdownEditor value={'Milk\nCall Ana\nEggs\nBread'} onChange={() => {}} ariaLabel="Note body" />)

      expect(view.state.doc.toString()).toBe('Milk\nCall Ana\nEggs\nBread')
      // The browser ends a composition when its text is replaced in the page.
      expect(container.querySelectorAll('.cm-line')[1].firstChild).toBe(composed)
    })

    it('measures in the document, whose lines end in LF, when the value has CR LF', () => {
      const { container, rerender } = render(<MarkdownEditor value={'One\r\nTwo\r\nBuy rice\r\nCall Ana'} onChange={() => {}} ariaLabel="Note body" />)
      const view = viewOf(container)
      select(view, 12, 16)
      expect(selectedText(view)).toBe('rice')

      rerender(<MarkdownEditor value={'One\r\nTwo and a half\r\nBuy rice\r\nCall Ana'} onChange={() => {}} ariaLabel="Note body" />)

      expect(view.state.doc.toString()).toBe('One\nTwo and a half\nBuy rice\nCall Ana')
      expect(selectedText(view)).toBe('rice')

      // The same lines with the other line ending: nothing in the document changes.
      rerender(<MarkdownEditor value={'One\nTwo and a half\nBuy rice\nCall Ana'} onChange={() => {}} ariaLabel="Note body" />)
      rerender(<MarkdownEditor value={'One\r\nTwo and a half\r\nBuy rice\r\nCall Ana'} onChange={() => {}} ariaLabel="Note body" />)
      expect(selectedText(view)).toBe('rice')
    })
  })

  it('blocks editing while read-only and re-enables it afterwards', () => {
    const { container, rerender } = render(<MarkdownEditor value="locked" onChange={() => {}} ariaLabel="Note body" readOnly />)
    const view = viewOf(container)
    expect(view.state.readOnly).toBe(true)
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('false')
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute('aria-readonly', 'true')

    rerender(<MarkdownEditor value="locked" onChange={() => {}} ariaLabel="Note body" readOnly={false} />)
    expect(view.state.readOnly).toBe(false)
    expect(view.contentDOM.getAttribute('contenteditable')).toBe('true')
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute('aria-readonly', 'false')
  })

  it('asks Grammarly to stay out of the note text, also after read-only and back', () => {
    const { container, rerender } = render(<MarkdownEditor value="text" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    const expectAttributes = () => {
      for (const name of ['data-gramm', 'data-gramm_editor', 'data-enable-grammarly']) {
        expect(view.contentDOM).toHaveAttribute(name, 'false')
      }
    }
    expectAttributes()

    rerender(<MarkdownEditor value="text" onChange={() => {}} ariaLabel="Note body" readOnly />)
    expect(view.contentDOM).toHaveAttribute('contenteditable', 'false')
    expectAttributes()

    rerender(<MarkdownEditor value="text" onChange={() => {}} ariaLabel="Note body" readOnly={false} />)
    expect(view.contentDOM).toHaveAttribute('contenteditable', 'true')
    expectAttributes()
  })

  it('continues a Markdown list when Enter is pressed at the end of an item', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="- item" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    act(() => {
      view.dispatch({ selection: { anchor: 6 } })
      insertNewlineContinueMarkup(view)
    })
    expect(view.state.doc.toString()).toBe('- item\n- ')
    expect(onChange).toHaveBeenLastCalledWith('- item\n- ')
  })

  it('shows the placeholder for an empty document', () => {
    const { container } = render(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Note body" placeholder="Write in Markdown" />)
    expect(container.querySelector('.cm-placeholder')).toHaveTextContent('Write in Markdown')
  })

  it('opens find and replace on Ctrl-f', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
    })
    expect(container.querySelector('.cm-panel.cm-search')).not.toBeNull()
  })

  it('indents with Tab, but Escape then Tab leaves the document alone so focus can move on', () => {
    const { container } = render(<MarkdownEditor value="- item" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    const press = (key: string, keyCode: number) => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true }))
    }
    act(() => {
      view.dispatch({ selection: { anchor: 6 } })
      press('Tab', 9)
    })
    expect(view.state.doc.toString()).toBe('  - item')

    act(() => {
      press('Escape', 27)
      press('Tab', 9)
    })
    expect(view.state.doc.toString()).toBe('  - item')
  })

  it('sets prose in the app font, keeps code monospace, and draws its own caret', () => {
    const { container } = render(<MarkdownEditor value="`code`" onChange={() => {}} ariaLabel="Note body" />)
    const css = [...document.querySelectorAll('style')].map((style) => style.textContent ?? '').join('\n')
    expect(css).toMatch(/\.cm-scroller\s*\{[^}]*font-family:\s*inherit/)
    expect(css).toMatch(/font-family:\s*ui-monospace/)
    // drawSelection replaces the native caret, which sits above the placeholder on an empty note.
    expect(container.querySelector('.cm-cursorLayer')).not.toBeNull()
  })

  it('keeps a line to about 73 characters from md up, and changes nothing below md', () => {
    render(<MarkdownEditor value="Packing list" onChange={() => {}} ariaLabel="Note body" />)
    // Read from the style text, which holds the media rule as written.
    const css = [...document.querySelectorAll('style')].map((style) => style.textContent ?? '').join('\n').replace(/\s+/g, ' ')
    const rules = [...css.matchAll(/@media \(min-width: 768px\) \{(.*?)\}\}/g)].map((rule) => rule[1])
    // One rule block with the width limit, and only from 768px up: the phone layout (below md) keeps the full width.
    const widthBlocks = rules.filter((block) => /max-width/.test(block))
    expect(widthBlocks).toHaveLength(1)
    const block = widthBlocks[0]
    // 36em of text (about 73 characters of average English text) plus the 0.75rem padding each side, on the
    // content box itself: CodeMirror sizes the selection paint and its height estimates from that box.
    expect(block).toMatch(/\.cm-content \{[^}]*max-width: calc\(36em \+ 1\.5rem\)/)
    // The strip beside the text belongs to the content box, so clicks, drags, drops and right clicks there reach the
    // editor. It is as wide as the room measured beside the column inside the scroller's client box (a classic scrollbar is outside it, an overlay one takes none), so it adds no overflow for a drag to scroll.
    expect(block).toMatch(/\.cm-content \{[^}]*position: relative/)
    expect(block).not.toMatch(/container-type/)
    expect(block).toMatch(/\.cm-content::after \{[^}]*content: ""[^}]*position: absolute[^}]*left: 100%[^}]*width: var\(--cm-strip-width, 0px\)/)
    expect(css).not.toMatch(/\.cm-scroller \{[^}]*overflow-x: hidden/)
    // Nothing outside the md media block limits the width, so below md is as it was.
    expect(css.replace(/@media \(min-width: 768px\) \{.*?\}\}/g, '')).not.toMatch(/max-width: calc\(36em/)
  })

  it('sizes the strip beside the text from the scroller with and without a scrollbar, and measures again on resize', async () => {
    // jsdom performs no layout: the scroller is 800px wide with a 15px classic scrollbar, then none (overlay), and
    // the text column is 560px.
    let bar = 15
    const isScroller = (element: Element) => element.classList.contains('cm-scroller')
    const client = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')
    const rect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get() { return isScroller(this) ? 800 - bar : 0 } })
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', { configurable: true, value(this: Element) { return { width: this.classList.contains('cm-content') ? 560 : 0, height: 0, x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } } })
    // Only the callbacks of observers on the text itself: CodeMirror's own observer watches the scroller, and
    // firing it would re-measure through CodeMirror and hide a missing observer in the plugin.
    const observed: Array<{ callback: () => void; target: Element }> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: () => void) {}
      observe(target: Element) { observed.push({ callback: this.callback, target }) }
      disconnect() {}
      unobserve() {}
    })
    // The class is set after the plugins are built, so it is read when the observer fires.
    const resizeText = () => act(() => { observed.filter(({ target }) => target.classList.contains('cm-content')).forEach(({ callback }) => callback()) })
    try {
      const { container, unmount } = render(<MarkdownEditor value="Packing list" onChange={() => {}} ariaLabel="Note body" />)
      const scroller = container.querySelector('.cm-scroller') as HTMLElement
      const strip = () => scroller.style.getPropertyValue('--cm-strip-width')
      // 800 - 15 - 560 = 225, less 1px for rounding.
      await vi.waitFor(() => expect(strip()).toBe('224px'))
      // An overlay scrollbar takes no room, so the strip reaches the edge: 800 - 560 - 1.
      bar = 0
      resizeText()
      await vi.waitFor(() => expect(strip()).toBe('239px'))
      bar = 10
      resizeText()
      await vi.waitFor(() => expect(strip()).toBe('229px'))
      unmount()
    } finally {
      vi.unstubAllGlobals()
      if (client) Object.defineProperty(Element.prototype, 'clientWidth', client)
      if (rect) Object.defineProperty(Element.prototype, 'getBoundingClientRect', rect)
    }
  })

  it('sets the editor text to 16px below md or on a touch screen, so iOS Safari does not zoom in, and 15px otherwise', () => {
    const { container } = render(<MarkdownEditor value="Packing list" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // The focus target is the contenteditable root, not the text at the caret.
    expect(winningFontSize(view.contentDOM, true)).toBe('1rem')
    // A desktop with a mouse: .cm-content sets no size of its own, so the root's 15px applies.
    expect(winningFontSize(view.contentDOM, false)).toBeUndefined()
    expect(winningFontSize(view.dom, false)).toBe('0.9375rem')
    expect(winningFontSize(view.dom, true)).toBe('0.9375rem')
  })

  it('sets the find and replace fields to 16px on a phone over the base theme\'s 70%, and leaves 70% on a desktop', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    act(() => {
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }))
    })
    const field = container.querySelector('.cm-panel.cm-search .cm-textfield')
    if (!field) throw new Error('find field missing')
    expect(winningFontSize(field, true)).toBe('1rem')
    expect(winningFontSize(field, false)).toBe('70%')
  })

  it('asks Grammarly and browser writing suggestions to stay out of Find and Replace, each time they open', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    for (let opening = 0; opening < 2; opening += 1) {
      pressCtrl(view, 'f')
      const fields = container.querySelectorAll('.cm-search input.cm-textfield')
      expect(fields).toHaveLength(2)
      for (const field of fields) {
        expect(field).toHaveAttribute('spellcheck', 'false')
        expect(field).toHaveAttribute('writingsuggestions', 'false')
        expect(field).toHaveAttribute('data-gramm', 'false')
      }
      act(() => {
        closeSearchPanel(view)
      })
      expect(container.querySelector('.cm-search')).toBeNull()
    }
  })

  it('sets the go-to-line field to 16px on a phone too, and leaves the base 70% on a desktop', () => {
    const { container } = render(<MarkdownEditor value={'a\nb'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    act(() => {
      gotoLine(view)
    })
    const field = container.querySelector('.cm-dialog .cm-textfield')
    if (!field) throw new Error('go-to-line field missing')
    expect(winningFontSize(field, true)).toBe('1rem')
    expect(winningFontSize(field, false)).toBe('70%')
  })

  it('paints the drawn selection with the theme colour, focused or not, over the base theme', () => {
    const { container } = render(<MarkdownEditor value={'Plain **bold** `code`'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // jsdom draws no selection pieces, so probe the layer CodeMirror paints them into.
    const layer = view.scrollDOM.querySelector('.cm-selectionLayer')
    if (!layer) throw new Error('selection layer missing')
    const piece = layer.appendChild(document.createElement('div'))
    piece.className = 'cm-selectionBackground'

    view.dom.classList.add('cm-focused')
    expect(winningBackground(piece)).toMatch(/16,\s*185,\s*129/)
    view.dom.classList.remove('cm-focused')
    expect(winningBackground(piece)).toMatch(/16,\s*185,\s*129/)
  })

  it('keeps the note text out of browser page translation', () => {
    const { container } = render(<MarkdownEditor value="Secret body" onChange={() => {}} ariaLabel="Note body" />)
    expect(container.firstElementChild).toHaveAttribute('translate', 'no')
    expect(container.firstElementChild).toContainElement(container.querySelector('.cm-content'))
  })

  it('keeps the same editor instance when only the class name changes', () => {
    const { container, rerender } = render(<MarkdownEditor value="kept" onChange={() => {}} ariaLabel="Note body" className="shown" />)
    const view = viewOf(container)
    act(() => {
      view.dispatch({ changes: { from: 4, insert: '!' } })
    })

    rerender(<MarkdownEditor value="kept!" onChange={() => {}} ariaLabel="Note body" className="hidden" />)

    expect(viewOf(container)).toBe(view)
    expect(container.firstElementChild).toHaveClass('hidden')
  })

  it('makes the selection italic on Ctrl-i and keeps it selected', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="eggs, rice and milk" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 6, 10)

    const event = pressCtrl(view, 'i')

    expect(event.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('eggs, *rice* and milk')
    expect(selectedText(view)).toBe('rice')
    expect(onChange).toHaveBeenLastCalledWith('eggs, *rice* and milk')
  })

  it('inserts an italic pair at a bare cursor on Ctrl-i instead of selecting the paragraph', () => {
    const { container } = render(<MarkdownEditor value="Groceries: eggs, rice and milk" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 11)

    pressCtrl(view, 'i')

    expect(view.state.doc.toString()).toBe('Groceries: **eggs, rice and milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(12)
    // Before, the paragraph was selected here and this keystroke replaced all of it.
    type(view, 'x')
    expect(view.state.doc.toString()).toBe('Groceries: *x*eggs, rice and milk')

    // The markup is its own undo step: the typing comes off first, then the pair.
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Groceries: **eggs, rice and milk')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Groceries: eggs, rice and milk')
  })

  it('makes the selection bold on Ctrl-b, undone in one step, and inserts a pair at a bare cursor', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="Some bold text" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 5, 9)

    expect(pressCtrl(view, 'b').defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('Some **bold** text')
    expect(selectedText(view)).toBe('bold')
    expect(onChange).toHaveBeenLastCalledWith('Some **bold** text')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold text')

    select(view, 14)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('Some bold text****')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(16)
  })

  it('turns the selection into a link on Ctrl-k with "url" selected, and inserts an empty link at a bare cursor', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="See the docs. Link: " onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 8, 12)

    expect(pressCtrl(view, 'k').defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('See the [docs](url). Link: ')
    expect(selectedText(view)).toBe('url')
    type(view, 'https://example.com')
    expect(view.state.doc.toString()).toBe('See the [docs](https://example.com). Link: ')
    expect(onChange).toHaveBeenLastCalledWith('See the [docs](https://example.com). Link: ')

    select(view, view.state.doc.length)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('See the [docs](https://example.com). Link: [](url)')
    type(view, 'text')
    expect(view.state.doc.toString()).toBe('See the [docs](https://example.com). Link: [text](url)')
  })

  it('keeps spaces and line breaks at the ends of the selection outside the markup', () => {
    const { container } = render(<MarkdownEditor value={'Some bold \ntext'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // Selected from the end backwards, with the trailing space.
    select(view, 10, 5)

    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('Some **bold** \ntext')
    expect(selectedText(view)).toBe('bold')
    expect(view.state.selection.main.head).toBeLessThan(view.state.selection.main.anchor)

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold \ntext')
    select(view, 4, 11)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('Some [bold](url) \ntext')
    expect(selectedText(view)).toBe('url')

    // Only whitespace selected: the pair goes in front of it, as at a bare cursor.
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold \ntext')
    select(view, 4, 5)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('Some** bold \ntext')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(5)
  })

  it.each([
    ['- milk', '- **milk**'],
    ['* milk', '* **milk**'],
    ['+ milk', '+ **milk**'],
    ['1. milk', '1. **milk**'],
    ['12) milk', '12) **milk**'],
    ['- [ ] milk', '- [ ] **milk**'],
    ['- [x] milk', '- [x] **milk**'],
    ['  - milk', '  - **milk**'],
    ['> milk', '> **milk**'],
    ['> > milk', '> > **milk**'],
    ['>   - milk', '>   - **milk**'],
    ['- > milk', '- > **milk**'],
    ['## milk', '## **milk**'],
    ['> ## milk', '> ## **milk**'],
    ['#milk', '**#milk**'],
    ['*milk* now', '***milk* now**'],
    ['[x] milk', '**[x] milk**'],
  ])('keeps the block marker of a whole selected line "%s" outside the bold markup', (line, expected) => {
    const { container } = render(<MarkdownEditor value={`${line}\nnext`} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // The whole line and its line break, as a triple click selects it.
    select(view, 0, line.length + 1)

    pressCtrl(view, 'b')

    expect(view.state.doc.toString()).toBe(`${expected}\nnext`)
  })

  it('links a whole selected heading line after its marker, and puts the pair after a selected bare marker', () => {
    const { container } = render(<MarkdownEditor value={'> ## Title\n- milk'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0, 11)

    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('> ## [Title](url)\n- milk')
    expect(selectedText(view)).toBe('url')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('> ## Title\n- milk')
    // Only "- " of the list item.
    select(view, 11, 13)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('> ## Title\n- **milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(14)
  })

  it('puts the pair after the list marker for a bare cursor or a selected space in front of it', () => {
    const { container } = render(<MarkdownEditor value="- milk" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    // Cursor at the start of the line, before "- ".
    select(view, 0)

    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('- ****milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(4)

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('- milk')
    // Only the space after "-".
    select(view, 1, 2)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('- ****milk')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(4)
  })

  it('leaves the note alone when the selected text spans more than one line', () => {
    const onChange = vi.fn()
    const value = '- milk\n- eggs\n\nAfter'
    const { container } = render(<MarkdownEditor value={value} onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 2, value.length)

    for (const letter of ['b', 'i', 'k']) {
      expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
    }

    expect(view.state.doc.toString()).toBe(value)
    expect(selectedText(view)).toBe('milk\n- eggs\n\nAfter')

    // Across two list items. CodeMirror's Ctrl-i would select the whole list here.
    select(view, 2, 11)
    for (const letter of ['b', 'i', 'k']) {
      expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
    }
    expect(selectedText(view)).toBe('milk\n- eg')

    // Only the line breaks around the blank line.
    select(view, 13, 15)
    for (const letter of ['b', 'i', 'k']) {
      expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
    }

    expect(view.state.doc.toString()).toBe(value)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('redoes on Ctrl-Shift-z as well as Ctrl-y', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 1)
    type(view, 'b')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('a')

    expect(pressCtrl(view, 'z', { shift: true }).defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('ab')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('a')
    pressCtrl(view, 'y')
    expect(view.state.doc.toString()).toBe('ab')
  })

  it('redoes on Ctrl-Shift-z with Caps Lock on, and Ctrl-Shift-k still deletes the line', () => {
    const { container } = render(<MarkdownEditor value="a" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 1)
    type(view, 'b')
    select(view, 0, 1)
    pressCtrl(view, 'b')
    pressCtrl(view, 'z')
    // A redo is waiting; an undo would take away the typed "b" instead.
    expect(view.state.doc.toString()).toBe('ab')

    const redoEvent = pressCtrlShiftWithCapsLock(view, 'z')
    expect(redoEvent.getModifierState('CapsLock')).toBe(true)
    expect(redoEvent.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('**a**b')

    // CodeMirror deletes the line on Ctrl-Shift-k, with or without Caps Lock;
    // Caps Lock must not turn it into Ctrl-k, which inserts a link.
    setDoc(view, 'one\ntwo')
    select(view, 1)
    pressCtrl(view, 'k', { shift: true })
    expect(view.state.doc.toString()).toBe('two')
    setDoc(view, 'one\ntwo')
    select(view, 1)
    pressCtrlShiftWithCapsLock(view, 'k')
    expect(view.state.doc.toString()).toBe('two')

    // Ctrl-Shift-b and Ctrl-Shift-i have no binding: with Caps Lock on they
    // still go to the browser, as they do without it, and do not bold.
    setDoc(view, 'word')
    select(view, 0, 4)
    for (const letter of ['b', 'i']) {
      expect(pressCtrlShiftWithCapsLock(view, letter).defaultPrevented).toBe(false)
    }
    expect(view.state.doc.toString()).toBe('word')

    // Caps Lock without Shift: the letter arrives in uppercase and still means Ctrl-b.
    setDoc(view, 'word')
    select(view, 0, 4)
    pressCtrl(view, 'B')
    expect(view.state.doc.toString()).toBe('**word**')
  })

  it('takes bold and italic off the selected text on a second press, each press its own undo step', () => {
    const onChange = vi.fn()
    const { container } = render(<MarkdownEditor value="Some bold text" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 5, 9)

    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('Some **bold** text')
    expect(pressCtrl(view, 'b').defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe('Some bold text')
    expect(selectedText(view)).toBe('bold')
    expect(onChange).toHaveBeenLastCalledWith('Some bold text')

    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('Some *bold* text')
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('Some bold text')
    expect(selectedText(view)).toBe('bold')

    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some *bold* text')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold text')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some **bold** text')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Some bold text')
  })

  it('takes the markup off when the selection includes the markers, and leaves the other kind in place', () => {
    const { container } = render(<MarkdownEditor value="**bold** and *it*" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0, 8)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('bold and *it*')
    expect(selectedText(view)).toBe('bold')

    select(view, 9, 13)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('bold and it')
    expect(selectedText(view)).toBe('it')

    // Ctrl-i on bold text adds italic, and each key then takes off only its own markup.
    setDoc(view, '**word**')
    select(view, 2, 6)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('***word***')
    expect(selectedText(view)).toBe('word')
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('**word**')
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('***word***')
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('*word*')
    expect(selectedText(view)).toBe('word')

    setDoc(view, '***word***')
    select(view, 0, 10)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('*word*')
    select(view, 0, 6)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('word')
  })

  it('takes the markup off the text the cursor is in, and an empty pair at the cursor', () => {
    const { container } = render(<MarkdownEditor value="Two **bold words** here" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 8)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('Two bold words here')
    expect(view.state.selection.main.head).toBe(6)
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('Two **bold words** here')

    // Underscore emphasis is read the same way.
    setDoc(view, 'an _under_ score')
    select(view, 5)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('an under score')
    expect(view.state.selection.main.head).toBe(4)

    // A second press at a bare cursor takes back the pair the first one inserted.
    setDoc(view, 'x')
    select(view, 1)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('x****')
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('x******')
    expect(view.state.selection.main.head).toBe(4)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('x**')
    expect(view.state.selection.main.head).toBe(2)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('x')
    expect(view.state.selection.main.head).toBe(1)

    // Here the star before the cursor closes "*a*": it is not an empty pair.
    setDoc(view, '*a**')
    select(view, 3)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('*a****')
    expect(view.state.selection.main.head).toBe(4)
  })

  it('escapes brackets in the link text so the link stays valid, but not inside code spans', () => {
    const value = 'Read [draft] \\[v2\\] \\\\[x] `arr[0]` C:\\'
    const { container } = render(<MarkdownEditor value={value} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0, value.length)

    pressCtrl(view, 'k')

    const linked = '[Read \\[draft\\] \\[v2\\] \\\\\\[x\\] `arr[0]` C:\\\\](url)'
    expect(view.state.doc.toString()).toBe(linked)
    expect(selectedText(view)).toBe('url')
    const tree = ensureSyntaxTree(view.state, linked.length, 1000)
    const link = tree?.resolveInner(0, 1).parent
    expect([link?.name, link?.from, link?.to]).toEqual(['Link', 0, linked.length])
  })

  it('makes a selected address the link target with the cursor ready for the link text', () => {
    const { container } = render(<MarkdownEditor value="See https://example.com/a now" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 4, 25)

    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('See [](https://example.com/a) now')
    expect(view.state.selection.main.empty).toBe(true)
    expect(view.state.selection.main.head).toBe(5)
    type(view, 'the page')
    expect(view.state.doc.toString()).toBe('See [the page](https://example.com/a) now')

    // Parentheses in the address go inside angle brackets, so they cannot end the target.
    setDoc(view, 'https://en.wikipedia.org/wiki/Foo_(bar)')
    select(view, 0, 39)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('[](<https://en.wikipedia.org/wiki/Foo_(bar)>)')

    // Text that is not an address on its own stays the link text.
    setDoc(view, 'example.com')
    select(view, 0, 11)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('[example.com](url)')

    setDoc(view, 'mailto:ana@example.com')
    select(view, 0, 22)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('[](mailto:ana@example.com)')

    // A backslash in the target would escape its closing parenthesis.
    setDoc(view, 'https://example.com/a\\')
    select(view, 0, 22)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('[https://example.com/a\\\\](url)')
  })

  it('keeps images and code spans in the link text as they are', () => {
    const { container } = render(<MarkdownEditor value="![logo](logo.png)" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0, 17)
    pressCtrl(view, 'k')
    // Link text may hold an image, as in a linked badge.
    expect(view.state.doc.toString()).toBe('[![logo](logo.png)](url)')

    // A code span cut by the selection keeps its brackets unescaped.
    setDoc(view, 'x [a] `b[c]`')
    select(view, 0, 9)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toMatch(/^\[x \\\[a\\\] `b\[\]\(url\)/)
  })

  it('treats stars in code or after a backslash as text, not as an empty pair', () => {
    const { container } = render(<MarkdownEditor value="`x**y`" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 3)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('`x****y`')

    setDoc(view, '```\na****b\n```')
    select(view, 7)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('```\na********b\n```')

    setDoc(view, '\\****')
    select(view, 3)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('\\********')
  })

  it("keeps a heading's closing # sequence outside the markup", () => {
    const { container } = render(<MarkdownEditor value="## Title ##" onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 0, 11)

    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('## **Title** ##')
    expect(selectedText(view)).toBe('Title')
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('## Title ##')
    select(view, 0, 11)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('## *Title* ##')
    pressCtrl(view, 'z')
    select(view, 0, 11)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('## [Title](url) ##')

    // A cursor after the closing sequence, or only the sequence selected: the pair goes after the text.
    setDoc(view, '## Title ##')
    select(view, 11)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('## Title**** ##')
    expect(view.state.selection.main.head).toBe(10)
    setDoc(view, '> ## Title ##')
    select(view, 11, 13)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('> ## Title** ##')

    // A heading with no text, a heading underline and a code fence have no
    // place for the markup: it would turn them into text.
    for (const [text, anchor, head] of [
      ['## ##', 5, 5],
      ['##', 2, 2],
      ['#', 0, 1],
      ['Title\n===', 6, 9],
      ['Title\n---', 6, 9],
      ['```js\ncode\n```', 0, 5],
      ['```js\ncode\n```', 11, 14],
    ] as const) {
      setDoc(view, text)
      select(view, anchor, head)
      for (const letter of ['b', 'i', 'k']) {
        expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
      }
      expect(view.state.doc.toString()).toBe(text)
    }
  })

  it('changes nothing where a marker would follow a backslash, which would escape it', () => {
    const { container } = render(<MarkdownEditor value={'Path C:\\dir\\'} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 5, 12)
    for (const letter of ['b', 'i']) {
      expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
    }
    expect(view.state.doc.toString()).toBe('Path C:\\dir\\')

    setDoc(view, 'C:\\dir\\name')
    select(view, 7, 11)
    for (const letter of ['b', 'i', 'k']) {
      pressCtrl(view, letter)
    }
    expect(view.state.doc.toString()).toBe('C:\\dir\\name')

    // Two backslashes are one escaped backslash: the marker after them is not escaped.
    setDoc(view, 'a\\\\b')
    select(view, 3, 4)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('a\\\\**b**')
  })

  it('keeps markup inside one table cell and leaves the | separators outside', () => {
    const table = '| a | b |\n| --- | --- |\n| milk | eggs |'
    const cells = () => {
      const names: string[] = []
      markdownLanguage.parser.parse(view.state.doc.toString()).iterate({
        enter: (node) => {
          if (node.name === 'TableCell') names.push(view.state.sliceDoc(node.from, node.to))
        },
      })
      return names
    }
    const { container } = render(<MarkdownEditor value={table} onChange={() => {}} ariaLabel="Note body" />)
    const view = viewOf(container)

    select(view, 26, 30)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('| a | b |\n| --- | --- |\n| **milk** | eggs |')
    pressCtrl(view, 'z')

    // The pipes around one cell are selected too: the markup goes inside them.
    select(view, 24, 31)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('| a | b |\n| --- | --- |\n| *milk* | eggs |')
    expect(cells()).toEqual(['a', 'b', '*milk*', 'eggs'])
    pressCtrl(view, 'z')

    select(view, 33, 37)
    pressCtrl(view, 'k')
    expect(view.state.doc.toString()).toBe('| a | b |\n| --- | --- |\n| milk | [eggs](url) |')
    expect(cells()).toEqual(['a', 'b', 'milk', '[eggs](url)'])
    pressCtrl(view, 'z')

    // A cursor next to a pipe inside the row: the pair joins that cell.
    select(view, 31)
    pressCtrl(view, 'i')
    expect(cells()).toEqual(['a', 'b', 'milk **', 'eggs'])
    pressCtrl(view, 'z')
    select(view, 32)
    pressCtrl(view, 'i')
    expect(cells()).toEqual(['a', 'b', 'milk', '** eggs'])
    pressCtrl(view, 'z')

    // Text in two cells, the whole row, the row of dashes, or a cursor before
    // the first or after the last pipe: no place for the markup that keeps the
    // table, so nothing changes.
    for (const [anchor, head] of [[26, 37], [24, 39], [12, 12], [14, 17], [24, 24], [39, 39]]) {
      select(view, anchor, head)
      for (const letter of ['b', 'i', 'k']) {
        expect(pressCtrl(view, letter).defaultPrevented).toBe(true)
      }
      expect(view.state.doc.toString()).toBe(table)
    }

    // An escaped pipe is cell text, and a table in a quote keeps its cells too.
    setDoc(view, '| a \\| x | b |\n|---|---|')
    select(view, 2, 8)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('| **a \\| x** | b |\n|---|---|')
    setDoc(view, '> | a | b |\n> |---|---|\n> | c | d |')
    select(view, 26, 30)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('> | a | b |\n> |---|---|\n> | **c** | d |')

    // A table in a list item, and rows without outer pipes.
    setDoc(view, '- | a | b |\n  |---|---|\n  | c | d |')
    select(view, 28, 29)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('- | a | b |\n  |---|---|\n  | **c** | d |')
    setDoc(view, 'a | b\n--|--\nc | d')
    select(view, 12, 13)
    pressCtrl(view, 'b')
    expect(view.state.doc.toString()).toBe('a | b\n--|--\n**c** | d')
    select(view, 21)
    pressCtrl(view, 'i')
    expect(view.state.doc.toString()).toBe('a | b\n--|--\n**c** | d**')
  })

  it('changes nothing on Ctrl-b, Ctrl-i, Ctrl-k or Ctrl-Shift-z while read-only', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<MarkdownEditor value="abc" onChange={onChange} ariaLabel="Note body" />)
    const view = viewOf(container)
    select(view, 3)
    type(view, 'd')
    pressCtrl(view, 'z')
    expect(view.state.doc.toString()).toBe('abc')
    const editsBefore = onChange.mock.calls.length

    rerender(<MarkdownEditor value="abc" onChange={onChange} ariaLabel="Note body" readOnly />)
    expect(view.state.readOnly).toBe(true)
    select(view, 0, 3)

    // In a browser, an editor that turns read-only can keep the focus it had, so the keys can still reach it.
    for (const letter of ['b', 'i', 'k']) {
      pressCtrl(view, letter)
    }
    pressCtrl(view, 'z', { shift: true })

    expect(view.state.doc.toString()).toBe('abc')
    expect(selectedText(view)).toBe('abc')
    expect(onChange).toHaveBeenCalledTimes(editsBefore)
  })

  it('points the editable content at its description, and follows a new one', () => {
    const { container, rerender } = render(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Note body" />)
    const content = () => container.querySelector('.cm-content')
    // Its own precondition: no description without the prop.
    expect(content()).not.toHaveAttribute('aria-describedby')

    rerender(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Note body" ariaDescribedBy="hint-a" />)
    expect(content()).toHaveAttribute('aria-describedby', 'hint-a')

    rerender(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Note body" ariaDescribedBy="hint-b" />)
    expect(content()).toHaveAttribute('aria-describedby', 'hint-b')

    rerender(<MarkdownEditor value="" onChange={() => {}} ariaLabel="Note body" />)
    expect(content()).not.toHaveAttribute('aria-describedby')
  })

  it('draws links in the readable primary text color, not the raw brand color', () => {
    const { container } = render(<MarkdownEditor value="[site](https://example.test)" onChange={() => {}} ariaLabel="Note body" />)
    const styles = [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]
      .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
      .join('\n')
    // Its own precondition: the link is highlighted at all.
    expect(container.querySelector('.cm-content span')).not.toBeNull()
    expect(styles).toContain('rgb(var(--primary-text))')
    expect(styles).not.toContain('rgb(16, 185, 129)')
  })
})

/**
 * A stand-in for the data a paste or a drop carries, since jsdom has neither
 * DataTransfer nor ClipboardEvent: strings by type, then files, listed as a
 * browser lists them ("Files" among the types when there are files).
 */
function transfer(strings: Record<string, string>, files: File[] = []): DataTransfer {
  return {
    types: [...Object.keys(strings), ...(files.length > 0 ? ['Files'] : [])],
    files,
    // CodeMirror asks for "Text" on a drop, which browsers answer with the plain text.
    getData: (type: string) => strings[type === 'Text' ? 'text/plain' : type] ?? '',
  } as unknown as DataTransfer
}

function paste(view: EditorView, data: DataTransfer): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: data })
  act(() => {
    view.contentDOM.dispatchEvent(event)
  })
  return event
}

function drop(view: EditorView, data: DataTransfer): Event {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperties(event, { dataTransfer: { value: data }, clientX: { value: 0 }, clientY: { value: 0 } })
  act(() => {
    view.contentDOM.dispatchEvent(event)
  })
  return event
}

const PNG = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])], 'photo.png', { type: 'image/png' })
const PDF = () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x0a, 0x00, 0x01, 0x02, 0x03])], 'report.pdf', { type: 'application/pdf' })
const TXT = () => new File(['Dropped line'], 'list.txt', { type: 'text/plain' })
const SVG = () => new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'icon.svg', { type: 'image/svg+xml' })

const PLAN = 'Weekend plan\nGroceries: eggs, rice'
const GROCERIES = { anchor: 13, head: PLAN.length }

describe('MarkdownEditor: a paste or drop that brings no text', () => {
  // The editor reads dropped files with FileReader, which jsdom finishes on a timer; counting the
  // reads still running lets a test wait for them however slow the machine is.
  const readAsText = FileReader.prototype.readAsText
  let reading = 0
  beforeAll(() => {
    FileReader.prototype.readAsText = function (this: FileReader, blob: Blob, encoding?: string) {
      reading += 1
      this.addEventListener('loadend', () => { reading -= 1 }, { once: true })
      readAsText.call(this, blob, encoding)
    }
  })
  afterAll(() => {
    FileReader.prototype.readAsText = readAsText
  })

  /** Waits until every dropped file has been read and the editor has acted on what it read. */
  async function settleReads() {
    await act(async () => {
      await vi.waitFor(() => expect(reading).toBe(0), { timeout: 10000 })
      // The editor acts once its promise of the reads settles, after the last read ends.
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  function editor({ readOnly = false } = {}) {
    const onChange = vi.fn()
    const onRefusedInput = vi.fn()
    const result = render(
      <MarkdownEditor value={PLAN} onChange={onChange} onRefusedInput={onRefusedInput} ariaLabel="Note body" readOnly={readOnly} />,
    )
    const view = viewOf(result.container)
    select(view, GROCERIES.anchor, GROCERIES.head)
    // Its own precondition: the second line is selected.
    expect(selectedText(view)).toBe('Groceries: eggs, rice')
    return { ...result, view, onChange, onRefusedInput }
  }

  function expectUntouched(view: EditorView, onChange: ReturnType<typeof vi.fn>) {
    expect(view.state.doc.toString()).toBe(PLAN)
    expect(view.state.selection.main).toMatchObject({ anchor: GROCERIES.anchor, head: GROCERIES.head })
    expect(onChange).not.toHaveBeenCalled()
  }

  it.each([
    ['an image alone', transfer({}, [PNG()]), 'file'],
    ['an image with HTML and no plain text', transfer({ 'text/html': '<img src="https://example.test/a.png">' }, [PNG()]), 'file'],
    ['a file that is not an image', transfer({}, [PDF()]), 'file'],
    ['HTML alone', transfer({ 'text/html': '<b>bold</b>' }), 'noText'],
    // Some browsers list an image or "Files" among the types with no file object to go with it.
    ['an image type with no file object', transfer({ 'image/png': '' }), 'file'],
    ['"Files" with no file object', { types: ['Files'], files: [], getData: () => '' } as unknown as DataTransfer, 'file'],
  ])('keeps the selected text when %s is pasted over it, and reports it', (_label, data, kind) => {
    const { view, onChange, onRefusedInput } = editor()
    const event = paste(view, data)
    expectUntouched(view, onChange)
    expect(event.defaultPrevented).toBe(true)
    expect(onRefusedInput).toHaveBeenCalledTimes(1)
    expect(onRefusedInput).toHaveBeenCalledWith(kind)
  })

  it.each([
    ['plain text', transfer({ 'text/plain': 'Pasted words' }), 'Pasted words'],
    ['an image with plain text', transfer({ 'text/plain': 'Caption text' }, [PNG()]), 'Caption text'],
    ['a list of links', transfer({ 'text/uri-list': 'https://example.test/page' }), 'https://example.test/page'],
  ])('still pastes %s over the selection', (_label, data, text) => {
    const { view, onChange, onRefusedInput } = editor()
    paste(view, data)
    expect(view.state.doc.toString()).toBe(`Weekend plan\n${text}`)
    expect(onChange).toHaveBeenLastCalledWith(`Weekend plan\n${text}`)
    expect(onRefusedInput).not.toHaveBeenCalled()
  })

  it('keeps the note and the selection when an image file is dropped, and reports it', async () => {
    const { view, onChange, onRefusedInput } = editor()
    const event = drop(view, transfer({}, [PNG()]))
    expect(event.defaultPrevented).toBe(true)
    // Refused at once: an image is never read.
    expect(onRefusedInput).toHaveBeenCalledWith('file')
    await settleReads()
    expectUntouched(view, onChange)
    expect(onRefusedInput).toHaveBeenCalledTimes(1)
  })

  it('refuses a dropped SVG image, though its file reads as text', async () => {
    const { view, onChange, onRefusedInput } = editor()
    drop(view, transfer({}, [SVG()]))
    await settleReads()
    expectUntouched(view, onChange)
    expect(onRefusedInput).toHaveBeenCalledWith('file')
  })

  it('adds nothing for a dropped file that is not text, and reports it', async () => {
    const { view, onChange, onRefusedInput } = editor()
    const event = drop(view, transfer({}, [PDF()]))
    expect(event.defaultPrevented).toBe(true)
    await settleReads()
    expectUntouched(view, onChange)
    expect(onRefusedInput).toHaveBeenCalledTimes(1)
    expect(onRefusedInput).toHaveBeenCalledWith('file')
  })


  it('refuses an image dragged from a web page with its address and HTML but no plain text', () => {
    const { view, onChange, onRefusedInput } = editor()
    const event = drop(view, transfer({ 'text/uri-list': 'https://example.test/a.png', 'text/html': '<img src="https://example.test/a.png" alt="A">' }))
    expect(event.defaultPrevented).toBe(true)
    expectUntouched(view, onChange)
    expect(onRefusedInput).toHaveBeenCalledWith('file')
  })

  it.each([
    ['HTML alone', transfer({ 'text/html': '<b>Bold words</b>' })],
    ['HTML with an image but no address', transfer({ 'text/html': '<img alt="Chart" src="https://example.test/chart.png"><span>Chart caption</span>' })],
    ['an address with HTML that holds no image', transfer({ 'text/uri-list': 'https://example.test/page', 'text/html': '<a href="https://example.test/page">Example page</a>' })],
  ])('leaves a drop of %s, with no file and no plain text, to CodeMirror and the browser', (_label, data) => {
    const { view, onChange, onRefusedInput } = editor()
    const event = drop(view, data)
    // Neither the guard nor CodeMirror takes it, so the browser's own drop runs (Firefox adds the text of the HTML).
    expect(event.defaultPrevented).toBe(false)
    expectUntouched(view, onChange)
    expect(onRefusedInput).not.toHaveBeenCalled()
  })

  it.each([
    ['plain text', transfer({ 'text/plain': 'Dragged words' }), 'Dragged words'],
    ['a link dragged from a web page', transfer({ 'text/plain': 'https://example.test/page', 'text/uri-list': 'https://example.test/page', 'text/html': '<a href="https://example.test/page">Example page</a>' }), 'https://example.test/page'],
    // As Firefox and WebKit send an image dragged from a web page: its address as plain text.
    ['an image dragged from a web page with its address as plain text', transfer({ 'text/plain': 'https://example.test/a.png', 'text/uri-list': 'https://example.test/a.png', 'text/html': '<img src="https://example.test/a.png" alt="A">' }), 'https://example.test/a.png'],
  ])('still drops %s at the drop point', (_label, data, text) => {
    const { view, onChange, onRefusedInput } = editor()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(0)
    const event = drop(view, data)
    expect(event.defaultPrevented).toBe(true)
    expect(view.state.doc.toString()).toBe(`${text}${PLAN}`)
    expect(selectedText(view)).toBe(text)
    expect(onChange).toHaveBeenLastCalledWith(`${text}${PLAN}`)
    expect(onRefusedInput).not.toHaveBeenCalled()
  })

  it('still puts a dropped text file in at the drop point and selects it', async () => {
    const { view, onChange, onRefusedInput } = editor()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(0)
    drop(view, transfer({}, [TXT()]))
    await settleReads()
    expect(view.state.doc.toString()).toBe(`Dropped line${PLAN}`)
    expect(selectedText(view)).toBe('Dropped line')
    expect(onChange).toHaveBeenLastCalledWith(`Dropped line${PLAN}`)
    expect(onRefusedInput).not.toHaveBeenCalled()
  })

  it.each([
    ['an image', [PNG(), TXT()]],
    ['a file that is not text', [PDF(), TXT()]],
  ])('adds nothing when %s comes with a text file, and reports it', async (_label, files) => {
    const { view, onChange, onRefusedInput } = editor()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(0)
    drop(view, transfer({}, files))
    await settleReads()
    expectUntouched(view, onChange)
    expect(onRefusedInput).toHaveBeenCalledTimes(1)
    expect(onRefusedInput).toHaveBeenCalledWith('file')
  })

  it('takes dropped files before the text that comes with them, as CodeMirror does', async () => {
    const { view, onChange, onRefusedInput } = editor()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(0)
    // An image with a caption: the image is refused, and its caption does not go in instead.
    drop(view, transfer({ 'text/plain': 'Caption text' }, [PNG()]))
    await settleReads()
    expectUntouched(view, onChange)
    expect(onRefusedInput).toHaveBeenCalledWith('file')

    // A text file with a caption: the file's text goes in, not the caption.
    drop(view, transfer({ 'text/plain': 'Caption text' }, [TXT()]))
    await settleReads()
    expect(view.state.doc.toString()).toBe(`Dropped line${PLAN}`)
    expect(onRefusedInput).toHaveBeenCalledTimes(1)
  })

  it('adds nothing when the note turns read-only while a dropped file is read', async () => {
    const { view, onChange, onRefusedInput, rerender } = editor()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(0)
    drop(view, transfer({}, [TXT()]))
    // Its own precondition: the file is still being read when the note turns read-only.
    expect(reading).toBeGreaterThan(0)
    rerender(<MarkdownEditor value={PLAN} onChange={onChange} onRefusedInput={onRefusedInput} ariaLabel="Note body" readOnly />)
    await settleReads()
    expect(view.state.doc.toString()).toBe(PLAN)
    expect(onChange).not.toHaveBeenCalled()
    expect(onRefusedInput).not.toHaveBeenCalled()
  })

  it('reports nothing once the editor has closed while a dropped file was read', async () => {
    const { view, onRefusedInput, unmount } = editor()
    drop(view, transfer({}, [PDF()]))
    // Its own precondition: the file is still being read when the editor closes.
    expect(reading).toBeGreaterThan(0)
    unmount()
    await settleReads()
    expect(onRefusedInput).not.toHaveBeenCalled()
  })

  it('leaves a paste and a drop on a read-only note to CodeMirror, which takes neither', async () => {
    const { view, onChange, onRefusedInput } = editor({ readOnly: true })
    paste(view, transfer({}, [PNG()]))
    drop(view, transfer({}, [PDF()]))
    await settleReads()
    expectUntouched(view, onChange)
    expect(onRefusedInput).not.toHaveBeenCalled()
  })
})

describe('MarkdownEditor: focusRequest', () => {
  const props = { value: 'First line\nSecond line', onChange: () => {}, ariaLabel: 'Note body' }

  it('does not take focus when it mounts with no request', () => {
    const { container } = render(<MarkdownEditor {...props} />)
    expect(viewOf(container).hasFocus).toBe(false)
  })

  it('takes focus with the caret at the start when it mounts with a request, as an editor that loaded after Enter', () => {
    const { container } = render(<MarkdownEditor {...props} focusRequest={1} />)
    const view = viewOf(container)
    expect(view.hasFocus).toBe(true)
    expect(view.state.selection.main.anchor).toBe(0)
    expect(view.state.selection.main.head).toBe(0)
  })

  it('takes focus, caret at the start, each time the request grows, and not when it stays', () => {
    const { container, rerender } = render(<MarkdownEditor {...props} focusRequest={0} />)
    const view = viewOf(container)
    select(view, 8)
    rerender(<MarkdownEditor {...props} focusRequest={1} />)
    expect(view.hasFocus).toBe(true)
    expect(view.state.selection.main.head).toBe(0)

    select(view, 8)
    ;(document.activeElement as HTMLElement).blur()
    rerender(<MarkdownEditor {...props} placeholder="Write" focusRequest={1} />)
    expect(view.hasFocus).toBe(false)
    expect(view.state.selection.main.head).toBe(8)

    rerender(<MarkdownEditor {...props} focusRequest={2} />)
    expect(view.hasFocus).toBe(true)
    expect(view.state.selection.main.head).toBe(0)
  })

  it('does not take a request from before it loaded when focus has moved on to something else', () => {
    const other = document.createElement('input')
    document.body.appendChild(other)
    other.focus()
    const { container } = render(<MarkdownEditor {...props} focusRequest={1} />)
    expect(viewOf(container).hasFocus).toBe(false)
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('takes a request from before it loaded when focus is still on the title that asked', () => {
    const title = document.createElement('textarea')
    title.setAttribute('data-note-title', '')
    document.body.appendChild(title)
    title.focus()
    const { container } = render(<MarkdownEditor {...props} focusRequest={1} />)
    expect(viewOf(container).hasFocus).toBe(true)
    title.remove()
  })

  it('does not take a refused request in a view built again either', () => {
    const other = document.createElement('input')
    document.body.appendChild(other)
    other.focus()
    const { container } = render(<StrictMode><MarkdownEditor {...props} focusRequest={1} /></StrictMode>)
    expect(viewOf(container).hasFocus).toBe(false)
    expect(document.activeElement).toBe(other)
    other.remove()
  })

  it('takes a request in the same view even after an earlier one was refused', () => {
    const other = document.createElement('input')
    document.body.appendChild(other)
    other.focus()
    const { container, rerender } = render(<MarkdownEditor {...props} focusRequest={1} />)
    expect(viewOf(container).hasFocus).toBe(false)
    rerender(<MarkdownEditor {...props} focusRequest={0} />)
    rerender(<MarkdownEditor {...props} focusRequest={1} />)
    expect(viewOf(container).hasFocus).toBe(true)
    other.remove()
  })

  it('takes the request again in a view built again, as Strict Mode does in development', () => {
    const { container } = render(<StrictMode><MarkdownEditor {...props} focusRequest={1} /></StrictMode>)
    expect(viewOf(container).hasFocus).toBe(true)
  })

  it('takes focus on a read-only editor too, so a request is never lost to a state change', () => {
    const { container } = render(<MarkdownEditor {...props} readOnly focusRequest={1} />)
    expect(viewOf(container).hasFocus).toBe(true)
  })
})

// Chromium and WebKit keep one undo history for the whole page. When its newest step is an edit of the text,
// Ctrl+Z pressed in another field reaches the editor as a beforeinput event, and the history would undo the text.
describe('MarkdownEditor: browser undo and redo while the text does not have the focus', () => {
  function browserSends(view: EditorView, inputType: 'historyUndo' | 'historyRedo'): InputEvent {
    const event = new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true })
    act(() => {
      view.contentDOM.dispatchEvent(event)
    })
    return event
  }

  function focus(element: HTMLElement) {
    act(() => element.focus())
    expect(document.activeElement).toBe(element)
  }

  /** A note's editor with text typed into it, beside another field such as the title. */
  function typedInto(onChange = vi.fn()) {
    const editor = (value: string) => (
      <>
        <input aria-label="Title" />
        <MarkdownEditor value={value} onChange={onChange} ariaLabel="Note body" />
      </>
    )
    const { container, rerender } = render(editor('first'))
    const view = viewOf(container)
    focus(view.contentDOM)
    select(view, 5)
    type(view, ' second')
    expect(onChange).toHaveBeenLastCalledWith('first second')
    const title = screen.getByRole('textbox', { name: 'Title' })
    return { view, title, onChange, adopt: (value: string) => rerender(editor(value)) }
  }

  it('leaves the text alone on an undo while the title has the focus, and takes the event', () => {
    const { view, title, onChange } = typedInto()
    focus(title)

    const event = browserSends(view, 'historyUndo')

    expect(view.state.doc.toString()).toBe('first second')
    // Left alone, the browser would undo in the editor's page text itself.
    expect(event.defaultPrevented).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('leaves the text alone on a redo while the title has the focus, and takes the event', () => {
    const { view, title, onChange } = typedInto()
    browserSends(view, 'historyUndo')
    expect(view.state.doc.toString()).toBe('first')
    focus(title)

    const event = browserSends(view, 'historyRedo')

    expect(view.state.doc.toString()).toBe('first')
    expect(event.defaultPrevented).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('leaves the text alone while no field has the focus', () => {
    const { view, onChange } = typedInto()
    act(() => view.contentDOM.blur())
    expect(document.activeElement).toBe(document.body)

    browserSends(view, 'historyUndo')

    expect(view.state.doc.toString()).toBe('first second')
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('leaves the text alone while its own find field has the focus', () => {
    const { view, onChange } = typedInto()
    act(() => {
      openSearchPanel(view)
    })
    focus(view.dom.querySelector('input[name="search"]') as HTMLInputElement)

    browserSends(view, 'historyUndo')

    expect(view.state.doc.toString()).toBe('first second')
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('undoes and redoes again once the focus is back in the text', () => {
    const { view, title } = typedInto()
    focus(title)
    browserSends(view, 'historyUndo')
    expect(view.state.doc.toString()).toBe('first second')
    focus(view.contentDOM)

    browserSends(view, 'historyUndo')
    expect(view.state.doc.toString()).toBe('first')
    browserSends(view, 'historyRedo')
    expect(view.state.doc.toString()).toBe('first second')
  })

  // A value from outside takes the history out of the editor and puts a new one in.
  it('still leaves the text alone after a new value has replaced the history', () => {
    const { view, title, adopt } = typedInto()
    adopt('from another device')
    select(view, 19)
    type(view, ' and mine')
    expect(undoDepth(view.state)).toBeGreaterThan(0)
    focus(title)

    browserSends(view, 'historyUndo')

    expect(view.state.doc.toString()).toBe('from another device and mine')
  })
})

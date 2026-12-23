'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  findClusterBreak,
  type Extension,
  type Line,
  type SelectionRange,
  type StateCommand,
} from '@codemirror/state'
import {
  EditorView,
  ViewPlugin,
  drawSelection,
  keymap,
  placeholder as placeholderExtension,
  runScopeHandlers,
  type KeyBinding,
  type ViewUpdate,
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory,
  redo,
  selectParentSyntax,
} from '@codemirror/commands'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { highlightSelectionMatches, search, searchKeymap, searchPanelOpen } from '@codemirror/search'
import { tags } from '@lezer/highlight'
import { keyboardOpen, noteFitsAboveKeyboard, onNoteFit, visibleTop } from './visible-area'

interface MarkdownEditorProps {
  value: string
  onChange: (value: string) => void
  ariaLabel: string
  readOnly?: boolean
  placeholder?: string
  className?: string
  /** Id of the element that describes the editor, such as how to leave it with the keyboard. */
  ariaDescribedBy?: string
  /** A paste brought no text, or a dropped image or file did not go in; the note and the selection stayed as they were. */
  onRefusedInput?: (refused: RefusedInput) => void
  /**
   * A counter. When it grows, or when the editor mounts with it above zero (the editor's code
   * loads after the page, so a request can come first), the editor takes focus with the caret at
   * the start of the text.
   */
  focusRequest?: number
}

/**
 * What a refused paste or drop held: an image or another file that is not
 * text ('file'), or, for a paste, no file and no plain text, such as HTML
 * alone ('noText').
 */
export type RefusedInput = 'file' | 'noText'

/** Marks document replacements that come from props, so they are not reported as edits. */
const externalChange = Annotation.define<boolean>()

// Colours come from the app's theme variables so light and dark mode both work.
const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '0.9375rem',
    color: 'rgb(var(--foreground))',
    backgroundColor: 'rgb(var(--surface))',
  },
  '.cm-scroller': {
    // Prose is set in the app's face; code spans switch back to monospace below.
    fontFamily: 'inherit',
    lineHeight: '1.6',
    overflow: 'auto',
  },
  '.cm-content': { padding: '0.75rem' },
  '.cm-line': { padding: '0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'rgb(var(--foreground))' },
  // The focused selector mirrors CodeMirror's base theme rule; anything less
  // specific loses to its pale light-mode colour, even in dark mode.
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'rgba(16, 185, 129, 0.25)',
  },
  '.cm-selectionMatch': { backgroundColor: 'rgba(16, 185, 129, 0.15)' },
  '.cm-searchMatch': { backgroundColor: 'rgba(245, 158, 11, 0.35)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgba(245, 158, 11, 0.6)' },
  '.cm-placeholder': { color: 'rgb(var(--muted))' },
  '.cm-panels': {
    backgroundColor: 'rgb(var(--background))',
    color: 'rgb(var(--foreground))',
    borderColor: 'rgb(var(--border))',
  },
  '.cm-panel.cm-search': { padding: '0.5rem 0.75rem' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button': {
    backgroundColor: 'rgb(var(--surface))',
    color: 'rgb(var(--foreground))',
    border: '1px solid rgb(var(--border))',
    borderRadius: '0.375rem',
    padding: '0.125rem 0.5rem',
    margin: '0.125rem',
  },
  '.cm-panel.cm-search label': { marginRight: '0.5rem' },
  // iOS Safari zooms the page in when a focused field's text is under 16px.
  // The focus target is .cm-content, not the text at the caret. Below md or on
  // a touch screen (what Tailwind's max-md: and the coarse pointer give the
  // page fields), the editor and its text fields use 16px; a desktop with a mouse keeps 15px.
  // No & inside the at-rule: style-mod would write the at-rule text as the
  // selector and drop the rule.
  '@media not all and (min-width: 768px), (pointer: coarse)': {
    '.cm-content': { fontSize: '1rem' },
    // The find fields and the go-to-line field (Mod-Alt-g), which sits in a .cm-dialog.
    '.cm-panel.cm-search .cm-textfield, .cm-dialog .cm-textfield': { fontSize: '1rem' },
  },
  // From md up, a line of text stops at about 73 characters of average English text
  // instead of growing with the window (173 at 1920 px). .cm-content itself gets the
  // width limit, not extra padding: CodeMirror sizes the selection paint and its
  // height estimates for off-screen lines from this box. The column is left-aligned
  // like the title above it, and the scroller keeps the full width, so its scrollbar
  // stays at the pane edge. The em is .cm-content's own size, so a touch screen's
  // 16px text keeps the same count; the 0.75rem padding each side sits inside the box.
  // The area beside the text would belong to the scroller, which CodeMirror does not
  // listen to (Firefox even focuses the scroller there), so an empty ::after carries
  // the content box to the scroller's edge: a click, drag, drop or right click there
  // reaches the editor as one on the text. Its width is the room beside the column
  // inside the scroller's client box, which stripWidthVar measures: a classic
  // scrollbar is already out of that box, an overlay one takes none, and the strip
  // must not add scrollable overflow, or a drag past the edge would scroll the text
  // out of view. (A CSS length such as 100cqw does not do: Chromium counts a classic
  // scrollbar in it and WebKit does not.) Before the first measure there is no strip.
  '@media (min-width: 768px)': {
    '.cm-content': { maxWidth: 'calc(36em + 1.5rem)', position: 'relative' },
    '.cm-content::after': {
      content: '""',
      position: 'absolute',
      top: '0',
      bottom: '0',
      left: '100%',
      width: 'var(--cm-strip-width, 0px)',
    },
  },
  // Below md the bottom nav can cover the foot of the editor. At the end of a
  // note, caretAboveNav can only lift the caret if the text can scroll that
  // far, so it gets the nav's height (4rem holds it) and the safe-area inset
  // as room under it.
  '@media not all and (min-width: 768px)': {
    '.cm-content': { paddingBottom: 'calc(4.75rem + env(safe-area-inset-bottom))' },
  },
  // Fitted above an iPhone's keyboard (visible-area.ts), the nav is behind the keyboard and the box is a
  // few lines tall, so that room goes. Outside the at-rule, which takes no & (see above); the attribute
  // makes it more specific than the rule there.
  '[data-note-fit=on] & .cm-content': { paddingBottom: '0.75rem' },
})

/** Asks Grammarly and the browser's spelling and writing suggestions to stay out of Find and Replace, which CodeMirror builds. */
const quietFindFields = EditorView.updateListener.of((update) => {
  if (searchPanelOpen(update.startState) || !searchPanelOpen(update.state)) return
  for (const field of update.view.dom.querySelectorAll('.cm-search input.cm-textfield')) {
    field.setAttribute('spellcheck', 'false')
    field.setAttribute('writingsuggestions', 'false')
    field.setAttribute('data-gramm', 'false')
  }
})

/** Reads how far the caret reaches under the app's bottom nav, and scrolls by that much. */
const liftAboveNav = {
  key: 'lift-above-nav',
  read(view: EditorView): { covered: number; pageRoom: number } {
    const nothing = { covered: 0, pageRoom: 0 }
    // The class that pads BottomNav (bottom-nav.tsx) for the safe area.
    const nav = view.dom.ownerDocument.querySelector('.bottom-nav-safe')?.getBoundingClientRect()
    // No nav on the screen, or display: none from md up.
    if (!nav?.height) return nothing
    const { head, assoc } = view.state.selection.main
    const caret = view.coordsAtPos(head, assoc < 0 ? -1 : 1)
    if (!caret) return nothing
    const page = view.dom.closest('main')
    // A bar pinned to the top of the page (NoteBar) covers that much of it.
    const bar = view.dom.ownerDocument.querySelector<HTMLElement>('[data-pinned-bar]')
    const barHeight = bar && getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0
    return {
      // 5px clear of the nav, the margin CodeMirror itself leaves.
      covered: caret.bottom + 5 - nav.top,
      // The page moves no further than the editor's top, so the find panel there stays on screen,
      // and no further than the bottom of the pinned bar, so the panel is not under it.
      pageRoom: page ? Math.max(0, view.dom.getBoundingClientRect().top - page.getBoundingClientRect().top - barHeight) : 0,
    }
  },
  write({ covered, pageRoom }: { covered: number; pageRoom: number }, view: EditorView) {
    if (covered <= 0) return
    let left = covered
    // The page first, which keeps more of the note on screen, then the note.
    const page = view.dom.closest('main')
    if (page) {
      const from = page.scrollTop
      page.scrollTop = from + Math.min(left, pageRoom)
      left -= page.scrollTop - from
    }
    view.scrollDOM.scrollTop += left
  },
}

/**
 * The room beside the text column in CSS px: the scroller's client box (it leaves out a classic scrollbar and
 * includes nothing for an overlay one) less the content box. One px less, because clientWidth is rounded and
 * a strip even slightly too wide would let a drag past the edge scroll sideways.
 */
const stripWidthMeasure = {
  key: 'strip-width',
  read(view: EditorView): number {
    return Math.max(0, Math.floor(view.scrollDOM.clientWidth - view.contentDOM.getBoundingClientRect().width) - 1)
  },
  write(width: number, view: EditorView) {
    const value = `${width}px`
    if (view.scrollDOM.style.getPropertyValue('--cm-strip-width') !== value) {
      view.scrollDOM.style.setProperty('--cm-strip-width', value)
    }
  },
}

/**
 * Publishes the width of the strip beside the text as --cm-strip-width (see the theme). It measures at the
 * start, when the document changes (a scrollbar appears when a note outgrows the pane) and when the scroller
 * or the text is resized, which a window resize or a browser zoom does.
 */
const stripWidthVar = ViewPlugin.fromClass(class {
  private readonly observer: ResizeObserver | null
  constructor(private readonly view: EditorView) {
    view.requestMeasure(stripWidthMeasure)
    this.observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => view.requestMeasure(stripWidthMeasure))
    this.observer?.observe(view.scrollDOM)
    this.observer?.observe(view.contentDOM)
  }
  update(update: ViewUpdate) {
    if (update.docChanged || update.geometryChanged) this.view.requestMeasure(stripWidthMeasure)
  }
  destroy() {
    this.observer?.disconnect()
  }
})

/**
 * Keeps the caret above the bottom nav when typing, moving and pasting.
 * CodeMirror brings the caret into view itself, but below md the flex boxes
 * around the editor are shorter than it; CodeMirror takes them for scroll
 * boxes and trims the caret to them, so it never scrolls the page, and a
 * scroll margin (EditorView.scrollMargins) is trimmed away with it. This
 * measures again after CodeMirror's own scroll and moves what the nav still
 * covers.
 */
const caretAboveNav = EditorView.scrollHandler.of((view) => {
  view.requestMeasure(liftAboveNav)
  return false
})

/**
 * With the on-screen keyboard up, brings the caret into the part of the screen left above it, and
 * below a bar pinned at the top (see NoteBar). Chrome for Android does this itself only while the
 * page has room to scroll, so on a small phone a caret in the middle of a note stayed behind the
 * keyboard for several lines. Scrolling an element into view is what pans the visual viewport; a
 * scroll of the window does not. Nothing happens without a keyboard, while zoomed, or with the
 * caret already in view.
 * Where the note is fitted above the keyboard (an iPhone, see visible-area.ts) the page must stay
 * where it is: the text scrolls inside its box, and only to a caret that was in it until the box
 * became shorter (by shorterBy px, Infinity when the note has just been fitted). In any other case the
 * person has scrolled away from the caret, and the text must not jump back to it; CodeMirror itself
 * follows the caret while typing.
 */
export function revealCaretAboveKeyboard(view: EditorView, shorterBy = 0) {
  const viewport = window.visualViewport
  if (!viewport || view.contentDOM !== view.dom.ownerDocument.activeElement || Math.abs(viewport.scale - 1) >= 0.01) return
  if (!keyboardOpen(viewport)) return
  const { head, assoc } = view.state.selection.main
  const caret = view.coordsAtPos(head, assoc < 0 ? -1 : 1)
  // A selector list returns the first match in document order, which can be a secondary cursor.
  const cursor = view.dom.querySelector<HTMLElement>('.cm-cursor-primary') ?? view.dom.querySelector<HTMLElement>('.cm-cursor')
  if (noteFitsAboveKeyboard(viewport)) {
    if (shorterBy <= 0) return
    const box = view.scrollDOM.getBoundingClientRect()
    const inBox = (bottom: number) => !!caret && caret.top >= box.top && caret.bottom <= bottom
    const wasInBox = shorterBy === Infinity || inBox(box.bottom + shorterBy)
    if (wasInBox && !inBox(box.bottom)) view.dispatch({ effects: EditorView.scrollIntoView(head, { y: 'nearest', yMargin: 8 }) })
    return
  }
  if (!caret || !cursor) return
  // The pinned bar covers the top of what can be seen; Back and the title must not hide the caret.
  const bar = view.dom.ownerDocument.querySelector<HTMLElement>('[data-pinned-bar]')
  const pinned = bar && getComputedStyle(bar).position === 'sticky' ? bar : null
  const barHeight = pinned ? pinned.offsetHeight : 0
  // Where the bar really ends: below the app's header when the page is not panned up to it.
  const seenFrom = visibleTop(viewport)
  const coveredTo = pinned ? Math.max(seenFrom, pinned.getBoundingClientRect().bottom) : seenFrom
  const clearTop = coveredTo + 4
  const clearBottom = seenFrom + viewport.height - 8
  if (caret.top >= clearTop && caret.bottom <= clearBottom) return
  cursor.style.scrollMarginTop = `${barHeight + 8}px`
  cursor.style.scrollMarginBottom = '12px'
  cursor.scrollIntoView({ block: 'nearest' })
}

const caretAboveKeyboard = ViewPlugin.fromClass(class {
  private frame = 0
  private shorterBy = 0
  private readonly onViewportResize = () => this.schedule()
  private readonly stopNoteFit: () => void

  constructor(private readonly view: EditorView) {
    // The keyboard opening resizes the visual viewport with the caret already placed.
    window.visualViewport?.addEventListener('resize', this.onViewportResize)
    this.stopNoteFit = onNoteFit((shorterBy) => {
      this.shorterBy += shorterBy
      this.schedule()
    })
  }

  update(update: ViewUpdate) {
    if (update.selectionSet || update.docChanged || update.focusChanged) this.schedule()
  }

  private schedule() {
    cancelAnimationFrame(this.frame)
    // After CodeMirror has measured and moved its cursor layer in this frame.
    this.frame = requestAnimationFrame(() => {
      const { shorterBy } = this
      this.shorterBy = 0
      revealCaretAboveKeyboard(this.view, shorterBy)
    })
  }

  destroy() {
    cancelAnimationFrame(this.frame)
    window.visualViewport?.removeEventListener('resize', this.onViewportResize)
    this.stopNoteFit()
  }
})

const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: '600' },
  { tag: tags.heading1, fontSize: '1.25em' },
  { tag: tags.heading2, fontSize: '1.15em' },
  { tag: tags.heading3, fontSize: '1.05em' },
  { tag: tags.strong, fontWeight: '600' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: 'rgb(var(--primary-text))', textDecoration: 'underline' },
  {
    tag: tags.monospace,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    fontSize: '0.9em',
    backgroundColor: 'rgb(var(--background))',
    borderRadius: '0.25rem',
  },
  { tag: tags.quote, color: 'rgb(var(--muted))', fontStyle: 'italic' },
  { tag: [tags.processingInstruction, tags.meta, tags.labelName, tags.contentSeparator], color: 'rgb(var(--muted))' },
])

function readOnlyExtension(readOnly: boolean): Extension {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ 'aria-readonly': readOnly ? 'true' : 'false' }),
  ]
}

function placeholderFor(text: string): Extension {
  return text ? placeholderExtension(text) : []
}

// Its own undo step: neither merged into the typing before it nor joined by
// the typing after it, so Ctrl+Z takes back the text typed into the markup first.
const formatEvent = {
  scrollIntoView: true,
  userEvent: 'input.format',
  annotations: isolateHistory.of('full'),
}

// Quote and list item markers (a list marker with an optional task box) in any
// order and indentation, then an optional heading marker. List and heading
// markers need a space after them, so "*word*" and "#tag" are text.
const blockMarker = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?(?=[ \t])))*(?:[ \t]*#{1,6}(?=[ \t]))?[ \t]*/

function contentStart(line: Line): number {
  return line.from + (blockMarker.exec(line.text)?.[0].length ?? 0)
}

type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>

/**
 * Where the text of an ATX heading on this line ends: before its closing "#"
 * sequence, as in "## Title ##", or at the line end. Null for "#" with nothing
 * after it, where markup would end the heading; undefined for other lines.
 */
function headingTextEnd(state: EditorState, line: Line): number | null | undefined {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(line.to, -1); node; node = node.parent) {
    if (!node.name.startsWith('ATXHeading')) continue
    const open = node.firstChild
    const close = node.lastChild
    if (!open || !close) return undefined
    if (close.from <= open.from || close.name !== 'HeaderMark') return line.to > open.to ? line.to : null
    let end = close.from
    while (end > line.from && /[ \t]/.test(state.sliceDoc(end - 1, end))) end -= 1
    return end
  }
  return undefined
}

/** A line of markup alone, which inline markup would turn into text: a heading underline or a code fence. */
function markupOnlyLine(state: EditorState, line: Line): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(contentStart(line), 1); node; node = node.parent) {
    const parent = node.parent?.name ?? ''
    if (node.name === 'HeaderMark' && parent.startsWith('SetextHeading')) return true
    if ((node.name === 'CodeMark' || node.name === 'CodeInfo') && parent === 'FencedCode') return true
  }
  return false
}

/**
 * The cells of the GFM table row on this line: the text between its "|"
 * separators, and text before the first or after the last one. The editor
 * parses CommonMark, where a table is a paragraph, so the block around the
 * line is parsed again as GFM, as the preview renders it. Undefined when the
 * line is not a table row, null on the row of dashes under the header.
 */
function tableCells(state: EditorState, line: Line): { from: number; to: number }[] | null | undefined {
  const pipe = line.text.indexOf('|')
  if (pipe < 0) return undefined
  let block: SyntaxNode = syntaxTree(state).resolveInner(line.from + pipe, 1)
  if (!block.parent) return undefined
  while (block.parent?.parent) block = block.parent
  const offset = block.from
  const tree = markdownLanguage.parser.parse(state.sliceDoc(block.from, block.to))
  for (let node: SyntaxNode | null = tree.resolveInner(line.from + pipe - offset, 1); node; node = node.parent) {
    if (node.name === 'Table') return null
    if (node.name !== 'TableHeader' && node.name !== 'TableRow') continue
    const cells: { from: number; to: number }[] = []
    let from = node.from
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name !== 'TableDelimiter') continue
      cells.push({ from: offset + from, to: offset + child.from })
      from = child.to
    }
    cells.push({ from: offset + from, to: offset + node.to })
    // Markup put before a leading "|" or after a trailing one would make a cell of its own.
    const last = cells.length - 1
    return cells.filter((cell, i) => (i > 0 && i < last) || state.sliceDoc(cell.from, cell.to).trim() !== '')
  }
  return undefined
}

/**
 * The part of the line that inline markup around from..to may cover: after
 * the line's block markers and before a heading's closing "#" sequence, or on
 * a table row the one cell the text is in, between its "|" separators. Null
 * where markup would break the line's structure: across table cells, on the
 * row of dashes under a table header, in a heading with no text, on a heading
 * underline or on a code fence.
 */
function markupArea(state: EditorState, line: Line, from: number, to: number): { from: number; to: number } | null {
  const cells = tableCells(state, line)
  if (cells === null) return null
  if (cells) {
    const hits = cells.filter((cell) =>
      from === to ? cell.from <= from && from <= cell.to : Math.max(from, cell.from) < Math.min(to, cell.to),
    )
    return hits.length === 1 ? hits[0] : null
  }
  if (markupOnlyLine(state, line)) return null
  const start = contentStart(line)
  const heading = headingTextEnd(state, line)
  if (heading === null) return null
  const end = heading ?? line.to
  return end < start ? null : { from: start, to: end }
}

/**
 * The selected text that inline markup goes around: without whitespace at
 * either end and inside the line's markup area (see markupArea), so a whole
 * selected line "- milk" becomes "- **milk**" and not "**- milk**", which is no
 * longer a list item, "## Title ##" becomes "## **Title** ##", and "word " does
 * not become "**word **", which is not bold. With no text selected, an empty
 * span at the cursor, moved into that area. Null when the text, or a selection
 * of only whitespace, runs over more than one line, since markup there would
 * cut through list items, paragraphs or code blocks, or where markupArea refuses.
 */
function inlineSpan(state: EditorState, range: SelectionRange): { from: number; to: number } | null {
  const text = state.sliceDoc(range.from, range.to)
  const trimmed = text.trim()
  const from = trimmed ? range.from + text.length - text.trimStart().length : range.from
  const to = trimmed ? from + trimmed.length : range.from
  const line = state.doc.lineAt(from)
  if ((trimmed ? to : range.to) > line.to) return null
  const area = markupArea(state, line, from, to)
  if (!area) return null
  const start = Math.max(from, area.from)
  const end = Math.min(to, area.to)
  const inner = start < end ? state.sliceDoc(start, end) : ''
  if (!inner.trim()) {
    // A bare cursor, or only a block marker or a closing "#" sequence
    // selected: the markup goes into the area, as at a bare cursor.
    const at = Math.min(Math.max(from, area.from), area.to)
    return { from: at, to: at }
  }
  const innerFrom = start + inner.length - inner.trimStart().length
  return { from: innerFrom, to: innerFrom + inner.trim().length }
}

interface Markup {
  marker: string
  /** The syntax node the Markdown parser gives this markup. */
  node: 'StrongEmphasis' | 'Emphasis'
}

const bold: Markup = { marker: '**', node: 'StrongEmphasis' }
const italic: Markup = { marker: '*', node: 'Emphasis' }

function isEmphasis(node: SyntaxNode): boolean {
  return node.name === 'StrongEmphasis' || node.name === 'Emphasis'
}

/** The text between an emphasis node's opening and closing marks. */
function emphasisContent(node: SyntaxNode): { from: number; to: number } | null {
  const open = node.firstChild
  const close = node.lastChild
  if (!open || !close || open.from === close.from) return null
  if (open.name !== 'EmphasisMark' || close.name !== 'EmphasisMark') return null
  return { from: open.to, to: close.from }
}

/**
 * The emphasis of kind `name` that the selected span is: the whole node, or
 * exactly the text between its marks. Emphasis of the other kind directly
 * around or inside it is looked through, so in "***word***" each key finds
 * its own markup.
 */
function emphasisOfSpan(state: EditorState, span: { from: number; to: number }, name: Markup['node']): SyntaxNode | null {
  const tree = syntaxTree(state)
  let { from, to } = span
  // The span is a whole emphasis node, or several nested ones.
  for (;;) {
    let whole: SyntaxNode | null = null
    for (let node: SyntaxNode | null = tree.resolveInner(from, 1); node && node.from === from; node = node.parent) {
      if (isEmphasis(node) && node.to === to) {
        whole = node
        break
      }
    }
    if (!whole) break
    if (whole.name === name) return whole
    const content = emphasisContent(whole)
    if (!content) return null
    from = content.from
    to = content.to
  }
  // The span is the text between the marks, possibly inside other emphasis.
  for (let node: SyntaxNode | null = tree.resolveInner(from, 1); node; node = node.parent) {
    if (!isEmphasis(node)) continue
    const content = emphasisContent(node)
    if (!content || content.from !== from || content.to !== to) continue
    if (node.name === name) return node
    from = node.from
    to = node.to
  }
  return null
}

/** The emphasis of kind `name` whose text holds the cursor, such as the bold word it is in. */
function emphasisAtCursor(state: EditorState, pos: number, name: Markup['node']): SyntaxNode | null {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos); node; node = node.parent) {
    if (node.name !== name) continue
    const content = emphasisContent(node)
    if (content && content.from <= pos && pos <= content.to) return node
  }
  return null
}

/** Whether a marker put at `pos` would be escaped by an odd run of backslashes right before it. */
function escapedAt(state: EditorState, pos: number): boolean {
  let count = 0
  while (pos - count > 0 && state.sliceDoc(pos - count - 1, pos - count) === '\\') count += 1
  return count % 2 === 1
}

/** How many "*" stand right before (dir -1) or after (dir 1) `pos` on its line. */
function starRun(state: EditorState, pos: number, dir: -1 | 1): number {
  const line = state.doc.lineAt(pos)
  let count = 0
  for (;;) {
    const at = dir < 0 ? pos - count - 1 : pos + count
    if (at < line.from || at >= line.to || state.sliceDoc(at, at + 1) !== '*') return count
    count += 1
  }
}

/** Syntax whose stars are text, never markup. */
const literalText = new Set(['InlineCode', 'FencedCode', 'CodeBlock', 'Escape', 'HTMLTag', 'HTMLBlock', 'Comment', 'CommentBlock'])

/**
 * Whether the cursor sits in an empty pair of this markup, such as the "****"
 * a first Ctrl+B inserts. The parser does not see an empty pair as emphasis,
 * so this counts the stars: in "***|***" both bold and italic are on. Stars
 * that the parser reads as marks belong to text next to the cursor, and stars
 * in code, after a backslash or in HTML are text.
 */
function inEmptyPair(state: EditorState, pos: number, { marker }: Markup): boolean {
  const before = starRun(state, pos, -1)
  const after = starRun(state, pos, 1)
  const run = Math.min(before, after)
  const on = marker.length === 2 ? run >= 2 : run % 2 === 1
  if (!on) return false
  const tree = syntaxTree(state)
  if (tree.resolveInner(pos, -1).name === 'EmphasisMark' || tree.resolveInner(pos, 1).name === 'EmphasisMark') return false
  let literal = false
  tree.iterate({
    from: pos - before,
    to: pos + after,
    enter: (node) => {
      if (literalText.has(node.name) && node.from < pos + after && node.to > pos - before) literal = true
    },
  })
  return !literal
}

/**
 * Bold or italic, on or off. Puts the marker on both sides of the selected
 * text and keeps that text selected; at a bare cursor it inserts the pair and
 * leaves the cursor between them. When the selected text, the text the cursor
 * is in, or an empty pair at the cursor already has this markup, it removes
 * the markup instead, as a second press does in most editors.
 */
function toggleMarkup(markup: Markup): StateCommand {
  const { marker } = markup
  return ({ state, dispatch }) => {
    if (state.readOnly) return false
    const update = state.changeByRange((range) => {
      const span = inlineSpan(state, range)
      if (!span) return { range }
      const atCursor = span.from === span.to
      const existing = atCursor ? emphasisAtCursor(state, span.from, markup.node) : emphasisOfSpan(state, span, markup.node)
      if (existing) {
        const open = existing.firstChild as SyntaxNode
        const close = existing.lastChild as SyntaxNode
        const changes = state.changes([
          { from: open.from, to: open.to },
          { from: close.from, to: close.to },
        ])
        const from = changes.mapPos(span.from)
        const to = changes.mapPos(span.to)
        return { changes, range: range.anchor > range.head ? EditorSelection.range(to, from) : EditorSelection.range(from, to) }
      }
      if (atCursor && inEmptyPair(state, span.from, markup)) {
        return {
          changes: { from: span.from - marker.length, to: span.from + marker.length },
          range: EditorSelection.cursor(span.from - marker.length),
        }
      }
      // A backslash right before a marker would escape it, as in "C:\dir\".
      if (escapedAt(state, span.from) || escapedAt(state, span.to)) return { range }
      const from = span.from + marker.length
      const to = span.to + marker.length
      return {
        changes: [
          { from: span.from, insert: marker },
          { from: span.to, insert: marker },
        ],
        range: range.anchor > range.head ? EditorSelection.range(to, from) : EditorSelection.range(from, to),
      }
    })
    if (update.changes.empty) return false
    dispatch(state.update(update, formatEvent))
    return true
  }
}

const linkUrlPlaceholder = 'url'

/**
 * A selected web or mail address on its own, which becomes the link target.
 * Not one with a backslash, which could escape the target's closing parenthesis.
 */
const bareAddress = /^(?:https?:\/\/|mailto:)[^\s<>\\]+$/i

/**
 * The selected text as link text that keeps the link valid: "[" and "]" not
 * already escaped get a backslash, and so does a backslash at the very end,
 * which would otherwise escape the closing "]". Code spans, also partly
 * selected ones, stay as they are, since brackets inside them do not end the
 * link text, and so do whole images, which link text may hold.
 */
function linkText(state: EditorState, from: number, to: number): string {
  const text = state.sliceDoc(from, to)
  const verbatim = new Map<number, number>()
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === 'InlineCode') {
        const start = Math.max(node.from, from)
        const end = Math.min(node.to, to)
        if (start < end) verbatim.set(start - from, end - from)
        return false
      }
      if (node.name === 'Image' && node.from >= from && node.to <= to) {
        verbatim.set(node.from - from, node.to - from)
        return false
      }
    },
  })
  let out = ''
  let backslashes = 0
  for (let i = 0; i < text.length; i += 1) {
    const verbatimEnd = verbatim.get(i)
    if (verbatimEnd !== undefined) {
      out += text.slice(i, verbatimEnd)
      i = verbatimEnd - 1
      backslashes = 0
      continue
    }
    const char = text[i]
    if ((char === '[' || char === ']') && backslashes % 2 === 0) out += '\\'
    out += char
    backslashes = char === '\\' ? backslashes + 1 : 0
  }
  return backslashes % 2 === 1 ? `${out}\\` : out
}

/**
 * Turns the selected text into [text](url) with "url" selected, so typing the
 * address replaces it. A selected address becomes the target instead: [](address)
 * with the cursor between the brackets. At a bare cursor it inserts [](url)
 * with the cursor between the brackets, ready for the link text.
 */
const insertLink: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false
  const update = state.changeByRange((range) => {
    const span = inlineSpan(state, range)
    if (!span) return { range }
    if (escapedAt(state, span.from)) return { range }
    const selected = state.sliceDoc(span.from, span.to)
    if (bareAddress.test(selected)) {
      // Angle brackets keep parentheses in the address from ending the target.
      const target = /[()]/.test(selected) ? `<${selected}>` : selected
      return {
        changes: { from: span.from, to: span.to, insert: `[](${target})` },
        range: EditorSelection.cursor(span.from + 1),
      }
    }
    const text = linkText(state, span.from, span.to)
    const urlStart = span.from + text.length + 3
    return {
      changes: { from: span.from, to: span.to, insert: `[${text}](${linkUrlPlaceholder})` },
      range: text
        ? EditorSelection.range(urlStart, urlStart + linkUrlPlaceholder.length)
        : EditorSelection.cursor(span.from + 1),
    }
  })
  if (update.changes.empty) return false
  dispatch(state.update(update, formatEvent))
  return true
}

/** Editors handling a Ctrl+Shift letter that Caps Lock made lowercase and that has no Shift binding. */
const capsLockUnshifted = new WeakSet<EditorView>()

/**
 * A Notes key: it takes the key even when the command changes nothing, such
 * as for a selection over more than one line, so the browser's own Ctrl+B,
 * Ctrl+I and Ctrl+K do not run in the note. A key that capsLockShift found
 * to be Ctrl+Shift with the letter is left alone, as it is without Caps Lock.
 */
function notesKey(command: StateCommand): (view: EditorView) => boolean {
  return (view) => {
    if (capsLockUnshifted.has(view)) return false
    command(view)
    return true
  }
}

/** Runs ahead of CodeMirror's defaults, which bind Mod-Shift-z to redo only on macOS and Linux. */
const notesKeymap: readonly KeyBinding[] = [
  { key: 'Mod-b', run: notesKey(toggleMarkup(bold)) },
  { key: 'Mod-i', run: notesKey(toggleMarkup(italic)) },
  { key: 'Mod-k', run: notesKey(insertLink) },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
]

// CodeMirror binds Mod-i to selectParentSyntax: one press selected the whole
// paragraph, so the next key replaced it.
const baseKeymap = defaultKeymap.filter((binding) => binding.run !== selectParentSyntax)

/**
 * With Caps Lock on, Windows and Linux browsers report Ctrl+Shift+Z as a
 * lowercase "z" with Shift held, and CodeMirror then matches Ctrl+Z (undo)
 * before any Shift binding. This runs the keymap again with the letter as
 * Shift gives it without Caps Lock, so Ctrl+Shift+Z still redoes and
 * Ctrl+Shift+K still deletes the line instead of inserting a link. A key
 * with no Shift binding goes on to CodeMirror as it came, and the Notes keys
 * then pass it to the browser: Ctrl+Shift+B does not bold.
 */
const capsLockShift = Prec.high(
  EditorView.domEventHandlers({
    keydown(event, view) {
      capsLockUnshifted.delete(view)
      const { key } = event
      if (!event.shiftKey || event.altKey || !(event.ctrlKey || event.metaKey)) return false
      if (key.length !== 1 || key === key.toUpperCase()) return false
      const shifted = new KeyboardEvent('keydown', {
        key: key.toUpperCase(),
        code: event.code,
        keyCode: event.keyCode,
        location: event.location,
        repeat: event.repeat,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: true,
        cancelable: true,
      })
      if (runScopeHandlers(view, shifted, 'editor')) return true
      capsLockUnshifted.add(view)
      return false
    },
  }),
)

/**
 * Chromium and WebKit keep one undo history for the whole page. When its
 * newest step is an edit of the text, Ctrl+Z pressed in another field, such as
 * the title, reaches the editor as a beforeinput event, and the history would
 * undo the text there. This takes that event, so undo and redo change the
 * text only while the text has the focus. Prec.high keeps it ahead of the
 * history's own handler, also once the history is taken out and put back.
 */
const historyOnlyWithFocus = Prec.high(
  EditorView.domEventHandlers({
    beforeinput(event, view) {
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false
      // Not view.hasFocus, which is also false while the window does not have the focus.
      return view.root.activeElement !== view.contentDOM
    },
  }),
)

/** Whether a paste or a drop carries what CodeMirror inserts as text: plain text, or else a list of links. */
function carriesText(data: DataTransfer): boolean {
  return data.getData('text/plain') !== '' || data.getData('text/uri-list') !== ''
}

function isImage(type: string): boolean {
  return type.startsWith('image/')
}

/**
 * An image dragged from a web page as Chromium carries it: its address and
 * HTML, with no plain text and no file. CodeMirror drops only plain text and
 * Chromium's own drop added nothing, so the drop did nothing and said nothing.
 */
function draggedPageImage(data: DataTransfer): boolean {
  return data.getData('text/plain') === '' && data.getData('text/uri-list') !== '' && /<img[\s/>]/i.test(data.getData('text/html'))
}

/** What a paste without text held, for the notice. */
function refusedKind(data: DataTransfer): RefusedInput {
  const types = Array.from(data.types)
  return data.files.length > 0 || types.includes('Files') || types.some(isImage) ? 'file' : 'noText'
}

/** CodeMirror's test for a dropped file that is not text: two control characters in a row in its text. */
const notText = /[\x00-\x08\x0e-\x1f]{2}/

/** A dropped file's text, read as CodeMirror reads it; null when it is not text or cannot be read. */
function readDroppedText(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onerror = () => resolve(null)
    reader.onload = () => {
      const text = reader.result
      resolve(typeof text === 'string' && !notText.test(text) ? text : null)
    }
    reader.readAsText(file)
  })
}

/** Inserts dropped text at the drop point and selects it, as CodeMirror does for a file drop. */
function insertDropped(view: EditorView, at: { x: number; y: number }, dropped: string) {
  let text = dropped
  for (const filter of view.state.facet(EditorView.clipboardInputFilter)) text = filter(text, view.state)
  if (!text) return
  const pos = view.posAtCoords(at, false)
  const changes = view.state.changes({ from: pos, insert: text })
  view.focus()
  view.dispatch({
    changes,
    selection: { anchor: changes.mapPos(pos, -1), head: changes.mapPos(pos, 1) },
    userEvent: 'input.drop',
  })
}

/**
 * Keeps a paste that brings no text from changing the note, and reports a
 * dropped image or file that does not go in.
 * CodeMirror pastes the clipboard's plain text, or else its list of links,
 * over the selection, so an image, or content copied only as HTML, replaced
 * the selected text with nothing, and autosave kept that. Such a paste now
 * leaves the note and the selection as they are and is reported. Pastes
 * that carry text go on to CodeMirror.
 * A drop never replaced the selection. Dropped files are taken first, as
 * CodeMirror takes them: they go in at the drop point only when every one
 * is text. With an image or another file that is not text among them,
 * nothing goes in and the drop is reported; CodeMirror skipped those files
 * without a word, and put an SVG's markup in. An image dragged from a web
 * page with no plain text is reported too. Every other drop goes on to
 * CodeMirror and the browser as before (Firefox adds the text of a drop
 * that brings only HTML).
 */
function refuseInputWithoutText(report: (refused: RefusedInput) => void): Extension {
  return Prec.high(
    EditorView.domEventHandlers({
      paste(event, view) {
        const data = event.clipboardData
        if (!data || view.state.readOnly || carriesText(data)) return false
        report(refusedKind(data))
        return true
      },
      drop(event, view) {
        const data = event.dataTransfer
        if (!data || view.state.readOnly) return false
        const files = Array.from(data.files)
        if (files.length === 0) {
          if (!draggedPageImage(data)) return false
          report('file')
          return true
        }
        if (files.some((file) => isImage(file.type))) {
          report('file')
          return true
        }
        const at = { x: event.clientX, y: event.clientY }
        void Promise.all(files.map(readDroppedText)).then((texts) => {
          // The note closed, or stopped taking edits, while the files were read.
          if (!view.dom.isConnected || view.state.readOnly) return
          if (texts.some((text) => text === null)) report('file')
          else insertDropped(view, at, texts.join(view.state.lineBreak))
        })
        return true
      },
    }),
  )
}

/** Whether a line starts or ends at this place in the text. */
function atLineEdge(text: string, at: number): boolean {
  return at === 0 || at === text.length || text[at - 1] === '\n' || text[at] === '\n'
}

/** Whether this place in the text is within a word: a letter or digit on both sides of it. */
function withinWord(text: string, at: number): boolean {
  // Taken as whole characters, because a letter can be two UTF-16 units. A pattern that ends in "$"
  // does not find such a letter in Firefox 159.
  const previous = Array.from(text.slice(Math.max(0, at - 2), at)).at(-1) ?? ''
  const next = Array.from(text.slice(at, at + 2))[0] ?? ''
  return /[\p{L}\p{M}\p{N}]/u.test(previous) && /[\p{L}\p{M}\p{N}]/u.test(next)
}

/** Whether a character starts or ends at this place in the text. An emoji made of several, such as a flag, counts as one. */
function atCharacterBreak(text: string, at: number): boolean {
  return at === 0 || findClusterBreak(text, at - 1) === at
}

interface ChangedPart {
  from: number
  to: number
  insert: string
  /** The added and the removed text. Text that was only added, or only removed, is given with all it can be read as. */
  touched: string[]
}

/**
 * The change that a value from outside makes: with `insert` in place of `from` to `to`, `before`
 * reads as `after`. It never starts or ends inside a character, so a cursor put there cannot
 * leave part of one. Text that was only added, or only removed, can often be read in more than
 * one place: a line "- eggs" added above "- rice" is also "eggs", a new line and "- " added
 * inside "- rice". A place where whole lines were added or removed is taken first, then a place
 * outside the selected text, and otherwise the place nearest to where that text began.
 */
function changedPart(before: string, after: string, selected: SelectionRange): ChangedPart {
  const shorter = Math.min(before.length, after.length)
  let start = 0
  while (start < shorter && before.charCodeAt(start) === after.charCodeAt(start)) start += 1
  while (!atCharacterBreak(before, start) || !atCharacterBreak(after, start)) start -= 1
  let tail = 0
  while (tail < shorter && before.charCodeAt(before.length - 1 - tail) === after.charCodeAt(after.length - 1 - tail)) tail += 1
  while (!atCharacterBreak(before, before.length - tail) || !atCharacterBreak(after, after.length - tail)) tail -= 1
  let touched = [before.slice(start, before.length - tail), after.slice(start, after.length - tail)]
  if (start + tail >= shorter) {
    // Only added or only removed: any place from `first` to `last` gives the same text.
    const longer = before.length > after.length ? before : after
    const size = longer.length - shorter
    const removed = before.length - shorter
    const first = shorter - tail
    const last = start
    touched = [longer.slice(first, last + size)]
    const outside = (at: number) => at + removed <= selected.from || at >= selected.to
    let wholeLines = -1
    for (let at = first; at <= last && !(wholeLines >= 0 && outside(wholeLines)); at += 1) {
      if (!atLineEdge(longer, at) || !atLineEdge(longer, at + size)) continue
      if (wholeLines < 0 || outside(at) || Math.abs(at - selected.from) < Math.abs(wholeLines - selected.from)) wholeLines = at
    }
    if (wholeLines >= 0) start = wholeLines
    else if (first + removed <= selected.from) start = first
    else if (last >= selected.to) start = Math.max(first, selected.to)
    else start = Math.min(Math.max(selected.from, first), last)
    tail = shorter - start
  }
  return { from: start, to: before.length - tail, insert: after.slice(start, after.length - tail), touched }
}

/** The lines from the one with `from` to the one with `to`. Every list number reads 0: the numbers change when an item above is added or removed. */
function linesWithNumbersAsZero(text: string, from: number, to: number): string[] {
  const end = text.indexOf('\n', to)
  return text
    .slice(from === 0 ? 0 : text.lastIndexOf('\n', from - 1) + 1, end < 0 ? text.length : end)
    .split('\n')
    .map((line) => line.replace(/^([ \t>]*)\d+(?=[.)][ \t])/, (_, lead: string) => `${lead}0`))
}

/**
 * Whether only whole lines were removed and a line of the selection can be one of them. Of two equal
 * lines it is not known which one went.
 */
function selectedLineMayBeGone(before: string, after: string, selected: SelectionRange): boolean {
  const [old, left] = [before, after].map((text) => linesWithNumbersAsZero(text, 0, text.length))
  if (left.length >= old.length) return false
  let top = 0
  while (top < left.length && old[top] === left[top]) top += 1
  let bottom = 0
  while (bottom < left.length && old[old.length - 1 - bottom] === left[left.length - 1 - bottom]) bottom += 1
  if (top + bottom < left.length) return false
  // The removed lines can be any that follow each other from the first of these two up to the second.
  const [first, end] = [left.length - bottom, top + old.length - left.length]
  const lineOf = (at: number) => before.slice(0, at).split('\n').length - 1
  return lineOf(selected.from) < end && lineOf(selected.to - 1) >= first
}

/**
 * The selection after such a change: the same text, or a cursor at the change if any of the
 * selected text changed. The next key could delete text that was not selected in four more cases,
 * and only a cursor is left in them too:
 * - The line of the selection can be a removed one, and an equal line is left. The cursor is then
 *   where the selection would begin.
 * - The added or removed text can hold the same text, and reaches into the line of the selection. It
 *   is then not known which of the two was selected, as when one "rice" is removed from
 *   "Buy rice, rice, rolls".
 * - That line became two, or two became one, with other words. "Check rice" below "Buy milk" can be
 *   a new line, with "rice" replaced by "milk".
 * - The selected text began or ended a word on the side of the change and now continues a longer one
 *   there. "rice" replaced by "milk" and a line "Check price" is also "milk", a new line and
 *   "Check p" added before "rice".
 *
 * Left to itself, CodeMirror maps the ends of a selection inside a replaced part past each other:
 * the browser then selects text that is not drawn as selected, up to the whole note, and one key
 * replaces it.
 */
function selectionAfter(before: string, after: string, range: SelectionRange, change: ChangedPart): { anchor: number; head: number } {
  const { from, to, insert, touched } = change
  const above = range.to <= from
  const shift = above ? 0 : insert.length - (to - from)
  const cursor = { anchor: from, head: from }
  if (!above && range.from < to) return cursor
  if (!range.empty) {
    const start = range.from + shift
    if (selectedLineMayBeGone(before, after, range)) return { anchor: start, head: start }
    // The side of the change and the side of the selection that face each other, and the other side of the change.
    const [changeSide, side, farSide] = above ? [from, range.to, to] : [to, range.from, from]
    const grown = after.length - before.length
    // A line end at the end of the selection belongs to the last selected line.
    const sameLine =
      linesWithNumbersAsZero(before, range.from, range.to - 1).join('\n') === linesWithNumbersAsZero(after, start, range.to - 1 + shift).join('\n')
    const selected = before.slice(range.from, range.to)
    // Whether the line of the selection lies whole beside the change: as it was, or as it is now if text was only removed.
    const wholeLine =
      atLineEdge(before, farSide) &&
      atLineEdge(after, farSide + grown - shift) &&
      (atLineEdge(before, changeSide) || (insert === '' && atLineEdge(after, changeSide + shift)))
    // The words of all lines from the change to the selection.
    const words = (text: string, end: number) =>
      linesWithNumbersAsZero(text, Math.min(from, range.from), end)
        .map((line) => line.replace(blockMarker, '').replace(/[^\p{L}\p{M}\p{N}]/gu, ''))
        .join('')
    const end = Math.max(to, range.to)
    const lineParted =
      before.slice(from, to).split('\n').length !== insert.split('\n').length && !wholeLine && words(before, end) !== words(after, end + grown)
    if (!sameLine && (lineParted || touched.some((text) => text.includes(selected)))) return cursor
    if (withinWord(after, side + shift) && !withinWord(before, side)) return cursor
  }
  return { anchor: range.anchor + shift, head: range.head + shift }
}

/**
 * Plain-text Markdown editor built on CodeMirror 6: syntax highlighting, list
 * and quote continuation on Enter, Tab/Shift-Tab indentation, undo history
 * (redo on Mod-Shift-z everywhere and Ctrl-y outside macOS; it starts afresh
 * when a new value comes from outside, and changes the text only while the text
 * has the focus), find and replace
 * (Mod-f), Mod-b and Mod-i to turn bold and italic markup on or off, and
 * Mod-k for link markup.
 * Keyboard focus can still leave the editor through CodeMirror's tab-focus
 * mode: Escape then Tab, or Ctrl-m to toggle it.
 * Text is set in the app font and wraps to the editor width; code spans stay monospace.
 * The document is never transformed; what the user types is what gets encrypted.
 * A paste that brings no text, such as an image, changes nothing, and a dropped
 * image or file that is not text adds nothing; both are passed to onRefusedInput.
 */
export function MarkdownEditor({
  value,
  onChange,
  ariaLabel,
  readOnly = false,
  placeholder = '',
  className,
  ariaDescribedBy,
  onRefusedInput,
  focusRequest = 0,
}: MarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const onRefusedInputRef = useRef(onRefusedInput)
  const initialRef = useRef({ value, ariaLabel, readOnly, placeholder })
  // Compartments let individual extensions be swapped later without rebuilding the editor.
  const [compartments] = useState(() => ({
    history: new Compartment(),
    readOnly: new Compartment(),
    placeholder: new Compartment(),
    label: new Compartment(),
    description: new Compartment(),
  }))

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useEffect(() => {
    onRefusedInputRef.current = onRefusedInput
  }, [onRefusedInput])

  // A layout effect like the ones below that bring it up to date, and declared
  // before them: when React runs them all again on a mounted editor (<Activity>,
  // Fast Refresh), they then bring the new view, built from the first props, up to
  // the current ones.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const initial = initialRef.current
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: initial.value,
        extensions: [
          markdown(),
          compartments.history.of(history()),
          // Draw the caret and selection here rather than with the browser's own
          // caret, which sits above the placeholder text on an empty note.
          drawSelection(),
          // Asks Grammarly to stay out of the note text.
          EditorView.contentAttributes.of({ 'data-gramm': 'false', 'data-gramm_editor': 'false', 'data-enable-grammarly': 'false' }),
          search({ top: true }),
          quietFindFields,
          highlightSelectionMatches(),
          capsLockShift,
          historyOnlyWithFocus,
          refuseInputWithoutText((refused) => onRefusedInputRef.current?.(refused)),
          keymap.of([...notesKeymap, ...baseKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          EditorView.lineWrapping,
          syntaxHighlighting(markdownHighlight),
          editorTheme,
          caretAboveNav,
          caretAboveKeyboard,
          stripWidthVar,
          compartments.label.of(EditorView.contentAttributes.of({ 'aria-label': initial.ariaLabel })),
          compartments.placeholder.of(placeholderFor(initial.placeholder)),
          compartments.readOnly.of(readOnlyExtension(initial.readOnly)),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged) return
            if (update.transactions.some((transaction) => transaction.annotation(externalChange))) return
            onChangeRef.current(update.state.doc.toString())
          }),
          // Filled in by the effect below once the editor exists.
          compartments.description.of([]),
        ],
      }),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [compartments])

  // After the layout effect that builds the view, so a request present at mount finds it.
  // Kept per view: a view built again (Strict Mode in development) has not taken the request yet.
  const handledFocusRequest = useRef<{ view: EditorView | null; request: number }>({ view: null, request: 0 })
  // The request the editor refused because focus had moved on; a view built again does not take it either.
  const refusedFocusRequest = useRef(0)
  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view) return
    const handled = handledFocusRequest.current
    const before = handled.view === view ? handled.request : 0
    handledFocusRequest.current = { view, request: focusRequest }
    if (focusRequest === 0) refusedFocusRequest.current = 0
    if (focusRequest <= before) return
    // A view just built: the request may come from before the editor loaded (its code is split off). Such a
    // request takes focus only if the person has not moved on: focus is still on the title that asked, or nowhere.
    if (handled.view !== view) {
      if (refusedFocusRequest.current === focusRequest) return
      const active = document.activeElement
      if (handled.view === null && active && active !== document.body && !active.hasAttribute('data-note-title')) {
        refusedFocusRequest.current = focusRequest
        return
      }
    }
    view.focus()
    view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true })
  }, [focusRequest])

  // A value that differs from the document came from outside (a sync refresh
  // the parent adopted); take it into the document without reporting it as an edit.
  // Only the part that differs is replaced, and the selection is set with it: a
  // replacement of the whole text leaves the cursor and the selection no place.
  // Undo starts afresh from that text. An older step would bring back the text
  // it replaced, or, mapped through the replacement, mix older local text into
  // it, and the parent would save either one as an edit. The replacement runs
  // with the history removed, and a new one is added back after it; a history
  // that stays configured through the replacement keeps its older steps.
  // A layout effect: the value it compares is the one React rendered in this same
  // browser task, with every key reported before the render. A passive effect can
  // run a task later, after another key, and would then take the older value for
  // text from outside: the key was lost and the cursor left the place of typing.
  useLayoutEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (current === value) return
    // Compared as the document holds it: its lines end in LF, where the value may have CR LF.
    const selected = view.state.selection.main
    const adopted = view.state.toText(value).toString()
    const change = changedPart(current, adopted, selected)
    // Chrome on Android gives CodeMirror its text through an EditContext. After a small change below
    // the word being composed there, CodeMirror can repeat the letters of that word; after a change
    // of the whole text it does not. That does not help when text is added above the word, or when
    // about 10,000 characters or more stand before it: the next letters then go to a wrong place.
    const composedInContext = view.compositionStarted && !!(view.contentDOM as { editContext?: unknown }).editContext
    view.dispatch({
      changes: composedInContext ? { from: 0, to: current.length, insert: value } : change,
      selection: selectionAfter(current, adopted, selected, change),
      annotations: externalChange.of(true),
      effects: compartments.history.reconfigure([]),
    })
    view.dispatch({ effects: compartments.history.reconfigure(history()) })
  }, [value, compartments])

  // Layout effects too, so the editor never takes a key with the settings of the
  // render before this one, or, built again, of its first render.
  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.readOnly.reconfigure(readOnlyExtension(readOnly)) })
  }, [readOnly, compartments])

  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.placeholder.reconfigure(placeholderFor(placeholder)) })
  }, [placeholder, compartments])

  useLayoutEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.label.reconfigure(EditorView.contentAttributes.of({ 'aria-label': ariaLabel })),
    })
  }, [ariaLabel, compartments])

  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: compartments.description.reconfigure(descriptionFor(ariaDescribedBy)) })
  }, [ariaDescribedBy, compartments])

  // translate="no": a browser's page translation would send the note text to its service.
  return <div ref={hostRef} className={className} translate="no" />
}

function descriptionFor(id: string | undefined): Extension {
  return id ? EditorView.contentAttributes.of({ 'aria-describedby': id }) : []
}

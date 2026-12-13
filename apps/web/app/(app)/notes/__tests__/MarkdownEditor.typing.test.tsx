import { render, screen } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { Activity, useLayoutEffect, useState } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MarkdownEditor } from '../MarkdownEditor'

/**
 * The editor as the page holds it, with the text in React state, typed into while React renders
 * on its own scheduler (no act()). A render that takes longer than the scheduler's 5 ms slice,
 * as the Notes page does on a slow or busy device, ends the browser task after the commit, so a
 * key can be handled before anything React left for a later task.
 */
const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
let actEnvironment: boolean | undefined
let commits = 0
let pageText = ''

beforeAll(() => {
  // jsdom performs no layout; CodeMirror measures text through these ranges.
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) } as DOMRect
  Range.prototype.getClientRects = () => Object.assign([] as DOMRect[], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => rect
  actEnvironment = env.IS_REACT_ACT_ENVIRONMENT
})
afterAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = actEnvironment
})
beforeEach(() => {
  commits = 0
})

function SlowPage({ initial = '' }: { initial?: string }) {
  const [value, setValue] = useState(initial)
  const end = performance.now() + 10
  while (performance.now() < end) {
    // A render longer than the scheduler's slice.
  }
  useLayoutEffect(() => {
    commits += 1
    pageText = value
  })
  return <MarkdownEditor value={value} onChange={setValue} ariaLabel="Note body" />
}

function openEditor(initial?: string): EditorView {
  env.IS_REACT_ACT_ENVIRONMENT = true
  render(<SlowPage initial={initial} />)
  env.IS_REACT_ACT_ENVIRONMENT = false
  const view = EditorView.findFromDOM(screen.getByRole('textbox', { name: 'Note body' }))
  if (!view) throw new Error('editor did not mount')
  return view
}

/** A key as the browser reports it to the editor: typed at the cursor, outside any React event. */
function type(view: EditorView, text: string) {
  view.dispatch(view.state.update(view.state.replaceSelection(text), { userEvent: 'input.type' }))
}

/** Runs one browser task at a time until React has committed `count` times. */
async function untilCommit(count: number) {
  for (let i = 0; i < 500 && commits < count; i++) await new Promise((resolve) => setImmediate(resolve))
  expect(commits).toBe(count)
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

describe('MarkdownEditor: keys typed while the page renders', () => {
  it('keeps the cursor in place when a key follows the render of the key before it', async () => {
    const view = openEditor('Lunch: ,\nthen the rest')
    view.dispatch({ selection: { anchor: 7 } })
    const mounted = commits
    type(view, 'a')
    await untilCommit(mounted + 1)
    // The page rendered "a"; the next key is handled in the next browser task.
    type(view, 'b')
    await settle()

    expect(view.state.selection.main.head).toBe(9)
    expect(view.state.doc.toString()).toBe('Lunch: ab,\nthen the rest')

    type(view, 'c')
    await settle()
    expect(view.state.doc.toString()).toBe('Lunch: abc,\nthen the rest')
    expect(pageText).toBe('Lunch: abc,\nthen the rest')
  })

  it('loses no key of a line typed with one task between keys', async () => {
    const view = openEditor()
    const line = 'water the beds'
    for (const key of line) {
      type(view, key)
      await new Promise((resolve) => setImmediate(resolve))
    }
    await settle()

    expect(view.state.doc.toString()).toBe(line)
    expect(view.state.selection.main.head).toBe(line.length)
    expect(pageText).toBe(line)
  })
})

describe('MarkdownEditor: effects that run again on the same editor', () => {
  it('rebuilds the editor as the page shows it now, not as it opened', () => {
    env.IS_REACT_ACT_ENVIRONMENT = true
    const editor = () => {
      const dom = document.querySelector<HTMLElement>('.cm-editor')
      return dom ? EditorView.findFromDOM(dom) : null
    }
    const shown = (view: EditorView) => ({
      text: view.state.doc.toString(),
      readOnly: view.state.readOnly,
      label: view.contentDOM.getAttribute('aria-label'),
      placeholder: view.contentDOM.getAttribute('aria-placeholder'),
      description: view.contentDOM.getAttribute('aria-describedby'),
    })
    // What a key could meet: the editor, if there is one, once the layout effects have run and
    // before anything React leaves for later.
    let met: ReturnType<typeof shown>[] = []
    function Peek() {
      useLayoutEffect(() => {
        const view = editor()
        if (view) met.push(shown(view))
      })
      return null
    }
    const opened = { value: 'opened with this', readOnly: false, ariaLabel: 'Note body', placeholder: 'Write', ariaDescribedBy: 'hint' }
    const now = { value: 'typed since then', readOnly: true, ariaLabel: 'Moving note', placeholder: 'Wait', ariaDescribedBy: 'why' }
    const current = { text: now.value, readOnly: true, label: now.ariaLabel, placeholder: now.placeholder, description: now.ariaDescribedBy }
    const page = (props: typeof opened, mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <MarkdownEditor {...props} onChange={() => {}} />
        <Peek />
      </Activity>
    )
    const { container, rerender } = render(page(opened, 'visible'))
    rerender(page(now, 'visible'))
    const before = editor()
    // Hiding takes the effects down and showing runs them again, without a remount.
    rerender(page(now, 'hidden'))
    met = []
    rerender(page(now, 'visible'))

    const after = editor()
    expect(after).not.toBe(before)
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(1)
    for (const state of met) expect(state).toEqual(current)
    expect(shown(after!)).toEqual(current)
  })
})

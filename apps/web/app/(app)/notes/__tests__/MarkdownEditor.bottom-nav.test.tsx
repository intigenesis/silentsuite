import { render } from '@testing-library/react'
import { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import { BottomNav } from '@/app/components/bottom-nav'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { MarkdownEditor } from '../MarkdownEditor'

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: { accountFingerprint: string }) => unknown) => selector({ accountFingerprint: 'nav-account' }),
}))

vi.mock('next/navigation', () => ({ usePathname: () => '/notes', useRouter: () => ({ replace: vi.fn() }) }))

// jsdom lays nothing out, so each test states where the nav, the editor and the caret are and how far each box scrolls.
function place(element: Element, box: { top?: number; height?: number }) {
  element.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, ...box }) as DOMRect
}

/** A scroll position that starts at `from` and stops at `room`, as a browser's does. */
function scrollable(element: Element, room: number, from: number) {
  let top = from
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (next: number) => {
      top = Math.min(Math.max(next, 0), room)
    },
  })
}

/** The editor in the page's scroll box beside the app's own bottom nav, which starts at 506 as on a 320 x 568 phone. */
function mount({ nav = true, navHeight = 62, caretBottom = 543 as number | null, editorTop = 300, pageRoom = 200, noteRoom = 200, pageAt = 0, noteAt = 0, barHeight = 0 } = {}) {
  const { container } = renderWithIntl(
    <>
      <main>
        <MarkdownEditor value="Hello" onChange={() => {}} ariaLabel="Note body" />
      </main>
      {nav && <BottomNav />}
    </>,
  )
  const view = EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)
  if (!view) throw new Error('editor did not mount')
  const page = container.querySelector('main') as HTMLElement
  if (barHeight) {
    const bar = document.createElement('div')
    bar.setAttribute('data-pinned-bar', '')
    bar.style.position = 'sticky'
    Object.defineProperty(bar, 'offsetHeight', { value: barHeight })
    page.prepend(bar)
  }
  const navElement = container.querySelector('nav')
  if (navElement) place(navElement, navHeight ? { top: 506, height: navHeight } : {})
  place(page, { top: 48 })
  place(view.dom, { top: editorTop })
  scrollable(page, pageRoom, pageAt)
  scrollable(view.scrollDOM, noteRoom, noteAt)
  view.coordsAtPos = () => (caretBottom === null ? null : { left: 0, right: 0, top: caretBottom - 20, bottom: caretBottom })

  /** Does what CodeMirror does when it scrolls to the caret: the handlers, then what they asked to measure. */
  const scrollToCaret = () => {
    const measure = vi.spyOn(view, 'requestMeasure')
    const handled = view.state
      .facet(EditorView.scrollHandler)
      .map((handler) => handler(view, view.state.selection.main, { x: 'nearest', y: 'nearest', xMargin: 5, yMargin: 5 }))
    // CodeMirror's own scroll still runs.
    expect(handled).not.toContain(true)
    for (const [request] of measure.mock.calls) {
      if (request) request.write?.(request.read(view), view)
    }
    measure.mockRestore()
    return { page: page.scrollTop, note: view.scrollDOM.scrollTop }
  }
  return { scrollToCaret }
}

describe('MarkdownEditor above the bottom nav', () => {
  it('scrolls the page by what the nav covers, and 5px more', () => {
    expect(mount().scrollToCaret()).toEqual({ page: 42, note: 0 })
  })

  it('scrolls the note for the rest when the page cannot go that far', () => {
    expect(mount({ pageRoom: 25 }).scrollToCaret()).toEqual({ page: 25, note: 17 })
  })

  it('keeps the top of the editor on screen, and takes the rest from the note', () => {
    expect(mount({ editorTop: 70 }).scrollToCaret()).toEqual({ page: 22, note: 20 })
  })

  it('keeps the top of the editor below a bar pinned at the top of the page', () => {
    // 72px of room above the editor's top; a 49px bar covers all but 23 of it.
    expect(mount({ editorTop: 120, barHeight: 49, caretBottom: 560 }).scrollToCaret()).toEqual({ page: 23, note: 36 })
  })

  it('moves the page the whole way without a pinned bar', () => {
    expect(mount({ editorTop: 120, caretBottom: 560 }).scrollToCaret()).toEqual({ page: 59, note: 0 })
  })

  it('leaves a scrolled page alone once it is past the editor top', () => {
    expect(mount({ editorTop: 30, pageAt: 50 }).scrollToCaret()).toEqual({ page: 50, note: 42 })
  })

  it('moves nothing when the caret is above the nav', () => {
    // Both boxes start scrolled, so a scroll back would show.
    expect(mount({ caretBottom: 480, pageAt: 50, noteAt: 50 }).scrollToCaret()).toEqual({ page: 50, note: 50 })
  })

  it('moves nothing when the nav is hidden, as from md up', () => {
    expect(mount({ navHeight: 0 }).scrollToCaret()).toEqual({ page: 0, note: 0 })
  })

  it('moves nothing on a screen without the nav, or without a caret on screen', () => {
    expect(mount({ nav: false }).scrollToCaret()).toEqual({ page: 0, note: 0 })
    expect(mount({ caretBottom: null }).scrollToCaret()).toEqual({ page: 0, note: 0 })
  })

  it('gives the text room to scroll above the nav, below md only', () => {
    render(<MarkdownEditor value="Hello" onChange={() => {}} ariaLabel="Note body" />)
    const rules = [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])].flatMap((sheet) => [...sheet.cssRules])
    const roomFor = (list: CSSRule[]) => list
      .filter((rule): rule is CSSStyleRule => 'selectorText' in rule && /\.cm-content$/.test((rule as CSSStyleRule).selectorText))
      .map((rule) => rule.style.getPropertyValue('padding-bottom'))
      .filter((value) => value.includes('safe-area-inset-bottom'))
    const media = rules.filter((rule): rule is CSSMediaRule => 'media' in rule && 'cssRules' in rule)
    const belowMd = media.filter((rule) => rule.media.mediaText === 'not all and (min-width: 768px)')
    expect(belowMd.flatMap((rule) => roomFor([...rule.cssRules]))).toContain('calc(4.75rem + env(safe-area-inset-bottom))')
    // Nothing outside that query adds it, so the layout from md up is unchanged.
    expect(roomFor(rules)).toEqual([])
    expect(media.filter((rule) => !belowMd.includes(rule)).flatMap((rule) => roomFor([...rule.cssRules]))).toEqual([])
  })
})

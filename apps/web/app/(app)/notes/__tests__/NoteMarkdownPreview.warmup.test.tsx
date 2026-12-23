import { act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { NoteMarkdownPreview, warmNoteMarkdownWorker } from '../NoteMarkdownPreview'
import { NotePreviewPending, resetNotePreviewPendingForTests } from '../NotePreviewPending'
import { WORKER_START_LIMIT_MS } from '../note-markdown-probe'
import type { ProbeWorkerFactory } from '../note-markdown-probe-client'
import { manualWorkers, ManualWorker } from './probe-test-workers'

const BODY = 'A **normal** note'
// The wait before the busy box shows its placeholder bars (about 300 ms in the plan).
const BARS_AFTER_MS = 300

describe('warmNoteMarkdownWorker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('makes one worker, posts nothing to it, and ends it once it says ready', () => {
    const { made, factory } = manualWorkers()
    warmNoteMarkdownWorker(factory)
    expect(made).toHaveLength(1)
    expect(made[0].terminated).toBe(false)

    made[0].ready()
    expect(made[0].terminated).toBe(true)
    expect(made[0].requests).toEqual([])
    // Ended, so the start-limit timer must not end it a second time or leave a timer behind.
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends a worker that never says ready at the worker start limit, and not before', () => {
    const { made, factory } = manualWorkers()
    warmNoteMarkdownWorker(factory)
    expect(made).toHaveLength(1)

    vi.advanceTimersByTime(WORKER_START_LIMIT_MS - 1)
    expect(made[0].terminated).toBe(false)
    vi.advanceTimersByTime(1)
    expect(made[0].terminated).toBe(true)
    expect(made[0].requests).toEqual([])
  })

  it('ends the worker when it fails to load, and keeps the error from reaching the page', () => {
    const { made, factory } = manualWorkers()
    warmNoteMarkdownWorker(factory)
    expect(made).toHaveLength(1)
    const preventDefault = vi.fn()
    made[0].onerror?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalled()
    expect(made[0].terminated).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('swallows an error while making the worker (Workers missing or blocked)', () => {
    const factory = vi.fn<ProbeWorkerFactory>(() => {
      throw new Error('Workers are blocked')
    })
    expect(() => warmNoteMarkdownWorker(factory)).not.toThrow()
    expect(factory).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores any message that is not ready, and never answers a result', () => {
    const { made, factory } = manualWorkers()
    warmNoteMarkdownWorker(factory)
    expect(made).toHaveLength(1)
    made[0].emit({ type: 'result', id: 1, ok: true, elements: 1 })
    made[0].emit(null)
    expect(made[0].terminated).toBe(false)
    expect(made[0].requests).toEqual([])
    made[0].ready()
    expect(made[0].terminated).toBe(true)
  })

  it('does not touch the verdict memory or hand its worker to a probe', () => {
    clearNotePreviewVerdict()
    const { made, factory } = manualWorkers()
    warmNoteMarkdownWorker(factory)
    expect(made).toHaveLength(1)
    made[0].ready()
    // A preview opened afterwards makes its own worker and waits for it.
    const preview = manualWorkers()
    const view = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={preview.factory} />)
    expect(preview.made).toHaveLength(1)
    expect(view.container.querySelector('[data-note-preview="pending"]')).not.toBeNull()
    expect(made[0].requests).toEqual([])
  })
})

describe('the busy box placeholder bars', () => {
  beforeEach(() => {
    resetNotePreviewPendingForTests()
    vi.useFakeTimers()
    clearNotePreviewVerdict()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const pending = (container: HTMLElement) => container.querySelector('[data-note-preview="pending"]')
  const bars = (container: HTMLElement) => pending(container)?.querySelectorAll('[aria-hidden="true"]') ?? []

  it('shows no bars before about 300 ms, then three aria-hidden bars in the same busy box', () => {
    const { made, factory } = manualWorkers()
    const view = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={factory} />)
    const box = pending(view.container)
    expect(box).toHaveAttribute('aria-busy', 'true')
    expect(bars(view.container)).toHaveLength(0)

    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS - 1)
    })
    expect(bars(view.container)).toHaveLength(0)

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(pending(view.container)).toBe(box)
    expect(box).toHaveAttribute('aria-busy', 'true')
    expect(bars(view.container)).toHaveLength(3)
    // Decoration only: no text, nothing a screen reader or a search for text can find.
    expect(box?.textContent).toBe('')
    expect(made[0].terminated).toBe(false)
  })

  it('never shows the bars when the answer comes before they are due', () => {
    const { made, factory } = manualWorkers()
    const view = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={factory} />)
    act(() => {
      vi.advanceTimersByTime(100)
      made[0].ready()
    })
    act(() => made[0].answer(made[0].requests[0]))
    expect(pending(view.container)).toBeNull()
    expect(view.container.querySelector('[aria-hidden="true"]')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(2 * BARS_AFTER_MS)
    })
    expect(view.container.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(view.container.querySelector('strong')?.textContent).toBe('normal')
  })

  it('takes the bars away with the busy box once the answer comes late', () => {
    const { made, factory } = manualWorkers()
    const view = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={factory} />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS + 50)
    })
    expect(bars(view.container)).toHaveLength(3)
    act(() => made[0].ready())
    act(() => made[0].answer(made[0].requests[0]))
    expect(pending(view.container)).toBeNull()
    expect(view.container.querySelector('[aria-hidden="true"]')).toBeNull()
    expect(view.container.querySelector('strong')?.textContent).toBe('normal')
  })

  it('keeps its bars while a replaced body is still being checked, and clears its timer when the preview closes', () => {
    const { made, factory } = manualWorkers()
    const view = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={factory} />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS)
    })
    expect(bars(view.container)).toHaveLength(3)

    // Still waiting, now for another body: the box is the same one, so its wait is not started again.
    view.rerender(<NoteMarkdownPreview content="another body" createWorker={factory} />)
    expect(pending(view.container)).not.toBeNull()
    expect(bars(view.container)).toHaveLength(3)

    view.unmount()
    expect(made.every((worker: ManualWorker) => worker.terminated)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no timer behind when the preview closes before the bars are due, or after they show', () => {
    const early = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS - 100)
    })
    early.unmount()
    expect(vi.getTimerCount()).toBe(0)
    // Had the bars' timer outlived the box, it would fire on an unmounted component.
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS)
    })

    const late = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS)
    })
    expect(bars(late.container)).toHaveLength(3)
    late.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('carries the wait over to the box that takes the loading box\'s place, and starts fresh for a later preview', async () => {
    // The loading box, then (in the same commit) the preview's own busy box.
    const loading = renderWithIntl(<NotePreviewPending />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS)
    })
    expect(bars(loading.container)).toHaveLength(3)
    const next = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    loading.unmount()
    // Already past 300 ms of waiting: the bars are there from the first frame, not 300 ms later.
    expect(bars(next.container)).toHaveLength(3)

    // The answer comes, the box goes, and a Preview opened later waits its own 300 ms.
    next.unmount()
    await act(async () => {})
    act(() => {
      vi.advanceTimersByTime(100)
    })
    const later = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    expect(bars(later.container)).toHaveLength(0)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS)
    })
    expect(bars(later.container)).toHaveLength(3)
  })

  it('keeps counting from the start of the wait when the box is replaced before the bars are due', () => {
    const loading = renderWithIntl(<NotePreviewPending />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS - 100)
    })
    expect(bars(loading.container)).toHaveLength(0)
    const next = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    loading.unmount()
    expect(bars(next.container)).toHaveLength(0)
    // 100 ms more makes 300 ms in all, not 300 ms from the swap.
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(bars(next.container)).toHaveLength(3)
  })

  it('carries the wait over when the old box is cleaned up before the new one mounts, as React does in one commit', () => {
    const loading = renderWithIntl(<NotePreviewPending />)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS - 100)
    })
    loading.unmount()
    const next = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    expect(bars(next.container)).toHaveLength(0)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(bars(next.container)).toHaveLength(3)
  })

  it('starts a new wait for a check that begins after the commit in which the old box went away, however soon', async () => {
    const first = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(bars(first.container)).toHaveLength(3)
    first.unmount()
    // The commit is over: React has run the old box's cleanup, and a new box now mounts on its own.
    await act(async () => {})
    act(() => {
      vi.advanceTimersByTime(20)
    })

    const second = renderWithIntl(<NoteMarkdownPreview content={BODY} createWorker={manualWorkers().factory} />)
    expect(bars(second.container)).toHaveLength(0)
    act(() => {
      vi.advanceTimersByTime(BARS_AFTER_MS - 100)
    })
    // Not 300 ms after the old box went away, so it still has none; the bars come 300 ms after its own start.
    expect(bars(second.container)).toHaveLength(0)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(bars(second.container)).toHaveLength(3)
  })
})

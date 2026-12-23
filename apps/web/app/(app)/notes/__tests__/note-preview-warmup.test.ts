// A warm-up whose import fails (offline, a lost chunk) leaves Preview as it was: no unhandled rejection and
// no preview component taken from the warm-up, so the page falls back to its own lazy import.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadedNotePreview,
  resetNotePreviewWarmupForTests,
  scheduleNotePreviewWarmup,
} from '../note-preview-warmup'

vi.mock('../NoteMarkdownPreview', () => {
  throw new Error('chunk could not be loaded')
})

describe('the preview warm-up when its import fails', () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }

  beforeEach(() => {
    unhandled.length = 0
    resetNotePreviewWarmupForTests()
    process.on('unhandledRejection', onUnhandled)
  })

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled)
    vi.unstubAllGlobals()
  })

  it('swallows the failure and hands the page no component', async () => {
    const idleCallbacks: Array<() => void> = []
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => idleCallbacks.push(callback))
    vi.stubGlobal('cancelIdleCallback', () => {})

    scheduleNotePreviewWarmup()
    expect(idleCallbacks).toHaveLength(1)
    idleCallbacks[0]()
    // Let the failed import settle, and Node report a rejection nobody handled.
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(unhandled).toEqual([])
    expect(loadedNotePreview()).toBeNull()
  })
})

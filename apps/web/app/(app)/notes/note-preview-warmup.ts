// Loads the preview's code and starts one throwaway worker, once per page load, when the browser is idle
// after a note has opened, so the first Preview finds both already fetched. No note text is involved.

import type { ComponentType } from 'react'

let started = false
let loaded: ComponentType<{ content: string }> | null = null

// Browsers without requestIdleCallback (Safari) wait this long after the note opens instead.
const FALLBACK_DELAY_MS = 500
// An idle callback that does not come within this time runs anyway.
const IDLE_TIMEOUT_MS = 4000

/**
 * Asks for the warm-up at the next idle moment and returns a function that withdraws the request. The
 * once-per-page-load flag is taken when the warm-up runs, not when it is asked for, so a note that closes
 * before the browser is idle leaves the next one to ask again. Nothing here throws: a failed import or a
 * blocked worker leaves Preview working as it does without a warm-up.
 */
export function scheduleNotePreviewWarmup(): () => void {
  if (started) return () => {}
  const run = () => {
    if (started) return
    started = true
    import('./NoteMarkdownPreview').then(
      (preview) => {
        loaded = preview.NoteMarkdownPreview
        preview.warmNoteMarkdownWorker()
      },
      () => {},
    )
  }
  if (typeof globalThis.requestIdleCallback === 'function') {
    const id = globalThis.requestIdleCallback(run, { timeout: IDLE_TIMEOUT_MS })
    return () => globalThis.cancelIdleCallback(id)
  }
  const timer = setTimeout(run, FALLBACK_DELAY_MS)
  return () => clearTimeout(timer)
}

/**
 * The preview itself once the warm-up has fetched it, else null. Rendered directly it does not suspend,
 * which a `next/dynamic` component does on its first render even when its code is already here: React then
 * shows the loading placeholder for at least 300 ms before it reveals the answer.
 */
export function loadedNotePreview(): ComponentType<{ content: string }> | null {
  return loaded
}

/** Tests only: a new page load. */
export function resetNotePreviewWarmupForTests(): void {
  started = false
  loaded = null
}

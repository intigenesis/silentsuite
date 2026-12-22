/**
 * The top edge of what the person can see, in the coordinates getBoundingClientRect returns. What
 * can be seen ends viewport.height below it.
 *
 * viewport.offsetTop is that edge only where rects are measured from the layout viewport, as the
 * specification says and Chrome for Android does. An iPhone was recorded moving a bar twice as far
 * as the page had moved: its rects already held the move that offsetTop reported again. The place
 * of the page's root in the same rects, plus how far down the page the visible part starts, gives
 * the edge in both cases, and equals offsetTop in the first.
 */
export function visibleTop(viewport: VisualViewport): number {
  return document.documentElement.getBoundingClientRect().top + viewport.pageTop
}

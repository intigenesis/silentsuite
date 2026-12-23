'use client'

/**
 * With "Keep me signed in on this device" off, the session lives only in this tab, and the changes
 * waiting in the offline queue are deleted once the tab is closed and the app is opened again. While
 * such a change waits, closing the tab asks first, and the screen asks to keep the tab open.
 * Both read memory only, so the leave listener can answer at once. In a browser only: not in the
 * Android, iOS or desktop apps.
 */
import { useSyncExternalStore } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { getSessionScope, subscribeSessionScope } from '@/app/lib/session-scope'

interface QueueCounts {
  pendingQueueCount: number
  failedQueueCount: number
  heldQueueCount: number
}

interface QueueCountStore {
  getState: () => QueueCounts
  subscribe: (listener: () => void) => () => void
}

const isTabOnly = () => !isAndroidBundle && !isDesktopBundle && getSessionScope() === 'tab'

/** Whether closing this tab can lose what it keeps to send later. */
export function useTabOnlySession(): boolean {
  return useSyncExternalStore(subscribeSessionScope, isTabOnly, () => false)
}

function askBeforeLeaving(event: BeforeUnloadEvent): void {
  event.preventDefault()
  // Older browsers show the prompt only when returnValue is set.
  event.returnValue = ''
}

let started = false

/**
 * Asks before the tab closes or reloads while any pending, failed or held change waits in a tab-only
 * session. The listener is installed only for that long, as one can keep a page out of the back
 * cache. Started once per page and never stopped: the changes wait whichever screen is shown, and
 * signing out sets the session scope to null.
 */
export function startTabOnlyLeaveGuard(queue: QueueCountStore): void {
  if (started || typeof window === 'undefined') return
  started = true
  let installed = false
  const update = () => {
    const { pendingQueueCount, failedQueueCount, heldQueueCount } = queue.getState()
    const needed = isTabOnly() && pendingQueueCount + failedQueueCount + heldQueueCount > 0
    if (needed === installed) return
    installed = needed
    if (needed) window.addEventListener('beforeunload', askBeforeLeaving)
    else window.removeEventListener('beforeunload', askBeforeLeaving)
  }
  queue.subscribe(update)
  subscribeSessionScope(update)
  update()
}

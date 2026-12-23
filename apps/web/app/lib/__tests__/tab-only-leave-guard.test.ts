import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { setSessionScope, type SessionScope } from '@/app/lib/session-scope'

// With "Keep me signed in on this device" off, a change that waits to be sent is deleted once its
// tab is closed, so closing asks first. These run the real sync and account stores; only the queue's
// counts are replaced.
const queue = vi.hoisted(() => ({
  pending: 0,
  failed: 0,
  held: 0,
  listeners: new Set<() => void>(),
}))

const bundle = vi.hoisted(() => ({ android: false, desktop: false }))

vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return bundle.android },
}))

vi.mock('@/app/lib/desktop-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/desktop-bundle')>(),
  get isDesktopBundle() { return bundle.desktop },
}))

vi.mock('@/app/lib/offline-queue', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/offline-queue')>(),
  getPendingCount: async () => queue.pending,
  getFailedCount: async () => queue.failed,
  getHeldCount: async () => queue.held,
  onCountChange: (listener: () => void) => {
    queue.listeners.add(listener)
    return () => { queue.listeners.delete(listener) }
  },
}))

type Waiting = 'pending' | 'failed' | 'held'

let stop: () => void = () => {}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Publishes the account and lets the sync store read its counts. */
async function publishAccount() {
  // The store watches for the account once its own import of the account store has settled.
  await vi.dynamicImportSettled()
  await settle()
  useEtebaseStore.setState({ account: { getCollectionManager: () => ({}) } as never, accountFingerprint: 'tab-account' })
  await vi.dynamicImportSettled()
  await settle()
}

async function queueChanges(counts: Partial<Record<Waiting, number>>) {
  queue.pending = counts.pending ?? 0
  queue.failed = counts.failed ?? 0
  queue.held = counts.held ?? 0
  for (const listener of queue.listeners) listener()
  await settle()
}

/** A signed-in tab: the sync store is running and its account is published. */
async function start(scope: SessionScope) {
  setSessionScope(scope)
  stop = useSyncStore.getState().initializeSync()
  await publishAccount()
}

/** Whether closing or reloading the tab now would make the browser ask. */
function asksOnClose(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

/** How many leave listeners are installed beyond the ones there when this was called. */
function countLeaveListeners() {
  const add = vi.spyOn(window, 'addEventListener')
  const remove = vi.spyOn(window, 'removeEventListener')
  const calls = (spy: typeof add | typeof remove) => spy.mock.calls.filter(([type]) => type === 'beforeunload').length
  return () => calls(add) - calls(remove)
}

beforeEach(() => {
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
})

afterEach(() => {
  stop()
  stop = () => {}
  setSessionScope(null)
  useSyncStore.setState({ pendingQueueCount: 0, failedQueueCount: 0, heldQueueCount: 0 })
  queue.pending = 0
  queue.failed = 0
  queue.held = 0
  queue.listeners.clear()
  bundle.android = false
  bundle.desktop = false
  vi.restoreAllMocks()
})

describe('leaving a tab that is the only place a change is kept', () => {
  const kinds: Waiting[] = ['pending', 'failed', 'held']

  it.each(kinds)('asks while one %s change waits in a tab-only session', async (kind) => {
    await start('tab')
    await queueChanges({ [kind]: 1 })
    expect(asksOnClose()).toBe(true)
  })

  it.each(kinds.flatMap((kind) => (['device', null] as const).map((scope) => [kind, scope] as const)))(
    'does not ask for a %s change when the scope is %s',
    async (kind, scope) => {
      await start(scope)
      await queueChanges({ [kind]: 1 })
      expect(asksOnClose()).toBe(false)
    },
  )

  it.each(['android', 'desktop'] as const)('does not ask in the %s app, which has no tabs', async (app) => {
    bundle[app] = true
    await start('tab')
    await queueChanges({ pending: 1 })
    expect(asksOnClose()).toBe(false)
  })

  it('does not ask and installs no listener while nothing waits', async () => {
    const installed = countLeaveListeners()
    await start('tab')
    await queueChanges({})
    expect(asksOnClose()).toBe(false)
    expect(installed()).toBe(0)
  })

  it('installs one listener however many changes wait, and removes it once none do', async () => {
    const installed = countLeaveListeners()
    await start('tab')
    await queueChanges({ pending: 1 })
    await queueChanges({ pending: 2, failed: 1, held: 1 })
    expect(installed()).toBe(1)
    await queueChanges({})
    expect(asksOnClose()).toBe(false)
    expect(installed()).toBe(0)
  })

  it('asks after a reload for a change this page did not make', async () => {
    // The change is already in the queue when the page starts; no queue event follows.
    queue.pending = 1
    stop = useSyncStore.getState().initializeSync()
    await settle()
    expect(asksOnClose()).toBe(false)
    setSessionScope('tab')
    await publishAccount()
    expect(asksOnClose()).toBe(true)
  })

  it('follows a change of the session scope while the change waits', async () => {
    await start('device')
    await queueChanges({ pending: 1 })
    expect(asksOnClose()).toBe(false)
    setSessionScope('tab')
    expect(asksOnClose()).toBe(true)
    setSessionScope('device')
    expect(asksOnClose()).toBe(false)
  })

  it('does not ask after Log out or a session end, which set the scope to null', async () => {
    const installed = countLeaveListeners()
    await start('tab')
    await queueChanges({ pending: 1 })
    setSessionScope(null)
    expect(asksOnClose()).toBe(false)
    expect(installed()).toBe(0)
  })

  it('keeps asking when the app screens close while the change still waits', async () => {
    await start('tab')
    await queueChanges({ pending: 1 })
    stop()
    stop = () => {}
    expect(asksOnClose()).toBe(true)
  })
})

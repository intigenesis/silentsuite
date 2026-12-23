// A toast raised for one account must not be shown to the next account signed in
// in the same tab. Real auth store (logout and login), real toast store, real
// ProtectedRoute and ToastContainer; secure storage, offline queue and data cache
// run on fake-indexeddb. Only the router, the build-mode flag, the Etebase
// sign-in call and the sync server's logout route are stubbed. All data is synthetic.
import 'fake-indexeddb/auto'
import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

const buildMode = vi.hoisted(() => ({ selfHosted: true }))
const router = vi.hoisted(() => ({ replace: vi.fn() }))
const etebaseLogIn = vi.hoisted(() => vi.fn())

vi.mock('@/app/lib/self-hosted', async importOriginal => {
  const real = await importOriginal<typeof import('@/app/lib/self-hosted')>()
  return { ...real, get isSelfHosted() { return buildMode.selfHosted } }
})
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: router.replace }),
  usePathname: () => '/notes',
}))
vi.mock('@/app/lib/etebase-auth', async importOriginal => ({
  ...await importOriginal<typeof import('@/app/lib/etebase-auth')>(),
  etebaseLogIn,
}))
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.endsWith('/api/v1/authentication/logout/')) return Promise.resolve(new Response(null, { status: 204 }))
  return realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)

import { ProtectedRoute } from '@/app/components/protected-route'
import { ToastContainer } from '@/app/components/Toast'
import { releaseLogoutGeneration } from '@/app/lib/account-epoch'
import { secureClear, secureGet, secureSet } from '@/app/lib/secure-storage'
import { clearAll as clearQueue, _resetForTests as resetQueue } from '@/app/lib/offline-queue'
import { clearAll as clearCache } from '@/app/lib/data-cache'
import { useAuthStore } from '../use-auth-store'
import { useEtebaseStore } from '../use-etebase-store'
import { showErrorToast, useToastStore } from '../use-toast-store'

const SESSION_A = 'SYNTHETIC-ETEBASE-SESSION-A'
const SESSION_B = 'SYNTHETIC-ETEBASE-SESSION-B'
const FP_A = 'synthetic-fingerprint-A'
const FP_B = 'synthetic-fingerprint-B'
const userA = { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'self-hosted', isAdmin: false, onboardedAt: null }
const userB = { ...userA, id: 'synthetic-user-B', email: 'b@synthetic.invalid' }
// Account A's note title, in the text the offline queue raises when a queued delete meets a
// newer revision (use-etebase-store.ts, the replay 'delete' case).
const TITLE_A = 'Synthetic title of account A'
const CONFLICT_TOAST = `Couldn't delete "${TITLE_A}" because it changed after you deleted it. It's been restored.`

const shown = () => document.querySelector('[data-toast-stack]')?.textContent ?? ''
const held = () => useToastStore.getState().toasts.map(toast => toast.message)

beforeEach(async () => {
  buildMode.selfHosted = true
  releaseLogoutGeneration()
  router.replace.mockReset()
  etebaseLogIn.mockReset().mockResolvedValue({ savedSession: SESSION_B, accountFingerprint: FP_B })
  localStorage.clear()
  sessionStorage.clear()
  await resetQueue()
  await clearQueue()
  await clearCache()
  await secureClear()
  useToastStore.setState({ toasts: [] })
  useEtebaseStore.setState({ syncEngine: null, account: null, accountFingerprint: FP_A })
  await secureSet('etebase_session', SESSION_A, { persist: true, owner: userA.id })
  useAuthStore.setState({ user: userA, isAuthenticated: true, isLoading: false, error: null, pendingSignup: null, subscriptionStatus: 'active' })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useToastStore.setState({ toasts: [] })
})

it('does not show the departing account\'s toast to the next account signed in in this tab', async () => {
  // The signed-in shell holds the one toast stack (authenticated-shell.tsx); ProtectedRoute
  // renders it only while signed in, as the (app) layout does.
  renderWithIntl(<ProtectedRoute><ToastContainer /></ProtectedRoute>)
  act(() => showErrorToast(CONFLICT_TOAST))
  expect(useAuthStore.getState().user?.id).toBe(userA.id)
  expect(shown()).toContain(TITLE_A)

  // The header's Log out, and the sign-out dialog's, call this (header.tsx handleLogout, onLogout).
  await act(() => useAuthStore.getState().logout())
  expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
  // Sign-out leaves for /login by a client-side route change, not a page load.
  expect(router.replace).toHaveBeenCalledWith('/login?returnTo=%2Fnotes')
  // Signed out, the stack is gone from the page, and Log out's own reset emptied the store: a sign-up here next
  // runs no reset of its own.
  expect(document.querySelector('[data-toast-stack]')).toBeNull()
  expect(held()).toEqual([])

  // The toast's own 5 s timer went with its element, so time on the sign-in page removes nothing.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  vi.useRealTimers()

  await act(() => useAuthStore.getState().login(userB.email, 'synthetic-password'))
  expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true })
  expect(etebaseLogIn.mock.calls.map(call => call[0])).toEqual([userB.email])
  expect(await secureGet('etebase_session')).toBe(SESSION_B)

  expect(held()).not.toContain(CONFLICT_TOAST)
  expect(shown()).not.toContain(TITLE_A)
})

it('empties the toasts at Log out even when an earlier reset in the list fails', async () => {
  renderWithIntl(<ProtectedRoute><ToastContainer /></ProtectedRoute>)
  act(() => showErrorToast(CONFLICT_TOAST))
  expect(held()).toContain(CONFLICT_TOAST)
  // A full localStorage refuses the synced preferences write that Log out's reset makes before its toast clear.
  const realSetItem = Storage.prototype.setItem
  const refused: string[] = []
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === 'silentsuite-preferences') {
      refused.push(key)
      throw new DOMException('synthetic full storage', 'QuotaExceededError')
    }
    realSetItem.call(this, key, value)
  })
  try {
    await act(() => useAuthStore.getState().logout())
  } finally {
    setItem.mockRestore()
  }
  expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
  // Precondition: Log out's reset ran into the refused write.
  expect(refused).not.toEqual([])
  expect(held()).toEqual([])
})

it('clears a toast raised after sign-out before the next account is shown', async () => {
  renderWithIntl(<ProtectedRoute><ToastContainer /></ProtectedRoute>)
  await act(() => useAuthStore.getState().logout())
  expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
  // Late work of the departing account, after the sign-out's own reset.
  act(() => showErrorToast(CONFLICT_TOAST))
  expect(held()).toContain(CONFLICT_TOAST)

  await act(() => useAuthStore.getState().login(userB.email, 'synthetic-password'))
  expect(await secureGet('etebase_session')).toBe(SESSION_B)
  expect(held()).not.toContain(CONFLICT_TOAST)
  expect(shown()).not.toContain(TITLE_A)
})

it('removes a warning that stays until closed at sign-out, and one raised late before the next account', async () => {
  renderWithIntl(<ProtectedRoute><ToastContainer /></ProtectedRoute>)
  act(() => showErrorToast(CONFLICT_TOAST, { stay: true }))
  expect(useToastStore.getState().toasts[0]).toMatchObject({ stay: true })

  await act(() => useAuthStore.getState().logout())
  expect(useAuthStore.getState()).toMatchObject({ user: null, isAuthenticated: false })
  expect(held()).toEqual([])

  act(() => showErrorToast(CONFLICT_TOAST, { stay: true }))
  expect(held()).toContain(CONFLICT_TOAST)
  await act(() => useAuthStore.getState().login(userB.email, 'synthetic-password'))
  expect(await secureGet('etebase_session')).toBe(SESSION_B)
  expect(held()).not.toContain(CONFLICT_TOAST)
  expect(shown()).not.toContain(TITLE_A)
})

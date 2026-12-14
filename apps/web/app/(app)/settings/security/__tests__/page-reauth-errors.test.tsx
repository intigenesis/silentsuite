import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'

// The current password is checked by signing in again. Only the server's own
// 401 means a wrong password; a refused (429) or unanswered check must not say so.
const mocks = vi.hoisted(() => {
  const user = { id: 'user-1', email: 'user@example.test', rememberDevice: false }
  const authStore = Object.assign(
    (selector?: (state: any) => unknown) => (selector ? selector({ user }) : { user }),
    { getState: () => ({ user }) },
  )
  const etebaseState = {
    accountFingerprint: 'fp',
    account: { serverUrl: 'https://server.silentsuite.io', authToken: 'tok', user: { username: 'user@example.test' } },
  }
  const etebaseStore = Object.assign(
    (selector: (state: typeof etebaseState) => unknown) => selector(etebaseState),
    { getState: () => etebaseState },
  )
  return { authStore, etebaseStore, logIn: vi.fn(), changePassword: vi.fn() }
})

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: mocks.authStore }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: mocks.etebaseStore }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false, isCustomServer: () => false }))
vi.mock('@/app/lib/config', () => ({ BILLING_API_URL: 'https://api.silentsuite.io', ETEBASE_SERVER_URL: 'https://server.silentsuite.io' }))
vi.mock('@/app/lib/secure-storage', () => ({ secureSet: vi.fn(async () => {}), secureRemoveIfEqual: vi.fn(async () => {}) }))
vi.mock('@/app/lib/mfa', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/mfa')>(),
  fetchMfaStatus: vi.fn(async () => ({ enabled: false, methods: [], recoveryCodesRemaining: 0, enrollmentAvailable: true })),
}))
vi.mock('@silentsuite/core', () => ({
  logIn: mocks.logIn,
  isMfaRequiredError: (err: any) => err?.content?.code === 'mfa_required',
  logout: vi.fn(),
  changePassword: mocks.changePassword,
  saveSession: vi.fn(async () => 'session'),
}))

import SecurityPage from '../page'

// The SDK's error shapes: fixed class names, HttpError carries status and (patched) Retry-After.
const sdkError = (name: string, fields: Record<string, unknown> = {}) => Object.assign(new Error(name), { name, ...fields })

async function submitPasswordChange() {
  fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'OldPassw0rd' } })
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPassw0rd' } })
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'NewPassw0rd' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update password' })) })
}

describe('SecurityPage change password: why the current-password check failed', () => {
  beforeEach(() => {
    mocks.logIn.mockReset()
    mocks.changePassword.mockReset().mockResolvedValue(undefined)
    localStorage.clear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  })

  it.each([
    ['the server rejects the password (401)', sdkError('UnauthorizedError', { content: { detail: 'Wrong password for user.' } }), 'Current password is incorrect'],
    ['429 with Retry-After', sdkError('HTTPError', { status: 429, retryAfter: '125' }), 'Too many attempts. Try again in 3 minutes.'],
    ['429 without Retry-After', sdkError('HTTPError', { status: 429, retryAfter: null }), 'Too many attempts. Wait a moment and try again.'],
    ['no answer (network failure or a blocked response)', sdkError('NetworkError'), "Couldn't reach the server. Check your connection and try again."],
  ])('%s', async (_label, error, text) => {
    mocks.logIn.mockRejectedValueOnce(error)
    renderWithIntl(<SecurityPage />)
    await submitPasswordChange()
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(mocks.changePassword).not.toHaveBeenCalled()
  })
})

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ user: null as any, request: vi.fn() }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: (selector: (s: any) => unknown) => selector({ user: mocks.user }) }))
vi.mock('@/app/lib/login-email-change', async () => {
  const actual = await vi.importActual<any>('@/app/lib/login-email-change')
  return { isHostedAccount: actual.isHostedAccount, requestLoginEmailChange: mocks.request }
})
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false, isCustomServer: (url?: string) => !!url }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: { getState: () => ({ account: null }) } }))

import { NextIntlClientProvider } from 'next-intl'
import en from '@/messages/en.json'
import { ChangeLoginEmail } from '../change-login-email'

beforeEach(() => {
  localStorage.clear()
  mocks.user = { id: 'billing-1', email: 'contact@example.test', planId: 'annual' }
  mocks.request.mockReset()
})

describe('Change email button', () => {
  it('appears for a hosted account without any opt-in, and not for self-hosted accounts', () => {
    const { rerender } = render(<ChangeLoginEmail />)
    expect(screen.getByRole('button', { name: 'Change email' })).toBeInTheDocument()
    localStorage.setItem('silentsuite-server-url', 'https://own.example.test')
    rerender(<ChangeLoginEmail />)
    expect(screen.queryByRole('button', { name: 'Change email' })).not.toBeInTheDocument()
    localStorage.clear()
    mocks.user = { id: 'self-hosted', email: '', planId: 'self-hosted' }
    rerender(<ChangeLoginEmail />)
    expect(screen.queryByRole('button', { name: 'Change email' })).not.toBeInTheDocument()
  })

  it.each([
    ['sent', /Check your new inbox/],
    ['unavailable', /This account needs support to change its email/],
    ['wrong-password', /Current password is incorrect/],
    ['rejected', /could not deliver email to that address/],
  ])('sends the new email and password and shows %s', async (result, text) => {
    mocks.request.mockResolvedValueOnce(result)
    render(<ChangeLoginEmail />)
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }))
    expect(screen.getByText(/Phones and the desktop Bridge that are signed in keep syncing\. They keep showing your old email\. Before you sign out on a device to use the new email there, open it and make sure everything has synced: signing out of the Android app removes its local copy of your calendars, contacts and tasks, and the desktop Bridge keeps unsynced changes only under the old account\./)).toBeInTheDocument()
    expect(screen.getByText(/Card receipts/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('New email'), { target: { value: 'new@example.test' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }))
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(mocks.request).toHaveBeenCalledWith('new@example.test', 'pw', undefined)
  })

  it.each([
    [{ kind: 'rate-limited', retryAfterSeconds: 90 }, 'Too many attempts. Try again in 2 minutes.'],
    [{ kind: 'rate-limited' }, 'Too many attempts. Wait a moment and try again.'],
    [{ kind: 'unreachable' }, "Couldn't reach the server. Check your connection and try again."],
  ])('a refused or unanswered password check (%o) does not blame the password', async (reauth, text) => {
    mocks.request.mockResolvedValueOnce({ reauth })
    render(<NextIntlClientProvider locale="en" messages={en}><ChangeLoginEmail /></NextIntlClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }))
    fireEvent.change(screen.getByLabelText('New email'), { target: { value: 'new@example.test' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }))
    expect(await screen.findByText(text)).toBeInTheDocument()
    expect(screen.queryByText(/Current password is incorrect/)).not.toBeInTheDocument()
    expect(screen.queryByLabelText('2FA code')).not.toBeInTheDocument()
  })

  it('Close clears an entered 2FA code and its method, so reopening starts at the app code', async () => {
    mocks.request.mockResolvedValue({ mfa: { kind: 'required' } })
    render(<NextIntlClientProvider locale="en" messages={en}><ChangeLoginEmail /></NextIntlClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }))
    fireEvent.change(screen.getByLabelText('New email'), { target: { value: 'new@example.test' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Use a recovery code' }))
    fireEvent.change(screen.getByLabelText('2FA code'), { target: { value: 'AAAA-BBBB-CCCC-DDDD' } })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    fireEvent.click(screen.getByRole('button', { name: 'Change email' }))
    expect(screen.queryByLabelText('2FA code')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('New email'), { target: { value: 'new@example.test' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }))
    expect(await screen.findByLabelText('2FA code')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Use a recovery code' })).toBeInTheDocument()
    expect(mocks.request).toHaveBeenLastCalledWith('new@example.test', 'pw', undefined)
  })

  it('keeps the methods the server listed across retries: no recovery code when it listed only the app code', async () => {
    mocks.request
      .mockResolvedValueOnce({ mfa: { kind: 'required', methods: ['totp'] } })
      .mockResolvedValueOnce({ mfa: { kind: 'invalid' } })
    render(<NextIntlClientProvider locale="en" messages={en}><ChangeLoginEmail /></NextIntlClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }))
    fireEvent.change(screen.getByLabelText('New email'), { target: { value: 'new@example.test' } })
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'pw' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }))
    fireEvent.change(await screen.findByLabelText('2FA code'), { target: { value: '123456' } })
    expect(screen.queryByRole('button', { name: 'Use a recovery code' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send confirmation link' }))
    expect(await screen.findByText("That code didn't work. Try again.")).toBeInTheDocument()
    expect(screen.getByLabelText('2FA code')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Use a recovery code' })).not.toBeInTheDocument()
  })
})

import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'

const mocks = vi.hoisted(() => ({
  disableMfa: vi.fn(),
  startMfaEnrollment: vi.fn(),
  confirmMfaEnrollment: vi.fn(),
  regenerateRecoveryCodes: vi.fn(),
  fetchMfaStatus: vi.fn(),
}))
vi.mock('@/app/lib/mfa', async (importOriginal) => ({ ...await importOriginal<typeof import('@/app/lib/mfa')>(), ...mocks }))
vi.mock('@/app/stores/use-etebase-store', () => {
  const state = { account: { serverUrl: 'https://server.test', authToken: 'tok' } }
  return { useEtebaseStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state }) }
})

import { TwoFactorSection, useMfaStatus } from '../two-factor-section'
import type { MfaStatus } from '@/app/lib/mfa'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function renderCard(status: MfaStatus) {
  const reload = vi.fn()
  render(<NextIntlClientProvider locale="en" messages={en}><TwoFactorSection status={status} reload={reload} /></NextIntlClientProvider>)
  return reload
}

/** The card as the Security page mounts it: status read from the server. */
function LiveCard() {
  const mfa = useMfaStatus()
  return <TwoFactorSection status={mfa.status} check={mfa.check} reload={mfa.reload} />
}

function renderLive() {
  render(<NextIntlClientProvider locale="en" messages={en}><LiveCard /></NextIntlClientProvider>)
}

const ON: MfaStatus = { enabled: true, methods: ['totp', 'recovery'], recoveryCodesRemaining: 7, enrollmentAvailable: false }
const OFF: MfaStatus = { enabled: false, methods: [], recoveryCodesRemaining: 0, enrollmentAvailable: true }

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset()
  localStorage.clear()
})

describe('TwoFactorSection', () => {
  it('keeps Cancel disabled while Turn off is being confirmed', async () => {
    const answer = deferred<{ ok: true }>()
    mocks.disableMfa.mockReturnValueOnce(answer.promise)
    const reload = renderCard(ON)
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => { answer.resolve({ ok: true }) })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('drops an expired setup and offers Turn on again', async () => {
    localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
    mocks.startMfaEnrollment.mockResolvedValue({ ok: true, enrollment: { secret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP', enrollmentToken: 'e1' } })
    mocks.confirmMfaEnrollment.mockResolvedValueOnce({ ok: false, error: { kind: 'enroll-expired' } })
    renderCard(OFF)
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    expect(await screen.findByText('JBSW Y3DP EHPK 3PXP')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })) })
    expect(screen.getByText('This setup took too long. Start again.')).toBeInTheDocument()
    expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled()
  })

  describe('when the answer to a change is lost', () => {
    const LOST = { ok: false, error: { kind: 'unavailable' } }
    const ENROLLMENT = { secret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP', enrollmentToken: 'e1' }

    async function confirmStepUp(button: 'Turn off' | 'New recovery codes') {
      fireEvent.click(await screen.findByRole('button', { name: button }))
      fireEvent.change(screen.getByLabelText(/6-digit code/), { target: { value: '123456' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm' })) })
    }

    async function confirmSetup() {
      mocks.startMfaEnrollment.mockResolvedValue({ ok: true, enrollment: ENROLLMENT })
      mocks.confirmMfaEnrollment.mockResolvedValueOnce(LOST)
      fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
      fireEvent.change(await screen.findByLabelText(/6-digit code/), { target: { value: '123456' } })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })) })
    }

    function expectNeitherOnNorCount() {
      expect(screen.queryByText('On')).not.toBeInTheDocument()
      expect(screen.queryByText(/Recovery codes left/)).not.toBeInTheDocument()
    }

    it('Turn off committed: shows Off from the server, not On and the old count', async () => {
      localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
      const reread = deferred<MfaStatus | null>()
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockReturnValueOnce(reread.promise)
      mocks.disableMfa.mockResolvedValueOnce(LOST)
      renderLive()
      expect(await screen.findByText('Recovery codes left: 7')).toBeInTheDocument()
      await confirmStepUp('Turn off')
      expect(screen.getByRole('status')).toHaveTextContent('Checking two-factor status')
      expectNeitherOnNorCount()
      await act(async () => { reread.resolve(OFF) })
      expect(screen.getByRole('button', { name: 'Turn on' })).toBeInTheDocument()
      expectNeitherOnNorCount()
    })

    it('Turn off, status unreachable: a neutral state with Try again, never On', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockResolvedValueOnce(null).mockResolvedValueOnce(OFF)
      mocks.disableMfa.mockResolvedValueOnce(LOST)
      renderLive()
      await confirmStepUp('Turn off')
      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check two-factor status.")
      expectNeitherOnNorCount()
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
      // Experiment off: once the server says Off, the card goes away as for any account without 2FA.
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
      expect(screen.queryByText('Two-factor authentication')).not.toBeInTheDocument()
    })

    it('New codes committed: warns that the old codes may be replaced and offers new ones', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockResolvedValueOnce({ ...ON, recoveryCodesRemaining: 10 })
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce(LOST)
      renderLive()
      await confirmStepUp('New recovery codes')
      expect(await screen.findByRole('alert')).toHaveTextContent('New recovery codes may have replaced your old ones.')
      expect(screen.queryByText(/Recovery codes left/)).not.toBeInTheDocument()
      expect(screen.getByText('On')).toBeInTheDocument()
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce({ ok: true, codes: ['AAAA-BBBB'] })
      await confirmStepUp('New recovery codes')
      expect(screen.getByText('AAAA-BBBB')).toBeInTheDocument()
    })

    it('New codes, status unreachable: no count, Try again, then the warning', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(ON).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...ON, recoveryCodesRemaining: 10 })
      mocks.regenerateRecoveryCodes.mockResolvedValueOnce(LOST)
      renderLive()
      await confirmStepUp('New recovery codes')
      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check two-factor status.")
      expectNeitherOnNorCount()
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
      expect(screen.getByRole('alert')).toHaveTextContent('New recovery codes may have replaced your old ones.')
    })

    it('setup confirmed: drops the stale setup, shows On and says the codes were not shown', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(OFF).mockResolvedValueOnce({ ...ON, recoveryCodesRemaining: 10 })
      localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
      renderLive()
      await confirmSetup()
      expect(await screen.findByText('On')).toBeInTheDocument()
      expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent('Recovery codes may have been created without being shown.')
      expect(screen.getByRole('button', { name: 'New recovery codes' })).toBeInTheDocument()
    })

    it('setup confirm, status unreachable: no stale setup and no On', async () => {
      mocks.fetchMfaStatus.mockResolvedValueOnce(OFF).mockResolvedValueOnce(null)
      localStorage.setItem('silentsuite-experimental-2fa-v1', 'on')
      renderLive()
      await confirmSetup()
      expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check two-factor status.")
      expect(screen.queryByText('JBSW Y3DP EHPK 3PXP')).not.toBeInTheDocument()
      expectNeitherOnNorCount()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    })
  })
})

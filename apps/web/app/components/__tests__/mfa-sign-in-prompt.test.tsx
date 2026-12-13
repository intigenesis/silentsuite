import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import en from '@/messages/en.json'

vi.mock('@silentsuite/core', () => ({
  encodeMfaRequest: (body: Record<string, string>) => new TextEncoder().encode(JSON.stringify(body)),
  decodeMfaResponse: (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)),
}))

import { MfaSignInPrompt } from '../mfa-sign-in-prompt'
import { completeMfaLogin, useMfaPromptStore } from '@/app/lib/mfa'

const LOGIN = { token: 'session-token', user: { username: 'internal-qa@example.test' } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const reply = (status: number, body: unknown) => new Response(new TextEncoder().encode(JSON.stringify(body)), { status })

const fetchMock = vi.fn()
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock) })
afterEach(() => { vi.unstubAllGlobals(); useMfaPromptStore.setState({ challenge: null }) })

function renderPrompt() {
  render(<NextIntlClientProvider locale="en" messages={en}><MfaSignInPrompt /></NextIntlClientProvider>)
}

describe('MfaSignInPrompt', () => {
  it('keeps Back disabled while a code is checked, and re-enables it after a wrong code', async () => {
    const verify = deferred<Response>()
    fetchMock.mockReturnValueOnce(verify.promise)
    renderPrompt()
    let outcome: unknown
    const login = completeMfaLogin('https://server.test', { mfaToken: 'pending', methods: ['totp', 'recovery'] })
      .then((value) => { outcome = value }, (err) => { outcome = err })

    fireEvent.change(await screen.findByLabelText(/6-digit code/), { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }))
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled()

    await act(async () => { verify.resolve(reply(401, { code: 'mfa_invalid_code' })) })
    expect(await screen.findByText("That code didn't work. Try again.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await login
    expect(outcome).toMatchObject({ name: 'MfaLoginCancelled' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a slow success finishes the sign-in; Back could not be pressed meanwhile', async () => {
    const verify = deferred<Response>()
    fetchMock.mockReturnValueOnce(verify.promise)
    renderPrompt()
    const login = completeMfaLogin('https://server.test', { mfaToken: 'pending', methods: ['totp'] })
    fireEvent.change(await screen.findByLabelText(/6-digit code/), { target: { value: '654321' } })
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await act(async () => { verify.resolve(reply(200, LOGIN)) })
    await expect(login).resolves.toEqual(LOGIN)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

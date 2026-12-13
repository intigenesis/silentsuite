import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// JSON stands in for msgpack, so request and answer bodies stay readable here.
vi.mock('@silentsuite/core', () => ({
  encodeMfaRequest: (body: Record<string, string>) => new TextEncoder().encode(JSON.stringify(body)),
  decodeMfaResponse: (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)),
}))

import { bumpAccountEpoch, LOGOUT_GENERATION_KEY } from '../account-epoch'
import {
  cancelMfaSignIns,
  captureMfaAttempt,
  completeMfaLogin,
  formatRetryAfter,
  MfaLoginCancelled,
  mfaErrorFromSdk,
  useMfaPromptStore,
  type MfaFactor,
} from '../mfa'

const SERVER = 'https://api.example.test'
const LOGIN = { token: 'session-token', user: { username: 'internal-qa@example.test', encryptedContent: [1] } }
const PENDING = { code: 'mfa_required', mfaToken: 'pending-token', methods: ['totp', 'recovery'] }

function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(new TextEncoder().encode(JSON.stringify(body)), { status, headers })
}

/** Answers the code step from a list, recording what the user was shown each time. */
function userTyping(...factors: Array<MfaFactor | null>) {
  const shown: Array<{ methods: string[]; error: unknown }> = []
  const ask = vi.fn(async (methods: string[], error: unknown) => {
    shown.push({ methods, error })
    return factors.shift() ?? null
  })
  return { ask, shown }
}

const fetchMock = vi.fn()
beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  cancelMfaSignIns()
  useMfaPromptStore.setState({ challenge: null })
  localStorage.clear()
})

/** Another tab logs out: it writes a new generation, and this tab hears a storage event. */
function logoutInAnotherTab() {
  localStorage.setItem(LOGOUT_GENERATION_KEY, `other-tab-${Math.random()}`)
  window.dispatchEvent(new StorageEvent('storage', { key: LOGOUT_GENERATION_KEY, newValue: localStorage.getItem(LOGOUT_GENERATION_KEY) }))
}

function sentBodies() {
  return fetchMock.mock.calls.map(([url, init]) => ({ url, body: JSON.parse(new TextDecoder().decode(init.body)) }))
}

describe('completeMfaLogin', () => {
  it('posts the code to /mfa/verify/ and returns the login response', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, LOGIN))
    const { ask, shown } = userTyping({ method: 'totp', code: '123456' })

    await expect(completeMfaLogin(SERVER, PENDING, { ask })).resolves.toEqual(LOGIN)

    expect(shown).toEqual([{ methods: ['totp', 'recovery'], error: null }])
    expect(sentBodies()).toEqual([{
      url: `${SERVER}/api/v1/authentication/mfa/verify/`,
      body: { mfaToken: 'pending-token', method: 'totp', code: '123456' },
    }])
  })

  it('asks again after a wrong code and succeeds with the next one', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(401, { code: 'mfa_invalid_code' }))
      .mockResolvedValueOnce(answer(200, LOGIN))
    const { ask, shown } = userTyping({ method: 'totp', code: '000000' }, { method: 'totp', code: '654321' })

    await expect(completeMfaLogin(SERVER, PENDING, { ask })).resolves.toEqual(LOGIN)
    expect(shown.map((s) => s.error)).toEqual([null, { kind: 'invalid' }])
    expect(sentBodies().map((b) => b.body.code)).toEqual(['000000', '654321'])
  })

  it('accepts a recovery code', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, LOGIN))
    const { ask } = userTyping({ method: 'recovery', code: 'K7M2-QX9D-4TRB-AAAA' })

    await expect(completeMfaLogin(SERVER, PENDING, { ask })).resolves.toEqual(LOGIN)
    expect(sentBodies()[0].body).toEqual({ mfaToken: 'pending-token', method: 'recovery', code: 'K7M2-QX9D-4TRB-AAAA' })
  })

  it('shows the lockout with the time from Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(answer(429, { code: 'mfa_too_many_attempts' }, { 'Retry-After': '125' }))
    const { ask, shown } = userTyping({ method: 'totp', code: '111111' }, null)

    await expect(completeMfaLogin(SERVER, PENDING, { ask })).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(shown[1].error).toEqual({ kind: 'locked', retryAfterSeconds: 125 })
    expect(formatRetryAfter(125, 'en')).toBe('3 minutes')
  })

  it('shows expiry and ends when the user goes back', async () => {
    fetchMock.mockResolvedValueOnce(answer(401, { code: 'mfa_challenge_expired' }))
    const { ask, shown } = userTyping({ method: 'totp', code: '222222' }, null)

    await expect(completeMfaLogin(SERVER, PENDING, { ask })).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(shown[1].error).toEqual({ kind: 'expired' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('cancels without a request when the user goes back first', async () => {
    const { ask } = userTyping(null)
    await expect(completeMfaLogin(SERVER, PENDING, { ask })).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows the code step through the prompt store and clears it afterwards', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, LOGIN))
    const pending = completeMfaLogin(SERVER, { ...PENDING, methods: ['totp'] })
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    expect(useMfaPromptStore.getState().challenge?.methods).toEqual(['totp'])
    useMfaPromptStore.getState().challenge!.answer({ method: 'totp', code: '123456' })
    await expect(pending).resolves.toEqual(LOGIN)
    expect(useMfaPromptStore.getState().challenge).toBeNull()
  })

  it('a session end closes the waiting code step as cancelled and a late answer sends nothing', async () => {
    const pending = completeMfaLogin(SERVER, PENDING)
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    const stale = useMfaPromptStore.getState().challenge!

    cancelMfaSignIns()

    expect(useMfaPromptStore.getState().challenge).toBeNull()
    await expect(pending).rejects.toBeInstanceOf(MfaLoginCancelled)
    stale.answer({ method: 'recovery', code: 'K7M2-QX9D-4TRB-AAAA' })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends no code once the account boundary moved while the code step waited', async () => {
    const pending = completeMfaLogin(SERVER, PENDING)
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    bumpAccountEpoch()
    useMfaPromptStore.getState().challenge!.answer({ method: 'recovery', code: 'K7M2-QX9D-4TRB-AAAA' })

    await expect(pending).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useMfaPromptStore.getState().challenge).toBeNull()
  })

  it('opens no code step for an attempt that started before a logout', async () => {
    const attempt = captureMfaAttempt()
    logoutInAnotherTab()
    await expect(completeMfaLogin(SERVER, PENDING, { attempt })).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(useMfaPromptStore.getState().challenge).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('closes a waiting code step when another tab logs out, with no account bound here', async () => {
    const pending = completeMfaLogin(SERVER, PENDING)
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    const stale = useMfaPromptStore.getState().challenge!

    logoutInAnotherTab()

    expect(useMfaPromptStore.getState().challenge).toBeNull()
    await expect(pending).rejects.toBeInstanceOf(MfaLoginCancelled)
    stale.answer({ method: 'recovery', code: 'K7M2-QX9D-4TRB-AAAA' })
    await Promise.resolve()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a second code step ends the one it replaces as cancelled', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, LOGIN))
    const first = completeMfaLogin(SERVER, PENDING)
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    const displaced = useMfaPromptStore.getState().challenge!
    const second = completeMfaLogin(SERVER, { ...PENDING, mfaToken: 'second-token' })
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBe(displaced))

    await expect(first).rejects.toBeInstanceOf(MfaLoginCancelled)
    displaced.answer({ method: 'totp', code: '111111' })
    useMfaPromptStore.getState().challenge!.answer({ method: 'totp', code: '222222' })
    await expect(second).resolves.toEqual(LOGIN)
    expect(sentBodies().map((b) => b.body)).toEqual([{ mfaToken: 'second-token', method: 'totp', code: '222222' }])
  })

  it('does not reopen the code step after a session end during a wrong-code check', async () => {
    let reply!: (response: Response) => void
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { reply = resolve }))
    const pending = completeMfaLogin(SERVER, PENDING)
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    useMfaPromptStore.getState().challenge!.answer({ method: 'totp', code: '000000' })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    cancelMfaSignIns()
    reply(answer(401, { code: 'mfa_invalid_code' }))

    await expect(pending).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(useMfaPromptStore.getState().challenge).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('retry time and SDK errors', () => {
  it('rounds Retry-After up to minutes, then hours', () => {
    expect(formatRetryAfter(1, 'en')).toBe('1 minute')
    expect(formatRetryAfter(3600, 'en')).toBe('1 hour')
    expect(formatRetryAfter(3 * 3600 - 5, 'de')).toBe('3 Stunden')
  })

  it('maps step-up errors the SDK throws from change password', () => {
    const invalid = Object.assign(new Error('x'), { name: 'UnauthorizedError', content: { code: 'mfa_invalid_code' } })
    const locked = Object.assign(new Error('x'), { name: 'HttpError', status: 429, content: { code: 'mfa_too_many_attempts' }, retryAfter: '60' })
    const required = Object.assign(new Error('x'), { name: 'UnauthorizedError', content: { code: 'mfa_required' } })
    expect(mfaErrorFromSdk(invalid)).toEqual({ kind: 'invalid' })
    expect(mfaErrorFromSdk(locked)).toEqual({ kind: 'locked', retryAfterSeconds: 60 })
    expect(mfaErrorFromSdk(required)).toEqual({ kind: 'required' })
    expect(mfaErrorFromSdk(new Error('network'))).toBeNull()
  })
})

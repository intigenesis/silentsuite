import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getAccountFingerprint, logIn, restoreSession, saveSession } from '@silentsuite/core'
import { etebaseLogIn, issueBillingLinkProof } from '../etebase-auth'
import { bumpAccountEpoch, LOGOUT_GENERATION_KEY } from '../account-epoch'
import { MfaLoginCancelled, useMfaPromptStore } from '../mfa'

vi.mock('@silentsuite/core', () => ({
  restoreSession: vi.fn(),
  logIn: vi.fn(),
  saveSession: vi.fn(),
  getAccountFingerprint: vi.fn(),
  // JSON stands in for msgpack on the 2FA routes.
  encodeMfaRequest: (body: Record<string, string>) => new TextEncoder().encode(JSON.stringify(body)),
  decodeMfaResponse: (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)),
}))

describe('etebaseLogIn', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns the verified account fingerprint so sign-in can keep that account\'s offline work', async () => {
    const account = { authToken: 'test-token' }
    vi.mocked(logIn).mockResolvedValue(account as never)
    vi.mocked(saveSession).mockResolvedValue('saved-session')
    vi.mocked(getAccountFingerprint).mockReturnValue('account-fingerprint')

    await expect(etebaseLogIn('a@example.com', 'pw')).resolves.toEqual({
      authToken: 'test-token',
      savedSession: 'saved-session',
      accountFingerprint: 'account-fingerprint',
    })
    expect(getAccountFingerprint).toHaveBeenCalledWith(account)
  })

  it('still signs in without a fingerprint when it cannot be read', async () => {
    vi.mocked(logIn).mockResolvedValue({ authToken: 'test-token' } as never)
    vi.mocked(saveSession).mockResolvedValue('saved-session')
    vi.mocked(getAccountFingerprint).mockImplementation(() => { throw new Error('no invitation manager') })

    const result = await etebaseLogIn('a@example.com', 'pw')
    expect(result.savedSession).toBe('saved-session')
    expect(result.accountFingerprint).toBeUndefined()
  })
})

describe('etebaseLogIn with 2FA across a logout', () => {
  type OnMfa = (content: { mfaToken: string; methods: string[] }) => Promise<unknown>
  const verify = vi.fn()
  beforeEach(() => {
    verify.mockReset().mockResolvedValue(new Response(new TextEncoder().encode(JSON.stringify({ token: 'tok', user: { username: 'u' } })), { status: 200 }))
    vi.stubGlobal('fetch', verify)
    vi.mocked(saveSession).mockResolvedValue('saved-session')
    vi.mocked(getAccountFingerprint).mockReturnValue('fp')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    useMfaPromptStore.setState({ challenge: null })
    localStorage.clear()
  })

  /** logIn that delivers mfa_required only when released, as a slow password check does. */
  function slowMfaRequired() {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(logIn).mockImplementationOnce((async (_s: string, _e: string, _p: string, options: { onMfaRequired: OnMfa }) => {
      await gate
      await options.onMfaRequired({ mfaToken: 'pending', methods: ['totp', 'recovery'] })
      return { authToken: 'tok' }
    }) as never)
    return release
  }

  it.each([
    ['Log out in this tab', () => { bumpAccountEpoch(); localStorage.setItem(LOGOUT_GENERATION_KEY, 'logout-here') }],
    ['Log out in another tab', () => { localStorage.setItem(LOGOUT_GENERATION_KEY, 'logout-elsewhere') }],
  ])('a challenge that arrives after %s opens no code step and sends nothing', async (_name, logout) => {
    const release = slowMfaRequired()
    const signIn = etebaseLogIn('a@example.com', 'pw', 'https://server.test')
    await Promise.resolve()
    logout()
    release()
    await expect(signIn).rejects.toBeInstanceOf(MfaLoginCancelled)
    expect(useMfaPromptStore.getState().challenge).toBeNull()
    expect(verify).not.toHaveBeenCalled()
  })

  it('a new sign-in after the logout still gets its code step and verifies', async () => {
    localStorage.setItem(LOGOUT_GENERATION_KEY, 'logout-earlier')
    bumpAccountEpoch()
    const release = slowMfaRequired()
    const signIn = etebaseLogIn('a@example.com', 'pw', 'https://server.test')
    release()
    await vi.waitFor(() => expect(useMfaPromptStore.getState().challenge).not.toBeNull())
    useMfaPromptStore.getState().challenge!.answer({ method: 'totp', code: '123456' })
    await expect(signIn).resolves.toMatchObject({ authToken: 'tok', savedSession: 'saved-session' })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(String(verify.mock.calls[0][0])).toBe('https://server.test/api/v1/authentication/mfa/verify/')
  })
})

function proofResponse(proof = 'p'.repeat(43)) {
  return new Response(JSON.stringify({ etebaseLinkProof: proof }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('issueBillingLinkProof retry boundary', () => {
  beforeEach(() => {
    vi.mocked(restoreSession).mockResolvedValue({ authToken: 'test-token' } as never)
    vi.stubGlobal('fetch', vi.fn())
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      callback()
      return 0
    }) as typeof setTimeout)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('retries once when the issuance response is lost', async () => {
    vi.mocked(fetch)
      .mockRejectedValueOnce(new TypeError('network response lost'))
      .mockResolvedValueOnce(proofResponse())

    await expect(issueBillingLinkProof('saved-session')).resolves.toBe('p'.repeat(43))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('honors Retry-After and retries once after issuance throttling', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '1' } }))
      .mockResolvedValueOnce(proofResponse('r'.repeat(43)))

    await expect(issueBillingLinkProof('saved-session')).resolves.toBe('r'.repeat(43))
    expect(setTimeout).toHaveBeenCalledWith(expect.any(Function), 1_000)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

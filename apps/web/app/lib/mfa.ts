/**
 * Two-factor authentication (2FA) for the web app: the server's /mfa/ routes,
 * the sign-in code step and the Experimental switch for the Security card.
 *
 * Sign-in: the server answers a correct password with `401 mfa_required` and a
 * short-lived `mfaToken`. The SDK hands that answer to `completeMfaLogin`, which
 * asks the user for a code through `useMfaPromptStore`, posts it to
 * `/mfa/verify/` and returns the normal login response, so the SDK keeps the
 * keys it derived from the password.
 */
import { create } from 'zustand'
import { serverBase } from '@/app/lib/sync-session-identity'
import { getAccountEpoch, isCurrentAccountEpoch, LOGOUT_GENERATION_KEY, readLogoutGeneration } from '@/app/lib/account-epoch'

export type MfaMethod = 'totp' | 'recovery'
export interface MfaFactor { method: MfaMethod; code: string }

export type MfaErrorKind = 'invalid' | 'expired' | 'locked' | 'unavailable' | 'enroll-expired' | 'required' | 'failed'
export interface MfaError {
  kind: MfaErrorKind
  retryAfterSeconds?: number
  /** With 'required': the factors the account accepts, as the server listed them. */
  methods?: MfaMethod[]
}

export interface MfaStatus {
  enabled: boolean
  methods: MfaMethod[]
  recoveryCodesRemaining: number
  enrollmentAvailable: boolean
}

export interface MfaEnrollment { secret: string; provisioningUri: string; enrollmentToken: string }

/** Thrown when the user leaves the sign-in code step; the login shows no error for it. */
export class MfaLoginCancelled extends Error {
  constructor() {
    super('Two-factor sign-in was cancelled.')
    this.name = 'MfaLoginCancelled'
  }
}

/** Back at the code step, or a session end while it waited: a choice, never an error to show. */
export function isMfaLoginCancelled(err: unknown): boolean {
  return err instanceof Error && err.name === 'MfaLoginCancelled'
}

interface MfaSession { serverUrl: string; authToken: string | null }

function mfaUrl(serverUrl: string, route: string): string {
  return `${serverBase(serverUrl)}/api/v1/authentication/mfa/${route}/`
}

function knownMethods(value: unknown): MfaMethod[] | undefined {
  return Array.isArray(value) ? value.filter((m): m is MfaMethod => m === 'totp' || m === 'recovery') : undefined
}

function parseRetryAfter(value: string | null | undefined): number | undefined {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined
}

/** Map a server answer (status, error code, Retry-After) to what the UI says. */
export function mfaErrorFrom(status: number, code: unknown, retryAfter?: string | null, methods?: unknown): MfaError {
  if (status === 429) return { kind: 'locked', retryAfterSeconds: parseRetryAfter(retryAfter) }
  if (code === 'mfa_invalid_code') return { kind: 'invalid' }
  if (code === 'mfa_challenge_expired') return { kind: 'expired' }
  if (code === 'mfa_enrollment_expired') return { kind: 'enroll-expired' }
  if (code === 'mfa_required') {
    const listed = knownMethods(methods)
    return listed ? { kind: 'required', methods: listed } : { kind: 'required' }
  }
  if (status === 503 || code === 'mfa_unavailable') return { kind: 'unavailable' }
  return { kind: 'failed' }
}

/**
 * True when a change may have reached the server even though no answer came
 * back (network failure, 503 or an unreadable reply): the UI must re-read
 * /mfa/status/ instead of assuming nothing changed. A definite refusal (wrong
 * code, lockout, expiry) means the server did not apply the change.
 */
export function isAmbiguousMfaError(error: MfaError): boolean {
  return error.kind === 'unavailable' || error.kind === 'failed'
}

/** The user-facing text for a 2FA error, from the TwoFactor messages. */
export function mfaErrorMessage(
  error: MfaError,
  t: (key: string, values?: Record<string, string>) => string,
  locale: string,
): string {
  switch (error.kind) {
    case 'invalid': return t('errInvalid')
    case 'expired': return t('errExpired')
    case 'enroll-expired': return t('errEnrollExpired')
    case 'locked': return t('errLocked', { time: formatRetryAfter(error.retryAfterSeconds ?? 60, locale) ?? '' })
    case 'unavailable': return t('errUnavailable')
    case 'required': return t('enterTotp')
    default: return t('errFailed')
  }
}

/** The same mapping for an error the SDK threw (change password). */
export function mfaErrorFromSdk(err: unknown): MfaError | null {
  if (!(err instanceof Error)) return null
  const { status, content, retryAfter } = err as Error & { status?: number; content?: { code?: unknown; methods?: unknown }; retryAfter?: string | null }
  const code = content?.code
  if (code === 'mfa_too_many_attempts') return mfaErrorFrom(429, code, retryAfter)
  if (typeof code === 'string' && code.startsWith('mfa_')) return mfaErrorFrom(status ?? 401, code, null, content?.methods)
  return null
}

/**
 * Why a re-authentication with the current password failed (change password,
 * change login email). Only the server's own 401 means a wrong password: a
 * refused (429) or unanswered request says nothing about the password. A 429
 * without CORS headers reaches the page as a network failure.
 */
export type ReauthFailure =
  | { kind: 'wrong-password' }
  | { kind: 'rate-limited'; retryAfterSeconds?: number }
  | { kind: 'unreachable' }
  | { kind: 'failed' }

/** Classify an error the SDK threw for the password check, by class name and status only. */
export function reauthFailure(err: unknown): ReauthFailure {
  const { name, status, retryAfter } = (err ?? {}) as { name?: unknown; status?: unknown; retryAfter?: unknown }
  if (status === 429) return { kind: 'rate-limited', retryAfterSeconds: parseRetryAfter(typeof retryAfter === 'string' ? retryAfter : null) }
  if (name === 'UnauthorizedError') return { kind: 'wrong-password' }
  // Etebase wraps a request that got no answer (offline, CORS-blocked) in NetworkError.
  if (name === 'NetworkError' || err instanceof TypeError) return { kind: 'unreachable' }
  if (status === 502 || status === 503 || status === 504) return { kind: 'unreachable' }
  return { kind: 'failed' }
}

/** The text for a refused or unanswered password check, or null where the form keeps its own message. */
export function reauthFailureMessage(
  failure: ReauthFailure,
  t: (key: string, values?: Record<string, string>) => string,
  locale: string,
): string | null {
  if (failure.kind === 'unreachable') return t('errUnreachable')
  if (failure.kind !== 'rate-limited') return null
  const time = formatRetryAfter(failure.retryAfterSeconds, locale)
  return time ? t('errLocked', { time }) : t('errRateLimited')
}

async function call(
  session: MfaSession,
  route: string,
  init: { method: 'GET' | 'POST'; body?: Uint8Array },
): Promise<{ ok: true; status: number; body: unknown } | { ok: false; error: MfaError }> {
  const core = await import('@silentsuite/core')
  let res: Response
  try {
    res = await fetch(mfaUrl(session.serverUrl, route), {
      method: init.method,
      headers: {
        Accept: 'application/msgpack',
        ...(init.body ? { 'Content-Type': 'application/msgpack' } : {}),
        ...(session.authToken ? { Authorization: 'Token ' + session.authToken } : {}),
      },
      body: init.body as BodyInit | undefined,
    })
  } catch {
    return { ok: false, error: { kind: 'unavailable' } }
  }
  const bytes = new Uint8Array(await res.arrayBuffer().catch(() => new ArrayBuffer(0)))
  const body = bytes.length ? core.decodeMfaResponse(bytes) : null
  if (res.ok) return { ok: true, status: res.status, body }
  const { code, methods } = (body ?? {}) as { code?: unknown; methods?: unknown }
  return { ok: false, error: mfaErrorFrom(res.status, code, res.headers.get('Retry-After'), methods) }
}

function isLoginResponse(value: unknown): value is { token: string; user: any } {
  const v = value as { token?: unknown; user?: unknown } | null
  return !!v && typeof v.token === 'string' && !!v.user && typeof v.user === 'object'
}

/** Finish a pending sign-in with one code. */
export async function verifyMfaLogin(serverUrl: string, mfaToken: string, factor: MfaFactor) {
  const core = await import('@silentsuite/core')
  const result = await call({ serverUrl, authToken: null }, 'verify', {
    method: 'POST',
    body: core.encodeMfaRequest({ mfaToken, method: factor.method, code: factor.code }),
  })
  if (!result.ok) return result
  return isLoginResponse(result.body)
    ? { ok: true as const, login: result.body }
    : { ok: false as const, error: { kind: 'failed' as const } }
}

// ---------------------------------------------------------------------------
// Sign-in code step
// ---------------------------------------------------------------------------

export interface MfaChallenge {
  methods: MfaMethod[]
  error: MfaError | null
  answer: (factor: MfaFactor | null) => void
}

export const useMfaPromptStore = create<{ challenge: MfaChallenge | null }>(() => ({ challenge: null }))

/**
 * What a sign-in attempt held when it started: this tab's account boundary and
 * the logout generation in storage. Captured before the password goes to the
 * server, even when no account is bound yet (an unlock, a first sign-in), and
 * carried to the code step through the SDK callback.
 */
export interface MfaAttempt { epoch: number; generation: string | null | undefined }

export function captureMfaAttempt(): MfaAttempt {
  return { epoch: getAccountEpoch(), generation: readLogoutGeneration() }
}

/** False after a Log out here or in any other tab (only logouts write the generation). */
function attemptCurrent(attempt: MfaAttempt): boolean {
  return attempt.epoch === getAccountEpoch() && readLogoutGeneration() === attempt.generation && isCurrentAccountEpoch(attempt.epoch)
}

/** One sign-in at the code step, bound to the attempt that started it. */
interface MfaSignIn {
  attempt: MfaAttempt
  cancelled: boolean
  challenge: MfaChallenge | null
  /** Settles a waiting code step as cancelled. */
  settle: (() => void) | null
}

const waitingSignIns = new Set<MfaSignIn>()

function owned(signIn: MfaSignIn): boolean {
  return !signIn.cancelled && attemptCurrent(signIn.attempt)
}

function cancel(signIn: MfaSignIn): void {
  signIn.cancelled = true
  signIn.settle?.()
  waitingSignIns.delete(signIn)
  if (signIn.challenge && useMfaPromptStore.getState().challenge === signIn.challenge) useMfaPromptStore.setState({ challenge: null })
  if (!waitingSignIns.size) stopWatchingLogouts()
}

/**
 * Log out or another session end: every waiting code step closes as cancelled
 * and sends no code, so a typed recovery code is not used up for a session
 * that is gone.
 */
export function cancelMfaSignIns(): void {
  for (const signIn of [...waitingSignIns]) cancel(signIn)
}

/** A logout in another tab: close the code steps it made stale, whether or not an account is bound here. */
function dismissStaleSignIns(): void {
  for (const signIn of [...waitingSignIns]) if (!owned(signIn)) cancel(signIn)
}

const onStorage = (event: StorageEvent) => {
  if (event.key === LOGOUT_GENERATION_KEY || event.key === null) dismissStaleSignIns()
}
let watchingLogouts = false

function watchLogouts(): void {
  if (watchingLogouts || typeof window === 'undefined') return
  window.addEventListener('storage', onStorage)
  watchingLogouts = true
}

function stopWatchingLogouts(): void {
  if (!watchingLogouts) return
  window.removeEventListener('storage', onStorage)
  watchingLogouts = false
}

function askForCode(methods: MfaMethod[], error: MfaError | null, signIn?: MfaSignIn): Promise<MfaFactor | null> {
  return new Promise((resolve) => {
    const challenge: MfaChallenge = { methods, error, answer: resolve }
    if (signIn) {
      // One code step at a time: a sign-in it replaces ends as cancelled.
      for (const other of [...waitingSignIns]) if (other !== signIn) cancel(other)
      signIn.challenge = challenge
      signIn.settle = () => resolve(null)
    }
    useMfaPromptStore.setState({ challenge })
  })
}

/**
 * The SDK's `onMfaRequired`: ask for a code until the server accepts one, then
 * return the login response. Wrong codes, lockout and expiry are shown in the
 * code step; leaving it (Back), Log out or a session end throws MfaLoginCancelled.
 * `attempt` is what the sign-in held when it started; a callback that arrives
 * after a Log out opens no code step.
 */
export async function completeMfaLogin(
  serverUrl: string,
  content: { mfaToken?: string; methods?: string[] },
  { attempt = captureMfaAttempt(), ask = askForCode }: { attempt?: MfaAttempt; ask?: typeof askForCode } = {},
): Promise<{ token: string; user: any }> {
  const methods = (content.methods ?? ['totp']).filter((m): m is MfaMethod => m === 'totp' || m === 'recovery')
  if (!content.mfaToken) throw new MfaLoginCancelled()
  const signIn: MfaSignIn = { attempt, cancelled: false, challenge: null, settle: null }
  if (!owned(signIn)) throw new MfaLoginCancelled()
  waitingSignIns.add(signIn)
  watchLogouts()
  let error: MfaError | null = null
  try {
    for (;;) {
      if (!owned(signIn)) throw new MfaLoginCancelled()
      const factor = await ask(methods.length ? methods : ['totp'], error, signIn)
      signIn.settle = null
      // Checked right before the POST: a code typed for a session that ended is never sent.
      if (!factor || !owned(signIn)) throw new MfaLoginCancelled()
      const result = await verifyMfaLogin(serverUrl, content.mfaToken, factor)
      if (result.ok) return result.login
      error = result.error
    }
  } finally {
    waitingSignIns.delete(signIn)
    if (!waitingSignIns.size) stopWatchingLogouts()
    if (signIn.challenge && useMfaPromptStore.getState().challenge === signIn.challenge) useMfaPromptStore.setState({ challenge: null })
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function fetchMfaStatus(session: MfaSession): Promise<MfaStatus | null> {
  const result = await call(session, 'status', { method: 'GET' }).catch(() => null)
  if (!result?.ok) return null
  const b = result.body as Partial<MfaStatus> | null
  if (!b || typeof b.enabled !== 'boolean') return null
  return {
    enabled: b.enabled,
    methods: Array.isArray(b.methods) ? b.methods.filter((m): m is MfaMethod => m === 'totp' || m === 'recovery') : [],
    recoveryCodesRemaining: typeof b.recoveryCodesRemaining === 'number' ? b.recoveryCodesRemaining : 0,
    enrollmentAvailable: b.enrollmentAvailable === true,
  }
}

type LiveAccount = MfaSession & { user?: unknown }

async function signed(account: LiveAccount, action: 'mfaEnroll' | 'mfaDisable' | 'mfaRegenerate', factor?: MfaFactor) {
  const core = await import('@silentsuite/core')
  const signature = await core.signMfaAction(account as any, action, factor)
  return core.encodeLoginEmailChangeRequest(signature)
}

function recoveryCodes(body: unknown): string[] | null {
  const codes = (body as { recoveryCodes?: unknown } | null)?.recoveryCodes
  return Array.isArray(codes) && codes.every((c) => typeof c === 'string') ? codes : null
}

export async function startMfaEnrollment(account: LiveAccount): Promise<{ ok: true; enrollment: MfaEnrollment } | { ok: false; error: MfaError }> {
  const result = await call(account, 'enroll', { method: 'POST', body: await signed(account, 'mfaEnroll') })
  if (!result.ok) return result
  const b = result.body as Partial<MfaEnrollment> | null
  return b && typeof b.secret === 'string' && typeof b.provisioningUri === 'string' && typeof b.enrollmentToken === 'string'
    ? { ok: true, enrollment: { secret: b.secret, provisioningUri: b.provisioningUri, enrollmentToken: b.enrollmentToken } }
    : { ok: false, error: { kind: 'failed' } }
}

export async function confirmMfaEnrollment(account: LiveAccount, enrollmentToken: string, code: string): Promise<{ ok: true; codes: string[] } | { ok: false; error: MfaError }> {
  const core = await import('@silentsuite/core')
  const result = await call(account, 'confirm', { method: 'POST', body: core.encodeMfaRequest({ enrollmentToken, code }) })
  if (!result.ok) return result
  const codes = recoveryCodes(result.body)
  return codes ? { ok: true, codes } : { ok: false, error: { kind: 'failed' } }
}

export async function disableMfa(account: LiveAccount, factor: MfaFactor): Promise<{ ok: true } | { ok: false; error: MfaError }> {
  const result = await call(account, 'disable', { method: 'POST', body: await signed(account, 'mfaDisable', factor) })
  return result.ok ? { ok: true } : result
}

export async function regenerateRecoveryCodes(account: LiveAccount, factor: MfaFactor): Promise<{ ok: true; codes: string[] } | { ok: false; error: MfaError }> {
  const result = await call(account, 'regenerate', { method: 'POST', body: await signed(account, 'mfaRegenerate', factor) })
  if (!result.ok) return result
  const codes = recoveryCodes(result.body)
  return codes ? { ok: true, codes } : { ok: false, error: { kind: 'failed' } }
}

/** "1 minute", "3 hours": Retry-After rounded up to whole minutes, or hours from 60 minutes on. */
export function formatRetryAfter(seconds: number | undefined, locale: string): string | null {
  if (!seconds) return null
  const minutes = Math.ceil(seconds / 60)
  const [value, unit] = minutes >= 60 ? [Math.ceil(minutes / 60), 'hour'] : [minutes, 'minute']
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(value)
}

/** Six digits for an app code; recovery codes are normalised by the server. */
export function normalizeTotp(input: string): string {
  return input.replace(/\D/g, '').slice(0, 6)
}

// ---------------------------------------------------------------------------
// Settings › Experimental switch (per browser, off by default)
// ---------------------------------------------------------------------------

const EXPERIMENT_KEY = 'silentsuite-experimental-2fa-v1'

export function readMfaExperiment(): boolean {
  try {
    return localStorage.getItem(EXPERIMENT_KEY) === 'on'
  } catch {
    return false
  }
}

export function writeMfaExperiment(enabled: boolean): void {
  if (enabled) localStorage.setItem(EXPERIMENT_KEY, 'on')
  else localStorage.removeItem(EXPERIMENT_KEY)
}

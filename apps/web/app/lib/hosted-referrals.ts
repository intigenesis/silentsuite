import { BILLING_API_URL } from './config'
import type { BillingV2Fetch } from './billing-v2'

export function isReferralCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z2-7]{16}$/.test(value)
}

/** The invite document hands off once, in this tab only. */
export function takeSignupInvite(): string {
  try {
    const key = 'silentsuite-signup-invite'
    const raw = sessionStorage.getItem(key)
    sessionStorage.removeItem(key)
    if (!raw) return ''
    const invite = JSON.parse(raw)
    return isReferralCode(invite?.code) && invite.expiresAt > Date.now() ? invite.code : ''
  } catch { return '' }
}

export async function referralsAvailable(): Promise<boolean | null> {
  try {
    const response = await fetch(`${BILLING_API_URL}/referrals/availability`, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    })
    if (response.status === 404 || response.status === 410) return false
    if (!response.ok) return null
    return (await response.json())?.enabled === true
  } catch { return null }
}

export interface ReferralSummary {
  eligible: boolean
  code: string | null
  pendingCount: number
  earnedCount: number
}

export async function fetchReferralSummary(fetcher: BillingV2Fetch, create: boolean): Promise<ReferralSummary | null> {
  const response = await fetcher(`${BILLING_API_URL}/subscription/referrals${create ? '/code' : ''}`, {
    method: create ? 'POST' : 'GET', cache: 'no-store', credentials: 'include', redirect: 'error',
    referrerPolicy: 'no-referrer',
    ...(create ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
  })
  if (!response.ok) return null
  const body = await response.json()
  // Billing no longer limits referrals; older Billing still sends `cap`, which is ignored.
  if (typeof body?.eligible !== 'boolean'
    || !(body.code === null || (body.eligible && isReferralCode(body.code)))
    || !Number.isSafeInteger(body.pendingCount) || body.pendingCount < 0
    || !Number.isSafeInteger(body.earnedCount) || body.earnedCount < 0) return null
  return { eligible: body.eligible, code: body.code, pendingCount: body.pendingCount, earnedCount: body.earnedCount }
}

// Settings › Experimental switch (per browser, off by default) for the invitation card.
const EXPERIMENT_KEY = 'silentsuite-experimental-referrals-v1'

export function readReferralExperiment(): boolean {
  try {
    return localStorage.getItem(EXPERIMENT_KEY) === 'on'
  } catch {
    return false
  }
}

export function writeReferralExperiment(enabled: boolean): void {
  if (enabled) localStorage.setItem(EXPERIMENT_KEY, 'on')
  else localStorage.removeItem(EXPERIMENT_KEY)
}

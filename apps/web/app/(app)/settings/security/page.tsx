'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Button } from '@silentsuite/ui'
import { Input } from '@silentsuite/ui'
import { useAuthStore, type User } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isSelfHosted, isCustomServer } from '@/app/lib/self-hosted'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { DeleteAccountSection } from '@/app/(app)/settings/security/delete-account-section'
import { TwoFactorSection, useMfaStatus } from '@/app/(app)/settings/security/two-factor-section'
import { MfaCodeField, mfaFactor, useMfaErrorText, useReauthFailureText } from '@/app/components/mfa-code-field'
import { mfaErrorFromSdk, reauthFailure, type MfaError, type MfaMethod, type MfaStatus } from '@/app/lib/mfa'
import { captureAccountOwner, classifyAccountMode, isAccountOwner, readStoredServerUrl, type AccountMode } from './account-mode'
import {
  buildRestoreDiagnosticsCopyText,
  canExposeRestoreDiagnosticsCopy,
  readRestoreDiagnostics,
} from '@/app/lib/sync-restore-diagnostics'

// ---------------------------------------------------------------------------
// Account mode for this session
// ---------------------------------------------------------------------------

/**
 * The Etebase server for this session's account, or null when it cannot be
 * confirmed. Never falls back to the hosted server for a self-hosted account.
 */
function resolveAccountServerUrl(mode: AccountMode): string | null {
  if (mode === 'hosted') return ETEBASE_SERVER_URL
  if (mode !== 'local') return null
  const stored = readStoredServerUrl()
  // Unreadable storage leaves the chosen server unknown; only an absent value
  // means the build's own server.
  if (stored === undefined) return null
  if (isSelfHosted) return stored || ETEBASE_SERVER_URL
  return stored && isCustomServer(stored) ? stored : null
}

/**
 * Server output and the first client render agree ('local' for self-hosted
 * builds, otherwise 'unresolved'); browser storage is only read after mount.
 */
function useAccountMode(user: User | null): AccountMode {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  if (!mounted) return isSelfHosted ? 'local' : 'unresolved'
  return classifyAccountMode(user)
}

// ---------------------------------------------------------------------------
// Validation (same rules as signup)
// ---------------------------------------------------------------------------

const passwordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required'),
    newPassword: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[A-Z]/, 'Must contain an uppercase letter')
      .regex(/[a-z]/, 'Must contain a lowercase letter')
      .regex(/[0-9]/, 'Must contain a number'),
    confirmNewPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmNewPassword, {
    message: 'Passwords do not match',
    path: ['confirmNewPassword'],
  })

type PasswordFormData = z.infer<typeof passwordSchema>

// ---------------------------------------------------------------------------
// Account Fingerprint Section
// ---------------------------------------------------------------------------

function AccountFingerprintSection() {
  const t = useTranslations('SettingsSecurity.AccountFingerprint')
  const fingerprint = useEtebaseStore((s) => s.accountFingerprint)
  const [revealed, setRevealed] = useState(false)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')

  const copyFingerprint = async () => {
    if (!fingerprint) return

    try {
      await navigator.clipboard.writeText(fingerprint)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }

    window.setTimeout(() => setCopyStatus('idle'), 2000)
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        <p className="text-xs text-[rgb(var(--muted))]">
          {t('description')}
        </p>
      </div>

      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 space-y-3">
        <code className="block whitespace-pre-wrap break-words font-mono text-xs text-[rgb(var(--foreground))]">
          {fingerprint ? (revealed ? fingerprint : t('hidden')) : t('unavailable')}
        </code>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm" className="max-md:min-h-[44px]"
            disabled={!fingerprint}
            onClick={() => setRevealed((value) => !value)}
          >
            {revealed ? t('hide') : t('reveal')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm" className="max-md:min-h-[44px]"
            disabled={!fingerprint || !revealed}
            onClick={copyFingerprint}
          >
            {copyStatus === 'copied' ? t('copied') : copyStatus === 'failed' ? t('copyFailed') : t('copy')}
          </Button>
        </div>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Restore Diagnostics Section
// ---------------------------------------------------------------------------

function RestoreDiagnosticsSection() {
  const t = useTranslations('SettingsSecurity.RestoreDiagnostics')
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const canCopyDiagnostics = canExposeRestoreDiagnosticsCopy()

  if (!canCopyDiagnostics) return null

  const copyDiagnostics = async () => {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard API unavailable')
      await navigator.clipboard.writeText(buildRestoreDiagnosticsCopyText(readRestoreDiagnostics()))
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }

    window.setTimeout(() => setCopyStatus('idle'), 2000)
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        <p className="text-xs text-[rgb(var(--muted))]">
          {t('description')}
        </p>
      </div>
      <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" onClick={copyDiagnostics}>
        {copyStatus === 'copied' ? t('copied') : copyStatus === 'failed' ? t('copyFailed') : t('copy')}
      </Button>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Change Password Section
// ---------------------------------------------------------------------------

/**
 * Offer "Use a recovery code" when codes are left; with the status unknown, as
 * the server last listed the methods, or else always (the server decides).
 */
function recoveryAvailable(status: MfaStatus | null, listed: MfaMethod[] | undefined): boolean {
  if (status) return status.recoveryCodesRemaining > 0
  return listed ? listed.includes('recovery') : true
}

function ChangePasswordSection({ mfaStatus, onRecoveryCodeSent }: { mfaStatus: MfaStatus | null; onRecoveryCodeSent: () => void }) {
  const [success, setSuccess] = useState(false)
  const [apiError, setApiError] = useState<string | null>(null)
  const [mfaAsked, setMfaAsked] = useState(false)
  // Shown when 2FA is on, or once the server asked for a code (status unknown).
  const mfaEnabled = mfaStatus?.enabled === true || mfaAsked
  const [mfaMethod, setMfaMethod] = useState<MfaMethod>('totp')
  const [mfaCode, setMfaCode] = useState('')
  const [mfaError, setMfaError] = useState<MfaError | null>(null)
  // The factors the server listed with mfa_required; kept across retries, whose errors list none.
  const [listedMethods, setListedMethods] = useState<MfaMethod[] | undefined>(undefined)
  const mfaErrorText = useMfaErrorText()
  const reauthFailureText = useReauthFailureText()
  const recoveryOffered = recoveryAvailable(mfaStatus, listedMethods)
  useEffect(() => {
    // No recovery codes left (one was just used up): back to the app code.
    if (!recoveryOffered && mfaMethod === 'recovery') { setMfaMethod('totp'); setMfaCode('') }
  }, [recoveryOffered, mfaMethod])
  // A fresh server status that says 2FA is off (after Turn off, say) ends an earlier
  // request for a code and drops the code typed for it.
  useEffect(() => {
    if (!mfaStatus || mfaStatus.enabled) return
    setMfaAsked(false)
    setMfaCode('')
    setMfaMethod('totp')
    setMfaError(null)
    setListedMethods(undefined)
  }, [mfaStatus])
  const showMfaError = (error: MfaError) => {
    if (error.methods) setListedMethods(error.methods)
    setMfaError(error)
  }

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<PasswordFormData>({
    resolver: zodResolver(passwordSchema) as any,
    mode: 'onBlur',
  })

  const onSubmit = async (data: PasswordFormData) => {
    setSuccess(false)
    setApiError(null)
    setMfaError(null)
    const factor = mfaEnabled ? mfaFactor(mfaMethod, mfaCode) : undefined
    if (factor === null) {
      setMfaError({ kind: 'required' })
      return
    }

    try {
      const { user } = useAuthStore.getState()
      // Re-authenticate with the login name of this session (what the server
      // knows), never the Billing contact email, which can differ after a login change.
      const liveUsername = (useEtebaseStore.getState().account as { user?: { username?: unknown } } | null)?.user?.username
      const email = user && typeof liveUsername === 'string' && liveUsername ? liveUsername : null
      if (!email) {
        throw new Error('Unable to determine your account email. Please sign in again.')
      }
      const mode = classifyAccountMode(user)
      const serverUrl = resolveAccountServerUrl(mode)
      if (!serverUrl) {
        throw new Error("We couldn't confirm which server this account uses. Please sign in again.")
      }
      // Every later step must still act for this account; another login or a
      // logout in another tab can happen while this flow is waiting.
      const owner = captureAccountOwner()
      const accountChanged = () => new Error('Your account changed during the password update. Please sign in again.')

      const core = await import('@silentsuite/core')

      // 1. Verify the current password by attempting a login
      let testAccount: Awaited<ReturnType<typeof core.logIn>> | null = null
      try {
        testAccount = await core.logIn(serverUrl, email, data.currentPassword)
      } catch (err) {
        // With 2FA on, the server asks for a code only after the password is
        // right. The sign-in is not finished: the one code entered here goes
        // to the change itself (a code works once), and the pending sign-in expires.
        if (!core.isMfaRequiredError(err)) {
          const mfa = mfaErrorFromSdk(err)
          if (mfa) {
            showMfaError(mfa)
            return
          }
          const failure = reauthFailure(err)
          if (failure.kind === 'wrong-password') throw new Error('Current password is incorrect')
          throw new Error(reauthFailureText(failure) ?? 'Failed to change password. Please try again.')
        }
      }

      // Clean up the test session
      try {
        if (testAccount) await core.logout(testAccount)
      } catch {
        // Non-critical — proceed even if cleanup fails
      }

      // 2. Change the Etebase password using the live account
      if (!isAccountOwner(owner)) throw accountChanged()
      const { account } = useEtebaseStore.getState()
      if (!account) {
        throw new Error('Etebase session not available. Please sign in again.')
      }

      try {
        await core.changePassword(account, data.newPassword, factor)
      } catch (err) {
        const stepUp = mfaErrorFromSdk(err)
        if (stepUp) {
          if (stepUp.kind === 'required') setMfaAsked(true)
          showMfaError(stepUp)
          return
        }
        throw new Error('Failed to change password. Please try again.')
      } finally {
        // A recovery code may now be used up: refresh the count on the 2FA card.
        if (factor?.method === 'recovery') onRecoveryCodeSent()
      }

      // 3. Re-save the session after password change
      const { secureSet, secureRemoveIfEqual } = await import('@/app/lib/secure-storage')
      const newSession = await core.saveSession(account)
      if (!isAccountOwner(owner)) throw accountChanged()
      // Keep it where this sign-in was allowed to keep it: on the device only for
      // a local server or a device Billing confirmed as remembered.
      await secureSet('etebase_session', newSession, { persist: mode === 'local' || user?.rememberDevice === true, owner: mode === 'local' ? null : user?.id ?? null })
      if (!isAccountOwner(owner)) {
        // The write cannot be cancelled once started. Remove it only if it is
        // still the stored value, so a newer account's later write survives;
        // a newer value this write already replaced cannot be restored here.
        await secureRemoveIfEqual('etebase_session', newSession)
        throw accountChanged()
      }

      // 4. Notify billing API to invalidate other sessions. Billing has no
      // account for a self-hosted session; on the hosted web app the existing
      // warning stays, since nothing here signs other sessions out.
      const stillHosted = mode === 'hosted' && classifyAccountMode(useAuthStore.getState().user) === 'hosted'
      let billingWarning = (mode === 'local' && !isSelfHosted) || (mode === 'hosted' && !stillHosted)
      if (stillHosted) {
        try {
          const res = await fetch(`${BILLING_API_URL}/account/password`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
            credentials: 'include',
          })

          if (!res.ok) {
            billingWarning = true
          }
        } catch {
          billingWarning = true
        }
      }

      // The success line says other sessions were signed out; when that was not
      // confirmed, the warning alone reports the changed password.
      setSuccess(!billingWarning)
      if (billingWarning) {
        setApiError('Password changed, but other sessions may not have been signed out.')
      }
      reset()
      setMfaCode('')
    } catch (err) {
      setApiError(err instanceof Error ? err.message : 'Something went wrong')
    }
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">Change Password</h2>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-3">
        <div className="space-y-1">
          <label htmlFor="currentPassword" className="block text-xs text-[rgb(var(--muted))]">
            Current password
          </label>
          <Input id="currentPassword" type="password" {...register('currentPassword')} />
          {errors.currentPassword && (
            <p className="text-xs text-red-400">{errors.currentPassword.message}</p>
          )}
        </div>

        <div className="space-y-1">
          <label htmlFor="newPassword" className="block text-xs text-[rgb(var(--muted))]">
            New password
          </label>
          <Input id="newPassword" type="password" {...register('newPassword')} />
          {errors.newPassword && (
            <p className="text-xs text-red-400">{errors.newPassword.message}</p>
          )}
        </div>

        <div className="space-y-1">
          <label htmlFor="confirmNewPassword" className="block text-xs text-[rgb(var(--muted))]">
            Confirm new password
          </label>
          <Input id="confirmNewPassword" type="password" {...register('confirmNewPassword')} />
          {errors.confirmNewPassword && (
            <p className="text-xs text-red-400">{errors.confirmNewPassword.message}</p>
          )}
        </div>

        {mfaEnabled && (
          <MfaCodeField
            id="change-password-mfa-code"
            compact
            method={mfaMethod}
            value={mfaCode}
            onChange={setMfaCode}
            onMethodChange={setMfaMethod}
            recoveryAvailable={recoveryOffered}
          />
        )}
        {mfaError && <p role="alert" className="text-xs text-red-400">{mfaErrorText(mfaError)}</p>}
        {apiError && <p className="text-xs text-red-400">{apiError}</p>}
        {success && <p className="text-xs text-[rgb(var(--success-text))]">Password updated successfully. Other sessions have been signed out.</p>}

        <Button type="submit" disabled={isSubmitting} size="sm" className="max-md:min-h-[44px]">
          {isSubmitting ? 'Updating...' : 'Update password'}
        </Button>
      </form>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Security Page
// ---------------------------------------------------------------------------

export default function SecurityPage() {
  const android = useTranslations('AndroidSettings')
  const user = useAuthStore((s) => s.user)
  const accountMode = useAccountMode(user)
  const mfa = useMfaStatus()
  return (
    <div className="space-y-6">
      <AccountFingerprintSection />
      <RestoreDiagnosticsSection />
      <TwoFactorSection status={mfa.status} check={mfa.check} reload={mfa.reload} />
      {/* A status that is not confirmed counts as unknown: the server asks for a code if needed. */}
      <ChangePasswordSection mfaStatus={mfa.check === 'known' ? mfa.status : null} onRecoveryCodeSent={mfa.reload} />
      {isAndroidBundle && (
        <Link href="/settings/android/#account" className="text-sm text-[rgb(var(--primary-text))] underline">{android('removeAccount')}</Link>
      )}
      {!isAndroidBundle && accountMode !== 'unresolved' && (
        // Remount on a mode or account change so an open dialog never carries over.
        <DeleteAccountSection key={`${accountMode}:${user?.id ?? 'none'}`} mode={accountMode} />
      )}
    </div>
  )
}

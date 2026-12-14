'use client'

import { useLocale, useTranslations } from 'next-intl'
import { mfaErrorMessage, normalizeTotp, reauthFailureMessage, type MfaError, type MfaFactor, type MfaMethod, type ReauthFailure } from '@/app/lib/mfa'

/** The text for a 2FA error; null when there is nothing to say. */
export function useMfaErrorText(): (error: MfaError | null) => string | null {
  const t = useTranslations('TwoFactor')
  const locale = useLocale()
  return (error) => (error ? mfaErrorMessage(error, t, locale) : null)
}

/** Text for a refused (429) or unanswered password check; null for a wrong password or another failure. */
export function useReauthFailureText(): (failure: ReauthFailure) => string | null {
  const t = useTranslations('TwoFactor')
  const locale = useLocale()
  return (failure) => reauthFailureMessage(failure, t, locale)
}

/** A factor ready to send, or null while the field is incomplete. */
export function mfaFactor(method: MfaMethod, value: string): MfaFactor | null {
  if (method === 'totp') return /^\d{6}$/.test(value) ? { method, code: value } : null
  const code = value.trim()
  return code ? { method, code } : null
}

interface MfaCodeFieldProps {
  id: string
  method: MfaMethod
  value: string
  onChange: (value: string) => void
  onMethodChange: (method: MfaMethod) => void
  /** Whether the account has recovery codes left; hides the switch when not. */
  recoveryAvailable?: boolean
  /** Show the field label ("2FA code") instead of the instruction line. */
  compact?: boolean
  autoFocus?: boolean
  disabled?: boolean
}

/** One code input with "Use a recovery code" / "Use a code from your app instead". */
export function MfaCodeField({ id, method, value, onChange, onMethodChange, recoveryAvailable = true, compact, autoFocus, disabled }: MfaCodeFieldProps) {
  const t = useTranslations('TwoFactor')
  const totp = method === 'totp'
  return (
    <div className="space-y-2">
      <label htmlFor={id} className={compact ? 'block text-xs text-[rgb(var(--muted))]' : 'block text-sm text-[rgb(var(--foreground))]'}>
        {compact ? t('fieldLabel') : totp ? t('enterTotp') : t('enterRecovery')}
      </label>
      <input
        id={id}
        value={value}
        onChange={(e) => onChange(totp ? normalizeTotp(e.target.value) : e.target.value.toUpperCase())}
        autoComplete="one-time-code"
        inputMode={totp ? 'numeric' : 'text'}
        placeholder={totp ? '000000' : 'XXXX-XXXX-XXXX-XXXX'}
        maxLength={totp ? 6 : 24}
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={disabled}
        className="w-full rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 font-mono text-sm tracking-wider text-[rgb(var(--foreground))]"
      />
      {(recoveryAvailable || !totp) && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => { onChange(''); onMethodChange(totp ? 'recovery' : 'totp') }}
          className="text-xs text-[rgb(var(--primary-text))] underline max-md:min-h-[44px]"
        >
          {totp ? t('useRecovery') : t('useTotp')}
        </button>
      )}
    </div>
  )
}

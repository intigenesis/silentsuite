'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { ModalDialog } from '@/app/components/modal-dialog'
import { MfaCodeField, mfaFactor, useMfaErrorText } from '@/app/components/mfa-code-field'
import { useMfaPromptStore, type MfaChallenge, type MfaMethod } from '@/app/lib/mfa'

/**
 * The sign-in code step. Shown over whatever started the sign-in while the
 * server waits for a second factor (see completeMfaLogin).
 */
export function MfaSignInPrompt() {
  const challenge = useMfaPromptStore((state) => state.challenge)
  return challenge ? <MfaCodeStep challenge={challenge} /> : null
}

function MfaCodeStep({ challenge }: { challenge: MfaChallenge }) {
  const t = useTranslations('TwoFactor')
  const errorText = useMfaErrorText()
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)

  // Each new challenge (first ask or a retry after an error) re-enables the form.
  useEffect(() => {
    setBusy(false)
    setValue('')
  }, [challenge])

  const expired = challenge.error?.kind === 'expired'
  const factor = mfaFactor(method, value)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!factor || busy || expired) return
    setBusy(true)
    challenge.answer(factor)
  }

  const error = errorText(challenge.error)
  return (
    <ModalDialog title={t('title')} description={method === 'totp' ? t('enterTotp') : t('enterRecovery')}>
      <form onSubmit={submit} className="mt-4 space-y-4">
        {!expired && (
          <MfaCodeField
            id="mfa-sign-in-code"
            method={method}
            value={value}
            onChange={setValue}
            onMethodChange={setMethod}
            recoveryAvailable={challenge.methods.includes('recovery')}
            autoFocus
            disabled={busy}
          />
        )}
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          {/* Disabled while a code is checked: a late success must not sign in after Back. */}
          <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" disabled={busy} onClick={() => challenge.answer(null)}>
            {t('back')}
          </Button>
          {!expired && (
            <Button type="submit" size="sm" className="max-md:min-h-[44px]" disabled={!factor || busy}>
              {t('verify')}
            </Button>
          )}
        </div>
      </form>
    </ModalDialog>
  )
}

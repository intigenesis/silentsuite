'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { QRCodeSVG } from 'qrcode.react'
import { Button } from '@silentsuite/ui'
import { MfaCodeField, mfaFactor, useMfaErrorText } from '@/app/components/mfa-code-field'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import {
  confirmMfaEnrollment,
  disableMfa,
  fetchMfaStatus,
  isAmbiguousMfaError,
  normalizeTotp,
  readMfaExperiment,
  regenerateRecoveryCodes,
  startMfaEnrollment,
  type MfaEnrollment,
  type MfaError,
  type MfaMethod,
  type MfaStatus,
} from '@/app/lib/mfa'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

type LiveAccount = { serverUrl: string; authToken: string | null }

function liveAccount(): LiveAccount | null {
  const account = useEtebaseStore.getState().account as unknown as LiveAccount | null
  return account && account.authToken ? account : null
}

/**
 * Whether the shown status is the server's: 'checking' and 'unknown' follow a
 * change whose answer was lost (or a re-read that failed), so the card must not
 * show the old state as if it still held.
 */
export type MfaStatusCheck = 'known' | 'checking' | 'unknown'

export interface MfaStatusState {
  /** This account's 2FA state from the server; null while unknown or unavailable. */
  status: MfaStatus | null
  check: MfaStatusCheck
  /**
   * Re-read the status. `unconfirmed`: hide the shown state until the answer comes.
   * `disabled`: the server acknowledged Turn off, so show 2FA off at once.
   */
  reload: (options?: { unconfirmed?: boolean; disabled?: boolean }) => void
}

export function useMfaStatus(): MfaStatusState {
  const account = useEtebaseStore((state) => state.account)
  const [state, setState] = useState<{ status: MfaStatus | null; check: MfaStatusCheck }>({ status: null, check: 'known' })
  const [request, setRequest] = useState({ n: 0, unconfirmed: false })
  const loadedFor = useRef<unknown>(null)
  useEffect(() => {
    const live = liveAccount()
    if (!live) { loadedFor.current = null; setState({ status: null, check: 'known' }); return }
    // A later read after a change: a failure leaves the state unknown, not the old one.
    const reread = request.n > 0 && loadedFor.current === account
    loadedFor.current = account
    if (reread && request.unconfirmed) setState((s) => ({ ...s, check: 'checking' }))
    let cancelled = false
    void fetchMfaStatus(live).then((next) => {
      if (cancelled) return
      if (next) setState({ status: next, check: 'known' })
      else setState((s) => (reread ? { ...s, check: 'unknown' } : { status: null, check: 'known' }))
    })
    return () => { cancelled = true }
  }, [account, request])
  const reload = useCallback((options?: { unconfirmed?: boolean; disabled?: boolean }) => {
    if (options?.disabled) {
      setState((s) => ({ status: s.status && { ...s.status, enabled: false, methods: [], recoveryCodesRemaining: 0 }, check: 'known' }))
    }
    setRequest((r) => ({ n: r.n + 1, unconfirmed: options?.unconfirmed === true }))
  }, [])
  return { status: state.status, check: state.check, reload }
}

/** The Experimental switch, read once after mount (it lives in this browser's storage). */
export function useMfaExperiment(): boolean {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => setEnabled(readMfaExperiment()), [])
  return enabled
}

const LOW_CODES = 2

function groupKey(secret: string): string {
  return secret.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ')
}

type View =
  | { kind: 'idle' }
  | { kind: 'enroll'; enrollment: MfaEnrollment }
  | { kind: 'codes'; codes: string[] }
  | { kind: 'step-up'; action: 'disable' | 'regenerate' }

export function TwoFactorSection({ status, check = 'known', reload }: { status: MfaStatus | null; check?: MfaStatusCheck; reload: MfaStatusState['reload'] }) {
  const t = useTranslations('TwoFactor')
  const errorText = useMfaErrorText()
  const experiment = useMfaExperiment()
  const [view, setView] = useState<View>({ kind: 'idle' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MfaError | null>(null)
  const [code, setCode] = useState('')
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [saved, setSaved] = useState(false)
  // Recovery codes the server may have made without the user seeing them.
  const [unseenCodes, setUnseenCodes] = useState<'regenerate' | 'confirm' | null>(null)

  // No recovery codes left (one was used elsewhere): back to the app code.
  const noRecoveryCodes = status?.recoveryCodesRemaining === 0
  useEffect(() => {
    if (noRecoveryCodes && method === 'recovery') { setMethod('totp'); setCode('') }
  }, [noRecoveryCodes, method])

  // 2FA that is already on always shows, so it can be turned off from any browser.
  // The Android bundle shows the status only: turning 2FA on and off is on the web.
  const known = check === 'known'
  if (known && (!status || (!status.enabled && (isAndroidBundle || !experiment)))) return null
  const actions = !isAndroidBundle

  const reset = (next: View) => {
    setView(next)
    setError(null)
    setCode('')
    setMethod('totp')
    setSaved(false)
  }

  // No answer to a change: the server may have applied it. Show the real state
  // from /mfa/status/ instead of the old one.
  const answerLost = (action: 'disable' | 'regenerate' | 'confirm') => {
    reset({ kind: 'idle' })
    if (action !== 'disable') setUnseenCodes(action)
    reload({ unconfirmed: true })
  }

  const run = async (work: (account: LiveAccount) => Promise<void>, change?: 'disable' | 'regenerate' | 'confirm') => {
    const account = liveAccount()
    if (busy || !account) return
    setBusy(true)
    setError(null)
    try {
      await work(account)
    } catch {
      // A change that threw may still have reached the server.
      if (change) answerLost(change)
      else setError({ kind: 'failed' })
    } finally {
      setBusy(false)
    }
  }

  const turnOn = () => run(async (account) => {
    const result = await startMfaEnrollment(account)
    if (result.ok) reset({ kind: 'enroll', enrollment: result.enrollment })
    else setError(result.error)
  })

  const confirmEnrollment = (event: FormEvent, enrollment: MfaEnrollment) => {
    event.preventDefault()
    if (code.length !== 6) return
    void run(async (account) => {
      const result = await confirmMfaEnrollment(account, enrollment.enrollmentToken, code)
      if (result.ok) { setUnseenCodes(null); reset({ kind: 'codes', codes: result.codes }) }
      else if (isAmbiguousMfaError(result.error)) answerLost('confirm')
      else if (result.error.kind === 'enroll-expired') {
        // The setup is gone on the server: drop its key and offer Turn on again, with the reason.
        reset({ kind: 'idle' })
        setError(result.error)
      } else setError(result.error)
    }, 'confirm')
  }

  const confirmStepUp = (event: FormEvent, action: 'disable' | 'regenerate') => {
    event.preventDefault()
    const factor = mfaFactor(method, code)
    if (!factor) return
    void run(async (account) => {
      if (action === 'disable') {
        const result = await disableMfa(account, factor)
        if (!result.ok) {
          if (isAmbiguousMfaError(result.error)) answerLost('disable')
          else setError(result.error)
          return
        }
        setUnseenCodes(null)
        reset({ kind: 'idle' })
        // Acknowledged: On, the count and its buttons go now, not when the re-read answers.
        reload({ disabled: true })
      } else {
        const result = await regenerateRecoveryCodes(account, factor)
        if (result.ok) { setUnseenCodes(null); reset({ kind: 'codes', codes: result.codes }) }
        else if (isAmbiguousMfaError(result.error)) answerLost('regenerate')
        else setError(result.error)
      }
    }, action)
  }

  const finishCodes = () => {
    reset({ kind: 'idle' })
    reload()
  }

  const copyText = (text: string) => { void navigator.clipboard?.writeText(text).catch(() => undefined) }
  const download = (codes: string[]) => {
    const url = URL.createObjectURL(new Blob([codes.join('\n') + '\n'], { type: 'text/plain' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'silentsuite-recovery-codes.txt'
    link.click()
    URL.revokeObjectURL(url)
  }

  if (!known || !status) {
    return (
      <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-3" aria-labelledby="two-factor-title">
        <h2 id="two-factor-title" className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        {check === 'checking' ? (
          <p role="status" className="text-xs text-[rgb(var(--muted))]">{t('checking')}</p>
        ) : (
          <div className="flex flex-wrap items-end justify-between gap-3">
            <p role="alert" className="text-xs text-[rgb(var(--foreground))]">{t('checkFailed')}</p>
            <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" onClick={() => reload({ unconfirmed: true })}>{t('retry')}</Button>
          </div>
        )}
      </section>
    )
  }

  const message = errorText(error)
  const errorLine = message && <p role="alert" className="text-xs text-red-400">{message}</p>
  const buttonClass = 'max-md:min-h-[44px]'

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4" aria-labelledby="two-factor-title">
      <div className="flex items-start justify-between gap-4">
        <h2 id="two-factor-title" className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        {status.enabled && <span className="text-xs font-medium text-[rgb(var(--success-text))]">{t('on')}</span>}
      </div>

      {view.kind === 'idle' && !status.enabled && (
        <div className="flex flex-wrap items-end justify-between gap-3">
          <p className="text-xs text-[rgb(var(--muted))]">{t('offHint')}</p>
          {actions && status.enrollmentAvailable && (
            <Button type="button" size="sm" className={buttonClass} disabled={busy} onClick={() => { void turnOn() }}>{t('turnOn')}</Button>
          )}
        </div>
      )}

      {view.kind === 'idle' && status.enabled && (
        <div className="space-y-3">
          {unseenCodes ? (
            <p role="alert" className="text-xs text-[rgb(var(--foreground))]">{unseenCodes === 'regenerate' ? t('codesMayHaveChanged') : t('codesNotShown')}</p>
          ) : (
            <p className="text-xs text-[rgb(var(--muted))]">{t('codesLeft', { n: status.recoveryCodesRemaining })}</p>
          )}
          {actions && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" size="sm" className={buttonClass} onClick={() => reset({ kind: 'step-up', action: 'regenerate' })}>{t('newCodes')}</Button>
              <Button type="button" variant="secondary" size="sm" className={buttonClass} onClick={() => reset({ kind: 'step-up', action: 'disable' })}>{t('turnOff')}</Button>
            </div>
          )}
          {!unseenCodes && status.recoveryCodesRemaining <= LOW_CODES && (
            <p role="status" className="text-xs text-[rgb(var(--foreground))]">{t('codesLow', { n: status.recoveryCodesRemaining })}</p>
          )}
        </div>
      )}

      {view.kind === 'idle' && errorLine}

      {view.kind === 'enroll' && (
        <form className="space-y-3" onSubmit={(event) => confirmEnrollment(event, view.enrollment)}>
          <p className="text-sm text-[rgb(var(--foreground))]">{t('scan')}</p>
          <div className="inline-block rounded-md bg-white p-3">
            <QRCodeSVG value={view.enrollment.provisioningUri} size={176} marginSize={0} />
          </div>
          <p className="text-xs text-[rgb(var(--muted))]">{t('manualKey')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="break-all font-mono text-sm text-[rgb(var(--foreground))]">{groupKey(view.enrollment.secret)}</code>
            <Button type="button" variant="secondary" size="sm" className={buttonClass} onClick={() => copyText(view.enrollment.secret)}>{t('copy')}</Button>
          </div>
          <div className="space-y-1">
            <label htmlFor="mfa-enroll-code" className="block text-sm text-[rgb(var(--foreground))]">{t('enterTotp')}</label>
            <input
              id="mfa-enroll-code"
              value={code}
              onChange={(e) => setCode(normalizeTotp(e.target.value))}
              autoComplete="one-time-code"
              inputMode="numeric"
              placeholder="000000"
              maxLength={6}
              className="w-40 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--background))] px-3 py-2 font-mono text-sm tracking-wider text-[rgb(var(--foreground))]"
            />
          </div>
          <p className="text-xs text-[rgb(var(--muted))]">{t('signsOutOthers')} {t('olderClients')}</p>
          {errorLine}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" className={buttonClass} disabled={busy} onClick={() => reset({ kind: 'idle' })}>{t('cancel')}</Button>
            <Button type="submit" size="sm" className={buttonClass} disabled={busy || code.length !== 6}>{t('continue')}</Button>
          </div>
        </form>
      )}

      {view.kind === 'codes' && (
        <div className="space-y-3">
          <p className="text-sm font-medium text-[rgb(var(--foreground))]">{t('codesTitle')}</p>
          <p className="text-xs text-[rgb(var(--muted))]">{t('codesHint')}</p>
          <ul className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 font-mono text-sm text-[rgb(var(--foreground))]">
            {view.codes.map((recoveryCode) => <li key={recoveryCode}>{recoveryCode}</li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" size="sm" className={buttonClass} onClick={() => copyText(view.codes.join('\n'))}>{t('copy')}</Button>
            <Button type="button" variant="secondary" size="sm" className={buttonClass} onClick={() => download(view.codes)}>{t('download')}</Button>
          </div>
          <label className="flex items-center gap-2 text-sm text-[rgb(var(--foreground))]">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="h-4 w-4 accent-emerald-600" />
            {t('saved')}
          </label>
          <div className="flex justify-end">
            <Button type="button" size="sm" className={buttonClass} disabled={!saved} onClick={finishCodes}>{t('done')}</Button>
          </div>
        </div>
      )}

      {view.kind === 'step-up' && (
        <form className="space-y-3" role="group" aria-labelledby="mfa-step-up-title" onSubmit={(event) => confirmStepUp(event, view.action)}>
          <p id="mfa-step-up-title" className="text-sm font-medium text-[rgb(var(--foreground))]">{t('confirmTitle')}</p>
          <MfaCodeField
            id="mfa-step-up-code"
            method={method}
            value={code}
            onChange={setCode}
            onMethodChange={setMethod}
            recoveryAvailable={status.recoveryCodesRemaining > 0}
            autoFocus
            disabled={busy}
          />
          <p className="text-xs text-[rgb(var(--muted))]">{view.action === 'disable' ? t('offWarn') : t('newCodesWarn')}</p>
          {errorLine}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" size="sm" className={buttonClass} disabled={busy} onClick={() => reset({ kind: 'idle' })}>{t('cancel')}</Button>
            <Button type="submit" size="sm" className={buttonClass} disabled={busy || !mfaFactor(method, code)}>{t('confirm')}</Button>
          </div>
        </form>
      )}
    </section>
  )
}

/** Settings › Experimental: shows the 2FA card under Security in this browser. Off by default. */
export function MfaExperimentSetting() {
  const t = useTranslations('TwoFactor')
  const [enabled, setEnabled] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => setEnabled(readMfaExperiment()), [])
  const toggle = async () => {
    const { writeMfaExperiment } = await import('@/app/lib/mfa')
    try {
      writeMfaExperiment(!enabled)
      setEnabled(!enabled)
      setError(false)
    } catch {
      setError(true)
    }
  }
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-2fa-settings" className="font-medium text-[rgb(var(--foreground))]">{t('expTitle')}</label>
        <input
          id="enable-2fa-settings"
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={() => { void toggle() }}
          aria-describedby="2fa-experiment-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
        />
      </div>
      <p id="2fa-experiment-description" className="text-sm text-[rgb(var(--muted))]">{t('expHint')}</p>
      {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('errStorage')}</p>}
    </div>
  )
}

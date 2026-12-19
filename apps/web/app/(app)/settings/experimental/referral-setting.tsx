'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { isHostedBillingAccount } from '@/app/hooks/use-trial-countdown'
import { readReferralExperiment, writeReferralExperiment } from '@/app/lib/hosted-referrals'

/** Switch for the invitation card in Subscription settings, which only hosted accounts have. */
export function ReferralSetting() {
  const t = useTranslations('Experiments')
  // Read after mount: both values come from browser storage.
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    // Follows a change made in another tab.
    const read = () => setEnabled(isHostedBillingAccount() ? readReferralExperiment() : null)
    read()
    window.addEventListener('storage', read)
    return () => window.removeEventListener('storage', read)
  }, [])
  if (enabled === null) return null

  const toggle = () => {
    try {
      writeReferralExperiment(!enabled)
      setEnabled(!enabled)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-referrals" className="font-medium text-[rgb(var(--foreground))]">{t('referralsTitle')}</label>
        <input
          id="enable-referrals"
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={toggle}
          aria-describedby="referrals-experiment-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
        />
      </div>
      <p id="referrals-experiment-description" className="text-sm text-[rgb(var(--muted))]">{t('referrals')}</p>
      {/* Same "could not save" wording as the other switches here. */}
      {failed && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('iosFilesFailed')}</p>}
    </div>
  )
}

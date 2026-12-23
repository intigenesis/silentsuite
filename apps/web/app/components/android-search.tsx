'use client'

import { useState, useSyncExternalStore } from 'react'
import { useTranslations } from 'next-intl'
import { Search } from 'lucide-react'
import { useAndroidNotesVisible, useAndroidPresentation } from '@/app/lib/android-presentation'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { AndroidSearchDialog } from './android-search-dialog'

const change = 'silentsuite-search-all'
function subscribe(update: () => void) {
  window.addEventListener(change, update)
  return () => window.removeEventListener(change, update)
}

function useSearchAll() {
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const key = change + ':' + fingerprint
  const enabled = useSyncExternalStore(subscribe, () => {
    try { return !!fingerprint && localStorage.getItem(key) === '1' } catch { return false }
  }, () => false)
  return { fingerprint, key, enabled }
}

export function SearchAllSetting() {
  const { fingerprint, key, enabled } = useSearchAll()
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  return (
    <label className="flex items-center justify-between gap-4 rounded-xl bg-[rgb(var(--surface))] p-4 text-sm">
      <span>{t('searchAll')}<span className="mt-1 block text-[rgb(var(--muted))]">{t('searchScope')}</span></span>
      <input type="checkbox" className="h-5 w-5 shrink-0 accent-emerald-700" checked={enabled} disabled={!fingerprint}
        onChange={() => {
          try {
            if (enabled) localStorage.removeItem(key)
            else localStorage.setItem(key, '1')
            window.dispatchEvent(new Event(change))
          } catch { showErrorToast(android('controlUnavailable')) }
        }} />
    </label>
  )
}

export type SearchPage = 'tasks' | 'calendar' | 'contacts' | 'notes'
export function AndroidSearch({ page }: { page: SearchPage | 'settings' }) {
  const t = useTranslations('Navigation')
  const { fingerprint, enabled } = useSearchAll()
  const available = { ...useAndroidPresentation(), notes: useAndroidNotesVisible() }
  const [openedFor, open] = useState<string | null>(null)
  const current = page !== 'settings' && available[page] ? page : null
  if (!fingerprint || (!current && !enabled)) return null
  return (
    <>
      <button type="button" className="grid h-11 w-11 place-items-center rounded-lg text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))]"
        aria-label={t('searchItems')} onClick={() => open(fingerprint)}>
        <Search size={18} />
      </button>
      {fingerprint && openedFor === fingerprint && <AndroidSearchDialog fingerprint={fingerprint} current={current}
        available={available} allowAll={enabled} close={() => open(null)} />}
    </>
  )
}

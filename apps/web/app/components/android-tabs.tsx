'use client'

import { useSyncExternalStore } from 'react'
import { useTranslations } from 'next-intl'
import { RefreshCw } from 'lucide-react'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { androidNavItems } from './navigation-items'
import { ThemeToggle } from './theme-toggle'

const key = 'silentsuite-hidden-tabs'
function subscribe(update: () => void) {
  window.addEventListener(key, update)
  window.addEventListener('storage', update)
  return () => {
    window.removeEventListener(key, update)
    window.removeEventListener('storage', update)
  }
}
function read() {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

export function useAndroidTabs(notes: boolean) {
  const hidden = useSyncExternalStore(subscribe, read, () => '').split(',').filter(Boolean)
  const tabs = androidNavItems(notes).filter(item => item.labelKey !== 'settings')
  const android = useTranslations('AndroidSettings')
  const items = tabs.map(item => ({ ...item, visible: !hidden.includes(item.labelKey) }))
  function toggle(label: string) {
    const hidden = items.filter(tab => tab.labelKey === label ? tab.visible : !tab.visible)
    try {
      localStorage.setItem(key, hidden.map(tab => tab.labelKey).join(','))
      window.dispatchEvent(new Event(key))
    } catch { showErrorToast(android('controlUnavailable')) }
  }
  return { items, toggle }
}

export async function openSyncOverview(unavailable: string) {
  const client = connectAndroidSettings()
  if (!client) return showErrorToast(unavailable)
  try {
    await client.request({ operation: 'openSyncOverview', args: {} })
  } catch {
    showErrorToast(unavailable)
  } finally {
    client.close()
  }
}

export function AndroidShortcuts() {
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  return (
    <div className="space-y-4">
      <button type="button" onClick={() => void openSyncOverview(android('controlUnavailable'))}
        className="flex min-h-12 w-full items-center gap-3 rounded-xl bg-[rgb(var(--surface))] px-4 text-left text-sm font-medium text-[rgb(var(--primary-text))]">
        <RefreshCw size={18} />{android('openSyncOverview')}
      </button>
      <div className="flex items-center justify-between px-3 text-sm">{t('webTheme')}<ThemeToggle /></div>
    </div>
  )
}

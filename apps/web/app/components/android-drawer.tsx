'use client'

import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { connectAndroidSettings, type AndroidSettingsResult } from '@/app/lib/android-settings-channel'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { LogOut, RefreshCw, Settings, X } from 'lucide-react'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { openSyncOverview, useAndroidTabs } from './android-tabs'
import { isAndroidNavItemActive } from './navigation-items'

const row = 'flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-emerald-500'

function useNavigationStatus() {
  const [data, setData] = useState<AndroidSettingsResult<'readNavigation'> | null>(null)
  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) return
    let generation = 0
    async function refresh() {
      const current = ++generation
      const result = await client!.request({ operation: 'readNavigation', args: {} }).catch(() => null)
      if (current === generation) setData(result)
    }
    void refresh()
    window.addEventListener('systemsyncchange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      client.close()
      window.removeEventListener('systemsyncchange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  return data
}

export function AndroidDrawer({ email, close, signOut }: {
  email?: string
  close: () => void
  signOut: () => void
}) {
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  const router = useRouter()
  const pathname = usePathname()
  const notes = useNotesEnabled()
  const { items, toggle } = useAndroidTabs(notes)
  const [editing, setEditing] = useState(false)
  const data = useNavigationStatus()
  const system = useTranslations('SystemSync')
  const status = useSyncStore(s => s.syncStatus)
  const warning = useSyncStore(s => s.partialLoad || s.heldQueueCount > 0 || s.pendingQueueCount > 0)
  const last = useSyncStore(s => s.lastSyncedAt)
  const appState = status === 'synced'
    ? warning ? t('attention') : system(last ? 'status.SYNCED' : 'status.NEVER_SYNCED')
    : status === 'syncing' ? system('status.SYNCING') : t(status === 'offline' ? 'offline' : 'syncFailed')

  function detail(key: string) {
    if (key === 'notes') return t('webOnly') + ' · ' + (notes ? appState : t('off'))
    if (!data || !(key === 'calendar' || key === 'contacts' || key === 'tasks')) return null
    const { mode, label } = data[key]
    if (mode === 'webOnly') return t(mode) + ' · ' + appState
    const device = system(`status.${label ?? 'CHECKING'}`)
    if (mode === 'both' && device !== appState) {
      return <>{t('webOnly')} · {appState}<br />{t('androidOnly')} · {device}</>
    }
    return t(mode) + ' · ' + device
  }
  const dialog = useRef<HTMLDialogElement>(null)
  // Rewind the drawer's history entry before navigating, just like Android search.
  const destination = useRef<string | null>(null)
  useAndroidOverlayBack(true, () => {
    close()
    if (destination.current) router.push(destination.current)
  })
  useEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [])

  function navigate(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (destination.current) return
    destination.current = event.currentTarget.getAttribute('href')
    window.history.back()
  }

  return (
    <dialog ref={dialog} onCancel={close} aria-label={t('mobileNavigation')}
      onClick={event => { if (event.target === event.currentTarget) close() }}
      className="m-0 h-full max-h-full w-[min(20rem,88vw)] max-w-none bg-[rgb(var(--background))] p-0 text-[rgb(var(--foreground))] shadow-xl backdrop:bg-black/50">
      <div className="min-h-full px-3 pb-4 pt-1">
        <div className="mb-3 flex items-start justify-between gap-2 pl-3 pt-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 py-1 font-semibold">
              <span aria-hidden="true" className="h-8 w-8 shrink-0 bg-contain bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} />
              SilentSuite.io
            </div>
            <bdi className="block break-words text-sm text-[rgb(var(--muted))]">{email}</bdi>
          </div>
          <button type="button" className="grid h-11 w-11 shrink-0 place-items-center" aria-label={t('closeMenu')} onClick={close}>
            <X size={18} />
          </button>
        </div>
        <nav aria-label={t('mobileNavigation')}>
          {items.filter(tab => editing || tab.visible).map(({ labelKey, icon: Icon, href, visible }) => (
            <div key={labelKey} className="flex items-center">
              <a href={href} onClick={navigate} aria-label={t(labelKey)} aria-describedby={`menu-${labelKey}-status`} aria-current={isAndroidNavItemActive(pathname, href) ? 'page' : undefined}
                className={row + ' min-w-0 aria-[current=page]:bg-[rgb(var(--primary))]/10 aria-[current=page]:text-[rgb(var(--primary-text))]'}>
                <Icon size={19} className="shrink-0" />
                <span>{t(labelKey)}<span id={`menu-${labelKey}-status`} className="block text-xs font-normal text-[rgb(var(--muted))]">{detail(labelKey)}</span></span>
              </a>
              {editing && <label className="grid h-12 w-12 shrink-0 place-items-center">
                <input type="checkbox" className="h-5 w-5 accent-emerald-700" checked={visible} aria-label={t(labelKey)} onChange={() => toggle(labelKey)} />
              </label>}
            </div>
          ))}
          <button type="button" className="min-h-11 px-3 text-sm text-[rgb(var(--primary-text))]" aria-pressed={editing} onClick={() => setEditing(!editing)}>
            {t(editing ? 'finishMenu' : 'editMenu')}
          </button>
          <a href="/settings/" onClick={navigate} className={row + ' mt-3'} aria-current={pathname.startsWith('/settings') ? 'page' : undefined}>
            <Settings size={19} />{t('settings')}
          </a>
        </nav>
        <button type="button" className={row} onClick={() => { close(); void openSyncOverview(android('controlUnavailable')) }}>
          <RefreshCw size={19} className="shrink-0" />{android('openSyncOverview')}
        </button>
        <button type="button" className={row} onClick={() => { close(); signOut() }}>
          <LogOut size={19} />{android('signOut')}
        </button>
      </div>
    </dialog>
  )
}

'use client'

import Link from 'next/link'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useState } from 'react'
import { verifiedNativeOrigin } from './control'
import { setSharingPreference, useExternalSharingEnabled, useHydratedNativeAccount, useOutboundSession, useOutboundStatus } from './session'

const manageButton = 'max-md:min-h-[44px] inline-flex items-center rounded-lg border border-[rgb(var(--border))] px-3 py-1.5 text-xs font-medium text-[rgb(var(--primary-text))] hover:bg-[rgb(var(--surface))]'

const TABS = [
  { id: 'people', label: 'SilentSuite users', href: '/settings/sharing' },
  // Without a mode the page opens on the agent code field, which pairing links rely on.
  { id: 'apps', label: 'Apps and AI agents', href: '/settings/external-sharing?mode=dav' },
] as const

/** Joins the two sharing pages once External sharing is on in this browser. */
export function SharingTabs({ current }: { current: typeof TABS[number]['id'] }) {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const status = useOutboundStatus(session)
  const free = useAuthStore(s => s.hostedPlan === 'free')
  if (!enabled || free || status?.availability === 'disabled') return null
  return <nav aria-label="Sharing with" className="flex border-b border-[rgb(var(--border))]">
    {TABS.map(({ id, label, href }) => (
      <Link key={id} href={href} aria-current={id === current ? 'page' : undefined}
        className={`-mb-px inline-flex min-h-11 items-center border-b-2 px-3 text-sm font-medium ${id === current
          ? 'border-[rgb(var(--primary-text))] text-[rgb(var(--foreground))]'
          : 'border-transparent text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))]'}`}>{label}</Link>
    ))}
  </nav>
}

export function ExternalSharingSetting() {
  const account = useHydratedNativeAccount()
  const free = useAuthStore(s => s.hostedPlan === 'free')
  if (free) return <Link className={manageButton} href="/settings/external-sharing">Manage existing shares</Link>
  if (!account || !verifiedNativeOrigin(account.serverUrl)) return <SharingPreference checked={false} />
  return <AccountSharingPreference />
}

function AccountSharingPreference() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const [failed, setFailed] = useState(false)
  const toggle = () => {
    if (!session) return
    setFailed(false)
    try { setSharingPreference(session, !enabled) }
    catch { setFailed(true) }
  }
  return <SharingPreference checked={enabled} toggle={session ? toggle : undefined} failed={failed} />
}

function SharingPreference({ checked, toggle, failed }: { checked: boolean; toggle?: () => void; failed?: boolean }) {
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="external-calendar-sharing" className="font-medium text-[rgb(var(--foreground))]">External sharing</label>
        <input id="external-calendar-sharing" type="checkbox" role="switch" checked={checked} onChange={toggle}
          disabled={!toggle} aria-describedby="external-calendar-sharing-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2" />
      </div>
      <p id="external-calendar-sharing-description" className="text-sm text-[rgb(var(--muted))]">
        Share calendars, task lists, address books or notebooks with an app or AI agent. Shared items are not end-to-end encrypted.
        This setting applies to this account in this browser.
        Turning it off pauses updates from this browser. You can revoke each share below.
      </p>
      {failed && <p role="alert" className="text-sm">Could not save this setting in your browser.</p>}
      {toggle && <Link className={manageButton} href="/settings/external-sharing">
        Manage existing shares
      </Link>}
    </div>
  )
}

'use client'

import { isIOSStore } from '@/app/lib/ios-store'
import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useTranslations } from 'next-intl'
import { AndroidDrawer } from './android-drawer'
import { AndroidSearch } from './android-search'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { Crown, LogOut, Menu, Settings, Lock } from 'lucide-react'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { ThemeToggle } from '@/app/components/theme-toggle'
import { SyncIndicator } from '@/app/components/SyncIndicator'
import { SignOutDialog } from '@/app/components/SignOutDialog'
import { reviewDeviceSignOut, watchDeviceSignOutSync } from '@/app/lib/android-device-sign-out'
import {
  captureSignOutAccount,
  isSignOutAccountCurrent,
  readLocalOnlyChanges,
  type LocalOnlyChanges,
  type SignOutAccount,
} from '@/app/lib/local-only-changes'

// Route names come from the same Navigation keys as the sidebar, so both speak one language.
const titleKeys: Record<string, 'calendar' | 'tasks' | 'notes' | 'contacts' | 'settings'> = {
  '/calendar': 'calendar',
  '/tasks': 'tasks',
  '/notes': 'notes',
  '/contacts': 'contacts',
  '/settings': 'settings',
}

export function Header() {
  const pathname = usePathname()
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  const chrome = useTranslations('SharedChrome')
  const { user, logout } = useAuthStore()
  const hostedPlan = useAuthStore(s => s.hostedPlan)
  const [menuOpen, setMenuOpen] = useState(false)
  // Changes only on this device that a sign-out would delete, counted for this account.
  const [signOutCheck, setSignOutCheck] = useState<{ account: SignOutAccount; changes: LocalOnlyChanges | null } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuItemsRef = useRef<(HTMLAnchorElement | HTMLButtonElement | null)[]>([])

  const titleKey = Object.entries(titleKeys).find(([path]) =>
    pathname.startsWith(path)
  )?.[1]
  const title = titleKey ? t(titleKey) : 'SilentSuite'

  // L-01: Page titles are set via useEffect rather than Next.js metadata API because
  // this app uses a client-side layout with 'use client' throughout the (app) route group.
  // The Header component already knows the current route via usePathname(), making this
  // the natural place to manage document.title. Moving to the metadata API would require
  // refactoring the entire layout hierarchy to support server components.
  useEffect(() => {
    document.title = titleKey ? `${title} | SilentSuite` : 'SilentSuite'
  }, [title, titleKey])

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  // Auto-focus first menu item on open
  useEffect(() => {
    if (menuOpen) {
      requestAnimationFrame(() => menuItemsRef.current.find(Boolean)?.focus())
    }
  }, [menuOpen])

  // Log out deletes this device's offline changes and the note text held in this
  // browser's tabs, so it counts them first; a count that fails counts as having
  // changes (#1113 D1).
  const logoutCheckRunning = useRef(false)
  // Android asks for confirmation before signing out the current account.
  useEffect(() => isAndroidBundle ? watchDeviceSignOutSync() : undefined, [])
  const handleLogout = async () => {
    if (logoutCheckRunning.current) return
    logoutCheckRunning.current = true
    try {
      if (isAndroidBundle) {
        const review = await reviewDeviceSignOut()
        if (review === 'failed') showErrorToast(android('controlUnavailable'))
        if (review !== 'unavailable') return
      }
      const account = captureSignOutAccount()
      const changes = await readLocalOnlyChanges(account)
      if (!isSignOutAccountCurrent(account)) return
      if (changes?.count === 0) {
        await logout()
        return
      }
      setSignOutCheck({ account, changes })
    } finally {
      logoutCheckRunning.current = false
    }
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    const items = menuItemsRef.current.filter(Boolean) as HTMLElement[]
    const idx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      items[(idx + 1) % items.length]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      items[(idx - 1 + items.length) % items.length]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1]?.focus()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      triggerRef.current?.focus()
      setMenuOpen(false)
    }
  }

  // The sidebars can leave a tablet header narrower than a phone. Size the extra
  // labels against the header so the menu always fits in the remaining space.
  return (
    <header className={`relative z-40 [container-type:inline-size] flex shrink-0 items-center justify-between gap-2 ${isAndroidBundle ? 'h-11 px-1' : 'h-12 px-4 border-b'} border-[rgb(var(--border))] bg-[rgb(var(--background))]/95 backdrop-blur-sm`}>

      <div className="flex min-w-0 items-center gap-2">
        {isAndroidBundle && <button type="button" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg hover:bg-[rgb(var(--surface))]"
          aria-label={chrome('userMenu')} aria-haspopup="dialog" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
          <Menu size={19} />
        </button>}
        {!isAndroidBundle && <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg md:hidden">
          <span className="h-7 w-7 bg-contain bg-center bg-no-repeat" style={{ backgroundImage: "url('/logo-shield.svg')" }} aria-hidden="true" />
        </div>}
        <h1 className={`truncate text-sm text-[rgb(var(--foreground))] ${isAndroidBundle ? 'font-medium' : 'font-semibold'}`}>
          {title}
        </h1>
      </div>

      <div className="flex items-center gap-1">
        {/* Store builds never link to web payment. */}
        {hostedPlan === 'free' && !isAndroidBundle && !isIOSStore && (
          <DesktopBrowserLink
            href="/settings/subscription"
            aria-label={chrome('upgradePremium')}
            className="mr-1 flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-md bg-emerald-700 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 md:min-h-8"
          >
            <Crown className="h-3.5 w-3.5" aria-hidden="true" />
            {/* Icon only on the narrowest phones, so the page title keeps its room. */}
            <span className="hidden [@container(min-width:24rem)]:inline [@container(min-width:38rem)]:hidden">{chrome('upgradePremiumShort')}</span>
            <span className="hidden [@container(min-width:38rem)]:inline">{chrome('upgradePremium')}</span>
          </DesktopBrowserLink>
        )}
        {isAndroidBundle && titleKey && <AndroidSearch key={pathname} page={titleKey} />}
        <SyncIndicator />
        <div className="hidden [@container(min-width:38rem)]:flex items-center gap-1 rounded-full bg-success-500/10 px-2 py-1">
          <Lock className="h-3 w-3 text-success-500" />
          <span className="text-[10px] font-medium text-success-500">{chrome('e2eEncrypted')}</span>
        </div>
        {!isAndroidBundle && <ThemeToggle />}

        {/* User menu */}
        {isAndroidBundle ? (menuOpen && <AndroidDrawer email={user?.email} close={() => setMenuOpen(false)} signOut={handleLogout} />) : <div ref={menuRef} className="relative">
          <button
            ref={triggerRef}
            // Keep a pointer click on the trigger from closing on blur and reopening on click.
            onMouseDown={(event) => { if (menuOpen) event.preventDefault() }}
            onClick={() => setMenuOpen(!menuOpen)}
            className="flex items-center gap-1 rounded-md px-2 py-1.5 min-h-[44px] md:min-h-0 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 transition-colors"
            aria-label={chrome('userMenu')}
            aria-haspopup="true"
            aria-expanded={menuOpen}
          >
            <span className="hidden max-w-[140px] truncate text-xs text-[rgb(var(--muted))] [@container(min-width:38rem)]:inline">
              {user?.email}
            </span>
            <Menu className="h-4 w-4 text-[rgb(var(--muted))]" />
          </button>

          {menuOpen && (
            <div
              className="absolute right-0 top-full z-[100] mt-1 w-48 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
              role="menu"
              aria-label={chrome('userMenu')}
              onKeyDown={handleMenuKeyDown}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false)
              }}
            >
              <div className="border-b border-[rgb(var(--border))] px-3 py-2">
                <p className="truncate text-xs text-[rgb(var(--muted))]">
                  {user?.email}
                </p>
              </div>
              <DesktopBrowserLink
                ref={(el) => { menuItemsRef.current[0] = el }}
                href={isIOSStore ? "/settings" : "/settings/account"}
                onClick={() => setMenuOpen(false)}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none transition-colors"
              >
                <Settings className="h-4 w-4" />
                {chrome('accountSettings')}
              </DesktopBrowserLink>
              <button
                ref={(el) => { menuItemsRef.current[2] = el }}
                onClick={() => {
                  setMenuOpen(false)
                  void handleLogout()
                }}
                role="menuitem"
                tabIndex={-1}
                className="flex w-full items-center gap-2 px-3 py-2 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus:outline-none transition-colors"
              >
                <LogOut className="h-4 w-4" />
                {chrome('logOut')}
              </button>
            </div>
          )}
        </div>}
      </div>
      {signOutCheck && (
        <SignOutDialog
          account={signOutCheck.account}
          changes={signOutCheck.changes}
          onLogout={logout}
          onClose={() => setSignOutCheck(null)}
        />
      )}
    </header>
  )
}

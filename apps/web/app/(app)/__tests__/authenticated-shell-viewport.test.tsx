import type { ReactNode } from 'react'
import { render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import AuthenticatedShell from '@/app/(app)/authenticated-shell'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { id: 'user-a' }, isDegraded: () => false, isReadOnly: () => false }),
}))
vi.mock('@/app/providers/sync-provider', () => ({ SyncProvider: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/app/providers/notification-provider', () => ({ NotificationProvider: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/app/lib/outbound-caldav/mount', () => ({ ExternalSharingPublisher: () => null }))
vi.mock('@/app/components/sidebar', () => ({ Sidebar: () => null }))
vi.mock('@/app/components/right-sidebar', () => ({ RightSidebarSlot: () => null }))
vi.mock('@/app/components/header', () => ({ Header: () => null }))
vi.mock('@/app/components/bottom-nav', () => ({ BottomNav: () => null }))
vi.mock('@/app/components/read-only-overlay', () => ({ ReadOnlyBanner: () => null, DegradedModeBanner: () => null }))
vi.mock('@/app/components/restore-blocked-banner', () => ({ RestoreBlockedBanner: () => null }))
vi.mock('@/app/components/partial-load-banner', () => ({ PartialLoadBanner: () => null }))
vi.mock('@/app/components/PendingSyncBanner', () => ({ PendingSyncBanner: () => null }))
vi.mock('@/app/components/EmailVerificationBanner', () => ({ EmailVerificationBanner: () => null }))
vi.mock('@/app/components/feedback-prompt', () => ({ FeedbackPrompt: () => null }))
vi.mock('@/app/components/release-notes-dialog', () => ({ ReleaseNotesDialog: () => null }))
vi.mock('@/app/components/OfflineToast', () => ({ OfflineToast: () => null }))
vi.mock('@/app/components/Toast', () => ({ ToastContainer: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))

it('sizes the shell to the visible window, not the tallest the browser can be', () => {
  const { container } = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  const shell = container.querySelector('a[href="#main-content"]')?.parentElement

  expect(shell).not.toBeNull()
  // 100vh is the window with the browser's toolbar hidden, so with the URL bar showing the
  // sidebar's bottom sits below the fold. dvh follows the visible window; vh stays the baseline
  // for engines without dvh, as MobileCollectionSheet does.
  expect(shell?.className).toContain('h-screen')
  expect(shell?.className).toContain('supports-[height:1dvh]:h-dvh')
})

it('gives way to an open note that is fitted above an iPhone keyboard (notes/visible-area.ts)', () => {
  const { container } = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  const shell = container.querySelector('a[href="#main-content"]')?.parentElement

  // Without the variable there is no limit, so no other page and no other browser changes.
  expect(shell).toHaveClass('max-h-[var(--note-fit-height,none)]')
  // The room kept for the bottom nav goes while the nav is behind the keyboard.
  expect(container.querySelector('#main-content')).toHaveClass('pb-20', '[[data-note-fit=on]_&]:pb-2')
})

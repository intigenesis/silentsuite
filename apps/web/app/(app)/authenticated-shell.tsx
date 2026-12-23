'use client'

import { FreePlanSync } from '@/app/components/free-plan'
import { useTranslations } from 'next-intl'
import { Sidebar } from '@/app/components/sidebar'
import { RightSidebarSlot } from '@/app/components/right-sidebar'
import { Header } from '@/app/components/header'
import { BottomNav } from '@/app/components/bottom-nav'
import { ReadOnlyBanner, DegradedModeBanner } from '@/app/components/read-only-overlay'
import { RestoreBlockedBanner } from '@/app/components/restore-blocked-banner'
import { PartialLoadBanner } from '@/app/components/partial-load-banner'
import { PendingSyncBanner } from '@/app/components/PendingSyncBanner'
import { OfflineToast } from '@/app/components/OfflineToast'
import { ReleaseNotesDialog } from '@/app/components/release-notes-dialog'
import { ToastContainer } from '@/app/components/Toast'
import { FeedbackPrompt } from '@/app/components/feedback-prompt'
import { EmailVerificationBanner } from '@/app/components/EmailVerificationBanner'
import { SyncProvider } from '@/app/providers/sync-provider'
import { AndroidReminderProvider } from '@/app/providers/android-reminder-provider'
import { isIOSStore } from '@/app/lib/ios-store'
import { IOSReminders } from '@/app/providers/ios-reminders'
import { NotificationProvider } from '@/app/providers/notification-provider'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'

export default function AuthenticatedShell({ children }: { children: React.ReactNode }) {
  const Delivery = isAndroidBundle ? AndroidReminderProvider : NotificationProvider
  const t = useTranslations('Navigation')
  const readOnly = useAuthStore((s) => s.isReadOnly())
  const degraded = useAuthStore((s) => s.isDegraded())
  // SyncProvider initializes one account per mount. A session refresh that
  // returns another account resets the stores without leaving this shell, so
  // remount the provider for the new account instead of leaving it empty.
  const userId = useAuthStore((s) => s.user?.id)

  return (
      <SyncProvider key={userId}>
        <Delivery>
          <FreePlanSync />
          {isIOSStore && <IOSReminders />}
          {!isAndroidBundle && <ExternalSharingPublisher />}
          {/* dvh follows the visible window; vh (the window with the URL bar hidden) stays the baseline for engines without dvh.
              An open note limits the height to what is left above an iPhone's keyboard (notes/visible-area.ts). */}
          <div className="flex h-screen max-h-[var(--note-fit-height,none)] supports-[height:1dvh]:h-dvh bg-[rgb(var(--background))]">
            {/* Skip navigation link for keyboard/screen reader users */}
            <a
              href="#main-content"
              className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[200] focus:rounded-lg focus:bg-[rgb(var(--primary-strong))] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white focus:shadow-lg"
            >
              {t('skipToContent')}
            </a>
            <Sidebar />
            <div className="flex flex-1 flex-col min-w-0">
              <Header />
              {!isDesktopBundle && <EmailVerificationBanner />}
              <RestoreBlockedBanner />
              <PartialLoadBanner />
              {!isSelfHosted && degraded && <DegradedModeBanner />}
              {!isSelfHosted && readOnly && <ReadOnlyBanner />}
              <PendingSyncBanner />
              <main id="main-content" data-android-shell={isAndroidBundle || undefined} className={`relative z-0 flex-1 overflow-auto page-transition ${isAndroidBundle ? 'p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:p-4' : 'p-3 pb-20 md:p-4 md:pb-4 [[data-note-fit=on]_&]:pb-2'}`}>
                {children}
              </main>
            </div>
            <RightSidebarSlot />
            {!isAndroidBundle && <BottomNav />}
            <FeedbackPrompt />
            <ToastContainer>
              <OfflineToast />
            </ToastContainer>
            <ReleaseNotesDialog />
          </div>
        </Delivery>
      </SyncProvider>
  )
}

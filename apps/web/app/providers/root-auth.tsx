'use client'

import { usePathname } from 'next/navigation'
import { AuthProvider } from '@/app/providers/auth-provider'
import { MfaSignInPrompt } from '@/app/components/mfa-sign-in-prompt'
import { isAndroidBundle } from '@/app/lib/android-bundle'

// The Android first-open choice runs before any web session exists and must work offline.
// Session restore, the subscription read and the 2FA prompt would delay or cover it.
export const ANDROID_SETUP_PATH = '/setup/'
// The background sync probe gets its session from the Android host only and shows nothing.
export const ANDROID_SYNC_PROBE_PATH = '/sync-probe/'

export function RootAuth({ children }: { children: React.ReactNode }) {
  const path = usePathname()
  const page = path?.replace(/\/?$/, '/')
  if (isAndroidBundle && (page === ANDROID_SETUP_PATH || page === ANDROID_SYNC_PROBE_PATH)) return <>{children}</>
  return (
    <AuthProvider>
      {children}
      <MfaSignInPrompt />
    </AuthProvider>
  )
}

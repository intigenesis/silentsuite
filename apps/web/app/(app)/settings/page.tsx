'use client'

import { AndroidShortcuts } from '@/app/components/android-tabs'
import { isIOSStore } from '@/app/lib/ios-store'
import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { OnboardingChecklistAt } from '@/app/components/OnboardingChecklist'
import { SettingsNav } from './settings-nav'
import { appPageHref, isAndroidBundle } from '@/app/lib/android-bundle'

// Matches Tailwind's `lg`, where the layout shows the settings rail.
const RAIL_QUERY = '(min-width: 1024px)'

export default function SettingsPage() {
  const router = useRouter()

  // Android keeps its theme and navigation controls on the overview at every width.
  useEffect(() => {
    if (isDesktopBundle || isAndroidBundle) return
    const mq = window.matchMedia(RAIL_QUERY)
    const openDefault = () => {
      if (mq.matches) router.replace(appPageHref('/settings/account'))
    }
    openDefault()
    mq.addEventListener('change', openDefault)
    return () => mq.removeEventListener('change', openDefault)
  }, [router])

  return (
    <div className={`max-w-2xl space-y-4${isDesktopBundle || isAndroidBundle ? '' : ' lg:hidden'}`}>
      {/* The sidebar holds the checklist from md up; phones get it here. */}
      {!isAndroidBundle && !isIOSStore && <OnboardingChecklistAt width="below-md" />}
      {isAndroidBundle && <AndroidShortcuts />}
      <SettingsNav variant="overview" pathname="/settings" />
    </div>
  )
}

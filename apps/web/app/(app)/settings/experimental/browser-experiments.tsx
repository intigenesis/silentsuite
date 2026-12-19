'use client'

import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import Link from 'next/link'
import { OfflineCopySetting } from './offline-copy-setting'
import { useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { ensureFirstNotebook } from '@/app/lib/first-notebook'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

/** Why Notes stayed off, for each result of setting up its first notebook that is not ready. */
const NOTES_NOT_READY_KEY = {
  'read-only': 'notesReadOnly',
  offline: 'notesOffline',
  unavailable: 'notesNotLoaded',
  failed: 'notesFirstNotebookFailed',
} as const

export function BrowserExperiments() {
  const t = useTranslations('Experiments')
  const firstNotebookName = useTranslations('Notes')('firstNotebookName')
  const enabled = useNotesEnabled()
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const ready = useEtebaseStore((state) => !!state.account && state.isInitialized && !state.restoreBlocked && state.domainLoadState.notes === 'loaded')
  const hydrated = useExperimentalStore((state) => state.hydrated)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)

  const toggle = async () => {
    if (!fingerprint || !hydrated || inFlight.current || (!enabled && !ready)) return
    const epoch = getAccountEpoch()
    const isCurrent = () => isCurrentAccountEpoch(epoch) && useEtebaseStore.getState().accountFingerprint === fingerprint
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      if (!enabled) {
        const result = await ensureFirstNotebook(fingerprint, true, firstNotebookName)
        if (!isCurrent()) return
        if (result !== 'ready') {
          setError(t(NOTES_NOT_READY_KEY[result]))
          return
        }
      }
      if (isCurrent()) useExperimentalStore.getState().setNotesEnabled(fingerprint, !enabled)
    } catch {
      if (isCurrent()) setError(t('notesSaveFailed'))
    } finally {
      inFlight.current = false
      if (isCurrent()) setBusy(false)
    }
  }

  return (
    <>
      <OfflineCopySetting />
      {!isIOSStore && !isDesktopBundle && <LiveCalendarSetting />}
      <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="enable-notes" className="font-medium text-[rgb(var(--foreground))]">{t('enableNotes')}</label>
          <input
            id="enable-notes"
            type="checkbox"
            role="switch"
            checked={enabled}
            disabled={busy || !fingerprint || !hydrated || (!enabled && !ready)}
            onChange={() => { void toggle() }}
            aria-describedby="notes-experiment-description"
            className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
          />
        </div>
        <p id="notes-experiment-description" className="text-sm text-[rgb(var(--muted))]">
          {t('notesDescription')}{' '}
          {isIOSStore ? t('notesChoiceIos') : t('notesChoiceBrowser')}{' '}
          {t('notesOffEffect')}
        </p>
        {!enabled && !ready && <p role="status" className="text-sm text-[rgb(var(--muted))]">{t('notesFinishSyncing')}</p>}
        {busy && <p role="status" className="text-sm text-[rgb(var(--muted))]">{t('notesUpdating')}</p>}
        {error && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{error}</p>}
        {enabled && <Link href="/notes" className="inline-block text-sm text-[rgb(var(--primary-text))] underline">{t('openNotes')}</Link>}
      </div>
    </>
  )
}

function LiveCalendarSetting() {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const hydrated = useExperimentalStore((state) => state.hydrated)
  const enabled = useExperimentalStore((state) => !!fingerprint && state.liveCalendarAccounts.includes(fingerprint))
  const connected = useExperimentalStore((state) => state.liveCalendarConnected === fingerprint)
  const [failed, setFailed] = useState(false)
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="live-calendar" className="font-medium text-[rgb(var(--foreground))]">Live calendar updates</label>
        <input
          id="live-calendar"
          type="checkbox"
          role="switch"
          checked={enabled}
          disabled={!hydrated || !fingerprint}
          aria-describedby="live-calendar-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
          onChange={() => {
            if (!fingerprint || fingerprint !== useEtebaseStore.getState().accountFingerprint) return
            try {
              useExperimentalStore.getState().setLiveCalendarEnabled(fingerprint, !enabled)
              setFailed(false)
            } catch {
              setFailed(true)
            }
          }}
        />
      </div>
      <p id="live-calendar-description" className="text-sm text-[rgb(var(--muted))]">
        Check for changes sooner on your default calendar while this tab is visible.
        This works with standard SilentSuite calendars you can edit. The setting applies only to this account in this browser.
        Regular sync continues even if live updates are unavailable.
      </p>
      {enabled && <p role="status" className="text-sm text-[rgb(var(--muted))]">
        {connected ? "Connected for live updates." : "Using regular sync until live updates connect."}
      </p>}
      {failed && <p role="alert">Could not save this setting. Check that browser storage is available and try again.</p>}
    </div>
  )
}

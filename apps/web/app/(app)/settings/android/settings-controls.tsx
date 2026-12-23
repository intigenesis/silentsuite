'use client'

import { useAuthStore } from '@/app/stores/use-auth-store'
import { PremiumPrompt } from '@/app/components/premium-prompt'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button, Input } from '@silentsuite/ui'
import { changeAndroidIntegration, publishAndroidIntegrations, useAndroidNotesVisible } from '@/app/lib/android-presentation'
import { publishAndroidCalendars } from '@/app/lib/hosted-caldav/android'
import { finishWebNotesHandoff } from '@/app/lib/android-notes-handoff'
import { reviewDeviceSignOut } from '@/app/lib/android-device-sign-out'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import {
  AndroidSettingsError,
  connectAndroidSettings,
  integrationModes,
  setupModes,
  integrationTypes,
  notesNetworkPolicies,
  syncIntervals,
  themeModes,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidSettingsClient,
  type AndroidSettingsCommand,
  type AndroidSettingsResult,
} from '@/app/lib/android-settings-channel'

const inputClass = 'min-h-11 rounded-md border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-2 text-sm disabled:opacity-60'

function SettingsGroup({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <fieldset id={id} className="min-w-0 space-y-3 rounded-2xl bg-[rgb(var(--surface))] p-4 [&_button:hover]:bg-[rgb(var(--background))] [&_button:focus]:bg-[rgb(var(--background))] [&_button.bg-transparent]:text-[rgb(var(--foreground))] [&_button]:min-h-11">
      <legend className="float-left w-full pb-2 text-base font-semibold text-[rgb(var(--foreground))]">{title}</legend>
      <div className="clear-both space-y-3">{children}</div>
    </fieldset>
  )
}

function Toggle({ label, checked, disabled, describedBy, onChange }: { label: string; checked?: boolean; disabled?: boolean; describedBy?: string; onChange: (enabled: boolean) => void }) {
  return (
    <label className="flex min-h-11 items-center justify-between gap-4 text-sm">
      {label}
      <input type="checkbox" disabled={disabled} aria-describedby={describedBy} checked={checked ?? false} onChange={event => onChange(event.target.checked)} className="h-5 w-5 accent-emerald-500" />
    </label>
  )
}

function Choice<T extends string | number>({ label, value, options, labels, onChange }: {
  label: string; value?: T; options: readonly T[]; labels: Record<T, string>; onChange: (value: T) => void
}) {
  const t = useTranslations('AndroidSettings')
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {label}
      <select className={inputClass + ' max-w-full'} value={value ?? ''} onChange={event => {
        const selected = options.find(option => String(option) === event.target.value)
        if (selected !== undefined) onChange(selected)
      }}>
        <option value="" disabled>{t('unavailable')}</option>
        {options.map(option => <option key={option} value={option}>{labels[option]}</option>)}
      </select>
    </label>
  )
}

interface SettingsSnapshot { device: AndroidDeviceSettings; account: AndroidAccountSettings }

async function readReminders(client: AndroidSettingsClient) {
  const read = () => client.request({ operation: 'readReminders', args: { takeRoute: false } })
  try {
    return await read()
  } catch (error) {
    if (error instanceof AndroidSettingsError && error.code === 'stale') return read().catch(() => null)
    return null
  }
}

async function readSettings(client: AndroidSettingsClient): Promise<SettingsSnapshot> {
  const [device, account] = await Promise.all([
    client.request({ operation: 'readDeviceSettings', args: {} }),
    client.request({ operation: 'readAccountSettings', args: {} }),
  ])
  if (!account.matchesBoundAccount) throw new AndroidSettingsError('stale')
  return { device, account }
}

export function AndroidSettingsHeading() {
  const t = useTranslations('AndroidSettings')
  return <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
}

export function AndroidSettingsControls({ experimental = false }: { experimental?: boolean }) {
  const t = useTranslations('AndroidSettings')
  const navigation = useTranslations('Navigation')
  const report = useTranslations('SettingsReport')
  const integrationLabels = { calendar: navigation('calendar'), contacts: navigation('contacts'), tasks: navigation('tasks') }
  const networkLabels = { wifiOnly: t('wifiOnly'), any: t('anyNetwork') }
  const themeLabels = { system: t('followSystem'), light: t('light'), dark: t('dark') }
  const intervalLabels = {
    [-1]: t('manual'),
    900: t('minutes', { count: 15 }),
    1800: t('minutes', { count: 30 }),
    3600: t('hours', { count: 1 }),
    7200: t('hours', { count: 2 }),
    14400: t('hours', { count: 4 }),
    86400: t('hours', { count: 24 }),
  }
  const availabilityLabels = {
    ready: t('ready'), waiting: t('waiting'), permissionRequired: t('permissionRequired'), unavailable: t('unavailable'),
  }
  const free = useAuthStore(s => s.hostedPlan === 'free')
  const tBirthdays = useTranslations('SettingsExperimental.BirthdaysContacts')
  const clientRef = useRef<AndroidSettingsClient | null>(null)
  const changing = useRef(false)
  const readSequence = useRef(0)
  const pendingRefresh = useRef<(() => Promise<void>) | null>(null)
  const [showAdvancedSync, setShowAdvancedSync] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null)
  const [birthdays, setBirthdays] = useState<AndroidSettingsResult<'readBirthdaysState'> | null>(null)
  const transfer = useTranslations('AndroidTransfers')
  const [transfers, setTransfers] = useState<(AndroidSettingsResult<'readTransfers'> & { offset: number }) | null>(null)
  const notes = useTranslations('AndroidNotes')
  const [busy, setBusy] = useState(false)
  const router = useRouter()
  const notesVisible = useAndroidNotesVisible()
  const [openAfterSwitch, setOpenAfterSwitch] = useState(false)
  useEffect(() => {
    // The Notes tab links here for consent. Wait for the shell to verify the new owner and session.
    if (openAfterSwitch && notesVisible && window.location.hash === '#notes') router.replace('/notes/')
  }, [openAfterSwitch, notesVisible, router])
  const [checkingNotes, setCheckingNotes] = useState(false)
  const [blockedNotes, setBlockedNotes] = useState<'native' | 'web' | null>(null)
  const [error, setError] = useState('')
  const [proxyHost, setProxyHost] = useState('')
  const [reminders, setReminders] = useState<AndroidSettingsResult<'readReminders'> | null>()
  const [proxyPort, setProxyPort] = useState('')

  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) return
    clientRef.current = client
    const refresh = async (): Promise<void> => {
      if (changing.current) {
        pendingRefresh.current = refresh
        return
      }
      setTransfers(null)
      const request = ++readSequence.current
      const epoch = getAccountEpoch()
      const currentRead = () => clientRef.current === client && request === readSequence.current && isCurrentAccountEpoch(epoch)
      if (experimental) {
        void readReminders(client).then(state => {
          if (currentRead()) setReminders(state)
        })
        void client.request({ operation: 'readBirthdaysState', args: {} }).then(state => {
          if (currentRead()) setBirthdays(state)
        }, () => {
          if (currentRead()) setBirthdays(null)
        })
      }
      try {
        const next = await readSettings(client)
        if (currentRead() && !changing.current) {
          setReadFailed(false)
          if (!next.account.repairs?.unreadable) publishAndroidIntegrations(next.account.integrations)
          setSnapshot(next)
        }
      } catch {
        if (currentRead() && !changing.current) {
          setSnapshot(null)
          setReadFailed(true)
        }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      clientRef.current = null
      pendingRefresh.current = null
      window.removeEventListener('focus', refresh)
      client.close()
    }
  }, [experimental])

  const run = async (command: AndroidSettingsCommand) => {
    const client = clientRef.current
    if (!client || !snapshot || changing.current) return
    if (command.operation === 'setBirthdaysEnabled' && (free || birthdays?.enabled == null || birthdays.blockedBy !== null)) return
    if (command.operation === 'setConnectedCalendarsEnabled' && !command.args.enabled) publishAndroidCalendars()
    changing.current = true
    readSequence.current++
    setBusy(true)
    setError('')
    if (command.operation === 'beginNotesHandoff') setBlockedNotes(null)
    const epoch = getAccountEpoch()
    const stillCurrent = () => clientRef.current === client && isCurrentAccountEpoch(epoch)
    const updateSnapshot = async () => {
      const next = await readSettings(client)
      if (stillCurrent()) {
        if (!next.account.repairs?.unreadable) publishAndroidIntegrations(next.account.integrations)
        setSnapshot(next)
      }
      return next
    }
    try {
      setTransfers(null)
      if (command.operation === 'readTransfers') {
        const page = await client.request(command)
        if (stillCurrent()) setTransfers({ ...page, offset: command.args.offset })
        return
      }
      if (command.operation === 'importCollection' || command.operation === 'exportData') {
        // Android reports completion. A picker launch alone says nothing about the result.
        await client.request(command)
        return
      }
      if (command.operation === 'setSystemSync') {
        await changeAndroidIntegration(command.args.type, async () => {
          if (!stillCurrent()) return
          try {
            await client.request(command)
          } catch (failure) {
            if (!(failure instanceof AndroidSettingsError) || failure.code !== 'failed') throw failure
            // A previous pause may still be settling. Refresh the actual mode before reporting it.
            const next = await updateSnapshot()
            if (next.account.integrations[command.args.type].availability !== 'waiting') throw failure
            if (stillCurrent()) setError(t('previousChangePending'))
            return
          }
          await updateSnapshot()
          if (stillCurrent()) window.dispatchEvent(new Event('focus'))
        })
      } else if (command.operation === 'beginNotesHandoff') {
        setCheckingNotes(true)
        const attempt = await client.request(command)
        if (!stillCurrent()) return
        if (attempt) await finishWebNotesHandoff(client, attempt.attemptId, stillCurrent)
        const next = await updateSnapshot()
        if (!stillCurrent()) return
        setOpenAfterSwitch(command.args.owner === 'web' && next.account.notesEditor === 'web' && window.location.hash === '#notes')
        window.dispatchEvent(new Event('focus'))
      } else {
        await client.request(command)
        if (command.operation === 'setReminders' && stillCurrent()) {
          const saved = await readReminders(client)
          if (!stillCurrent()) return
          setReminders(saved)
          window.dispatchEvent(new Event('focus'))
        }
        // Launch acknowledgements precede Android's onResume snapshot.
        if (command.operation === 'installTasksOrg' || command.operation === 'installOpenTasks' ||
          command.operation === 'openBatterySettings' || command.operation === 'openIntegrationPermissions') return
        if (command.operation === 'setBirthdaysEnabled' && stillCurrent())
          setBirthdays({ enabled: command.args.enabled, blockedBy: null })
        await updateSnapshot()
        if (command.operation === 'setConnectedCalendarsEnabled' && stillCurrent()) window.dispatchEvent(new Event('focus'))
      }
    } catch (failure) {
      if (!stillCurrent()) return
      const code = failure instanceof AndroidSettingsError ? failure.code : 'failed'
      if (command.operation === 'beginNotesHandoff') {
        if (code === 'blocked') setBlockedNotes(command.args.owner === 'web' ? 'native' : 'web')
        else if (code !== 'cancelled') setError(notes('checkFailed'))
        return
      }
      if (code === 'webNotes') {
        setError(notes('nativeRefusal'))
        return
      }
      if (code === 'stale') setSnapshot(null)
      if (code !== 'stale' && (command.operation === 'resetSyncModes' || command.operation === 'enableMasterSync' ||
        command.operation === 'hideTaskReminder')) window.dispatchEvent(new Event('focus'))
      if (command.operation === 'setBirthdaysEnabled' && (code === 'contactsSyncPaused' || code === 'contactsSyncEnabling')) {
        setBirthdays(previous => previous && { ...previous, blockedBy: code })
        return
      }
      if (code !== 'cancelled') setError(code === 'unavailable' ? t('controlUnavailable') : t('changeFailed'))
      if (command.operation === 'setBirthdaysEnabled' && code !== 'stale') {
        setBirthdays(null)
        const state = await client.request({ operation: 'readBirthdaysState', args: {} }).catch(() => null)
        if (stillCurrent()) setBirthdays(state)
      }
    } finally {
      changing.current = false
      if (clientRef.current === client) {
        setBusy(false)
        setCheckingNotes(false)
        const refresh = pendingRefresh.current
        pendingRefresh.current = null
        void refresh?.()
      }
    }
  }

  const action = (label: string, command: AndroidSettingsCommand, disabled = false) => (
    <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void run(command)}>{label}</Button>
  )
  const account = snapshot?.account
  const blocked = (['calendar', 'tasks'] as const).filter(type =>
    account?.integrations[type].mode === 'webOnly' && !reminders?.[type])
  const reminderStatus = !reminders?.enabled ? null
    : reminders.retrying ? t('remindersRetrying')
    : !reminders.permitted ? t('notificationsOff')
    : blocked.length === 2 ? t('remindersBothBlocked')
    : blocked[0] ? t('remindersBlocked', { type: integrationLabels[blocked[0]] })
    : !reminders.exact ? t('remindersLate')
    : reminders.limited ? t('remindersLimited') : null
  const repairs = account?.useWebHome && account.activeConsent ? account.repairs : undefined
  const modeLabels = repairs
    ? { both: t('appAndAndroid'), androidOnly: t('justAndroid'), webOnly: t('justApp') }
    : { both: t('both'), androidOnly: t('androidOnly'), webOnly: t('webOnly') }
  const missing = integrationTypes.filter(type => !transfers?.ready.includes(type))
  const device = snapshot?.device
  const repair = (message: string, button: ReactNode) => (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm"><span>{message}</span>{button}</div>
  )
  const taskApps = repairs && (
    <div className="flex flex-wrap gap-2">
      {repairs.installTasksOrg && action(t('installTasksOrg'), { operation: 'installTasksOrg', args: {} })}
      {repairs.installOpenTasks && action(t('installOpenTasks'), { operation: 'installOpenTasks', args: {} })}
    </div>
  )
  const port = Number(proxyPort)
  const validEndpoint = !!proxyHost.trim() && /^[0-9]+$/.test(proxyPort) && port > 0 && port <= 65535

  return (
    <div className="space-y-3">
      {!snapshot && <div role="status" className="text-sm text-[rgb(var(--muted))]">
        <p>{t('controlsUnavailable')}</p>
        {readFailed && <Button type="button" size="sm" variant="outline" onClick={() => window.dispatchEvent(new Event('focus'))}>{t('retryRead')}</Button>}
      </div>}
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <fieldset disabled={!snapshot || busy} className="min-w-0 space-y-4" aria-label={experimental ? t('experimentalControls') : t('controls')}>
        {experimental ? (
          <>
            <SettingsGroup title={t('androidHome')}>
              <Toggle label={t('useWebHome')} checked={account?.useWebHome} onChange={enabled => void run({ operation: 'setUseWebHome', args: { enabled } })} />
              {account?.useWebHome && account.backgroundRefresh !== undefined && (
                <Toggle label={t('backgroundRefresh')} checked={account.backgroundRefresh} onChange={enabled => void run({ operation: 'setBackgroundRefresh', args: { enabled } })} />
              )}
              {action(t('reviewWebAppData'), { operation: 'reviewWebAppData', args: {} }, !!account && !account.activeConsent && !account.hasEarlierWebData)}
            </SettingsGroup>
            {account?.useWebHome && reminders === null && (
              <SettingsGroup title={t('reminders')}>
                <Button type="button" size="sm" variant="outline" onClick={() => window.dispatchEvent(new Event('focus'))}>{t('retryRead')}</Button>
                {action(t('disableReminders'), { operation: 'setReminders', args: { enabled: false } })}
              </SettingsGroup>
            )}
            {account?.useWebHome && reminders && (
              <SettingsGroup title={t('reminders')}>
                <Toggle label={t('enableReminders')} checked={reminders.enabled}
                  onChange={enabled => void run({ operation: 'setReminders', args: { enabled } })} />
                {reminderStatus && <p className="text-sm text-[rgb(var(--muted))]" role="status">{reminderStatus}</p>}
                {reminders.enabled && !reminders.permitted && action(t('notificationSettings'), { operation: 'openNotificationSettings', args: {} })}
                {reminders.enabled && !reminders.exact && action(t('exactAlarmSettings'), { operation: 'openExactAlarms', args: {} })}
              </SettingsGroup>
            )}
            <SettingsGroup title="CalDAV" id="connected-calendars">
              <Toggle label="Connected calendars" checked={account?.connectedCalendarsEnabled}
                disabled={account?.connectedCalendarsEnabled === undefined}
                onChange={enabled => void run({ operation: 'setConnectedCalendarsEnabled', args: { enabled } })} />
              <p className="text-sm">Calendar system sync also copies these calendars to Android. Turning this off clears local copies. Server sync continues until you pause or disconnect.</p>
            </SettingsGroup>
            <SettingsGroup title={navigation('notes')} id="notes">
              {checkingNotes && <p role="status">{notes('checking')}</p>}
              {account?.notesEditor === 'web' ? (
                <>
                  <p className="text-sm text-[rgb(var(--muted))]">{notes('webOwns')}</p>
                  <div className="flex flex-wrap gap-2">
                    <Link className="touch-target underline" href="/notes/">{notes('openNotes')}</Link>
                    {action(notes('useAndroid'), { operation: 'beginNotesHandoff', args: { owner: 'native' } })}
                  </div>
                </>
              ) : (
                <>
                  {account?.notesEditor === 'native' && <p className="text-sm text-[rgb(var(--muted))]">{notes('nativeOwns')}</p>}
                  {account?.notesEditor === 'transition' && <p role="status">{notes('checkFailed')}</p>}
                  {action(notes('useWeb'), { operation: 'beginNotesHandoff', args: { owner: 'web' } }, account?.notesEditor !== 'native')}
                </>
              )}
              {blockedNotes === 'native' && (
                <>
                  <p role="alert">{notes('nativeBlocked')}</p>
                  <div className="flex flex-wrap gap-2">
                    {account?.notesEnabled && action(notes('syncNow'), { operation: 'syncNativeNotesForHandoff', args: {} })}
                    {account?.hasUnsyncedNotes && action(notes('unsyncedNotes'), { operation: 'openUnsyncedNotes', args: {} })}
                  </div>
                </>
              )}
              {blockedNotes === 'web' && <p role="alert">{notes('webBlocked')}</p>}
            </SettingsGroup>
            <SettingsGroup title={t('calendarExtras')}>
              {free && <PremiumPrompt>The birthday calendar is available on Premium.</PremiumPrompt>}
              <Toggle label={t('birthdaysCalendar')} checked={birthdays?.enabled ?? undefined} disabled={free || birthdays?.enabled == null || birthdays.blockedBy !== null} describedBy={birthdays?.blockedBy ? 'birthdays-contacts-reason' : undefined} onChange={enabled => void run({ operation: 'setBirthdaysEnabled', args: { enabled } })} />
              {birthdays?.blockedBy && (
                <div className="text-sm">
                  <p id="birthdays-contacts-reason" role="status" className="text-[rgb(var(--muted))]">{tBirthdays(birthdays.blockedBy)}</p>
                  <Link href="/settings/android/#contacts-sync" className="text-[rgb(var(--primary-text))] underline">{tBirthdays('openContactsSync')}</Link>
                </div>
              )}
              {birthdays?.enabled == null && !birthdays?.blockedBy && <p role="status" className="text-sm text-[rgb(var(--muted))]">{t('birthdaysUnavailable')}</p>}
              <Toggle label={t('widgets')} checked={account?.widgetsEnabled} onChange={enabled => void run({ operation: 'setWidgetsEnabled', args: { enabled } })} />
              {account && !account.calendarWidgetsAvailable && <p className="text-sm text-[rgb(var(--muted))]">{t('widgetsUnavailable')}</p>}
            </SettingsGroup>
          </>
        ) : (
          <>
            <SettingsGroup title={t('account')} id="account">
              {action(t('openSyncOverview'), { operation: 'openSyncOverview', args: {} })}
              <div className="grid gap-2 sm:grid-cols-2">
                {action(t('switchAccount'), { operation: 'openAccountPicker', args: {} })}
                {action(t('addAccount'), { operation: 'addAccount', args: {} })}
                {action(t('manageSubscription'), { operation: 'openSubscription', args: {} })}
                <Button type="button" size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal"
                  onClick={() => void reviewDeviceSignOut()}>
                  {t('signOut')}
                </Button>
              </div>
            </SettingsGroup>
            {account?.useWebHome && (
              <SettingsGroup title={transfer('title')} id="transfers">
                {!transfers ? action(transfer('show'), { operation: 'readTransfers', args: { offset: 0 } }) : (
                  <>
                    <p className="text-sm text-[rgb(var(--muted))]">{transfer('warning')}</p>
                    <div className="flex flex-wrap gap-2">
                      {transfers.ready.map(type => (
                        <span key={type}>
                          {action(transfer('exportType', { type: integrationLabels[type], format: type === 'contacts' ? 'VCF' : 'ICS' }),
                            { operation: 'exportData', args: { type } })}
                        </span>
                      ))}
                      {!missing.length && (
                        <Button type="button" size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal"
                          onClick={() => void run({ operation: 'exportData', args: { type: 'zip' } })}>
                          {transfer('zip')}
                        </Button>
                      )}
                    </div>
                    {missing.length > 0 && (
                      <p className="text-sm text-[rgb(var(--muted))]">
                        {transfer('missing', { types: missing.map(type => integrationLabels[type]).join(', ') })}
                      </p>
                    )}
                    {transfers.collections.map(({ uid, name, type, writable }) => (
                      <div key={uid} role="group" aria-label={name || transfer('unnamed')} className="space-y-2 border-t border-[rgb(var(--border))] pt-3">
                        <p className="break-words text-sm">{name || transfer('unnamed')} · {integrationLabels[type]}</p>
                        <div className="flex flex-wrap gap-2">
                          {writable && action(transfer('import'), { operation: 'importCollection', args: { type, uid } })}
                          {action(transfer('export'), { operation: 'exportData', args: { type, uid } })}
                        </div>
                      </div>
                    ))}
                    <div className="flex flex-wrap gap-2">
                      {transfers.offset > 0 && action(transfer('previous'), { operation: 'readTransfers', args: { offset: transfers.offset - 6 } })}
                      {transfers.more && action(transfer('next'), { operation: 'readTransfers', args: { offset: transfers.offset + 6 } })}
                    </div>
                  </>
                )}
              </SettingsGroup>
            )}
            <SettingsGroup title={t('systemSync')} id="system-sync">
              {repairs?.unreadable ? repair(t('unreadable'), action(t('resetModes'), { operation: 'resetSyncModes', args: {} })) : (
                <>
                  {repairs?.masterPaused && repair(t('syncPaused'), action(t('enableSync'), { operation: 'enableMasterSync', args: {} }))}
                  {repairs?.batteryRestricted && repair(t('batteryRestricted'), action(t('batterySettings'), { operation: 'openBatterySettings', args: {} }))}
                  <Toggle label={t('advancedSync')} checked={showAdvancedSync} onChange={setShowAdvancedSync} />
                  {integrationTypes.map(type => {
                    const current = account?.integrations[type]
                    const labels = type === 'tasks'
                      ? { ...modeLabels, androidOnly: `${modeLabels.androidOnly} (${t('notRecommended')})` }
                      : modeLabels
                    const showTasks = repairs && type === 'tasks' && current?.mode !== 'webOnly'
                    const missing = showTasks && repairs.taskProvider === 'none'
                    const selected = showTasks && !missing && !repairs.installTasksOrg && !repairs.installOpenTasks
                      ? (repairs.taskProvider === 'tasksOrg' ? 'Tasks.org' : 'OpenTasks') : null
                    return (
                      <div key={type} id={type === 'contacts' ? 'contacts-sync' : undefined} className="space-y-1">
                        <Choice label={selected ? integrationLabels[type] + ' · ' + selected : integrationLabels[type]} value={current?.mode}
                          // Existing dual-mode selections must always show their real saved value.
                          options={showAdvancedSync || current?.mode === 'both' ? integrationModes : setupModes}
                          labels={labels} onChange={mode => void run({ operation: 'setSystemSync', args: { type, mode } })} />
                        {!repairs ? (
                          <>
                            {current && <p className="text-xs text-[rgb(var(--muted))]">{availabilityLabels[current.availability]} · {current.automatic ? t('automaticSyncOn') : t('automaticSyncOff')}</p>}
                            {action(t(`permissions.${type}`), { operation: 'openIntegrationPermissions', args: { type } }, current?.mode === 'webOnly')}
                          </>
                        ) : missing ? (
                          <>
                            {repairs.taskReminder
                              ? repair(t('taskAppNeeded'), action(t('hideReminder'), { operation: 'hideTaskReminder', args: {} }))
                              : <p className="text-sm">{t('unavailable')}</p>}
                            {taskApps}
                          </>
                        ) : (
                          <>
                            {current?.availability === 'waiting' && <p className="text-sm">{t('waiting')}</p>}
                            {current?.mode !== 'webOnly' && current?.availability === 'permissionRequired' &&
                              repair(t('permissionRequired'), action(t('reviewPermission'), { operation: 'openIntegrationPermissions', args: { type } }))}
                            {current?.mode !== 'webOnly' && current?.availability === 'unavailable' && <p className="text-sm">{t('unavailable')}</p>}
                            {showTasks && (repairs.installTasksOrg || repairs.installOpenTasks) && (
                              <details className="text-sm">
                                <summary className="cursor-pointer py-2">{repairs.taskProvider === 'tasksOrg' ? 'Tasks.org' : 'OpenTasks'}</summary>
                                {taskApps}
                              </details>
                            )}
                          </>
                        )}
                      </div>
                    )
                  })}
                  {repairs ? (
                    <details className="text-sm">
                      <summary className="cursor-pointer py-2">{t('modeHelp')}</summary>
                      <p>{t('integrationVisibility')}</p>
                      <p>{t('integrationCopies')}</p>
                    </details>
                  ) : (
                    <>
                      <p className="text-sm text-[rgb(var(--muted))]">{t('integrationVisibility')}</p>
                      <p className="text-sm text-[rgb(var(--muted))]">{t('integrationCopies')}</p>
                    </>
                  )}
                  <Choice label={repairs ? t('allInterval') : t('syncInterval')} value={account?.syncInterval} options={syncIntervals} labels={intervalLabels} onChange={seconds => void run({ operation: 'setSyncInterval', args: { seconds } })} />
                  <Toggle label={t('syncWifiOnly')} checked={account?.syncWifiOnly} onChange={enabled => void run({ operation: 'setSyncWifiOnly', args: { enabled } })} />
                  {account?.hasLegacyWifiNetwork && action(t('removeSavedWifi'), { operation: 'clearLegacyWifiNetwork', args: {} })}
                  {(!repairs || (account?.integrations.tasks.mode !== 'webOnly' && repairs.taskProvider !== 'none' && !repairs.installTasksOrg && !repairs.installOpenTasks)) &&
                    <Toggle label={t('preferTasksOrg')} checked={device?.preferTasksOrg} onChange={enabled => void run({ operation: 'setPreferTasksOrg', args: { enabled } })} />}
                </>
              )}
            </SettingsGroup>
            <SettingsGroup title={t('nativeNotes')}>
              <Toggle label={t('enableNativeNotes')} checked={account?.notesEnabled} onChange={enabled => void run({ operation: 'setNotesEnabled', args: { enabled } })} />
              <Choice label={t('notesAutomaticNetwork')} value={account?.notesAutomaticNetwork} options={notesNetworkPolicies} labels={networkLabels} onChange={policy => void run({ operation: 'setNotesAutomaticNetwork', args: { policy } })} />
              <Choice label={t('notesSyncNowNetwork')} value={account?.notesSyncNowNetwork} options={notesNetworkPolicies} labels={networkLabels} onChange={policy => void run({ operation: 'setNotesSyncNowNetwork', args: { policy } })} />
            </SettingsGroup>
            <SettingsGroup title={t('notificationsAppearance')}>
              {device && !device.notificationsAllowed && <p className="text-sm text-[rgb(var(--muted))]">{t('notificationsOff')}</p>}
              {action(t('notificationSettings'), { operation: 'openNotificationSettings', args: {} })}
              <Toggle label={t('showChangeNotifications')} checked={device?.showChangeNotification} onChange={enabled => void run({ operation: 'setChangeNotifications', args: { enabled } })} />
              <Choice label={t('theme')} value={device?.theme} options={themeModes} labels={themeLabels} onChange={mode => void run({ operation: 'setTheme', args: { mode } })} />
              {action(t('resetHints'), { operation: 'resetHints', args: {} })}
            </SettingsGroup>
            <SettingsGroup title={t('privacyRecovery')}>
              <p className="text-sm text-[rgb(var(--muted))]">{t('recoveryDescription')}</p>
              <div className="flex flex-wrap gap-2">
                {action(t('recoverContacts'), { operation: 'recoverDeletedContacts', args: {} }, account?.canRecoverDeletedContacts === false)}
                {action(t('reviewUnsyncedNotes'), { operation: 'openUnsyncedNotes', args: {} }, account?.hasUnsyncedNotes === false)}
              </div>
            </SettingsGroup>
            <SettingsGroup title={t('helpAbout')}>
              {device && <p className="text-sm">SilentSuite {device.appVersion}</p>}
              <div className="flex flex-wrap gap-x-4 text-sm text-[rgb(var(--primary-text))] underline">
                <a className="touch-target" href="https://docs.silentsuite.io/user-guide/apps/android">{t('guide')}</a>
                <a className="touch-target" href="https://docs.silentsuite.io/user-guide/faq">{t('faq')}</a>
                <a className="touch-target" href="https://github.com/silentsuite-io/silentsuite">{t('source')}</a>
              </div>
              <div className="flex flex-wrap gap-2">
                {action(report('title'), { operation: 'reportProblem', args: {} })}
                {action(report('kindFeature'), { operation: 'requestFeature', args: {} })}
                {action(t('debugInfo'), { operation: 'openDebugInfo', args: {} })}
                {action(t('licenses'), { operation: 'openLicenses', args: {} })}
              </div>
            </SettingsGroup>
            <SettingsGroup title={t('advanced')}>
              <Toggle label={t('useProxy')} checked={device?.proxyEnabled} onChange={enabled => void run({ operation: 'setNativeProxy', args: { enabled } })} />
              {device?.proxyConfigured && <p className="text-sm text-[rgb(var(--muted))]">{t('proxySaved')}</p>}
              <label className="block text-sm">{t('proxyHost')}<Input value={proxyHost} maxLength={253} onChange={event => setProxyHost(event.target.value)} /></label>
              <label className="block text-sm">{t('proxyPort')}<Input value={proxyPort} inputMode="numeric" maxLength={5} onChange={event => setProxyPort(event.target.value)} /></label>
              {action(t('setProxy'), { operation: 'setNativeProxy', args: { enabled: true, endpoint: { host: proxyHost.trim(), port } } }, !validEndpoint)}
              <Toggle label={t('distrustSystemCertificates')} checked={device?.distrustSystemCertificates} onChange={enabled => void run({ operation: 'setDistrustSystemCertificates', args: { enabled } })} />
              {device?.canResetCertificates && action(t('resetCertificates'), { operation: 'resetCertificates', args: {} })}
              <Toggle label={t('logToFile')} checked={device?.logToFile} onChange={enabled => void run({ operation: 'setLogToFile', args: { enabled } })} />
              <Toggle label={t('verboseLogging')} checked={device?.verboseLogging} onChange={enabled => void run({ operation: 'setVerboseLogging', args: { enabled } })} />
              <div className="flex flex-wrap gap-2">
                {action(t('schedulingDiagnostics'), { operation: 'openSchedulingDiagnostics', args: {} })}
              </div>
            </SettingsGroup>
          </>
        )}
      </fieldset>
      {!experimental && <Link href="/settings/experimental/" className="text-sm text-[rgb(var(--primary-text))] underline">{t('experimentalFeatures')}</Link>}
    </div>
  )
}

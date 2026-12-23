import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AndroidSettingsControls } from '../settings-controls'
import {
  ANDROID_SETTINGS_BRIDGE,
  connectAndroidSettings,
  type AndroidAccountSettings,
  type AndroidDeviceSettings,
  type AndroidSettingsReply,
  type AndroidSettingsRequest,
  type AndroidSettingsResult,
} from '@/app/lib/android-settings-channel'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { publishAndroidNotesOwner, androidDomainVisible, runAndroidDomainWrite } from '@/app/lib/android-presentation'

const replace = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }))

const build = vi.hoisted(() => ({ android: true }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))

const device: AndroidDeviceSettings = {
  appVersion: '0.5.26-beta', preferTasksOrg: false, notificationsAllowed: true, showChangeNotification: false, theme: 'system',
  proxyEnabled: false, proxyConfigured: false, distrustSystemCertificates: false,
  canResetCertificates: false, logToFile: false, verboseLogging: false,
}
const integration = { mode: 'both', availability: 'ready', automatic: true } as const
const account: AndroidAccountSettings = {
  matchesBoundAccount: true, useWebHome: false, activeConsent: true, hasEarlierWebData: false,
  notesEditor: 'native', notesEnabled: false, notesAutomaticNetwork: 'wifiOnly', notesSyncNowNetwork: 'any',
  widgetsEnabled: false, calendarWidgetsAvailable: true,
  integrations: { calendar: integration, contacts: integration, tasks: integration },
  syncInterval: -1, syncWifiOnly: false, hasLegacyWifiNetwork: false,
  canRecoverDeletedContacts: false, hasUnsyncedNotes: false, canRemoveAccount: true,
}

class FakeBridge extends EventTarget {
  commands: AndroidSettingsRequest[] = []

  constructor(private readonly onCommand: (command: AndroidSettingsRequest) => void = () => {}) { super() }

  postMessage(message: string) {
    const request = JSON.parse(message) as AndroidSettingsRequest
    this.commands.push(request)
    this.onCommand(request)
  }

  reply(reply: AndroidSettingsReply) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }))
  }
}

function install(bridge: FakeBridge) {
  Object.defineProperty(window, ANDROID_SETTINGS_BRIDGE, { configurable: true, value: bridge })
}

function renderSettings(experimental = false) {
  return render(
    <NextIntlClientProvider locale="en" messages={getMessagesForLocale('en')}>
      <AndroidSettingsControls experimental={experimental} />
    </NextIntlClientProvider>,
  )
}

type BirthdaysState = AndroidSettingsResult<'readBirthdaysState'>
function installBirthdays(read: () => BirthdaysState) {
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setBirthdaysEnabled') return
    const result = command.operation === 'readBirthdaysState' ? read()
      : command.operation === 'readDeviceSettings' ? device : account
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  return bridge
}

const birthdaysCases = [
  { code: 'contactsSyncPaused', enabled: true, message: 'To change Birthdays, sync Contacts to Android.' },
  { code: 'contactsSyncEnabling', enabled: false, message: 'Android is still turning on Contacts sync.' },
] as const

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
  build.android = true
})

describe('Android Settings', () => {
  const repairs = {
    unreadable: false, masterPaused: false, batteryRestricted: false,
    taskProvider: 'tasksOrg', installTasksOrg: false, installOpenTasks: false, taskReminder: false,
  } as const
  const healthy = { ...account, useWebHome: true, repairs }
  const missingApp = {
    ...healthy,
    repairs: { ...repairs, taskProvider: 'none', taskReminder: true, installTasksOrg: true, installOpenTasks: true },
    integrations: { ...account.integrations, tasks: { ...integration, availability: 'unavailable', automatic: false } },
  } as const

  function repairBridge(read: () => AndroidAccountSettings) {
    const bridge = new FakeBridge(command => {
      if (command.operation !== 'readDeviceSettings' && command.operation !== 'readAccountSettings') return
      bridge.reply({ version: 1, id: command.id, ok: true, result: command.operation === 'readDeviceSettings' ? device : read() })
    })
    install(bridge)
    renderSettings()
    return bridge
  }

  it('keeps healthy and manual sync quiet and identifies the selected task provider', async () => {
    repairBridge(() => healthy)
    expect(await screen.findByRole('combobox', { name: 'Tasks · Tasks.org' })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: 'Sync interval (all types)' })).toHaveValue('-1')
    for (const text of ['Automatic sync off', 'Automatic sync on', 'Review', 'Turn on', 'Battery settings', 'Reset choices'])
      expect(screen.queryByText(text)).toBeNull()
  })

  it('offers retry without reset when a read fails', async () => {
    let fail = true
    const bridge = new FakeBridge(command => {
      if (fail) bridge.reply({ version: 1, id: command.id, ok: false, error: 'failed' })
      else bridge.reply({ version: 1, id: command.id, ok: true, result: command.operation === 'readDeviceSettings' ? device : healthy })
    })
    install(bridge)
    renderSettings()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('Reset choices')).toBeNull()
    fail = false
    fireEvent.click(retry)
    expect(await screen.findByRole('combobox', { name: 'Tasks · Tasks.org' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('leaves repair controls out of the legacy home', async () => {
    repairBridge(() => ({ ...missingApp, useWebHome: false }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Calendar' })).toBeEnabled())
    expect(screen.queryByText('Install OpenTasks')).toBeNull()
  })

  it('replaces inferred modes with a single reset and refreshes on cancellation', async () => {
    let corrupt = true
    const bridge = repairBridge(() => ({ ...healthy, repairs: { ...repairs, unreadable: corrupt } }))
    const button = await screen.findByRole('button', { name: 'Reset choices' })
    expect(screen.queryByRole('combobox', { name: 'Calendar' })).toBeNull()
    fireEvent.click(button)
    fireEvent.click(button)
    const calls = bridge.commands.filter(c => c.operation === 'resetSyncModes')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual({})
    corrupt = false
    bridge.reply({ version: 1, id: calls[0]!.id, ok: false, error: 'cancelled' })
    expect(await screen.findByRole('combobox', { name: 'Calendar' })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps task installation available after dismissal and refreshes on return', async () => {
    let state: AndroidAccountSettings = missingApp
    const bridge = repairBridge(() => state)
    fireEvent.click(await screen.findByRole('button', { name: 'Hide' }))
    const hide = bridge.commands.at(-1)!
    expect(hide.operation).toBe('hideTaskReminder')
    state = { ...missingApp, repairs: { ...missingApp.repairs, taskReminder: false } }
    bridge.reply({ version: 1, id: hide.id, ok: true, result: null })
    await waitFor(() => expect(screen.queryByText('Tasks need an Android app.')).toBeNull())
    expect(screen.getByRole('button', { name: 'Install OpenTasks' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Install Tasks.org' }))
    const install = bridge.commands.at(-1)!
    expect(install).toMatchObject({ operation: 'installTasksOrg', args: {} })
    state = healthy
    bridge.reply({ version: 1, id: install.id, ok: true, result: null })
    fireEvent(window, new Event('focus'))
    expect(await screen.findByRole('combobox', { name: 'Tasks · Tasks.org' })).toBeEnabled()
    expect(bridge.commands.filter(c => c.operation === 'installTasksOrg')).toHaveLength(1)
  })

  it('limits permission repair to the blocked Android integration', async () => {
    const bridge = repairBridge(() => ({
      ...missingApp,
      integrations: {
        calendar: { ...integration, availability: 'permissionRequired' },
        contacts: { ...integration, availability: 'waiting' },
        tasks: { ...integration, mode: 'webOnly', availability: 'unavailable' },
      },
    }))
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }))
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'openIntegrationPermissions', args: { type: 'calendar' } })
    expect(screen.queryByText('Install Tasks.org')).toBeNull()
    expect(screen.getByText('Waiting for Android')).toBeInTheDocument()
  })

  it.each([
    ['masterPaused', 'Turn on', 'enableMasterSync'],
    ['batteryRestricted', 'Battery settings', 'openBatterySettings'],
  ] as const)('sends a fixed action for %s and rejects stale replies', async (reason, label, operation) => {
    const bridge = repairBridge(() => ({ ...healthy, syncInterval: 3600, repairs: { ...repairs, [reason]: true } }))
    fireEvent.click(await screen.findByRole('button', { name: label }))
    const request = bridge.commands.at(-1)!
    expect(request).toMatchObject({ operation, args: {} })
    const count = bridge.commands.length
    bumpAccountEpoch()
    await act(async () => bridge.reply({ version: 1, id: request.id, ok: true, result: null }))
    expect(bridge.commands).toHaveLength(count)
  })

  it('keeps native controls disabled without a negotiated channel', () => {
    renderSettings()
    expect(screen.getByText('Android controls are unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: 'Calendar' })).toBeDisabled()
  })

  function installTransfers(ready: AndroidSettingsResult<'readTransfers'>['ready']) {
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true }
          : command.operation === 'readTransfers' ? {
            ready, more: !command.args.offset,
            collections: command.args.offset
              ? [{ type: 'calendar', name: 'Birthdays', uid: 'cal2', writable: false }]
              : [{ type: 'calendar', name: 'Family', uid: 'cal1', writable: true }],
          } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()
    return bridge
  }

  it('keeps transfers out of settings with the experimental home disabled', async () => {
    installBirthdays(() => ({ enabled: false, blockedBy: null }))
    renderSettings()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled())
    expect(screen.queryByText('Import and export')).toBeNull()
  })

  it('withholds partial ZIPs and limits read-only collections to export', async () => {
    const bridge = installTransfers(['calendar'])
    fireEvent.click(await screen.findByRole('button', { name: 'Show synced data' }))
    expect(await screen.findByText('ZIP unavailable. Missing Android sync for Contacts, Tasks.')).toBeVisible()
    expect(screen.queryByRole('button', { name: /ZIP/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Birthdays · Calendar')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Import' })).toBeNull()
    expect(bridge.commands.at(-1)).toMatchObject({ operation: 'readTransfers', args: { offset: 6 } })
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('Family · Calendar')).toBeVisible()
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(screen.queryByText('Family · Calendar')).toBeNull()
  })

  it.each([
    ['Import', 'importCollection', { type: 'calendar', uid: 'cal1' }],
    ['Export', 'exportData', { type: 'calendar', uid: 'cal1' }],
    ['Contacts (VCF)', 'exportData', { type: 'contacts' }],
    ['Tasks (ICS)', 'exportData', { type: 'tasks' }],
    ['Calendars, tasks and contacts (ZIP)', 'exportData', { type: 'zip' }],
  ] as const)('opens %s once with only the native selection', async (label, operation, args) => {
    const bridge = installTransfers(['calendar', 'tasks', 'contacts'])
    fireEvent.click(await screen.findByRole('button', { name: 'Show synced data' }))
    const button = await screen.findByRole('button', { name: label })
    await act(async () => {
      fireEvent.click(button)
      fireEvent.click(button)
    })
    const launches = bridge.commands.filter(command => command.operation === operation)
    expect(launches).toHaveLength(1)
    expect(launches[0].args).toEqual(args)
    expect(screen.queryByText('Family · Calendar')).toBeNull()
  })

  it.each([
    ['Report a problem', 'reportProblem'],
    ['Feature request', 'requestFeature'],
    ['View and copy debug info', 'openDebugInfo'],
    ['Credits and licenses', 'openLicenses'],
  ])('opens %s without passing any report data', async (label, operation) => {
    const bridge = new FakeBridge(command => {
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()
    expect(await screen.findByText('SilentSuite 0.5.26-beta')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Android guide' })).toHaveAttribute('href', 'https://docs.silentsuite.io/user-guide/apps/android')
    expect(screen.getByRole('link', { name: 'FAQ' })).toHaveAttribute('href', 'https://docs.silentsuite.io/user-guide/faq')
    expect(screen.getByRole('link', { name: 'Source code' })).toHaveAttribute('href', 'https://github.com/silentsuite-io/silentsuite')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })) })
    expect(bridge.commands[2].operation).toBe(operation)
    expect(bridge.commands[2].args).toEqual({})
  })

  it('uses the bound Android calendar preference and verifies the updated snapshot', async () => {
    let enabled = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setConnectedCalendarsEnabled') enabled = command.args.enabled
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, connectedCalendarsEnabled: enabled }
        : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings(true)
    const toggle = screen.getByRole('checkbox', { name: 'Connected calendars' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(enabled).toBe(true)
  })

  it('opens the Notes settings row without enabling the editor', () => {
    renderSettings(true)
    expect(screen.getByRole('group', { name: 'Notes' })).toHaveAttribute('id', 'notes')
    expect(screen.getByRole('button', { name: 'Use web Notes editor' })).toBeDisabled()
  })

  it('returns from the Notes tab only after the switch and a verified web session', async () => {
    window.history.replaceState(null, '', '/settings/experimental/#notes')
    let switched = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'beginNotesHandoff') switched = true
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? { ...account, notesEditor: switched ? 'web' : 'native' }
        : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    try {
      renderSettings(true)
      const open = screen.getByRole('button', { name: 'Use web Notes editor' })
      await waitFor(() => expect(open).toBeEnabled())
      fireEvent.click(open)
      await screen.findByText('Open Notes')
      expect(replace).not.toHaveBeenCalled()
      act(() => publishAndroidNotesOwner('web', () => 'verified'))
      expect(replace).toHaveBeenCalledWith('/notes/')
    } finally {
      act(() => publishAndroidNotesOwner('native', () => null))
      window.history.replaceState(null, '', '/')
    }
  })

  it('keeps other controls available while Birthdays waits for its server state', async () => {
    const bridge = new FakeBridge(command => {
      if (command.operation === 'readBirthdaysState') return
      const result = command.operation === 'readDeviceSettings' ? device : account
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings(true)

    const birthdays = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Home screen widgets' })).toBeEnabled())
    expect(birthdays).toBeDisabled()
    const request = bridge.commands.find(command => command.operation === 'readBirthdaysState')!
    bridge.reply({ version: 1, id: request.id, ok: true, result: { enabled: true, blockedBy: null } })
    await waitFor(() => expect(birthdays).toBeChecked())
    expect(birthdays).toBeEnabled()
  })

  it.each(birthdaysCases)('disables Birthdays on entry for $code, and refreshes on return', async ({ code, enabled, message }) => {
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    let state: BirthdaysState = { enabled, blockedBy: code }
    const bridge = installBirthdays(() => state)
    const view = renderSettings(true)
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Birthdays calendar' })
    await screen.findByText(message)
    expect(toggle).toHaveAccessibleDescription(message)
    expect(toggle).toBeDisabled()
    expect(toggle.checked).toBe(enabled)
    expect(screen.getByRole('link', { name: 'Open Contacts sync' })).toHaveAttribute('href', '/settings/android/#contacts-sync')
    fireEvent.click(toggle)
    expect(bridge.commands.some(command => command.operation === 'setBirthdaysEnabled')).toBe(false)

    view.unmount()
    const contacts = renderSettings()
    expect(screen.getByRole('combobox', { name: 'Contacts' }).closest('#contacts-sync')).not.toBeNull()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Contacts' })).toBeEnabled())
    contacts.unmount()

    state = { enabled: !enabled, blockedBy: null }
    renderSettings(true)
    const returned = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(returned).toBeEnabled())
    expect(returned.checked).toBe(!enabled)
    expect(screen.queryByText(message)).not.toBeInTheDocument()
  })

  it.each(birthdaysCases)('keeps the checkmark when a write races with $code', async ({ code, enabled, message }) => {
    let state: BirthdaysState = { enabled, blockedBy: null }
    const bridge = installBirthdays(() => state)
    renderSettings(true)
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    expect(write).toMatchObject({ operation: 'setBirthdaysEnabled', args: { enabled: !enabled } })
    bridge.reply({ version: 1, id: write.id, ok: false, error: code })
    await screen.findByText(message)
    expect(toggle).toBeDisabled()
    expect(toggle.checked).toBe(enabled)
    expect(screen.getByRole('link', { name: 'Open Contacts sync' })).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(bridge.commands.filter(command => command.operation === 'setBirthdaysEnabled')).toHaveLength(1)
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(1)

    state = { enabled, blockedBy: null }
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    expect(bridge.commands.filter(command => command.operation === 'setBirthdaysEnabled')).toHaveLength(2)
  })

  it('rereads the server after a generic Birthdays failure', async () => {
    let state: BirthdaysState = { enabled: true, blockedBy: null }
    const bridge = installBirthdays(() => state)
    renderSettings(true)
    const toggle = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    state = { enabled: false, blockedBy: null }
    bridge.reply({ version: 1, id: write.id, ok: false, error: 'failed' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Android could not complete that change.')
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(2)
  })

  it('ignores a Birthdays refusal from the previous account', async () => {
    const bridge = installBirthdays(() => ({ enabled: true, blockedBy: null }))
    renderSettings(true)
    const toggle = screen.getByRole('checkbox', { name: 'Birthdays calendar' })
    await waitFor(() => expect(toggle).toBeEnabled())
    fireEvent.click(toggle)
    const write = bridge.commands.at(-1)!
    await act(async () => {
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: write.id, ok: false, error: 'contactsSyncPaused' })
    })
    expect(toggle).toBeChecked()
    expect(screen.queryByRole('link', { name: 'Open Contacts sync' })).not.toBeInTheDocument()
    expect(bridge.commands.filter(command => command.operation === 'readBirthdaysState')).toHaveLength(1)
  })

  it('negotiates bound snapshots and rereads native state after a typed write', async () => {
    let showChangeNotification = false
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setChangeNotifications') showChangeNotification = command.args.enabled
      const result = command.operation === 'readDeviceSettings' ? { ...device, showChangeNotification }
        : command.operation === 'readAccountSettings' ? account : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()

    const toggle = screen.getByRole('checkbox', { name: 'Show change notifications' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(bridge.commands.map(({ operation }) => operation)).toEqual([
      'readDeviceSettings', 'readAccountSettings', 'setChangeNotifications', 'readDeviceSettings', 'readAccountSettings',
    ])
    expect(bridge.commands[2]).toMatchObject({ version: 1, args: { enabled: true } })
  })

  it('settles an admitted write before hiding a domain and fences further writes until it returns', async () => {
    let currentAccount = account
    const bridge = new FakeBridge(command => {
      if (command.operation === 'setSystemSync') {
        currentAccount = { ...account, integrations: {
          ...account.integrations, [command.args.type]: { ...integration, mode: command.args.mode },
        } }
      }
      const result = command.operation === 'readDeviceSettings' ? device
        : command.operation === 'readAccountSettings' ? currentAccount : null
      bridge.reply({ version: 1, id: command.id, ok: true, result })
    })
    install(bridge)
    renderSettings()

    const calendar = screen.getByRole('combobox', { name: 'Calendar' })
    await waitFor(() => expect(calendar).toBeEnabled())
    const tasks = screen.getByRole('combobox', { name: 'Tasks' })
    expect(tasks.querySelector('option[value="androidOnly"]')).toHaveTextContent('Not recommended')
    expect(tasks.querySelector('option[value="both"]')).not.toHaveTextContent('Not recommended')
    expect(calendar).not.toHaveTextContent('Not recommended')
    await new Promise<void>(resolve => {
      void runAndroidDomainWrite('calendar', false, () => {
        fireEvent.change(calendar, { target: { value: 'androidOnly' } })
        expect(bridge.commands.some(command => command.operation === 'setSystemSync')).toBe(false)
        resolve()
        return Promise.resolve(true)
      })
    })
    await waitFor(() => expect(calendar).toHaveValue('androidOnly'))
    expect(androidDomainVisible('calendar')).toBe(false)
    expect(androidDomainVisible('tasks')).toBe(true)
    const write = vi.fn(async () => true)
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(false)
    expect(write).not.toHaveBeenCalled()

    // The existing dual choice stays visible until changed. Revealing it again is local UI only.
    expect(calendar.querySelector('option[value="both"]')).toBeNull()
    const commands = bridge.commands.filter(command => command.operation === 'setSystemSync').length
    fireEvent.click(screen.getByRole('checkbox', { name: /Show advanced sync option/ }))
    expect(calendar.querySelector('option[value="both"]')).toBeTruthy()
    expect(bridge.commands.filter(command => command.operation === 'setSystemSync')).toHaveLength(commands)
    fireEvent.change(calendar, { target: { value: 'both' } })
    await waitFor(() => expect(calendar).toHaveValue('both'))
    expect(await runAndroidDomainWrite('calendar', false, write)).toBe(true)
    expect(write).toHaveBeenCalledOnce()
  })

  it('leaves controls inactive if the snapshot belongs to a different account', async () => {
    const bridge = new FakeBridge(command => {
      bridge.reply({ version: 1, id: command.id, ok: true,
        result: command.operation === 'readDeviceSettings' ? device : { ...account, matchesBoundAccount: false },
      })
    })
    install(bridge)
    renderSettings()
    await waitFor(() => expect(bridge.commands).toHaveLength(2))
    expect(screen.getByRole('button', { name: 'Open Android sync overview' })).toBeDisabled()
  })

  it('ignores a mismatched reply and rejects replies after an account boundary change', async () => {
    const bridge = new FakeBridge()
    install(bridge)
    const client = connectAndroidSettings()!
    try {
      const pending = client.request({ operation: 'openSyncOverview', args: {} })
      const outcome = expect(pending).rejects.toMatchObject({ code: 'stale' })
      bridge.reply({ version: 1, id: crypto.randomUUID(), ok: true, result: null })
      bumpAccountEpoch()
      bridge.reply({ version: 1, id: bridge.commands[0].id, ok: true, result: null })
      await outcome
    } finally {
      client.close()
    }
  })

  it('never connects in the browser even if a port with the same name exists', () => {
    build.android = false
    install(new FakeBridge())
    expect(connectAndroidSettings()).toBeNull()
  })
})

it('offers local reminders only on opt-in and explains retained copies and inexact alarms', async () => {
  let enabled = false
  let retrying = false
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setReminders') enabled = command.args.enabled
    const result = command.operation === 'readReminders'
      ? { enabled, calendar: '', tasks: 'current', permitted: true, exact: false, limited: false, retrying }
      : command.operation === 'readDeviceSettings' ? device
      : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true,
          integrations: { ...account.integrations, calendar: { ...integration, mode: 'webOnly' } } }
      : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  renderSettings(true)
  const toggle = await screen.findByLabelText('Notify me in SilentSuite')
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  expect(await screen.findByText(/Check old Calendar copies first/)).toBeInTheDocument()
  expect(screen.queryByText('May arrive late')).toBeNull()
  expect(screen.getByRole('button', { name: 'Alarms & reminders' })).toBeInTheDocument()
  retrying = true
  fireEvent(window, new Event('focus'))
  expect(await screen.findByText('Retrying reminders')).toBeInTheDocument()
  expect(screen.queryByText(/Check old Calendar copies first/)).toBeNull()
  expect(toggle).toBeChecked()
  await waitFor(() => expect(toggle).toBeEnabled())
  fireEvent.click(toggle)
  await waitFor(() => expect(toggle).not.toBeChecked())
})

it('keeps the saved reminder switch reachable through enable and disable on the same screen', async () => {
  let saved = false
  let fail = false
  let reads = 0
  const bridge = new FakeBridge(command => {
    if (command.operation === 'setReminders') saved = command.args.enabled
    // The provider starts publishing during the focus refresh after the first readback.
    if (command.operation === 'readReminders' && (++reads === 3 || fail)) {
      bridge.reply({ version: 1, id: command.id, ok: false, error: 'stale' })
      return
    }
    const result = command.operation === 'readReminders'
      ? { enabled: saved, calendar: 'current', tasks: '', permitted: true, exact: true, limited: false, retrying: false }
      : command.operation === 'readDeviceSettings' ? device
      : command.operation === 'readAccountSettings' ? { ...account, useWebHome: true }
      : command.operation === 'readBirthdaysState' ? { enabled: false, blockedBy: null } : null
    bridge.reply({ version: 1, id: command.id, ok: true, result })
  })
  install(bridge)
  renderSettings(true)
  const label = 'Notify me in SilentSuite'
  const toggle = await screen.findByLabelText(label)
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  await waitFor(() => {
    expect(reads).toBeGreaterThan(3)
    expect(screen.getByLabelText(label)).toBeChecked()
    expect(toggle).toBeEnabled()
  })
  expect(saved).toBe(true)
  fireEvent.click(toggle)
  await waitFor(() => {
    expect(screen.getByLabelText(label)).not.toBeChecked()
    expect(toggle).toBeEnabled()
  })
  expect(saved).toBe(false)
  saved = true
  fail = true
  fireEvent(window, new Event('focus'))
  const disable = await screen.findByRole('button', { name: 'Turn off reminders' })
  expect(screen.queryByLabelText(label)).toBeNull()
  fail = false
  fireEvent.click(disable)
  expect(await screen.findByLabelText(label)).not.toBeChecked()
  expect(saved).toBe(false)
})

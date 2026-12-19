import { ContactsMapSetting } from '../../account/contacts-map-setting'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { BrowserExperiments } from '../browser-experiments'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as mfa from '@/app/lib/mfa'
import ExperimentalSettingsPage from '../page'
import { BottomNav } from '@/app/components/bottom-nav'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { readReferralExperiment } from '@/app/lib/hosted-referrals'
import type { AppLocale } from '@/i18n/locale'


const calls = vi.hoisted(() => ({
  ios: false,
  create: vi.fn(), canWrite: vi.fn(() => true), reconcile: vi.fn(), refreshNotebooks: vi.fn(),
}))
vi.mock('@/app/lib/ios-store', async (original) => ({
  ...await original<typeof import('@/app/lib/ios-store')>(),
  get isIOSStore() { return calls.ios },
}))
vi.mock('@/app/lib/birthday-calendar/trigger', () => ({ requestBirthdayReconcile: calls.reconcile }))
vi.mock('next/navigation', () => ({ usePathname: () => '/settings/experimental', useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ canWrite: calls.canWrite })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    account: {}, accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
    domainLoadState: { notes: 'loaded' }, collections: { notes: [] }, createCollection: calls.create,
    reconcileCollections: calls.refreshNotebooks,
  })) }
})

function renderSettings(locale: AppLocale = 'en') {
  return renderWithIntl(<><ExperimentalSettingsPage /><BottomNav /></>, { locale })
}

beforeEach(() => {
  calls.ios = false
  vi.restoreAllMocks()
  useEtebaseStore.setState({ account: {} as NonNullable<ReturnType<typeof useEtebaseStore.getState>['account']> })
  localStorage.clear()
  useExperimentalStore.setState({ hydrated: false, notesAccounts: [], planningAccounts: [], planningDispositions: {}, planningDurations: {}, contactsMapModes: {} })
  calls.reconcile.mockReset()
  calls.refreshNotebooks.mockReset().mockResolvedValue(undefined)
  useEtebaseStore.setState({ accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false, collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] }, domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' } })
  calls.canWrite.mockReturnValue(true)
  calls.create.mockReset().mockImplementation(async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'notebook' }] } })
    return 'notebook'
  })
})

it('keeps the language preference off the Experimental page', () => {
  renderSettings()
  expect(screen.getByRole('heading', { name: 'Experimental' })).toBeVisible()
  expect(screen.queryByText('Language')).toBeNull()
})

it.each([false, true])('offers native app lock only on iOS (iOS = %s)', (ios) => {
  calls.ios = ios
  renderSettings()
  const link = screen.queryByRole('link', { name: 'App lock' })
  if (ios) {
    expect(link).toHaveAttribute('href', 'silentsuite-desktop://app/native/app-lock')
    expect(link).toHaveAccessibleDescription(/Face ID, Touch ID or your passcode/)
  } else {
    expect(link).toBeNull()
  }
})

describe('Experimental 2FA', () => {
  beforeEach(() => {
    useEtebaseStore.setState({ account: { authToken: 'test', serverUrl: 'https://server.test' } as NonNullable<ReturnType<typeof useEtebaseStore.getState>['account']> })
    vi.spyOn(mfa, 'fetchMfaStatus').mockResolvedValue({ enabled: false, methods: [], recoveryCodesRemaining: 0, enrollmentAvailable: true })
  })

  it('keeps setup and one-time codes together and clears them on account switch', async () => {
    vi.spyOn(mfa, 'startMfaEnrollment').mockResolvedValue({ ok: true, enrollment: { secret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/test', enrollmentToken: 'test' } })
    vi.spyOn(mfa, 'confirmMfaEnrollment').mockResolvedValue({ ok: true, codes: ['AAAA-BBBB'] })
    renderSettings()
    const toggle = await screen.findByRole('switch', { name: /Two-factor authentication/ })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
    const field = await screen.findByLabelText(/6-digit code/)
    expect(toggle).not.toBeInTheDocument()
    fireEvent.change(field, { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText('AAAA-BBBB')).toBeVisible()
    expect(screen.queryByRole('switch', { name: /Two-factor authentication/ })).not.toBeInTheDocument()
    await act(async () => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
    expect(screen.queryByText('AAAA-BBBB')).not.toBeInTheDocument()
  })

  it('omits the experiment on iOS store builds', () => {
    calls.ios = true
    renderSettings()
    expect(mfa.fetchMfaStatus).not.toHaveBeenCalled()
  })
})

describe('Experimental Notes opt-in', () => {
  it('is off without creating anything; enabling creates a notebook once and updates mounted navigation', async () => {
    renderSettings()
    const toggle = screen.getByRole('switch', { name: 'Enable Notes' })
    expect(toggle).not.toBeChecked()
    expect(calls.create).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: 'Notes' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', 'Personal Notes', '#f59e0b')
    expect(screen.getByRole('link', { name: 'Notes' })).toBeInTheDocument()
    const collections = useEtebaseStore.getState().collections
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(screen.queryByRole('link', { name: 'Notes' })).not.toBeInTheDocument()
    expect(useEtebaseStore.getState().collections).toBe(collections)
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(calls.create).toHaveBeenCalledTimes(1)
  })

  it.each<[AppLocale, string, string]>([
    ['de', 'Notizen aktivieren', 'Persönliche Notizen'],
    ['it', 'Attiva Note', 'Note personali'],
  ])('creates the first notebook in %s with the translated name', async (locale, label, name) => {
    renderSettings(locale)
    fireEvent.click(screen.getByRole('switch', { name: label }))
    await waitFor(() => expect(screen.getByRole('switch', { name: label })).toBeChecked())
    expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', name, '#f59e0b')
  })

  it('reuses existing notebooks even for a read-only account', async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'existing' }] } })
    calls.canWrite.mockReturnValue(false)
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked())
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('restores the setting on reload and isolates account switches without manual rerender', async () => {
    localStorage.setItem('silentsuite-experimental-v1', '["account-a"]')
    renderSettings()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked()
    act(() => { bumpAccountEpoch(); useEtebaseStore.setState({ accountFingerprint: null }) })
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeDisabled()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('does not opt in after notebook creation fails and permits retry', async () => {
    calls.create.mockResolvedValueOnce(null)
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeChecked())
    expect(calls.refreshNotebooks).toHaveBeenCalledOnce()
  })

  it('does not apply a stale enable when the account changes during creation', async () => {
    let resolve!: (value: string) => void
    calls.create.mockReturnValue(new Promise<string>((done) => { resolve = done }))
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    act(() => { bumpAccountEpoch(); useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    await act(async () => resolve('old-notebook'))
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeDisabled()
  })

  it.each(['unknown', 'failed'] as const)('cannot create based on a %s notebook read', (status) => {
    useEtebaseStore.setState({ domainLoadState: { ...useEtebaseStore.getState().domainLoadState, notes: status } })
    renderSettings()
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).toBeDisabled()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('reports storage failures without falsely enabling Notes', async () => {
    renderSettings()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Notes was left as it was: this browser could not save the setting. Check that browser storage is available.')
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
  })

  // Each reason Notes stayed off is named, and none ends in a generic "try again".
  it.each([
    ['the server does not confirm the first notebook', () => { calls.create.mockResolvedValueOnce(null) }, 'Notes is still off: the server did not confirm the first notebook that Notes needs.'],
    ['the account is read-only', () => { calls.canWrite.mockReturnValue(false) }, 'Your account is currently read-only. You can enable Notes after write access is restored.'],
    ['there is no connection', () => { vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false) }, 'Notes is still off: Notes needs a first notebook, and creating one needs a connection. Connect, then switch Notes on again.'],
  ])('names why Notes stayed off when %s', async (_reason, arrange, text) => {
    arrange()
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(text)
    expect(alert.textContent).not.toMatch(/try again|sync and try/i)
    expect(screen.getByRole('switch', { name: 'Enable Notes' })).not.toBeChecked()
  })

  // The account leaves this page while the first notebook is being created (first-notebook.ts:48),
  // one way the setup answers 'unavailable' after the switch was enabled.
  it('names an account that is not loaded when it goes away during setup', async () => {
    let resolve!: (value: string) => void
    calls.create.mockReturnValue(new Promise<string>((done) => { resolve = done }))
    renderSettings()
    fireEvent.click(screen.getByRole('switch', { name: 'Enable Notes' }))
    await waitFor(() => expect(calls.create).toHaveBeenCalled())
    act(() => { useEtebaseStore.setState({ account: null }) })
    await act(async () => resolve('notebook'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Notes is still off: your account has not finished loading on this page. Wait for syncing to finish, then switch Notes on again.')
    expect(alert.textContent).not.toMatch(/try again|sync and try/i)
    expect(useExperimentalStore.getState().notesAccounts).toEqual([])
  })

  it.each(['de', 'it'] as const)('has every Notes switch reason in %s', (locale) => {
    const english = getMessagesForLocale('en').Experiments as Record<string, string>
    const own = getMessagesForLocale(locale).Experiments as Record<string, string>
    for (const key of ['notesReadOnly', 'notesOffline', 'notesNotLoaded', 'notesFirstNotebookFailed', 'notesSaveFailed']) {
      expect(own[key], key).toBeTruthy()
      expect(own[key], key).not.toBe(english[key])
    }
  })

  it('shows the switch and its text in the chosen language', () => {
    render(
      <NextIntlClientProvider locale="de" messages={getMessagesForLocale('de')}>
        <BrowserExperiments />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('switch', { name: 'Notizen aktivieren' })).toBeInTheDocument()
    expect(screen.getByText(/Ende-zu-Ende-verschlüsselte Markdown-Notizen/)).toBeInTheDocument()
    expect(screen.getByText(/Wenn du Notizen ausschaltest/)).toBeInTheDocument()
  })
})

describe('Birthdays calendar is no longer experimental', () => {
  it('shows no Birthdays switch or text and never asks for a run, even with the old flag stored', () => {
    localStorage.setItem('silentsuite-experimental-birthdays-v1', '["account-a"]')
    renderSettings()
    expect(screen.queryByRole('switch', { name: /birthdays/i })).toBeNull()
    expect(screen.queryByText(/birthdays/i)).toBeNull()
    expect(calls.reconcile).not.toHaveBeenCalled()
    expect(localStorage.getItem('silentsuite-experimental-birthdays-v1')).toBe('["account-a"]')
  })
})

describe('Experimental planning view', () => {
  it('is off by default; enabling offers the three task choices with label as default and warns before deleting', async () => {
    renderSettings()
    const toggle = screen.getByRole('switch', { name: 'Planning view' })
    await waitFor(() => expect(toggle).not.toBeDisabled())
    expect(toggle).not.toBeChecked()
    expect(screen.queryByRole('radio', { name: 'Delete the task' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.getByRole('radio', { name: /label .Scheduled./ })).toBeChecked()
    expect(screen.queryByText(/Deleting cannot be undone/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Delete the task' }))
    expect(screen.getByText(/Deleting cannot be undone/)).toBeInTheDocument()
    expect(useExperimentalStore.getState()).toMatchObject({ planningAccounts: ['account-a'], planningDispositions: { 'account-a': 'delete' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Mark it completed' }))
    expect(useExperimentalStore.getState().planningDispositions['account-a']).toBe('complete')
  })

  it('offers 10, 30 and 60 minutes or a custom length, 30 by default', async () => {
    useExperimentalStore.setState({ hydrated: true, planningAccounts: ['account-a'] })
    renderSettings()
    const length = (name: string) => screen.getByRole('radio', { name })
    await waitFor(() => expect(length('30 minutes')).toBeChecked())
    fireEvent.click(length('60 minutes'))
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(60)
    fireEvent.click(length('Custom'))
    const input = screen.getByRole('spinbutton', { name: 'Custom event length in minutes' })
    expect(input).toHaveAttribute('step', '1')
    fireEvent.change(input, { target: { value: '47' } })
    expect(input).toBeValid()
    fireEvent.change(input, { target: { value: '45' } })
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(45)
    fireEvent.change(input, { target: { value: '0' } })
    expect(screen.getByRole('alert')).toHaveTextContent('from 5 to 1440')
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(45)
    fireEvent.click(length('10 minutes'))
    expect(useExperimentalStore.getState().planningDurations['account-a']).toBe(10)
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
  })

  it('shows a saved custom length as Custom', async () => {
    useExperimentalStore.setState({ hydrated: true, planningAccounts: ['account-a'], planningDurations: { 'account-a': 90 } })
    renderSettings()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Custom' })).toBeChecked())
    expect(screen.getByRole('spinbutton', { name: 'Custom event length in minutes' })).toHaveValue(90)
  })
})

it('leaves the contacts map out of Experimental', () => {
  renderSettings()
  expect(screen.queryByRole('switch', { name: 'Contacts map' })).not.toBeInTheDocument()
})

describe('Account contacts map', () => {
  it('is off by default, shows Show cities only while on, and turning it off clears cities', async () => {
    renderWithIntl(<ContactsMapSetting />)
    const map = screen.getByRole('switch', { name: 'Contacts map' })
    expect(map).not.toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Show cities' })).not.toBeInTheDocument()
    await waitFor(() => expect(map).toBeEnabled())
    fireEvent.click(map)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({ 'account-a': 'countries' })
    const cities = screen.getByRole('switch', { name: 'Show cities' })
    expect(cities).not.toBeChecked()
    fireEvent.click(cities)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({ 'account-a': 'cities' })
    fireEvent.click(map)
    expect(useExperimentalStore.getState().contactsMapModes).toEqual({})
    expect(screen.queryByRole('switch', { name: 'Show cities' })).not.toBeInTheDocument()
    fireEvent.click(map)
    expect(screen.getByRole('switch', { name: 'Show cities' })).not.toBeChecked()
  })

  it('reports a failed save and keeps the previous choice', async () => {
    renderWithIntl(<ContactsMapSetting />)
    const map = screen.getByRole('switch', { name: 'Contacts map' })
    await waitFor(() => expect(map).toBeEnabled())
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    fireEvent.click(map)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save this setting')
    expect(map).not.toBeChecked()
  })

  it('shows only the current account choice', async () => {
    useExperimentalStore.setState({ hydrated: true, contactsMapModes: { 'account-b': 'cities' } })
    renderWithIntl(<ContactsMapSetting />)
    expect(screen.getByRole('switch', { name: 'Contacts map' })).not.toBeChecked()
    act(() => { useEtebaseStore.setState({ accountFingerprint: 'account-b' }) })
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Show cities' })).toBeChecked())
  })
})

it('keeps named views off by default, scoped to this account and removable', () => {
  sessionStorage.clear()
  const page = renderSettings()
  const toggle = screen.getByRole('switch', { name: 'Custom calendar views' })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'Sprint' } })
  const days = screen.getByLabelText('Number of days')
  fireEvent.change(days, { target: { value: '32' } })
  expect(screen.getByRole('button', { name: 'Add view' })).toBeDisabled()
  fireEvent.change(days, { target: { value: '14' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add view' }))
  expect(screen.getByText('Sprint')).toBeVisible()
  expect(JSON.stringify(localStorage)).not.toContain('Sprint')
  page.unmount()
  renderSettings()
  expect(screen.getByText('Sprint')).toBeVisible()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
  expect(screen.queryByText('Sprint')).toBeNull()
  expect(screen.getByRole('switch', { name: 'Custom calendar views' })).not.toBeChecked()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove Sprint' }))
  expect(screen.queryByText('Sprint')).toBeNull()
})

it('offers live default calendar updates only in the browser, off by default per account', () => {
  renderSettings()
  const toggle = screen.getByRole('switch', { name: 'Live calendar updates' })
  expect(toggle).not.toBeChecked()
  expect(toggle).toHaveAccessibleDescription(/default calendar.*visible.*regular sync/i)
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  expect(screen.getByText("Using regular sync until live updates connect.")).toBeVisible()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
  expect(screen.getByRole('switch', { name: 'Live calendar updates' })).not.toBeChecked()
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-a' }))
  expect(screen.getByRole('switch', { name: 'Live calendar updates' })).toBeChecked()
  act(() => {
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
  })
  expect(screen.getByRole('switch', { name: 'Live calendar updates' })).not.toBeChecked()
})

it('leaves live updates off if the browser cannot save the choice', () => {
  renderSettings()
  const toggle = screen.getByRole('switch', { name: 'Live calendar updates' })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('blocked') })
  fireEvent.click(toggle)
  expect(toggle).not.toBeChecked()
  expect(screen.getByText(/Could not save this setting/)).toBeVisible()
})

it('omits live calendar updates on iOS', () => {
  calls.ios = true
  renderSettings()
  expect(screen.queryByRole('switch', { name: 'Live calendar updates' })).toBeNull()
})

describe('Experimental invitation card', () => {
  it('is off by default and turning it on is saved for this browser', async () => {
    renderSettings()
    const toggle = await screen.findByRole('switch', { name: 'Invite a friend' })
    expect(toggle).not.toBeChecked()
    expect(readReferralExperiment()).toBe(false)
    fireEvent.click(toggle)
    expect(toggle).toBeChecked()
    expect(readReferralExperiment()).toBe(true)
    fireEvent.click(toggle)
    expect(readReferralExperiment()).toBe(false)
  })

  it('is left out for a custom server and on iOS', async () => {
    localStorage.setItem('silentsuite-server-url', 'https://dav.example.test')
    const { unmount } = renderSettings()
    await act(async () => {})
    expect(screen.queryByRole('switch', { name: 'Invite a friend' })).toBeNull()
    unmount()
    localStorage.clear()
    calls.ios = true
    renderSettings()
    await act(async () => {})
    expect(screen.queryByRole('switch', { name: 'Invite a friend' })).toBeNull()
  })
})

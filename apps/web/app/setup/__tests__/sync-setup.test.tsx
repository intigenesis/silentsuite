import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { ANDROID_SETTINGS_BRIDGE, type AndroidSettingsReply, type AndroidSettingsRequest } from '@/app/lib/android-settings-channel'
import { AndroidSyncSetup } from '../sync-setup'

const build = vi.hoisted(() => ({ android: true }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))
const notFound = vi.hoisted(() => vi.fn(() => { throw new Error('not found') }))
vi.mock('next/navigation', () => ({ notFound }))

class FakeBridge extends EventTarget {
  commands: AndroidSettingsRequest[] = []
  constructor(private readonly ok: boolean) { super() }
  postMessage(message: string) {
    const request = JSON.parse(message) as AndroidSettingsRequest
    this.commands.push(request)
    const reply: AndroidSettingsReply = this.ok
      ? { version: 1, id: request.id, ok: true, result: null }
      : { version: 1, id: request.id, ok: false, error: 'failed' }
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })))
  }
}

function install(ok: boolean) {
  const bridge = new FakeBridge(ok)
  Object.defineProperty(window, ANDROID_SETTINGS_BRIDGE, { configurable: true, value: bridge })
  return bridge
}

function renderSetup(locale = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <AndroidSyncSetup />
    </NextIntlClientProvider>,
  )
}

const fetchSpy = vi.fn()
beforeEach(() => { vi.stubGlobal('fetch', fetchSpy) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  fetchSpy.mockReset()
  Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
  build.android = true
})

describe('Android first-open sync choice', () => {
  it.each([
    ['Android apps', 'androidOnly'],
    ['SilentSuite only', 'webOnly'],
  ])('saves %s only after confirmation', async (label, mode) => {
    const bridge = install(true)
    renderSetup()
    expect(screen.getByRole('heading', { name: 'Welcome to SilentSuite' })).toBeTruthy()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: 'Android apps' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: label }))
    expect(screen.getByRole('radio', { name: label })).toBeChecked()
    expect(bridge.commands).toHaveLength(0)
    expect(!!screen.queryByText(/Other apps with permission/)).toBe(mode === 'androidOnly')
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].operation).toBe('saveSetupModes')
    expect(bridge.commands[0].args).toEqual({ calendar: mode, contacts: mode, tasks: 'webOnly' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('keeps individual choices under Advanced and leaves Notes alone', async () => {
    const bridge = install(true)
    renderSetup()
    fireEvent.click(screen.getByText('Advanced'))
    fireEvent.change(screen.getByLabelText('Contacts'), { target: { value: 'webOnly' } })
    fireEvent.change(screen.getByLabelText('Tasks'), { target: { value: 'androidOnly' } })
    expect(screen.getByText('Custom settings')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Notes' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'webOnly', tasks: 'androidOnly' })
  })

  it('stays on the page with a retry message when Android refuses or is absent', async () => {
    install(false)
    renderSetup()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save. Try again.')
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false)

    Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(['de', 'it'])('has %s text for every string', (locale) => {
    const en = getMessagesForLocale('en') as unknown as Record<string, Record<string, string>>
    const other = getMessagesForLocale(locale) as unknown as Record<string, Record<string, string>>
    expect(Object.keys(other.SyncSetup).sort()).toEqual(Object.keys(en.SyncSetup).sort())
  })

  it('does not exist outside the Android bundle', async () => {
    build.android = false
    const { default: Page } = await import('../page')
    expect(() => Page()).toThrow('not found')
  })
})

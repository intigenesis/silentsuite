import { screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import type { AppLocale } from '@/i18n/locale'
import { FirstNotebookSetup } from '../first-notebook-setup'

const calls = vi.hoisted(() => ({ create: vi.fn(), canWrite: vi.fn(() => true), reconcile: vi.fn() }))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ canWrite: calls.canWrite })) }
})
vi.mock('@/app/stores/use-etebase-store', async () => {
  const { create } = await import('zustand')
  return { useEtebaseStore: create(() => ({
    account: {}, accountFingerprint: 'account-a', isInitialized: true, restoreBlocked: false,
    domainLoadState: { notes: 'loaded' }, collections: { notes: [] }, createCollection: calls.create,
    reconcileCollections: calls.reconcile,
  })) }
})
vi.mock('@/app/stores/use-sync-store', async () => {
  const { create } = await import('zustand')
  return { useSyncStore: create(() => ({ isOnline: true })) }
})

// One account per case: the setup keeps a per-account record of attempts.
let accountCounter = 0

beforeEach(() => {
  accountCounter += 1
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  calls.canWrite.mockReturnValue(true)
  calls.reconcile.mockReset().mockResolvedValue(undefined)
  calls.create.mockReset().mockImplementation(async () => {
    useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, notes: [{ uid: 'notebook' }] } })
    return 'notebook'
  })
  useSyncStore.setState({ isOnline: true })
  useEtebaseStore.setState({
    account: {} as NonNullable<ReturnType<typeof useEtebaseStore.getState>['account']>,
    accountFingerprint: `account-${accountCounter}`, isInitialized: true, restoreBlocked: false,
    collections: { calendar: [], tasks: [], contacts: [], notes: [], preferences: [] },
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
  })
})

describe('first notebook name', () => {
  it.each<[AppLocale, string]>([
    ['en', 'Personal Notes'],
    ['de', 'Persönliche Notizen'],
    ['it', 'Note personali'],
  ])('creates the first notebook in %s as %s', async (locale, name) => {
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />, { locale })
    await waitFor(() => expect(calls.create).toHaveBeenCalledExactlyOnceWith('notes', name, '#f59e0b'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not create anything when the account already has a notebook', async () => {
    useEtebaseStore.setState({ collections: { calendar: [], tasks: [], contacts: [], notes: [{ uid: 'existing' }], preferences: [] } })
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />, { locale: 'de' })
    await Promise.resolve()
    expect(calls.create).not.toHaveBeenCalled()
  })

  it('uses the language of the screen on the retry button too', async () => {
    calls.create.mockResolvedValueOnce(null)
    const fingerprint = useEtebaseStore.getState().accountFingerprint as string
    renderWithIntl(<FirstNotebookSetup fingerprint={fingerprint} />, { locale: 'it' })
    const retry = await screen.findByRole('button', { name: /Riprova/i })
    retry.click()
    await waitFor(() => expect(calls.create).toHaveBeenCalledTimes(2))
    expect(calls.create).toHaveBeenLastCalledWith('notes', 'Note personali', '#f59e0b')
  })
})

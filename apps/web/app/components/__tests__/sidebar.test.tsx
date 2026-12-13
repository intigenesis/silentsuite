import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Sidebar } from '../sidebar'
import { publishAndroidPresentation } from '@/app/lib/android-presentation'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: (selector: (state: { accountFingerprint: string }) => unknown) => selector({ accountFingerprint: 'sidebar-account' }),
}))

const state = vi.hoisted(() => ({ preferenceStatus: 'loading', miniCalendar: vi.fn(), android: false, expanded: true }))

vi.mock('@/app/lib/android-bundle', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return state.android },
}))

vi.mock('next/navigation', () => ({ usePathname: () => '/calendar' }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/app/stores/use-sidebar-store', () => ({
  useSidebarStore: () => ({ isExpanded: state.expanded, toggle: vi.fn() }),
  initializeSidebar: vi.fn(),
}))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: () => false }))
vi.mock('@/app/lib/self-hosted', () => ({ isSelfHosted: false }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: (selector: (value: { status: string }) => unknown) => selector({ status: state.preferenceStatus }),
}))
vi.mock('@/app/(app)/calendar/components/MiniCalendar', () => ({
  MiniCalendar: () => { state.miniCalendar(); return <div>mini calendar</div> },
}))
vi.mock('@/app/components/CalendarListPanel', () => ({ CalendarListPanel: () => <div>calendar lists</div> }))
vi.mock('@/app/components/TaskListPanel', () => ({ TaskListPanel: () => null }))
vi.mock('@/app/components/ContactListPanel', () => ({ ContactListPanel: () => null }))
vi.mock('@/app/components/NotebookListPanel', () => ({ NotebookListPanel: () => null }))
vi.mock('@/app/components/OnboardingChecklist', () => ({
  OnboardingChecklist: () => null,
  OnboardingChecklistAt: ({ width }: { width: string }) => <div>checklist {width}</div>,
}))

describe('Sidebar preference readiness', () => {
  beforeEach(() => {
    state.preferenceStatus = 'loading'
    state.miniCalendar.mockClear()
    state.android = false
    state.expanded = true
    useExperimentalStore.setState({ hydrated: true, notesAccounts: [] })
  })

  // Class checks record the intended layout. They are not measured geometry.
  it('scrolls only the middle, so the logo row and the bottom section stay in the window', () => {
    state.preferenceStatus = 'ready'
    render(<Sidebar />)
    const [logo, middle, bottom, ...rest] = Array.from(screen.getByRole('navigation').children)

    expect(rest).toHaveLength(0)
    expect(logo).toHaveClass('h-12', 'shrink-0')
    expect(middle).toHaveClass('flex-1', 'min-h-0', 'overflow-y-auto', 'overflow-x-hidden')
    for (const inside of [
      screen.getByText('mini calendar'),
      screen.getByText('calendar lists'),
      screen.getByRole('link', { name: 'calendar' }),
      screen.getByText('checklist md-up'),
    ]) expect(middle).toContainElement(inside)
    expect(bottom).toHaveClass('shrink-0')
    expect(bottom).toContainElement(screen.getByRole('link', { name: 'settings' }))
    expect(bottom).toContainElement(screen.getByRole('button', { name: 'collapseSidebar' }))
  })

  it('leaves the collapsed sidebar with no scroll area that would clip its tooltips', () => {
    state.expanded = false
    render(<Sidebar />)
    const nav = screen.getByRole('navigation')

    // In a very short window the logo row gives way, so the bottom section stays put.
    expect(nav.firstElementChild).not.toHaveClass('shrink-0')
    for (const name of ['calendar', 'settings']) {
      const link = screen.getByRole('link', { name })
      expect(link.querySelector('span')).toHaveClass('left-full')
      for (let element = link.parentElement; element && element !== nav.parentElement; element = element.parentElement) {
        expect(element.className).not.toMatch(/overflow(-[xy])?-(auto|scroll|hidden|clip)/)
      }
    }
  })

  it('brings keyboard focus fully into the scroll area, and leaves a clicked control where it is', () => {
    const view = render(<Sidebar />)
    let link = screen.getByRole('link', { name: 'calendar' })
    const scrolled = vi.fn()
    link.scrollIntoView = scrolled
    const focusVisible = vi.spyOn(link, 'matches').mockReturnValue(false)

    fireEvent.focusIn(link)
    expect(scrolled).not.toHaveBeenCalled()
    focusVisible.mockReturnValue(true)
    fireEvent.focusIn(link)
    expect(scrolled).toHaveBeenCalledWith({ block: 'nearest' })
    // :focus would also match a mouse click.
    expect(focusVisible).toHaveBeenCalledWith(':focus-visible')
    view.unmount()

    // Collapsed there is no scroll area, so focus is left to the browser.
    state.expanded = false
    render(<Sidebar />)
    link = screen.getByRole('link', { name: 'calendar' })
    scrolled.mockClear()
    link.scrollIntoView = scrolled
    vi.spyOn(link, 'matches').mockReturnValue(true)
    fireEvent.focusIn(link)
    expect(scrolled).not.toHaveBeenCalled()
  })

  it('keeps its onboarding checklist to md and up, leaving phones to the settings copy', () => {
    render(<Sidebar />)
    expect(screen.getByText('checklist md-up')).toBeInTheDocument()
  })

  it('only exposes Notes after opting in', () => {
    const view = render(<Sidebar />)
    expect(screen.queryByRole('link', { name: 'notes' })).not.toBeInTheDocument()
    view.unmount()
    useExperimentalStore.setState({ notesAccounts: ['sidebar-account'] })
    render(<Sidebar />)
    expect(screen.getByRole('link', { name: 'notes' })).toHaveAttribute('href', '/notes')
  })

  it('keeps wide Android navigation and collection panels with only the bundled routes', () => {
    state.android = true
    vi.stubEnv('__NEXT_TRAILING_SLASH', 'true')
    onTestFinished(() => { vi.unstubAllEnvs() })
    useExperimentalStore.setState({ notesAccounts: ['sidebar-account'] })
    render(<Sidebar />)
    expect(screen.getByRole('navigation')).toHaveClass('hidden', 'md:flex')
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href')))
      .toEqual(['/calendar/', '/tasks/', '/contacts/', '/settings/experimental/#notes', '/settings/'])
    expect(screen.getByText('calendar lists')).toBeInTheDocument()
  })

  it('keeps navigation and calendar lists visible without mounting MiniCalendar while pending', () => {
    render(<Sidebar />)

    expect(state.miniCalendar).not.toHaveBeenCalled()
    expect(screen.getByText('calendar lists')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /calendar/i })).toBeInTheDocument()
  })

  it.each(['ready', 'unavailable', 'failed'])('mounts MiniCalendar at terminal status %s', (status) => {
    state.preferenceStatus = status
    render(<Sidebar />)
    expect(screen.getByText('mini calendar')).toBeInTheDocument()
  })

  it('omits the Calendar tab and panels in wide Android mode when Calendar is hidden', () => {
    state.android = true
    state.preferenceStatus = 'ready'
    publishAndroidPresentation({ calendar: false, tasks: true, contacts: true })
    render(<Sidebar />)
    expect(screen.queryByRole('link', { name: /calendar/i })).toBeNull()
    expect(screen.queryByText('calendar lists')).toBeNull()
    expect(state.miniCalendar).not.toHaveBeenCalled()
  })
})

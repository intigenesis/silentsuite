import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgendaView } from '../AgendaView'
import { parseICalDateValue, type CalendarEvent } from '@silentsuite/core'
import type { CalendarList } from '@/app/stores/use-calendar-list-store'

const auth = vi.hoisted(() => ({ canWrite: true }))
const prefs = vi.hoisted(() => ({ defaultTimezone: 'UTC' }))

vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: { canWrite: () => boolean }) => unknown) => selector({ canWrite: () => auth.canWrite }),
}))

vi.mock('@/app/stores/use-preferences-store', () => ({
  usePreferencesStore: (selector: (state: { defaultTimezone: string }) => unknown) => selector({ defaultTimezone: prefs.defaultTimezone }),
}))

function makeEvent(
  id: string,
  title: string,
  startDate: Date,
  endDate: Date,
  overrides: Partial<CalendarEvent> = {},
): CalendarEvent {
  return {
    id,
    uid: id,
    title,
    description: '',
    location: '',
    startDate,
    endDate,
    allDay: false,
    recurrenceRule: null,
    exceptions: [],
    alarms: [],
    calendarId: 'default',
    categories: [],
    created: new Date('2026-06-01T00:00:00Z'),
    updated: new Date('2026-06-01T00:00:00Z'),
    ...overrides,
  }
}

const calendars: CalendarList[] = [
  { id: 'work', name: 'Work', color: '#2563eb', visible: true },
  { id: 'personal', name: 'Personal', color: '#10b981', visible: true },
]

describe('AgendaView upcoming mode', () => {
  it('shows upcoming events across future days instead of only the selected day', () => {
    renderWithIntl(
      <AgendaView
        mode="upcoming"
        currentDate={new Date('2026-06-01T12:00:00Z')}
        calendars={calendars}
        events={[
          makeEvent('today', 'Today event', new Date('2026-06-01T13:00:00Z'), new Date('2026-06-01T14:00:00Z')),
          makeEvent('tomorrow', 'Tomorrow event', new Date('2026-06-02T09:00:00Z'), new Date('2026-06-02T10:00:00Z')),
          makeEvent('later', 'Later event', new Date('2026-06-04T09:00:00Z'), new Date('2026-06-04T10:00:00Z')),
        ]}
      />,
    )

    expect(screen.getByText('Next events')).toBeInTheDocument()
    expect(screen.getByText('Today event')).toBeInTheDocument()
    expect(screen.getByText('Tomorrow event')).toBeInTheDocument()
    expect(screen.getByText('Later event')).toBeInTheDocument()
    expect(screen.getByText('Tomorrow')).toBeInTheDocument()
    expect(screen.getByText('Thu, Jun 4')).toBeInTheDocument()
  })

  it('caps the upcoming list at six rendered events', () => {
    const events = Array.from({ length: 8 }, (_, index) => makeEvent(
      `event-${index}`,
      `Event ${index}`,
      new Date(Date.UTC(2026, 5, 1 + index, 9)),
      new Date(Date.UTC(2026, 5, 1 + index, 10)),
    ))

    renderWithIntl(<AgendaView mode="upcoming" currentDate={new Date('2026-06-01T12:00:00Z')} events={events} />)

    expect(screen.getByText('Event 0')).toBeInTheDocument()
    expect(screen.getByText('Event 5')).toBeInTheDocument()
    expect(screen.queryByText('Event 6')).not.toBeInTheDocument()
  })

  it('shows the event collection name in agenda rows', () => {
    renderWithIntl(
      <AgendaView
        mode="upcoming"
        currentDate={new Date('2026-06-01T12:00:00Z')}
        calendars={calendars}
        events={[
          makeEvent('work-event', 'Work planning', new Date('2026-06-01T13:00:00Z'), new Date('2026-06-01T14:00:00Z'), {
            calendarId: 'work',
          }),
        ]}
      />,
    )

    expect(screen.getByText('Work planning')).toBeInTheDocument()
    expect(screen.getByText('Work')).toBeInTheDocument()
  })

  it('expands recurring events into upcoming agenda occurrences', () => {
    const onEventClick = vi.fn()
    renderWithIntl(
      <AgendaView
        mode="upcoming"
        currentDate={new Date('2026-06-02T12:00:00Z')}
        onEventClick={onEventClick}
        events={[
          makeEvent('daily-standup', 'Daily standup', new Date('2026-06-01T09:00:00Z'), new Date('2026-06-01T09:30:00Z'), {
            recurrenceRule: 'FREQ=DAILY;COUNT=3',
            calendarId: 'work',
          }),
        ]}
      />,
    )

    expect(screen.getAllByText('Daily standup')).toHaveLength(2)
    expect(screen.getAllByText('Repeats')).toHaveLength(2)

    fireEvent.click(screen.getAllByRole('button', { name: /Daily standup/ })[0])
    expect(onEventClick).toHaveBeenCalledWith('daily-standup', new Date('2026-06-02T09:00:00Z'))
  })

  it('labels an event-zone badge with the event-zone time, not the display-zone time', () => {
    // 09:00-09:30 Europe/Berlin (CET, winter) is 08:00-08:30 UTC; the account displays UTC.
    renderWithIntl(
      <AgendaView
        mode="upcoming"
        currentDate={new Date('2026-12-01T06:00:00Z')}
        events={[
          makeEvent('berlin', 'Berlin sync', new Date('2026-12-01T08:00:00Z'), new Date('2026-12-01T08:30:00Z'), {
            timezone: 'Europe/Berlin',
          }),
        ]}
      />,
    )

    expect(screen.getByText('8:00 AM – 8:30 AM')).toBeInTheDocument()
    expect(screen.getByText('9:00 AM – 9:30 AM GMT+1')).toBeInTheDocument()
  })
})

describe('AgendaView floating events in another display zone (review fix: WEB-05)', () => {
  const originalTz = process.env.TZ
  afterEach(() => {
    process.env.TZ = originalTz
    prefs.defaultTimezone = 'UTC'
  })

  it('keeps a floating 00:15 event on its own day with a UTC browser and a Berlin display', () => {
    process.env.TZ = 'UTC'
    prefs.defaultTimezone = 'Europe/Berlin'
    // Floating values keep their wall clock as browser-local fields.
    renderWithIntl(
      <AgendaView
        currentDate={new Date(2026, 10, 27, 12)}
        events={[
          makeEvent('early', 'Early floating', new Date(2026, 10, 27, 0, 15), new Date(2026, 10, 27, 0, 45), { floating: true }),
          makeEvent('late', 'Late floating', new Date(2026, 10, 26, 23, 30), new Date(2026, 10, 26, 23, 50), { floating: true }),
          makeEvent('series', 'Floating series', new Date(2026, 10, 20, 0, 10), new Date(2026, 10, 20, 0, 20), {
            floating: true,
            recurrenceRule: 'FREQ=DAILY;COUNT=30',
          }),
        ]}
      />,
    )

    expect(screen.getByText('Early floating')).toBeInTheDocument()
    expect(screen.getByText('12:15 AM – 12:45 AM')).toBeInTheDocument()
    expect(screen.getByText('Floating series')).toBeInTheDocument()
    expect(screen.getByText('12:10 AM – 12:20 AM')).toBeInTheDocument()
    expect(screen.queryByText('Late floating')).not.toBeInTheDocument()
  })
})

describe('AgendaView upcoming dates of all-day events in any browser zone', () => {
  const originalTz = process.env.TZ
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ
    else process.env.TZ = originalTz
    prefs.defaultTimezone = 'UTC'
  })

  // An all-day event is a local calendar date: the browser's own midnight, whatever the calendar's zone is.
  it.each(['UTC', 'America/Los_Angeles', 'Pacific/Honolulu', 'Asia/Kolkata', 'Pacific/Kiritimati'])(
    'labels a 6 December all-day event Sun, Dec 6 in a %s browser with a Los Angeles calendar',
    (browserZone) => {
      process.env.TZ = browserZone
      prefs.defaultTimezone = 'America/Los_Angeles'
      renderWithIntl(
        <AgendaView
          mode="upcoming"
          currentDate={new Date(2026, 10, 30)}
          events={[
            makeEvent('all-day', 'All-day event', parseICalDateValue('20261206').date, parseICalDateValue('20261207').date, { allDay: true }),
            // 18:00 UTC is 10:00 on 8 December in Los Angeles, the calendar's zone, in every browser zone.
            makeEvent('timed', 'Timed event', new Date('2026-12-08T18:00:00Z'), new Date('2026-12-08T19:00:00Z')),
          ]}
        />,
      )

      expect(screen.getByText('Sun, Dec 6')).toBeInTheDocument()
      expect(screen.getByText('Tue, Dec 8')).toBeInTheDocument()
      expect(screen.getByText('10:00 AM – 11:00 AM')).toBeInTheDocument()
    },
  )
})

describe('AgendaView empty state', () => {
  it('points writers at the + button', () => {
    auth.canWrite = true
    renderWithIntl(<AgendaView currentDate={new Date('2026-06-01T12:00:00Z')} events={[]} />)

    expect(screen.getByText('No events today')).toBeInTheDocument()
    expect(screen.getByText(/Tap the \+ button/)).toBeInTheDocument()
  })

  it('drops the + button hint while the account is read-only', () => {
    auth.canWrite = false
    renderWithIntl(<AgendaView currentDate={new Date('2026-06-01T12:00:00Z')} events={[]} />)

    expect(screen.getByText('No events today')).toBeInTheDocument()
    expect(screen.getByText('Your schedule is clear.')).toBeInTheDocument()
    expect(screen.queryByText(/Tap the \+ button/)).not.toBeInTheDocument()
    auth.canWrite = true
  })
})

it('shows the entire custom span, excludes its end, and respects display-zone midnight', () => {
  prefs.defaultTimezone = 'America/New_York'
  const events = Array.from({ length: 8 }, (_, i) => makeEvent(
    String(i), `Event ${i}`, new Date(Date.UTC(2026, 5, i + 1, 9)), new Date(Date.UTC(2026, 5, i + 1, 10)),
  ))
  events.push(
    makeEvent('late', 'Late', new Date('2026-06-15T03:30Z'), new Date('2026-06-15T04:30Z')),
    makeEvent('next', 'Next span', new Date('2026-06-15T04:00Z'), new Date('2026-06-15T05:00Z')),
  )
  renderWithIntl(<AgendaView mode={14} currentDate={new Date(2026, 5, 1)} events={events} />)
  expect(screen.getByText('Event 7')).toBeVisible()
  expect(screen.getByText('Late')).toBeVisible()
  expect(screen.queryByText('Next span')).toBeNull()
  expect(screen.getByText('Sun, Jun 14')).toBeVisible()
})

it('orders a named agenda by displayed date, then puts all-day events first within that day', () => {
  prefs.defaultTimezone = 'America/New_York'
  const events = [
    makeEvent('day', 'All day', new Date(2026, 5, 15), new Date(2026, 5, 16), { allDay: true }),
    makeEvent('midnight', 'Midnight', new Date('2026-06-15T04:00Z'), new Date('2026-06-15T05:00Z')),
    makeEvent('late', 'Late', new Date('2026-06-15T03:30Z'), new Date('2026-06-15T03:45Z')),
  ]
  renderWithIntl(<AgendaView mode={2} currentDate={new Date(2026, 5, 14)} events={events} />)
  const rows = screen.getAllByRole('button')
  expect(rows[0]).toHaveTextContent('Late')
  expect(rows[0]).toHaveTextContent('Sun, Jun 14')
  expect(rows[1]).toHaveTextContent('All day')
  expect(rows[2]).toHaveTextContent('Midnight')
})

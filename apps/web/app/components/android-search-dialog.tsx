'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { requestLinkedItem } from '@/app/hooks/use-linked-item-selection'
import { useTaskStore } from '@/app/stores/use-task-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'
import { useContactStore, getFilteredContacts } from '@/app/stores/use-contact-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useConnectedCalendars } from '@/app/stores/connected-calendars'
import { useHostedEvents } from '@/app/stores/hosted-events'
import { useShownCalendars, useShownEventsOf } from '@/app/lib/birthday-calendar/shown'
import { foldForSearch, noteMatchesFoldedQuery } from '@/app/lib/note-search-fold'
import type { SearchPage } from './android-search'

type Scope = SearchPage | 'all'
type Available = Record<SearchPage, boolean>
type Match = { page: SearchPage; id: string; title: string }

function useMatches(scope: Scope, available: Available, text: string) {
  const tasks = useTaskStore(s => s.tasks)
  const taskLists = useTaskListStore(s => s.lists)
  const contacts = useContactStore(s => s.contacts)
  const addressBooks = useContactListStore(s => s.lists)
  const notes = useNoteStore(s => s.notes)
  const notebooks = useNotebookStore(s => s.lists)
  const calendars = useShownCalendars()
  const native = useCalendarStore(s => s.events)
  const bridge = useConnectedCalendars()
  const hosted = useHostedEvents()
  const events = useShownEventsOf(useMemo(() => [...native, ...bridge.events, ...hosted.events], [native, bridge, hosted]))
  const query = text.trim().toLowerCase()
  if (!query) return []
  const include = (page: SearchPage) => available[page] && (scope === 'all' || scope === page)
  const visible = (lists: { visible: boolean; id: string }[]) => new Set(lists.filter(l => l.visible).map(l => l.id))
  const matches = (item: { title: string; description?: string; location?: string; categories?: string[] }) =>
    [item.title, item.description, item.location, ...(item.categories ?? [])].some(value => value?.toLowerCase().includes(query))
  const rows: Match[] = []
  if (include('tasks')) {
    const ids = visible(taskLists)
    for (const task of tasks) if (ids.has(task.listId ?? 'default') && matches(task))
      rows.push({ page: 'tasks', id: task.id, title: task.title })
  }
  if (include('calendar')) {
    const lists = [...calendars, ...bridge.calendars, ...hosted.calendars]
    const ids = lists.length ? visible(lists) : new Set(['default'])
    for (const event of events) if (ids.has(event.calendarId ?? 'default') && matches(event))
      rows.push({ page: 'calendar', id: event.id, title: event.title })
  }
  if (include('contacts')) {
    const ids = visible(addressBooks)
    for (const contact of getFilteredContacts(contacts, query)) if (ids.has(contact.listId ?? 'default'))
      rows.push({ page: 'contacts', id: contact.id, title: contact.displayName })
  }
  if (include('notes')) {
    const ids = visible(notebooks)
    const needle = foldForSearch(query)
    for (const note of notes) if (note.notebookId && ids.has(note.notebookId) && needle && noteMatchesFoldedQuery(note, needle))
      rows.push({ page: 'notes', id: note.id, title: note.title })
  }
  return rows
}

export function AndroidSearchDialog({ current, available, allowAll, close, fingerprint }: {
  current: SearchPage | null; available: Available; allowAll: boolean; close: () => void; fingerprint: string
}) {
  const t = useTranslations('Navigation')
  const router = useRouter()
  const dialog = useRef<HTMLDialogElement>(null)
  // Consume the search history entry before opening another page or its editor.
  const selected = useRef<Match | null>(null)
  function dismiss() {
    dialog.current?.close()
    close()
  }
  useAndroidOverlayBack(true, () => {
    const row = selected.current
    dismiss()
    if (!row || !available[row.page] || !requestLinkedItem(row.page, row.id, fingerprint)) return
    if (row.page !== current) router.push('/' + row.page + '/')
  })
  const [all, setAll] = useState(false)
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(30)
  const more = useTranslations('SystemSync')
  const scope = (all && allowAll) || !current ? 'all' : current
  const rows = useMatches(scope, available, query)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return createPortal(
    <dialog ref={dialog} onCancel={dismiss} aria-label={t('searchItems')}
      className="mx-auto mt-3 max-h-[85dvh] w-[95%] max-w-lg rounded-2xl bg-[rgb(var(--background))] p-3 text-[rgb(var(--foreground))] backdrop:bg-black/50">
      <div className="flex items-center gap-1">
        <input type="text" role="searchbox" inputMode="search" autoFocus autoComplete="off" value={query} aria-label={t('searchItems')} placeholder={t('searchItems')}
          onChange={event => { setQuery(event.target.value); setLimit(30) }}
          className="min-h-11 min-w-0 flex-1 rounded-lg bg-[rgb(var(--surface))] px-3 text-base placeholder:text-[rgb(var(--muted))]" />
        <button type="button" aria-label={t('closeSearch')} className="grid h-11 w-11 place-items-center" onClick={dismiss}><X size={20} /></button>
      </div>
      {allowAll && <>
        {current && <div className="mt-2 flex gap-2">
          {([current, 'all'] as const).map(value => <button key={value} type="button" aria-pressed={scope === value}
            className="min-h-11 rounded-lg px-3 text-sm aria-pressed:bg-[rgb(var(--surface))] aria-pressed:text-[rgb(var(--primary-text))]"
            onClick={() => { setAll(value === 'all'); setLimit(30) }}>{t(value === 'all' ? 'searchAll' : value)}</button>)}
        </div>}
        {scope === 'all' && <p className="p-2 text-sm text-[rgb(var(--muted))]">{t('searchScope')}</p>}
      </>}
      {query.trim() && !rows.length && <p role="status" className="p-3 text-sm">{t('searchEmpty')}</p>}
      {rows.slice(0, limit).map(row => <button type="button" key={row.page + row.id}
        className="flex min-h-12 w-full items-center justify-between gap-2 rounded-lg px-2 text-left text-sm hover:bg-[rgb(var(--surface))]"
        onClick={() => {
          if (selected.current) return
          selected.current = row
          window.history.back()
        }}>
        <bdi className="truncate">{row.title || t('searchUntitled')}</bdi>
        {scope === 'all' && <span className="text-xs text-[rgb(var(--muted))]">{t(row.page)}</span>}
      </button>)}
      {rows.length > limit && <button className="min-h-11 w-full text-sm" onClick={() => setLimit(limit + 30)}>{more('more')}</button>}
    </dialog>, document.body)
}

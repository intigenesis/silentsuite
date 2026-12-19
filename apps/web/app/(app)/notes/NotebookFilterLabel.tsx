'use client'

import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useTranslations } from 'next-intl'
import type { Notebook } from '@/app/stores/use-notebook-store'

/** "Household", or "Household and 2 more": the first of the selection and how many follow. */
export function summarizeNotebooks(t: ReturnType<typeof useTranslations<'Notes'>>, notebooks: Notebook[]): string {
  const [first, ...rest] = notebooks
  if (!first) return ''
  return rest.length === 0 ? first.name : t('notebookSummary', { name: first.name, count: rest.length })
}

/** The colors of the first three of the selection. */
export function NotebookDots({ notebooks }: { notebooks: Notebook[] }) {
  return (
    <span className="flex shrink-0 items-center gap-0.5" aria-hidden="true">
      {notebooks.slice(0, 3).map((notebook) => (
        <span key={notebook.id} className="h-2 w-2 rounded-full" style={{ backgroundColor: notebook.color }} />
      ))}
    </span>
  )
}

/**
 * Above the note list at `md` and up, while notebooks are selected: which ones, and a way back to
 * all of them. Phones have the picker button in its place.
 */
export function NotebookFilterLabel({ notebooks, onClear }: {
  /** The selection, in the sidebar's order. */
  notebooks: Notebook[]
  onClear: () => void
}) {
  const t = useTranslations('Notes')
  const names = notebooks.map((notebook) => notebook.name).join(', ')
  return (
    <div
      role="group"
      aria-label={t('notebookFilterLabel')}
      title={names}
      // translate="no": a browser's page translation would send the names to its service.
      translate="no"
      className="mb-2 flex items-center gap-2 rounded-lg bg-[rgb(var(--primary))]/10 py-1 pl-3 pr-1 text-xs font-medium text-[rgb(var(--primary-text))] max-md:hidden"
    >
      <NotebookDots notebooks={notebooks} />
      <span aria-hidden="true" className="min-w-0 flex-1 truncate">{summarizeNotebooks(t, notebooks)}</span>
      <span className="sr-only">{names}</span>
      <button
        type="button"
        onClick={onClear}
        aria-label={t('showAllNotebooks')}
        title={t('showAllNotebooks')}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-[rgb(var(--primary))]/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}

/**
 * Says what the list shows when the selection changes. The phone picker is left to speak for
 * itself: its options and its button say what is selected, so changes made in it are silent.
 */
export function NotebookFilterStatus({ notebooks, pickerOpen }: { notebooks: Notebook[]; pickerOpen: boolean }) {
  const t = useTranslations('Notes')
  // Which notebooks, not their order: a new default or a rename reorders them and changes nothing listed.
  const key = notebooks.map((notebook) => notebook.id).sort().join('\n')
  const previousKey = useRef(key)
  const previousOpen = useRef(pickerOpen)
  const [message, setMessage] = useState('')
  useEffect(() => {
    // "Show all notebooks" in the picker clears and closes in one render.
    const fromPicker = pickerOpen || previousOpen.current
    previousOpen.current = pickerOpen
    if (previousKey.current === key) return
    previousKey.current = key
    if (fromPicker) setMessage('')
    else setMessage(key ? t('listNarrowedTo', { names: summarizeNotebooks(t, notebooks) }) : t('listShowsAll'))
  }, [key, pickerOpen, notebooks, t])
  return (
    // aria-live, not role="status": the editor's save status is the page's status.
    <p aria-live="polite" aria-atomic="true" data-testid="notebook-filter-status" className="sr-only" translate="no">{message}</p>
  )
}

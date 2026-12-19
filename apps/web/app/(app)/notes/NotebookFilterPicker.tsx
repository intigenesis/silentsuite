'use client'

import { useId, useRef } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, Layers } from 'lucide-react'
import { useTranslations } from 'next-intl'
import type { Notebook } from '@/app/stores/use-notebook-store'
import { NotebookDots, summarizeNotebooks } from './NotebookFilterLabel'
import { NotebookPicker } from './NotebookPicker'

// A notebook at its note limit can still be listed: the picker chooses what to show, not where to write.
const neverAtLimit = () => false

interface NotebookFilterPickerProps {
  /** The shown notebooks in the sidebar's order: the list's choices. */
  notebooks: Notebook[]
  /** The selection among them, in the same order. */
  selected: Notebook[]
  /** The starred notebook. */
  defaultId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onToggle: (notebookId: string) => void
  onClear: () => void
  /** Where focus goes when the sheet closes and the button is gone with the filter row. */
  onFocusLost: () => void
}

/**
 * Below `md`, the button above the note list that names what it shows and opens a sheet to
 * select one or several notebooks. The list follows each choice while the sheet stays open.
 */
export function NotebookFilterPicker({ notebooks, selected, defaultId, open, onOpenChange, onToggle, onClear, onFocusLost }: NotebookFilterPickerProps) {
  const t = useTranslations('Notes')
  const pickerId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const names = selected.length > 0 ? summarizeNotebooks(t, selected) : t('allNotebooks')

  // With one shown notebook and nothing selected there is no filter row to return to.
  const close = (selectedAfter = selected.length) => {
    // Collapsed on the page before focus returns: a screen reader reads the state as focus arrives.
    flushSync(() => onOpenChange(false))
    if (selectedAfter > 0 || notebooks.length > 1) buttonRef.current?.focus()
    // It takes no focus at `md` and up either, as after a phone was turned on its side.
    if (document.activeElement !== buttonRef.current) onFocusLost()
  }

  return (
    <>
      <button
        type="button"
        ref={buttonRef}
        onClick={() => onOpenChange(true)}
        aria-label={t('notebookFilterButton', { names })}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? pickerId : undefined}
        // translate="no": the button carries notebook names.
        translate="no"
        className="touch-target mb-2 w-full shrink-0 gap-2 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 text-left text-sm text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] md:hidden"
      >
        {selected.length > 0
          ? <NotebookDots notebooks={selected} />
          : <Layers className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />}
        <span className="min-w-0 flex-1 truncate">{names}</span>
        <ChevronDown className="h-4 w-4 shrink-0 text-[rgb(var(--muted))]" aria-hidden="true" />
      </button>
      {open && (
        <NotebookPicker
          id={pickerId}
          sheet
          heading={t('notebookFilterLabel')}
          notebooks={notebooks}
          atLimitFor={neverAtLimit}
          defaultId={defaultId}
          selectedIds={selected.map((notebook) => notebook.id)}
          onClearAll={() => {
            onClear()
            close(0)
          }}
          initialFocus="selected"
          openerRef={buttonRef}
          onChoose={onToggle}
          onClose={() => close()}
          onDismiss={() => onOpenChange(false)}
        />
      )}
    </>
  )
}

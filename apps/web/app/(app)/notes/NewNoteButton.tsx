'use client'

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import { flushSync } from 'react-dom'
import { ChevronDown, Plus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import type { Notebook } from '@/app/stores/use-notebook-store'
import { NotebookPicker } from './NotebookPicker'

// Tailwind's `md`: below it the list of notebooks is a bottom sheet, at it and up a popover.
const POPOVER_QUERY = '(min-width: 768px)'

const PART_CLASS = 'relative flex items-center justify-center gap-1.5 bg-emerald-700 py-1.5 text-sm font-medium text-white transition-colors max-md:min-h-[44px] max-md:gap-1 focus:outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 enabled:hover:bg-emerald-800'

interface NewNoteButtonProps {
  /** The main part, where focus goes when a row it was on is gone. */
  mainRef: Ref<HTMLButtonElement>
  /** A note can be created now, in New note's own target. */
  canCreate: boolean
  loading: boolean
  canWrite: boolean
  isOnline: boolean
  creating: boolean
  /** Where New note puts a note. */
  target: Notebook | undefined
  /** The shown, writable notebooks in the sidebar's order: the list's choices. */
  notebooks: Notebook[]
  atLimitFor: (notebookId: string) => boolean
  /** The starred notebook. */
  defaultId: string
  /** The offline banner, read out as part of the button's description while offline. */
  offlineNoticeId: string
  /** Creates in New note's own target. */
  onCreate: () => void
  onCreateIn: (notebookId: string) => void
  /** Where focus goes when the list closes and the notebook part cannot take it. */
  onFocusLost: () => void
  /** In the note's row on a phone: the "+" and the notebook part only, so the save state keeps its room. The name stays for screen readers. */
  compact?: boolean
}

/**
 * Wraps a New note that is drawn only part of the time and tells, as it unmounts, whether focus
 * was inside it. React's focus events bubble out of the open notebook list too, though that
 * list is a portal. The report is made while the nodes are still in the page, before a browser
 * drops focus from them.
 */
export function FocusReporter({ children, onUnmount }: { children: ReactNode; onUnmount: (hadFocus: boolean) => void }) {
  const inside = useRef(false)
  const report = useRef(onUnmount)
  useLayoutEffect(() => {
    report.current = onUnmount
  })
  useLayoutEffect(() => {
    const tracked = inside
    return () => report.current(tracked.current)
  }, [])
  return (
    // No box of its own: the wrapper only listens.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div className="contents" onFocus={() => { inside.current = true }} onBlur={() => { inside.current = false }}>
      {children}
    </div>
  )
}

/**
 * New note in two parts: one creates a note where New note's rule says, the other names that
 * notebook and opens a list of the writable ones, where a choice creates one note there.
 */
export function NewNoteButton({ mainRef, canCreate, loading, canWrite, isOnline, creating, target, notebooks, atLimitFor, defaultId, offlineNoticeId, onCreate, onCreateIn, onFocusLost, compact = false }: NewNoteButtonProps) {
  const t = useTranslations('Notes')
  const targetId = useId()
  const pickerId = useId()
  const openerRef = useRef<HTMLButtonElement>(null)
  // A create started from the list is running: a browser drops focus from the part it turns off.
  const refocusRef = useRef(false)
  const [picker, setPicker] = useState<{ sheet: boolean; initialFocus: 'selected' | 'last'; opened: number } | null>(null)
  const openedRef = useRef(0)

  // A note cannot be created without a subscription, so no target is promised then.
  const targetText = canWrite && target ? t('newNoteTarget', { name: target.name }) : null
  const describedBy = [targetText ? targetId : null, canWrite && !isOnline ? offlineNoticeId : null].filter(Boolean).join(' ') || undefined
  const offReason = !canWrite ? t('subscriptionRequired')
    : !isOnline ? t('newNoteOffline')
      : target && atLimitFor(target.id) ? t('noteLimitReached')
        : !target && !loading ? t('noWritableNotebook')
          : undefined

  // The notebook part: not there without a notebook it could offer, except while that is not yet known.
  const showPart = canWrite && (loading || target !== undefined)
  const partOff = loading || !isOnline || creating

  const focusOpener = () => {
    const opener = openerRef.current
    if (opener && !opener.disabled) {
      opener.focus()
      // A browser refuses to focus a button that is hidden, as the page header's is on a phone with a note open.
      if (document.activeElement !== opener) onFocusLost()
    } else onFocusLost()
  }
  const close = () => {
    // Collapsed on the page before focus returns: a screen reader reads the state as focus arrives.
    flushSync(() => setPicker(null))
    focusOpener()
  }
  const open = (initialFocus: 'selected' | 'last') => {
    const sheet = typeof window.matchMedia === 'function' && !window.matchMedia(POPOVER_QUERY).matches
    openedRef.current += 1
    setPicker({ sheet, initialFocus, opened: openedRef.current })
  }

  // A create, from here or from a notebook's row, closes the list.
  useEffect(() => {
    if (creating) setPicker(null)
  }, [creating])

  // After a create from the list, focus that ended up on nothing returns to the part. A note
  // that was made takes it on to its title.
  useEffect(() => {
    if (creating || !refocusRef.current) return
    refocusRef.current = false
    const active = document.activeElement
    if (active === null || active === document.body) focusOpener()
    // Only when a create ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [creating])

  // The list goes with the notebook part, and while notes load a choice would do nothing: either
  // way it closes, and its focus would be left on nothing.
  const listOpen = picker !== null
  useEffect(() => {
    if (!listOpen || (showPart && !loading)) return
    setPicker(null)
    onFocusLost()
  }, [listOpen, showPart, loading, onFocusLost])

  return (
    <div className="relative flex min-w-0 justify-end">
      <div role="group" aria-label={t('newNote')} className="flex min-w-0">
        <button
          type="button"
          ref={mainRef}
          onClick={() => {
            refocusRef.current = false
            onCreate()
          }}
          disabled={!canCreate}
          aria-describedby={describedBy}
          title={offReason}
          className={`${PART_CLASS} px-3 max-md:min-w-[44px] max-md:px-2 ${showPart ? 'rounded-l-lg' : 'rounded-lg'}`}
        >
          <Plus className="h-4 w-4 shrink-0" />
          {/* Below 360px the header has room for the "+" only; in the note's row on a phone so does the save state. The name stays. */}
          <span className={`whitespace-nowrap ${compact ? 'max-md:sr-only' : 'max-[359px]:sr-only'}`}>{t('newNote')}</span>
        </button>
        {showPart && (
          <button
            type="button"
            ref={openerRef}
            onClick={() => (picker ? close() : open('selected'))}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              event.preventDefault()
              open(event.key === 'ArrowDown' ? 'selected' : 'last')
            }}
            disabled={partOff}
            aria-label={!loading && target ? t('newNoteNotebookButton', { name: target.name }) : t('notebooks')}
            title={!isOnline ? offReason : loading ? undefined : target?.name}
            aria-haspopup="dialog"
            aria-expanded={picker !== null}
            aria-controls={picker ? pickerId : undefined}
            // translate="no": the button carries a notebook's name.
            translate="no"
            className={`${PART_CLASS} min-w-0 rounded-r-lg border-l border-white/25 px-2 max-md:min-w-[44px] max-md:px-1.5`}
          >
            {!loading && target && (
              <>
                <span className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-white" style={{ backgroundColor: target.color }} aria-hidden="true" />
                <span className="max-w-[10rem] truncate max-md:hidden">{target.name}</span>
              </>
            )}
            <ChevronDown className="h-4 w-4 shrink-0" />
          </button>
        )}
      </div>
      {/* The words the main part is described by; the notebook part shows the name. They sit at the
          left edge: at the right one their 1px box reaches past the header. */}
      {targetText && (
        <span id={targetId} className="sr-only left-0 top-0" translate="no">{targetText}</span>
      )}
      {picker && showPart && (
        <NotebookPicker
          key={picker.opened}
          id={pickerId}
          sheet={picker.sheet}
          heading={t('newNoteInHeading')}
          notebooks={notebooks}
          atLimitFor={atLimitFor}
          defaultId={defaultId}
          selectedId={target?.id}
          unavailable={!isOnline ? t('newNoteOffline') : undefined}
          initialFocus={picker.initialFocus}
          openerRef={openerRef}
          onChoose={(notebookId) => {
            close()
            refocusRef.current = true
            onCreateIn(notebookId)
          }}
          onClose={close}
          onDismiss={() => setPicker(null)}
        />
      )}
    </div>
  )
}

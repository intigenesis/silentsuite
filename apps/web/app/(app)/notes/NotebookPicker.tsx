'use client'

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Check, Star, X } from 'lucide-react'
import { useTranslations } from 'next-intl'
import type { Notebook } from '@/app/stores/use-notebook-store'
import { foldForSearch } from '@/app/lib/note-search-fold'

const SHEET_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
const FOCUS_RING = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]'

/**
 * Where a bottom sheet goes while an on-screen keyboard is up. The keyboard covers the page
 * without resizing it, so a sheet pinned to the bottom, shortened by a search, ends up behind it.
 */
function useKeyboardInset(sheet: boolean) {
  const [inset, setInset] = useState<{ bottom: number; maxHeight: number }>()

  useLayoutEffect(() => {
    const viewport = window.visualViewport
    if (!sheet || !viewport) return
    const update = () => {
      // A pinch zoom shrinks the visual viewport too; the sheet stays where it is then.
      const covered = Math.abs(viewport.scale - 1) < 0.01 ? window.innerHeight - viewport.height : 0
      setInset(covered > 1
        ? { bottom: Math.max(0, Math.round(covered - viewport.offsetTop)), maxHeight: Math.floor(viewport.height) }
        : undefined)
    }
    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)
    return () => {
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
      setInset(undefined)
    }
  }, [sheet])

  return inset
}

interface NotebookPickerProps {
  id: string
  /** A modal bottom sheet, for phones; otherwise a popover under the button that opened it. */
  sheet: boolean
  heading: string
  /** The notebooks to choose from, in the order they are listed. */
  notebooks: Notebook[]
  atLimitFor: (notebookId: string) => boolean
  /** The starred notebook. */
  defaultId: string
  /** One choice: the option marked as selected, which takes focus on open. */
  selectedId?: string
  /**
   * Several choices: the options marked as selected. Given, even empty, each option is a check
   * box that onChoose turns on or off, the sheet closes with Done, and focus opens on the first
   * selected one.
   */
  selectedIds?: readonly string[]
  /** Several choices: the button that deselects everything, off while nothing is selected. */
  onClearAll?: () => void
  /** Why nothing can be chosen right now; the options are off and this is shown. */
  unavailable?: string
  /** Where focus starts: on the selected notebook, or on the last one. */
  initialFocus: 'selected' | 'last'
  /** The button the list was opened from. A press or focus on it does not dismiss the popover. */
  openerRef: RefObject<HTMLElement | null>
  onChoose: (notebookId: string) => void
  /** Escape, Close, Done or the backdrop: the caller returns focus to the opener. */
  onClose: () => void
  /** A press or focus outside the popover: focus stays where the user put it. */
  onDismiss: () => void
}

/**
 * A searchable list of notebooks to choose one or several from: a find field and a listbox in a
 * dialog. Focus sits on the options themselves, so opening it raises no on-screen keyboard.
 */
export function NotebookPicker({ id, sheet, heading, notebooks, atLimitFor, defaultId, selectedId, selectedIds, onClearAll, unavailable, initialFocus, openerRef, onChoose, onClose, onDismiss }: NotebookPickerProps) {
  const t = useTranslations('Notes')
  const several = selectedIds !== undefined
  const isSelected = (notebookId: string) => (selectedIds ? selectedIds.includes(notebookId) : notebookId === selectedId)
  const headingId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const fieldRef = useRef<HTMLInputElement>(null)
  const optionRefs = useRef(new Map<string, HTMLDivElement>())
  const [query, setQuery] = useState('')
  const keyboardInset = useKeyboardInset(sheet)
  // The sticky heading row grows with large text or a long translation. A row that takes focus
  // stops below it by the row's real height, so the sheet's scroll padding follows it.
  const headingRowRef = useRef<HTMLDivElement>(null)
  const [headingRowHeight, setHeadingRowHeight] = useState<number | undefined>(undefined)
  // Pinned to the top while it leaves room for the list. At huge text sizes on a small screen it would fill the sheet.
  const sheetHeight = keyboardInset?.maxHeight ?? (typeof window === 'undefined' ? 0 : Math.round(window.innerHeight * 0.8))
  const pinned = headingRowHeight === undefined || headingRowHeight <= sheetHeight * 0.6
  useLayoutEffect(() => {
    const row = headingRowRef.current
    if (!sheet || !row) return
    // Rounded up: a fraction of a pixel under it would let a row's top edge sit under the heading.
    const measure = () => {
      const height = Math.ceil(row.getBoundingClientRect().height)
      setHeadingRowHeight(height > 0 ? height : undefined)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [sheet])
  const [activeId, setActiveId] = useState(() => (
    initialFocus === 'last'
      ? notebooks[notebooks.length - 1]?.id
      : notebooks.find((notebook) => isSelected(notebook.id))?.id ?? notebooks[0]?.id
  ))
  // The option focus was last on, to move focus on when that notebook leaves the list.
  const focusedIdRef = useRef<string | undefined>(undefined)

  // Accents, case and Unicode form are folded the same way on both sides.
  const needle = foldForSearch(query.trim())
  const matches = needle ? notebooks.filter((notebook) => foldForSearch(notebook.name).includes(needle)) : notebooks
  // One Tab stop in the list: the option last focused, or the first match once that one is filtered out.
  const tabStopId = matches.some((notebook) => notebook.id === activeId) ? activeId : matches[0]?.id

  const focusOption = (notebookId: string | undefined) => {
    const option = notebookId ? optionRefs.current.get(notebookId) : undefined
    if (!option) {
      fieldRef.current?.focus()
      return
    }
    option.focus()
    // Firefox leaves a partly hidden option where it is. jsdom has no scrollIntoView.
    option.scrollIntoView?.({ block: 'nearest' })
  }

  // A keyboard can leave the sheet too short to show a match under the field. Only the field
  // raises one here, and a list the user has dragged is left where they put it.
  const draggedRef = useRef(false)
  const firstMatchId = matches[0]?.id
  const keyboardHeight = keyboardInset?.maxHeight
  useLayoutEffect(() => {
    if (keyboardHeight === undefined) draggedRef.current = false
    if (keyboardHeight === undefined || firstMatchId === undefined) return
    if (draggedRef.current || document.activeElement !== fieldRef.current) return
    optionRefs.current.get(firstMatchId)?.scrollIntoView?.({ block: 'nearest' })
  }, [query, keyboardHeight, firstMatchId])

  useLayoutEffect(() => {
    focusOption(activeId)
    // Only on open: later moves are the user's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The list follows the store while open. A focused option that leaves takes focus with it.
  useLayoutEffect(() => {
    const focusedId = focusedIdRef.current
    if (!focusedId || matches.some((notebook) => notebook.id === focusedId)) return
    focusedIdRef.current = undefined
    const active = document.activeElement
    if (active === null || active === document.body) focusOption(matches[0]?.id)
  })

  // Read through refs, so the listeners below are added once.
  const closeRef = useRef(onClose)
  const dismissRef = useRef(onDismiss)
  useEffect(() => {
    closeRef.current = onClose
    dismissRef.current = onDismiss
  })

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // An Escape that cancels a composition is the input method's.
      if (event.defaultPrevented || event.isComposing) return
      // Another modal dialog over the sheet owns the keyboard, as with the notebooks sheet.
      if (Array.from(document.querySelectorAll('[aria-modal="true"]')).some((el) => el !== dialogRef.current)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
        return
      }
      const dialog = dialogRef.current
      if (!sheet || !dialog || event.key !== 'Tab') return
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(SHEET_FOCUSABLE)).filter((el) => el.tabIndex >= 0)
      if (focusable.length === 0) return
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement
      const inside = active instanceof Node && dialog.contains(active)
      if (!inside || (!event.shiftKey && active === last)) {
        event.preventDefault()
        first.focus()
      } else if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      }
    }
    // A popover closes once the user goes elsewhere; a sheet covers the page, so it cannot.
    function onElsewhere(event: Event) {
      const target = event.target
      if (!(target instanceof Node)) return
      if (dialogRef.current?.contains(target) || openerRef.current?.contains(target)) return
      dismissRef.current()
    }
    document.addEventListener('keydown', onKeyDown)
    if (!sheet) {
      document.addEventListener('pointerdown', onElsewhere)
      document.addEventListener('focusin', onElsewhere)
    }
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onElsewhere)
      document.removeEventListener('focusin', onElsewhere)
    }
  }, [sheet, openerRef])

  const choose = (notebookId: string) => {
    if (!unavailable && !atLimitFor(notebookId)) onChoose(notebookId)
  }

  const onOptionKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, index: number) => {
    // AltGr arrives as Ctrl+Alt on Windows and types a character.
    const altGraph = event.getModifierState('AltGraph')
    if (!altGraph && (event.ctrlKey || event.metaKey || event.altKey)) return
    const moveTo = event.key === 'ArrowDown' ? Math.min(index + 1, matches.length - 1)
      : event.key === 'ArrowUp' ? Math.max(index - 1, 0)
        : event.key === 'Home' ? 0
          : event.key === 'End' ? matches.length - 1
            : undefined
    if (moveTo !== undefined) {
      event.preventDefault()
      focusOption(matches[moveTo]?.id)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      // A held key carries on from the press that opened the list, and must choose nothing.
      if (!event.repeat) choose(matches[index]!.id)
    } else if (event.key === 'Dead' || event.key === 'Process') {
      // An accent or an input method composes in the field itself.
      fieldRef.current?.focus()
    } else if (event.key.length === 1) {
      event.preventDefault()
      setQuery((current) => current + event.key)
      fieldRef.current?.focus()
    }
  }

  const onFieldKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusOption(matches[0]?.id)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      // Only with something typed: Enter in an empty field would choose a notebook unasked.
      if (needle && matches[0] && !event.repeat) choose(matches[0].id)
    } else if (event.key === 'Escape') {
      // Before a search field's own Escape, which would only clear it.
      event.preventDefault()
      onClose()
    }
  }

  const panel = (
    <div
      ref={dialogRef}
      id={id}
      role="dialog"
      aria-modal={sheet ? 'true' : undefined}
      aria-labelledby={headingId}
      style={sheet && headingRowHeight !== undefined ? { ...keyboardInset, '--sheet-heading': `${pinned ? headingRowHeight : 0}px` } as CSSProperties : keyboardInset}
      onTouchMove={() => { draggedRef.current = true }}
      className={sheet
        ? 'fixed inset-x-0 bottom-0 z-[60] flex max-h-[80vh] scroll-pt-[var(--sheet-heading,3.25rem)] flex-col overflow-y-auto rounded-t-xl border-t border-[rgb(var(--border))] bg-[rgb(var(--background))] pb-[env(safe-area-inset-bottom)] shadow-2xl supports-[height:1dvh]:max-h-[80dvh]'
        : 'absolute right-0 top-full z-50 mt-1 flex max-h-[60vh] w-72 flex-col rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] text-left shadow-xl'}
    >
      {/* On a phone the sheet scrolls under the keyboard, so the heading, Show all and Done stay at its top.
          The row is at least 3.25rem and grows with the text; the sheet's scroll padding follows its measured height. */}
      <div ref={headingRowRef} className={`${sheet ? `${pinned ? 'sticky top-0 z-10 ' : ''}min-h-[3.25rem] bg-[rgb(var(--background))] ` : ''}flex shrink-0 flex-wrap items-center gap-x-2 px-3 pt-2`}>
        <h3 id={headingId} className="min-w-[8rem] flex-1 break-words text-sm font-semibold text-[rgb(var(--foreground))]">{heading}</h3>
        {/* Both buttons travel together: too wide for the heading's line, they move below it and never off the screen. */}
        {sheet && (
          <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2">
            {/* Always in its place: putting it in on the first tick moved every row under the next tap. */}
            {onClearAll && selectedIds && (
              <button
                type="button"
                onClick={() => { if (selectedIds.length > 0) onClearAll() }}
                // Not `disabled`: a notebook deleted elsewhere can turn this off while it has focus.
                aria-disabled={selectedIds.length === 0 ? 'true' : undefined}
                // The name starts with the words on the button, in every language, as speech control expects.
                aria-label={t('showAllNotebooksName')}
                className={`touch-target shrink-0 rounded-md px-3 text-sm font-medium text-[rgb(var(--primary-text))] aria-disabled:cursor-default aria-disabled:opacity-50 ${FOCUS_RING}`}
              >
                {t('showAllNotebooksShort')}
              </button>
            )}
            {several && (
              <button
                type="button"
                onClick={onClose}
                className={`touch-target shrink-0 rounded-md px-3 text-sm font-medium text-[rgb(var(--primary-text))] ${FOCUS_RING}`}
              >
                {t('notebookPickerDone')}
              </button>
            )}
            {!several && (
              <button
                type="button"
                onClick={onClose}
                aria-label={t('closeNotebookPicker')}
                className={`touch-target shrink-0 rounded-md text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] ${FOCUS_RING}`}
              >
                <X className="h-5 w-5" />
              </button>
            )}
          </div>
        )}
      </div>
      <div className="shrink-0 px-3 py-2">
        <input
          ref={fieldRef}
          type="search"
          value={query}
          onChange={(event) => {
            draggedRef.current = false
            setQuery(event.target.value)
          }}
          onKeyDown={onFieldKeyDown}
          aria-label={t('findNotebook')}
          placeholder={t('findNotebook')}
          // Notebook names are encrypted: nothing typed here goes to a spelling service.
          spellCheck={false}
          // Not in React's attribute types yet.
          {...{ writingsuggestions: 'false' }}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          data-gramm="false"
          className="w-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] px-3 py-1.5 text-sm max-md:min-h-[44px] max-md:text-base [@media(pointer:coarse)]:text-base text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] focus:border-transparent focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]"
        />
      </div>
      <div role="status" className="shrink-0 px-3 text-xs text-[rgb(var(--muted))]">
        {unavailable && <p className="pb-2">{unavailable}</p>}
        {matches.length === 0 && <p className="pb-2">{t('noNotebookMatches')}</p>}
      </div>
      {matches.length > 0 && (
        <div role="listbox" aria-label={t('notebooks')} aria-multiselectable={several ? 'true' : undefined} className={`overflow-y-auto p-1 ${sheet ? 'min-h-[3.25rem]' : 'min-h-0'}`}>
          {matches.map((notebook, index) => (
            <div
              key={notebook.id}
              ref={(element) => {
                if (element) optionRefs.current.set(notebook.id, element)
                else optionRefs.current.delete(notebook.id)
              }}
              role="option"
              aria-selected={isSelected(notebook.id)}
              aria-disabled={unavailable || atLimitFor(notebook.id) ? 'true' : undefined}
              tabIndex={notebook.id === tabStopId ? 0 : -1}
              onClick={() => choose(notebook.id)}
              onKeyDown={(event) => onOptionKeyDown(event, index)}
              onFocus={() => {
                focusedIdRef.current = notebook.id
                setActiveId(notebook.id)
              }}
              // translate="no": a browser's page translation would send the name to its service.
              translate="no"
              className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-[rgb(var(--foreground))] hover:bg-[rgb(var(--background))] max-md:min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))] aria-disabled:cursor-not-allowed aria-disabled:opacity-60 ${sheet ? 'hover:bg-[rgb(var(--surface))]' : ''}`}
            >
              <span
                className={`flex h-4 w-4 shrink-0 items-center justify-center ${!several ? ''
                  : isSelected(notebook.id) ? 'rounded border border-[rgb(var(--primary-strong))] bg-[rgb(var(--primary-strong))] text-white'
                    : 'rounded border border-[rgb(var(--muted))]'}`}
                aria-hidden="true"
              >
                {isSelected(notebook.id) && <Check className={several ? 'h-3 w-3' : 'h-4 w-4'} />}
              </span>
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: notebook.color }} aria-hidden="true" />
              <span className="min-w-0 flex-1 break-words">
                {notebook.name}
                {atLimitFor(notebook.id) && <span className="block text-xs">{t('noteLimitReached')}</span>}
              </span>
              {notebook.id === defaultId && (
                <>
                  <Star className="h-3 w-3 shrink-0 fill-current text-amber-800 dark:text-amber-400" aria-hidden="true" />
                  <span className="sr-only">{t('defaultNotebook')}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )

  if (!sheet) return panel
  // In the body, so the sheet paints above the bottom nav.
  return createPortal(
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" onClick={onClose} aria-hidden="true" data-picker-backdrop />
      {panel}
    </>,
    document.body,
  )
}

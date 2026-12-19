'use client'

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type Ref, type ReactNode } from 'react'
import { MoreHorizontal } from 'lucide-react'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'

/** One thing the "..." menu does for the open note. */
export interface NoteAction {
  id: string
  label: string
  icon?: ReactNode
  /** Runs when the item is chosen; the menu has closed by then. Not used with `href`. */
  onSelect?: () => void
  /** The item is a link, as the Free plan's "Compare plans" is. */
  href?: string
  /** A small word after the label, as "Premium". */
  tag?: string
  /** A second, muted line under the label. */
  description?: string
  /** Shown but not usable now. It stays reachable by arrow keys so a screen reader can read it. */
  disabled?: boolean
  /** Shown but never usable here (the Android and iOS apps have no plans page): the menu does not count it as an action. */
  unavailable?: boolean
  danger?: boolean
  /** A line above the item, between groups. */
  separatorBefore?: boolean
}

const ITEM_CLASS = 'flex w-full items-center gap-2 px-3 py-2 text-left text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))] max-md:min-h-[44px]'

/**
 * The note's one menu of actions. The button is a touch target of its own and the menu is a short
 * list of `menuitem`s: arrow keys move, Escape closes (also from the button), Tab and Shift+Tab
 * close (Shift+Tab leaves focus on the button), a press outside closes. The page owns
 * the dialogs the items open, so they outlive this component when a resize moves it between the
 * bar and the row; they send focus back to `buttonRef`.
 */
export function NoteActionsMenu({ actions, label, disabled, buttonRef, className = '' }: {
  actions: NoteAction[]
  /** The button's name, "Note actions". */
  label: string
  /** The note is moving or being copied: the button is turned off. */
  disabled: boolean
  buttonRef: Ref<HTMLButtonElement>
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const ownButton = useRef<HTMLButtonElement | null>(null)
  const itemRefs = useRef<(HTMLElement | null)[]>([])
  const firstFocus = useRef<'first' | 'last'>('first')

  // Stable, so the caller's ref hears of the button only when it mounts and unmounts.
  const setButton = useCallback((node: HTMLButtonElement | null) => {
    ownButton.current = node
    if (typeof buttonRef === 'function') buttonRef(node)
    else if (buttonRef) (buttonRef as { current: HTMLButtonElement | null }).current = node
  }, [buttonRef])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    const items = itemRefs.current.filter(Boolean) as HTMLElement[]
    ;(firstFocus.current === 'last' ? items[items.length - 1] : items[0])?.focus()
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [open])

  // The page can remove the focused item while the menu is open (Delete note leaves when the
  // notebook turns read-only), and focus then falls to the page, so arrows and Escape reach nothing.
  // Focus goes to the first item that is left, or the button when none is, which closes the menu.
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    // Focus is on a control (in the menu, or elsewhere after the user moved on): nothing was lost.
    if (active && active !== document.body) return
    const items = itemRefs.current.filter(Boolean) as HTMLElement[]
    if (items.length > 0) {
      items[0]?.focus()
    } else {
      setOpen(false)
      ownButton.current?.focus()
    }
  }, [open, actions])

  // A move or copy that starts while the menu is open closes it, so a choice cannot land mid-move.
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  const close = () => {
    setOpen(false)
    ownButton.current?.focus()
  }

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    // Focus can be on the button while the menu is open (Shift+Tab from an item, or a click on it).
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    firstFocus.current = event.key === 'ArrowDown' ? 'first' : 'last'
    setOpen(true)
  }

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = itemRefs.current.filter(Boolean) as HTMLElement[]
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'ArrowDown') items[(index + 1) % items.length]?.focus()
    else if (event.key === 'ArrowUp') items[(index - 1 + items.length) % items.length]?.focus()
    else if (event.key === 'Home') items[0]?.focus()
    else if (event.key === 'End') items[items.length - 1]?.focus()
    else if (event.key === 'Escape') close()
    // The items are out of the Tab order, so Shift+Tab would land on the button inside this wrapper
    // and leave the menu open. It closes the menu and puts focus on the button. Tab goes on to the
    // next control, which closes the menu through onBlur.
    else if (event.key === 'Tab' && event.shiftKey) close()
    else return
    event.preventDefault()
  }

  itemRefs.current = []

  return (
    <div
      ref={rootRef}
      className="relative flex shrink-0 items-center"
      // Focus moving to something outside (Tab or Shift+Tab) closes the menu. A blur with no new
      // target (Safari does not focus a clicked button) is left to the outside-press handler.
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null
        if (next && !event.currentTarget.contains(next)) setOpen(false)
      }}
    >
      <button
        ref={setButton}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          firstFocus.current = 'first'
          setOpen((current) => !current)
        }}
        onKeyDown={onButtonKeyDown}
        className={`touch-target rounded-lg border border-[rgb(var(--border))] px-2 text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--primary-text))] disabled:opacity-60 ${open ? 'border-emerald-500/40 bg-emerald-500/10' : ''} ${className}`}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 top-full z-[100] mt-1 w-60 max-w-[calc(100vw-1.5rem)] rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
        >
          {actions.map((action, index) => {
            const tone = action.danger
              ? 'text-red-500 hover:bg-red-500/10 focus:bg-red-500/10 dark:text-red-400'
              : 'text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))]'
            const body = (
              <>
                {action.icon}
                <span className="min-w-0 flex-1">
                  <span className="block">{action.label}{action.tag && (
                    <> <span className="ml-1 rounded-full border border-[rgb(var(--border))] px-1.5 text-xs text-[rgb(var(--muted))]">{action.tag}</span></>
                  )}</span>
                  {action.description && <span className="block text-xs text-[rgb(var(--muted))]">{action.description}</span>}
                </span>
              </>
            )
            return (
              <div key={action.id}>
                {action.separatorBefore && index > 0 && <div role="separator" className="my-1 border-t border-[rgb(var(--border))]" />}
                {action.href && !action.disabled ? (
                  <DesktopBrowserLink
                    href={action.href}
                    role="menuitem"
                    tabIndex={-1}
                    ref={(node: HTMLAnchorElement | null) => { itemRefs.current[index] = node }}
                    onClick={() => setOpen(false)}
                    className={`${ITEM_CLASS} ${tone}`}
                  >
                    {body}
                  </DesktopBrowserLink>
                ) : (
                  <button
                    ref={(node) => { itemRefs.current[index] = node }}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    aria-disabled={action.disabled || undefined}
                    onClick={() => {
                      if (action.disabled) return
                      setOpen(false)
                      action.onSelect?.()
                    }}
                    className={`${ITEM_CLASS} ${action.disabled ? 'cursor-not-allowed opacity-60' : ''} ${tone}`}
                  >
                    {body}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

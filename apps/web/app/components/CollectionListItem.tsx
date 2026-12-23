'use client'

import { useCallback, useEffect, useRef, useState, useId } from 'react'
import { Eye, EyeOff, ListMinus, ListPlus, MoreHorizontal, Palette, Pencil, Plus, Star, Trash2 } from 'lucide-react'
import { useTranslations } from 'next-intl'

interface CollectionListItemProps {
  name: string
  color: string
  visible: boolean
  isDefault: boolean
  canDelete: boolean
  /** False on a shared collection this user does not administer: only an admin may delete it. */
  isAdmin?: boolean
  itemLabel: string
  /**
   * Selects the translated "can't delete" hints, which need the collection's own grammar
   * (German gender, for example). Without it the hints insert `itemLabel` into a generic sentence.
   */
  kind?: 'calendar' | 'tasks' | 'contacts' | 'notes'
  defaultLabel: string
  deleteLabel: string
  /** Number of items in the collection, shown after the name; omitted while unknown. */
  count?: number
  /** Screen-reader text for the count, e.g. "12 contacts". */
  countLabel?: string
  /** Extra classes for the rename field. Absent for Calendar, Contacts and Tasks, which keep the base size. */
  renameInputClassName?: string
  /**
   * Notes only: the rename field takes the note title field's writing-aid settings. Absent for
   * Calendar, Contacts and Tasks, whose rename field keeps the browser defaults.
   */
  renameWritingAidsOff?: boolean
  /**
   * Notes only: a button before the actions button that starts a new item in this collection.
   * null keeps its room on a row that cannot take one, so the counts line up. Absent for
   * Calendar, Contacts and Tasks, whose rows keep their width.
   */
  newItem?: { label: string; disabled: boolean; onClick: () => void } | null
  /**
   * Notes only: the name narrows the list to this collection instead of hiding it. A click or
   * Enter calls onSelect(false), with Ctrl or Cmd onSelect(true) to add or remove it. The color
   * square still hides and shows. Absent for Calendar, Contacts and Tasks, whose rows stay as
   * they were.
   */
  selection?: {
    selected: boolean
    onSelect: (additive: boolean) => void
    addLabel: string
    removeLabel: string
    hideLabel: string
    showLabel: string
  }
  onToggleVisibility: () => void
  onRename: (name: string) => void
  onSetDefault: () => void
  onColorChange: (color: string) => void
  onDelete: () => void
}

/** The longest gap between two clicks that still count as one double-click on a name. */
const DOUBLE_CLICK_MS = 600

/**
 * The note title field's writing-aid settings (NoteTitleField.tsx). writingsuggestions is not in
 * React's attribute types yet, so it goes in through a spread.
 */
const WRITING_AIDS_OFF = { spellCheck: false, writingsuggestions: 'false', autoComplete: 'off', 'data-gramm': 'false' } as const

export function CollectionListItem({
  name,
  color,
  visible,
  isDefault,
  canDelete: canDeleteList,
  isAdmin = true,
  itemLabel,
  kind,
  defaultLabel,
  deleteLabel,
  count,
  countLabel,
  renameInputClassName,
  renameWritingAidsOff,
  newItem,
  selection,
  onToggleVisibility,
  onRename,
  onSetDefault,
  onColorChange,
  onDelete,
}: CollectionListItemProps) {
  const t = useTranslations('SharedCollections')
  const canDelete = canDeleteList && isAdmin
  const [menuOpen, setMenuOpen] = useState(false)
  const [isRenaming, setIsRenaming] = useState(false)
  const [draftName, setDraftName] = useState(name)
  const rowRef = useRef<HTMLDivElement>(null)
  const lastPlainClickAt = useRef(0)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const colorInputRef = useRef<HTMLInputElement>(null)
  // Set when Enter or Escape ends a rename, so focus goes to the actions button once the field is gone.
  const restoreFocusAfterRename = useRef(false)

  useEffect(() => {
    if (!isRenaming) setDraftName(name)
  }, [isRenaming, name])

  useEffect(() => {
    if (isRenaming) {
      nameInputRef.current?.focus()
      nameInputRef.current?.select()
    } else if (restoreFocusAfterRename.current) {
      // The field unmounted with focus, which would drop to the page. Focusing after the unmount, not
      // in the key handler, keeps the field's blur from running finishRename a second time.
      restoreFocusAfterRename.current = false
      menuButtonRef.current?.focus()
    }
  }, [isRenaming])

  useEffect(() => {
    if (!menuOpen) return

    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node
      // The blank space beside the menu on a phone is in the row, but a tap there closes it too.
      if (!rowRef.current?.contains(target) || target === menuRef.current?.parentElement) {
        setMenuOpen(false)
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenuOpen(false)
        menuButtonRef.current?.focus()
      }
    }

    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    const focusFirstItem = () => {
      // The sidebar and the phone sheet scroll their lists, so a menu on a low row can open
      // below the visible area. Focusing the first item alone would bring only that item in.
      // Then the row's actions button, so the row wins when row and menu do not both fit.
      menuRef.current?.scrollIntoView?.({ block: 'nearest' })
      menuButtonRef.current?.scrollIntoView?.({ block: 'nearest' })
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    }
    const frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(focusFirstItem)
      : window.setTimeout(focusFirstItem, 0)

    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      else window.clearTimeout(frame)
    }
  }, [menuOpen])

  const finishRename = useCallback(() => {
    const trimmed = draftName.trim()
    setIsRenaming(false)
    if (trimmed && trimmed !== name) {
      onRename(trimmed)
    } else {
      setDraftName(name)
    }
  }, [draftName, name, onRename])

  const cancelRename = useCallback(() => {
    setDraftName(name)
    setIsRenaming(false)
  }, [name])

  const startRename = useCallback(() => {
    setDraftName(name)
    setIsRenaming(true)
    setMenuOpen(false)
  }, [name])

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
    if (buttons.length === 0) return
    const currentIndex = buttons.findIndex((button) => button === document.activeElement)
    const nextIndex = event.key === 'ArrowDown'
      ? (currentIndex + 1) % buttons.length
      : (currentIndex - 1 + buttons.length) % buttons.length
    buttons[nextIndex]?.focus()
  }, [])

  const selected = selection?.selected === true
  const hiddenHintId = useId()
  // From the menu: run it, close, and give focus back to the button that opened it.
  const chooseMenuItem = (action: () => void) => {
    menuButtonRef.current?.focus()
    setMenuOpen(false)
    action()
  }

  return (
    <div
      ref={rowRef}
      // The menu closes when focus moves to an element outside the row, as on Tab out. A blur
      // with no new focus (the window lost it, as when the color dialog opens) keeps it open,
      // or the color input would unmount before its change arrives.
      onBlur={(event) => {
        const next = event.relatedTarget
        if (menuOpen && next instanceof Node && !rowRef.current?.contains(next)) setMenuOpen(false)
      }}
      // The bar marks a selected row by more than its tint.
      // An open menu tints its row, in a gray that shows on the sheet and on the sidebar. No hover
      // color then: the pointer that opened the menu is still on the row and would hide the tint.
      // Below md the row wraps, so the menu takes its own line.
      className={`relative flex items-center gap-2 rounded px-1 py-1 transition-colors max-md:flex-wrap max-md:gap-y-0 ${
        selected
          ? "bg-[rgb(var(--primary))]/10 border-l-[3px] border-[rgb(var(--primary-text))] pl-px"
          : menuOpen
            ? 'bg-[rgb(var(--border))]/[var(--open-row-alpha)]'
            : 'hover:bg-[rgb(var(--background))]'
      }`}
    >
      <button
        type="button"
        onClick={onToggleVisibility}
        // With a selection the name is the row's Tab stop; the menu hides and shows by keyboard.
        tabIndex={selection ? -1 : undefined}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded max-md:min-h-[44px] max-md:min-w-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
        aria-label={visible ? t('hide', { name }) : t('show', { name })}
      >
        <span
          className="h-3 w-3 rounded-sm"
          style={{
            backgroundColor: visible ? color : 'transparent',
            border: visible ? 'none' : `2px solid ${color}`,
          }}
        />
      </button>

      <div className="min-w-0 flex-1">
        {isRenaming ? (
          <input
            ref={nameInputRef}
            type="text"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onBlur={finishRename}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                // Chromium and Firefox send the Enter keypress to whatever holds focus once keydown is
                // done, so without this it would press the actions button the focus just moved to.
                event.preventDefault()
                restoreFocusAfterRename.current = true
                finishRename()
              }
              if (event.key === 'Escape') {
                restoreFocusAfterRename.current = true
                cancelRename()
              }
            }}
            aria-label={t('renameNamed', { name })}
            {...(renameWritingAidsOff ? WRITING_AIDS_OFF : {})}
            className={`-mx-1 -my-0.5 w-[calc(100%+0.5rem)] rounded bg-transparent px-1 py-0.5 text-xs text-[rgb(var(--foreground))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]${
              renameInputClassName ? ` ${renameInputClassName}` : ''
            }`}
          />
        ) : (
          // Without a selection, out of the Tab order: the swatch before it does the same and
          // names the action, so the toggle is one Tab stop, not two. A pointer click on the name
          // still works.
          <button
            type="button"
            onClick={selection ? (event) => {
              const additive = event.ctrlKey || event.metaKey
              // The second click of a double-click on this name repeats a plain choice, which on the
              // only selected name would clear it again. A keyboard press has detail 0, and a tap on
              // the next row is not a second click of this one.
              const now = Date.now()
              const repeated = !additive && event.detail > 1 && now - lastPlainClickAt.current < DOUBLE_CLICK_MS
              if (!additive) lastPlainClickAt.current = now
              if (repeated) return
              selection.onSelect(additive)
            } : onToggleVisibility}
            onKeyDown={selection ? (event) => {
              // Browsers do not agree on the modifiers of the click Enter makes, so take the key.
              if (event.key !== 'Enter') return
              // A held key must not choose over and over: the browser repeats the click of a plain Enter.
              if (event.repeat) event.preventDefault()
              if (!(event.ctrlKey || event.metaKey)) return
              event.preventDefault()
              if (!event.repeat) selection.onSelect(true)
            } : undefined}
            tabIndex={selection ? undefined : -1}
            aria-pressed={selection ? selected : undefined}
            // The square is out of the Tab order, so a hidden one also says "Show" on its name.
            aria-describedby={selection && !visible ? hiddenHintId : undefined}
            className={`block min-w-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]${
              // The inset gives the ring room around the name; the matching negative margin keeps the name where it was.
              selection ? ' -mx-1 -my-0.5 w-[calc(100%+0.5rem)] rounded px-1 py-0.5 max-md:flex max-md:min-h-[44px] max-md:items-center' : ' w-full'
            }`}
          >
            <span className={`flex min-w-0 items-baseline gap-1.5${selection ? ' w-full' : ''}`}>
              <span className={`truncate text-xs ${
                selected ? 'font-medium text-[rgb(var(--primary-text))]'
                  : visible ? 'text-[rgb(var(--foreground))]' : 'text-[rgb(var(--muted))]'
              }`}>
                {name}
              </span>
              {count !== undefined && (
                <span className="ml-auto shrink-0 text-[10px] tabular-nums text-[rgb(var(--muted))]">
                  <span aria-hidden="true">{count}</span>
                  <span className="sr-only">{`, ${countLabel ?? count}`}</span>
                </span>
              )}
            </span>
          </button>
        )}
        {selection && !visible && <span id={hiddenHintId} hidden>{t('show', { name })}</span>}
      </div>

      {/*
        Fixed width, so the names have the same room on every row but the default one. From md up the
        two 24 px buttons and their 4 px gap take 52 px, which the 56 px box holds; the default star needs
        16 px more, so only that row gets the wider box and its name truncates 16 px sooner. A row with no New
        note button (read-only), and Calendar, Contacts and Tasks, have one button: star, gap and button make
        40 px.
      */}
      <div
        className={`flex ${
          newItem === undefined ? 'w-10' : isDefault && newItem ? 'w-14 md:w-[4.5rem]' : 'w-14'
        } shrink-0 items-center justify-end gap-0.5 md:gap-1 max-md:w-auto`}
      >
        {isDefault && (
          <Star
            className="h-3 w-3 fill-current text-amber-800 dark:text-amber-400"
            aria-label={defaultLabel}
          />
        )}
        {newItem && (
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false)
              newItem.onClick()
            }}
            disabled={newItem.disabled}
            className="rounded p-0.5 md:-my-0.5 md:flex md:h-6 md:w-6 md:items-center md:justify-center max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-[rgb(var(--muted))]"
            aria-label={newItem.label}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          ref={menuButtonRef}
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          onKeyDown={(event) => {
            // A held Enter that ended a rename keeps repeating into this button, which would open the
            // menu and then pick its first item. Only the first keydown of a press may activate it.
            if (event.key === 'Enter' && event.repeat) event.preventDefault()
          }}
          className="rounded p-0.5 md:-my-0.5 md:flex md:h-6 md:w-6 md:items-center md:justify-center max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--focus-ring))]"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={t('openActions', { name })}
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </div>

      {menuOpen && (
        // Below md the menu is in the row's flow, on a full line of its own under the controls.
        <div className="flex basis-full justify-end md:contents">
          <div
            ref={menuRef}
            role="menu"
            onKeyDown={handleMenuKeyDown}
            className="z-[120] mt-1 w-44 md:absolute md:right-0 md:top-full rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] py-1 shadow-lg"
          >
            <button
              type="button"
              role="menuitem"
              onClick={startRename}
              className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
            >
              <Pencil className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
              {t('rename')}
            </button>
            {selection && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => chooseMenuItem(() => selection.onSelect(true))}
                  className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
                >
                  {selected
                    ? <ListMinus className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
                    : <ListPlus className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />}
                  {selected ? selection.removeLabel : selection.addLabel}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => chooseMenuItem(onToggleVisibility)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
                >
                  {visible
                    ? <EyeOff className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
                    : <Eye className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />}
                  {visible ? selection.hideLabel : selection.showLabel}
                </button>
              </>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onSetDefault()
                setMenuOpen(false)
                menuButtonRef.current?.focus()
              }}
              disabled={isDefault}
              className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))] disabled:cursor-default disabled:text-[rgb(var(--muted))]"
            >
              <Star className={`h-3.5 w-3.5 ${isDefault ? 'fill-current text-amber-800 dark:text-amber-400' : 'text-[rgb(var(--muted))]'}`} />
              {isDefault ? defaultLabel : t('setDefault')}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => colorInputRef.current?.click()}
              className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
            >
              <Palette className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
              {t('changeColor')}
            </button>
            <input
              ref={colorInputRef}
              type="color"
              value={color}
              onChange={(event) => {
                onColorChange(event.target.value)
                setMenuOpen(false)
                menuButtonRef.current?.focus()
              }}
              className="sr-only"
              // Opened by Change color; as a Tab stop of its own it showed no focus.
              tabIndex={-1}
              aria-label={t('changeColorNamed', { name })}
            />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (!canDelete) return
                menuButtonRef.current?.focus()
                setMenuOpen(false)
                onDelete()
              }}
              disabled={!canDelete}
              className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-red-500 hover:bg-red-500/10 focus:bg-red-500/10 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))] disabled:cursor-not-allowed disabled:text-[rgb(var(--muted))] disabled:hover:bg-transparent"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {deleteLabel}
            </button>
            {!canDelete && (
              <p className="px-3 pt-0.5 text-[10px] text-[rgb(var(--muted))]">
                {isAdmin
                  ? t('createAnotherBeforeDeleting', { kind: kind ?? 'other', type: itemLabel })
                  : t('adminOnlyDelete', { kind: kind ?? 'other', type: itemLabel })}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

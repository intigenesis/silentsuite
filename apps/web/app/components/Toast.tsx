'use client'

import { useEffect, useState, useCallback, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { AlertCircle, AlertTriangle, CheckCircle, X } from 'lucide-react'
import { useToastStore, type ToastMessage } from '@/app/stores/use-toast-store'

const TOAST_DURATION = 5000

const variantStyles: Record<ToastMessage['variant'], string> = {
  error: 'border-rose-500/30 text-rose-200',
  warning: 'border-amber-500/30 text-amber-200',
  success: 'border-success-500/30 text-success-200',
}

const variantIcons: Record<ToastMessage['variant'], typeof AlertCircle> = {
  error: AlertCircle,
  warning: AlertTriangle,
  success: CheckCircle,
}

const iconStyles: Record<ToastMessage['variant'], string> = {
  error: 'text-rose-400',
  warning: 'text-amber-400',
  success: 'text-success-300',
}

// Stores outside React raise these toasts with their English text, which tests and callers
// match on. They are translated here, where they are shown; any other message passes through.
const STORE_MESSAGE_KEYS: Record<string, string> = {
  'Failed to save task. Please try again.': 'taskSaveFailed',
  'Failed to delete task. Please try again.': 'taskDeleteFailed',
  'Connect to the internet to change Favorites.': 'favoritesOffline',
  'Failed to update favorite. Please try again.': 'favoriteUpdateFailed',
  'Failed to save contact. Please try again.': 'contactSaveFailed',
  'Failed to delete contact. Please try again.': 'contactDeleteFailed',
  'Sync failed. Check your connection.': 'syncFailedCheckConnection',
  'Sync failed. Retrying...': 'syncFailedRetrying',
  'Failed to save event. Please try again.': 'eventSaveFailed',
  'Failed to delete event. Please try again.': 'eventDeleteFailed',
  "This data hasn't finished loading yet. Retry sync, then try again.": 'dataNotLoaded',
  'The Birthdays calendar is managed in Settings and can\u2019t be cleared or deleted here.': 'birthdaysCalendarManaged',
  // Notes. The first group is raised from the Notes stores with the catalog's own English. The
  // second is still raised by shared code that does not know the reason, so the English it
  // raises is shown reworded: these never end in "try again" for a failure that has a reason.
  'Note not saved: the server did not confirm the change. Your text is still here.': 'noteSaveFailed',
  'Note not deleted: the delete could not be completed. The note is still in your list.': 'noteDeleteFailed',
  'Note not moved: the server did not confirm the move, or the note changed since this page loaded it. Move it again after sync finishes.': 'noteMoveFailed',
  'Note not moved: some of its details could not be read. It stays in its notebook, unchanged.': 'noteMoveMetaUnreadable',
  'Note not moved: it changed since this page loaded it. It stays in its notebook. Move it again after sync finishes.': 'noteMoveSourceChanged',
  'Note not moved: another app changed it into an item that is not a note. It stays in its notebook, unchanged.': 'noteMoveNotANote',
  'Note not moved: its latest text is not saved yet.': 'noteMoveTextNotSaved',
  'Note not deleted: its latest text is not saved yet.': 'noteDeleteTextNotSaved',
  'Notebook not created: the server did not confirm it.': 'notebookCreateFailed',
  'Failed to save note. Please try again.': 'noteSaveFailed',
  'Failed to delete note. Please try again.': 'noteDeleteFailed',
  'Failed to save note for offline sync. Please try again.': 'noteSaveOfflineFailed',
  'Failed to delete note for offline sync. Please try again.': 'noteDeleteOfflineFailed',
  'Failed to move note. Please try again.': 'noteMoveFailed',
  'Failed to create notebook. Please try again.': 'notebookCreateFailed',
}

// Collection messages name the collection or item type, and some carry counts, so they are
// matched by pattern. Each capture fills the named ICU argument; `kind` uses the collection
// type keys the catalogs select on.
const COLLECTION = '(calendar|task list|address book|notebook)'
const ITEMS = '(events|tasks|contacts|notes)'
const KINDS: Record<string, string> = {
  calendar: 'calendar', 'task list': 'tasks', 'address book': 'contacts', notebook: 'notes',
  events: 'calendar', tasks: 'tasks', contacts: 'contacts', notes: 'notes',
}
const STORE_MESSAGE_PATTERNS: [RegExp, string, string[]][] = [
  [new RegExp(`^Failed to create ${COLLECTION}\\. Please try again\\.$`), 'collectionCreateFailed', ['kind']],
  [new RegExp(`^Failed to delete ${COLLECTION}\\. Please try again\\.$`), 'collectionDeleteFailed', ['kind']],
  [new RegExp(`^Create another ${COLLECTION} before deleting this one\\.$`), 'collectionDeleteLastRefused', ['kind']],
  [new RegExp(`^Only an admin of this shared ${COLLECTION} can delete it\\.$`), 'collectionDeleteAdminOnly', ['kind']],
  [new RegExp(`^Deleted (\\d+) of (\\d+) ${ITEMS}\\. Please try again to delete the rest\\.$`), 'collectionItemsPartlyDeleted', ['deleted', 'total', 'kind']],
  [new RegExp(`^Failed to delete ${ITEMS}\\. Please try again\\.$`), 'collectionItemsDeleteFailed', ['kind']],
  [new RegExp(`^Move not confirmed: the (?:event|task|contact|note) may be in both ${COLLECTION}s\\. Check after the next sync\\.$`), 'itemMoveUnconfirmed', ['kind']],
]

function translateStoreMessage(message: string, t: (key: string, values?: Record<string, string | number>) => string): string {
  // Own keys only: a message such as "constructor" must not hit Object.prototype.
  if (Object.hasOwn(STORE_MESSAGE_KEYS, message)) return t(STORE_MESSAGE_KEYS[message])
  for (const [pattern, key, names] of STORE_MESSAGE_PATTERNS) {
    const match = pattern.exec(message)
    if (!match) continue
    const values: Record<string, string | number> = {}
    names.forEach((name, i) => {
      values[name] = name === 'kind' ? KINDS[match[i + 1]] : Number(match[i + 1])
    })
    return t(key, values)
  }
  return message
}

function ToastItem({ toast }: { toast: ToastMessage }) {
  const t = useTranslations('SharedToasts')
  const removeToast = useToastStore((s) => s.removeToast)
  const [fadeOut, setFadeOut] = useState(false)

  const dismiss = useCallback(() => {
    setFadeOut(true)
    setTimeout(() => removeToast(toast.id), 300)
  }, [removeToast, toast.id])

  useEffect(() => {
    if (toast.stay) return
    const fadeTimer = setTimeout(() => setFadeOut(true), TOAST_DURATION - 300)
    const removeTimer = setTimeout(() => removeToast(toast.id), TOAST_DURATION)
    return () => {
      clearTimeout(fadeTimer)
      clearTimeout(removeTimer)
    }
  }, [removeToast, toast.id, toast.stay])

  const Icon = variantIcons[toast.variant]

  return (
    <div
      className={`pointer-events-auto flex items-center gap-2 rounded-lg border bg-slate-800 px-4 py-2.5 text-sm shadow-lg transition-opacity duration-300 ${variantStyles[toast.variant]} ${fadeOut ? 'opacity-0' : 'opacity-100'}`}
      role={toast.variant === 'error' ? 'alert' : 'status'}
      aria-live={toast.variant === 'error' ? 'assertive' : 'polite'}
    >
      <Icon className={`h-4 w-4 shrink-0 ${iconStyles[toast.variant]}`} />
      <span className="flex-1">{translateStoreMessage(toast.message, t)}</span>
      <button
        onClick={dismiss}
        // The ::before box makes the press area 24px without making the button or the toast larger.
        className="relative shrink-0 rounded p-0.5 transition-colors before:absolute before:-inset-[3px] hover:bg-white/10"
        aria-label={t('dismiss')}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

// Keep page-specific messages and actions scoped to their page, even in the shared stack.
export function PageToast({ children }: { children: ReactNode }) {
  const stack = document.querySelector('[data-toast-stack]')
  return stack ? createPortal(children, stack) : children
}

/**
 * The one stack for the app's toasts, so they never cover each other: the offline toast
 * (`children`) centered on top, the store's toasts below it, bottom right (below sm, the full
 * width). Below md it sits above the bottom nav, whose height BottomNav publishes; from md up the
 * nav is hidden and that height is 0. The calendar's add button raises it further (globals.css).
 * z-[65]: over the z-60 sheets and dialogs whichever reached the body first, under the z-70
 * confirmations.
 */
export function ToastContainer({ children }: { children?: ReactNode }) {
  const toasts = useToastStore((s) => s.toasts)
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted) return null

  return createPortal(
    // The stack itself takes no clicks: only its toasts do.
    <div
      data-toast-stack
      className="pointer-events-none fixed inset-x-4 bottom-[calc(var(--bottom-nav-height,0px)+1rem)] z-[65] flex flex-col gap-2"
    >
      {children}
      {toasts.length > 0 && (
        <div className="flex flex-col gap-2 self-end max-sm:self-stretch">
          {toasts.map((toast) => (
            <ToastItem key={toast.id} toast={toast} />
          ))}
        </div>
      )}
    </div>,
    document.body,
  )
}

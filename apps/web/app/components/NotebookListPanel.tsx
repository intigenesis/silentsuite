'use client'

import { createContext, useState, useCallback, useContext, useEffect, useRef } from 'react'
import { Layers, Plus } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { canWriteNotebook, useNotebookStore, type Notebook } from '@/app/stores/use-notebook-store'
import { useNotebookNewNoteStore } from '@/app/stores/use-notebook-new-note-store'
import { useNoteStore } from '@/app/stores/use-note-store'
import { useEtebaseStore, type CollectionDeleteRefusal } from '@/app/stores/use-etebase-store'
import { CollectionListItem } from '@/app/components/CollectionListItem'
import { ConfirmDialog } from '@/app/components/confirm-dialog'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { canDeleteCollection } from '@/app/lib/collection-access'
import { sortNotebooksForDisplay } from '@/app/lib/notebook-order'

/** The message for each reason a notebook delete was refused. */
const DELETE_REFUSAL_KEY = {
  unsaved: 'deleteNotebookUnsaved',
  changed: 'deleteNotebookChanged',
  unreadable: 'deleteNotebookUnreadable',
} as const satisfies Record<CollectionDeleteRefusal, string>

/**
 * Closes the phone notebooks sheet after a choice of what the list shows. Provided by the Notes
 * page around the sheet; absent in the sidebar, which stays.
 */
export const NotebookSheetCloseContext = createContext<(() => void) | null>(null)

export function NotebookListPanel() {
  const t = useTranslations('Notes')
  const {
    lists, activeListId, toggleVisibility, setActiveList, getNextColor,
    narrowedListIds, narrowTo, toggleNarrowed, clearNarrowing,
  } = useNotebookStore()
  const closeSheet = useContext(NotebookSheetCloseContext)
  const createCollection = useEtebaseStore((s) => s.createCollection)
  const deleteCollection = useEtebaseStore((s) => s.deleteCollection)
  const updateCollectionMeta = useEtebaseStore((s) => s.updateCollectionMeta)
  const notes = useNoteStore((s) => s.notes)
  const { createInNotebook, atLimitFor } = useNotebookNewNoteStore()
  const [isAdding, setIsAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [pendingDelete, setPendingDelete] = useState<Notebook | null>(null)
  const isCreatingRef = useRef(false)
  const addButtonRef = useRef<HTMLButtonElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  // Set when Enter or Escape closes the field, so focus returns to "+" instead of the page.
  const focusAddRef = useRef(false)

  useEffect(() => {
    if (isAdding || !focusAddRef.current) return
    focusAddRef.current = false
    addButtonRef.current?.focus()
  }, [isAdding])

  // fromKeyboard: Enter returns focus to "+" if the field still has it; a blur moves no focus.
  const handleAdd = useCallback(async (fromKeyboard = false) => {
    if (isCreatingRef.current) return
    const name = newName.trim()
    if (name) {
      isCreatingRef.current = true
      setNewName('')
      let uid: string | null | undefined
      try {
        uid = await createCollection('notes', name, getNextColor())
      } catch {
        // Like a refused create: the name stays in the field and it says so.
        showErrorToast('Notebook not created: the server did not confirm it.')
        uid = null
      } finally {
        isCreatingRef.current = false
      }
      if (uid) {
        if (fromKeyboard && document.activeElement === nameInputRef.current) focusAddRef.current = true
        setIsAdding(false)
      } else {
        setNewName(name)
      }
    }
  }, [createCollection, getNextColor, newName])

  const handleDelete = useCallback((id: string) => {
    if (lists.length <= 1) return
    setPendingDelete(lists.find((list) => list.id === id) ?? null)
  }, [lists])

  const confirmDelete = useCallback(async () => {
    const target = pendingDelete
    setPendingDelete(null)
    // A refused delete says why and that nothing was deleted (#1113 D1).
    if (target) {
      await deleteCollection('notes', target.id, {
        onRefused: (reason) => showErrorToast(t(DELETE_REFUSAL_KEY[reason])),
      })
    }
  }, [deleteCollection, pendingDelete, t])

  const handleColorChange = useCallback((id: string, color: string) => {
    void updateCollectionMeta('notes', id, { color })
  }, [updateCollectionMeta])

  const handleRename = useCallback((id: string, name: string) => {
    void updateCollectionMeta('notes', id, { name })
  }, [updateCollectionMeta])

  const handleSetDefault = useCallback((id: string) => {
    const list = lists.find((item) => item.id === id)
    if (list && !list.visible) toggleVisibility(id)
    setActiveList(id)
  }, [lists, setActiveList, toggleVisibility])

  // Closing the sheet fires no blur, so it stays while a field holds a name, typed or kept after a
  // create that failed, as after a row's "+". It also stays while a notebook is being created: the
  // tap that chose a name blurred the field first, and a create that fails gives the name back.
  const panelRef = useRef<HTMLDivElement>(null)
  const closeSheetUnlessNaming = useCallback(() => {
    const fields = Array.from(panelRef.current?.querySelectorAll<HTMLInputElement>('input[type="text"]') ?? [])
    if (!isCreatingRef.current && !fields.some((field) => field.value !== '')) closeSheet?.()
  }, [closeSheet])

  // What a press on a notebook's name does. A plain one narrows the list to that notebook, or back
  // to all on the only one selected; with Ctrl or Cmd, or from the menu, it adds or removes it.
  // A hidden notebook is shown first, because its notes are not listed. The star stays.
  const handleSelect = useCallback((list: Notebook, additive: boolean) => {
    const selected = narrowedListIds.includes(list.id)
    if (additive) {
      if (!selected && !list.visible) toggleVisibility(list.id)
      toggleNarrowed(list.id)
      return
    }
    if (selected && narrowedListIds.length === 1) clearNarrowing()
    else {
      if (!list.visible) toggleVisibility(list.id)
      narrowTo(list.id)
    }
    closeSheetUnlessNaming()
  }, [clearNarrowing, closeSheetUnlessNaming, narrowTo, narrowedListIds, toggleNarrowed, toggleVisibility])

  const showsAll = narrowedListIds.length === 0

  return (
    <div ref={panelRef} className="px-3 py-2" data-notebook-panel>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[rgb(var(--muted))]">
          {t('notebooks')}
        </span>
        <button
          ref={addButtonRef}
          onClick={() => setIsAdding(true)}
          className="rounded p-0.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:flex max-md:items-center max-md:justify-center text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors"
          aria-label={t('addNotebook')}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="space-y-0.5">
        <button
          type="button"
          aria-pressed={showsAll}
          onClick={() => {
            clearNarrowing()
            closeSheetUnlessNaming()
          }}
          // Marked like a selected notebook row.
          className={`relative flex w-full items-center gap-2 rounded px-1 py-1 text-left text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))] ${
            showsAll
              ? "bg-[rgb(var(--primary))]/10 font-medium text-[rgb(var(--primary-text))] border-l-[3px] border-[rgb(var(--primary-text))] pl-px"
              : 'text-[rgb(var(--foreground))] hover:bg-[rgb(var(--background))]'
          }`}
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center max-md:min-h-[44px] max-md:min-w-[44px]">
            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          <span className="min-w-0 truncate">{t('allNotebooks')}</span>
        </button>
        {sortNotebooksForDisplay(lists, activeListId).map((list) => (
          <CollectionListItem
            kind="notes"
            key={list.id}
            name={list.name}
            color={list.color}
            visible={list.visible}
            isDefault={list.id === activeListId}
            canDelete={lists.length > 1}
            isAdmin={canDeleteCollection(list)}
            itemLabel={t('notebook')}
            defaultLabel={t('defaultNotebook')}
            deleteLabel={t('deleteNotebook')}
            // 16px below md and on touch screens: iOS Safari zooms in on a focused field under 16px.
            renameInputClassName="max-md:text-base [@media(pointer:coarse)]:text-base"
            renameWritingAidsOff
            newItem={canWriteNotebook(list)
              ? { label: t('newNoteInNotebook', { name: list.name }), disabled: !createInNotebook || !!atLimitFor?.(list.id), onClick: () => createInNotebook?.(list.id) }
              : null}
            selection={{
              selected: narrowedListIds.includes(list.id),
              onSelect: (additive) => handleSelect(list, additive),
              addLabel: t('addToSelection'),
              removeLabel: t('removeFromSelection'),
              hideLabel: t('hideNotebook'),
              showLabel: t('showNotebook'),
            }}
            onToggleVisibility={() => toggleVisibility(list.id)}
            onRename={(name) => handleRename(list.id, name)}
            onSetDefault={() => handleSetDefault(list.id)}
            onColorChange={(color) => handleColorChange(list.id, color)}
            onDelete={() => handleDelete(list.id)}
          />
        ))}

        {isAdding && (
          <div className="flex items-center gap-1 px-1">
            <div
              className="h-3 w-3 shrink-0 rounded-sm"
              style={{ backgroundColor: getNextColor() }}
            />
            <input
              ref={nameInputRef}
              autoFocus
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAdd(true)
                if (e.key === 'Escape') {
                  focusAddRef.current = true
                  setIsAdding(false)
                }
              }}
              onBlur={() => {
                if (newName.trim()) handleAdd()
                else setIsAdding(false)
              }}
              placeholder={t('notebookName')}
              aria-label={t('notebookName')}
              // The note title field's writing-aid settings (NoteTitleField.tsx).
              spellCheck={false}
              // Not in React's attribute types yet.
              {...{ writingsuggestions: 'false' }}
              autoComplete="off"
              data-gramm="false"
              // 16px below md and on touch screens: iOS Safari zooms in on a focused field under 16px.
              className="flex-1 min-w-0 bg-transparent text-xs max-md:text-base [@media(pointer:coarse)]:text-base text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] rounded focus:outline-none focus:ring-2 focus:ring-[rgb(var(--focus-ring))]"
            />
          </div>
        )}
      </div>

      {pendingDelete && (
        <ConfirmDialog
          title={t('deleteNotebookTitle')}
          message={t('deleteNotebookMessage', {
            name: pendingDelete.name,
            count: notes.filter((note) => note.notebookId === pendingDelete.id).length,
          })}
          confirmLabel={t('deleteNotebook')}
          cancelLabel={t('cancel')}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  )
}

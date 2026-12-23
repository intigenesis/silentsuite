'use client'

import { collectionPaused, currentUsage, editableNotes, FREE_NOTES, ownNotes } from '@/app/lib/hosted-plan'
import { create } from 'zustand'
import type { ItemMeta, Note, SyncStatus } from '@silentsuite/core'
import {
  MAX_NOTE_COPY_REVISIONS,
  deleteHeldNoteRecord,
  hasOutstandingNoteCustody,
  hasWaitingNoteCustody,
  heldNoteTextKeptState,
  heldNoteTextStillKept,
  heldRecordHoldsTextWithoutCopy,
  isNotebookKnownDeleted,
  isOwnNoteCopyItem,
  loadNoteCopyItem,
  noteEditorMatches,
  openHeldNoteRecords,
  prepareNoteCopyItem,
  proveLiveNoteBase,
  proveNoteRevision,
  publishFetchedNoteItem,
  readLiveNote,
  reviseNoteCopyItem,
  storeNoteCopyItem,
  uploadNoteCopyItem,
  useEtebaseStore,
  waitingNoteCustodyText,
  writeHeldNoteRecord,
  type HeldNoteRecordRef,
  type LiveNoteRead,
  type NoteSaveRefusal,
  type ReopenedHeldNote,
  type SealedEditingBase,
  type SealedNoteCopy,
} from '@/app/stores/use-etebase-store'
import { notebookListedFromCopy } from '@/app/lib/display-only-notebooks'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { AccountBoundaryChangedError, getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { endSessionOnSyncRefusal, isSyncSessionRefusal } from '@/app/lib/sync-session-refusal'
import { NoteNotCreatedError, type NoteNotCreatedReason } from '@/app/lib/note-not-created'
import { androidDomainCanWrite, androidDomainVisible, captureAndroidNotesAccess, runAndroidDomainWrite } from '@/app/lib/android-presentation'
import { clearNotePreviewVerdict } from '@/app/lib/note-preview-verdict'
import { listenForHeldRecordChanges, noteTextInPageChanged, postHeldRecordDiscarded, postHeldRecordReadOnly, postHeldRecordWritten } from '@/app/lib/note-text-in-other-tabs'
import { getAll, onCountChange, queueCounts } from '@/app/lib/offline-queue'
import { captureOfflineQueueAccountGuard } from '@/app/lib/offline-queue-account'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { canWriteNotebook, newNoteNotebook, useNotebookStore } from '@/app/stores/use-notebook-store'

interface NewNote {
  title?: string
  content?: string
  notebookId?: string
}

/**
 * A note with the server revision its title and content were read at (#744),
 * paired from the same SDK item; null when unknown. In memory only: the core
 * Note type, serializeNote, the display cache and export never carry it.
 */
export type StoredNote = Note & { revision: string | null }

/** What an editor captured with a save: the base its text was typed on. */
export interface NoteSaveCapture {
  base: SealedEditingBase
  /** The reconciliation obligation captured with the save, compared by identity (#744 §5). */
  obligation?: object
  /** Called with the exact saved etag of this save's own accepted write. */
  onSaved?: (etag: string) => void
  /**
   * Called when the server refused the save, with 'changed' when the note proved to have moved on,
   * 'notebook-deleted' when its notebook was deleted elsewhere, and 'read-only' when this account
   * can no longer edit its notebook.
   */
  onRefused?: (reason?: NoteSaveRefusal) => void
  /** Called when the save was queued on this device for offline replay instead of reaching the server. */
  onQueued?: () => void
  /**
   * Called when the save sent nothing because this page let go of exactly this text (letGoHeldTexts)
   * and the server does not hold it: the text waits for an edit or a copy, and is not held again.
   * `checked` is false when the note's notebook took no writes from this account then, so the server
   * was not read: the text is checked once a save of it runs again.
   */
  onNotSent?: (checked: boolean) => void
  /**
   * Whether the text was the note's held text when the editor captured this save, which may then wait behind
   * another save: once the page lets go of that text or releases it before this save runs, it sends nothing.
   */
  heldWhenCaptured?: boolean
}

/** A mounted note editor's registration (#744 §2): read-only views of its own lineage state. */
export interface MountedNoteEditor {
  periodGen: () => number
  isClean: () => boolean
  chainIdle: () => boolean
  base: () => SealedEditingBase
  flushAndWait: () => Promise<void>
  /** The editor's current text; used to tell whether its held record already holds it. */
  draft?: () => { title: string; content: string }
  /**
   * Moves the editor's lineage onto `to`, only while its base is still `from` (the same object);
   * false otherwise. For typing on text that replay just held as this note's held text.
   */
  rebase?: (from: SealedEditingBase, to: SealedEditingBase) => boolean
}

/**
 * Why a note save was refused (#1113 D1): the note proved to have changed since
 * the text's base, or this browser could not prove that it did not, or a fresh read
 * found the note's notebook deleted elsewhere, or read-only for this account.
 */
export type NoteRefusal = 'changed' | 'unproved' | 'notebook-deleted' | 'read-only'

/** Whether a held text's last save was refused (it then waits for an edit or a copy), not failed. */
export function isNoteRefusal(failed: HeldNoteDraft['failed']): failed is NoteRefusal {
  return failed === 'changed' || failed === 'unproved' || failed === 'notebook-deleted' || failed === 'read-only'
}

/** Why a Save as a copy did not make a copy. */
export type NoteCopyFailure = 'note-limit' | 'offline' | 'unconfirmed' | 'deleted' | 'changed' | 'read-only' | 'no-notebook' | 'notebook-deleted' | 'elsewhere'

/**
 * Text of a note whose last save failed, with the base it was typed on (#1113 D1).
 * An editor that opens the note starts from it, so the text outlives its editor.
 */
export interface HeldNoteDraft {
  draft: { title: string; content: string }
  base: SealedEditingBase
  /** How the last save failed. Absent for text carried to a new copy, which is saved when it opens. */
  failed?: 'error' | NoteRefusal
  /** A Save as a copy of this text that is running, or why it failed. */
  copy?: 'running' | NoteCopyFailure
  /**
   * The note's notebook when the text was held. A note's item never changes notebook (a move makes
   * a new item), so the text's record can still be written there after its row is gone.
   */
  notebookId?: string
}

export type NoteCopyResult =
  /** `notebookId` is the notebook the copy went to. */
  | { kind: 'copied'; id: string; notebookId: string }
  | { kind: 'failed'; reason: NoteCopyFailure }
  /** The account changed meanwhile; nothing is reported. */
  | { kind: 'stale' }

/** What Show newer version found. */
export type NewerNoteVersion = LiveNoteRead

const UNTITLED = 'Untitled'
const CONFLICTED_COPY = '(conflicted copy)'

/** A title as a listing shows it: a blank one comes back as "Untitled" (noteFromEtebaseItem in packages/core). */
function listedTitle(title: string): string {
  return title.trim() ? title : UNTITLED
}

/**
 * Android's conflicted copy title (NotePushPolicy.conflictCopyTitle): the title as
 * displayed, so a blank one becomes "Untitled (conflicted copy)", and a copy of a
 * copy gets no second suffix. Stored on the server and read by every client, so
 * in English, like "Untitled".
 */
export function conflictCopyTitle(displayTitle: string): string {
  const base = displayTitle.trim() || UNTITLED
  return base.endsWith(` ${CONFLICTED_COPY}`) ? base : `${base} ${CONFLICTED_COPY}`
}

/**
 * The copy for a note's held text, recorded before each upload: a retry of the
 * same text sends the same item (same UID, same revision); newer text goes out
 * as a new revision of that UID, so older text is never sent again. Dropped
 * with the held text it was made for. The item is also stored with the held
 * text's sealed record before each upload, and reopened with it after a reload.
 */
interface NoteCopyAttempt {
  /** Null for an attempt reopened from a held record, until its stored item is loaded. */
  item: any
  /** The item as stored with the held record; matches `item` once stored. */
  stored?: SealedNoteCopy
  collectionUid: string
  title: string
  content: string
  createdAt: Date
  /**
   * Every revision of the copy sent so far, oldest first, with the text it holds;
   * null for one sent before a reload (the record keeps only its revision).
   */
  sent: { revision: string; text: NoteText | null }[]
  /** Whether an upload of it may have reached the server; true for one reopened after a reload. */
  dispatched?: boolean
}

// In memory only. Each entry keeps the account epoch it was made under, so a
// later account never sees an earlier account's obligation, editor or text.
const noteObligations = new Map<string, { obligation: object; accountEpoch: number }>()
const mountedEditors = new Map<string, { editor: MountedNoteEditor; accountEpoch: number }>()
const heldNoteDrafts = new Map<string, { held: HeldNoteDraft; accountEpoch: number }>()
// Unmounted editors whose last save is still running, per note.
const closingNoteSaves = new Map<string, number>()
// Keyed by the note the copy is made from.
const noteCopyAttempts = new Map<string, { attempt: NoteCopyAttempt; accountEpoch: number }>()
const noteCopiesInFlight = new Map<string, { running: Promise<NoteCopyResult>; accountEpoch: number }>()
// Notes whose copy attempt runNoteCopy dropped while that copy may be on the server (its notebook is no
// longer offered, or no listed notebook opens it): the text may still be in that copy. Kept, with the
// account epoch, until the held text is released, as the attempt would have been.
const noteCopiesOutOfView = new Map<string, number>()
// The held note record (#1113 D1) this page wrote or reopened for a note's held text, at its revision.
// `stored` is the text the record holds, or null when this page does not count on it: `mayHold` is then the
// text it may still hold (a write that could not finish, a read that failed), never text typed since. Without
// either, the record is known to hold none of this page's text: it is gone, or holds what another tab stored.
// `onServer` once the record is gone and the server holds that text.
const heldNoteRecords = new Map<string, { ref: HeldNoteRecordRef; collectionUid: string; stored: NoteText | null; mayHold?: NoteText; onServer?: true; replaced?: { id: string; text: NoteText }; accountEpoch: number }>()
// Held note records deleted by a Discard here or by another tab of this browser: record ID to note ID,
// oldest first. A reopen or record write that read the record before the Discard never counts it as
// holding the note's text afterwards. IDs only; queue record IDs are unique and never reused.
const discardedHeldRecords = new Map<string, string>()
// Held note records another tab of this browser stored its text in: record ID to the note and the
// latest revision told, oldest first. A belief in such a record at an older revision, made before or
// while the message came, no longer counts the record as holding this page's text.
const writtenHeldRecords = new Map<string, { id: string; rev: number }>()
// Held note records this page stored its text in, took back or reopened: record ID to the payload digest the page
// last knew the record to hold, and the revision since which it has known it to hold that payload, oldest first.
// Digests and revisions only. An entry that a held record belief here refers to is never trimmed.
const heldRecordPayloadSince = new Map<string, { payload: string; since: number }>()
const MAX_REMEMBERED_HELD_RECORDS = 64
// Held text this page let go of, per note: a Discard here or in another tab deleted the record that
// held it, or another tab stored its own text in that record since (`record`, which may hold this
// same text again). A save of exactly that text sends nothing; once edited, the text saves as usual.
const letGoHeldTexts = new Map<string, { text: NoteText; record?: string; accountEpoch: number }>()
// Saves running here, each with the text it sends. A save of text the page held when it started is
// `dropped` once the page lets go of that text or releases it (the editor typed back to the saved text)
// while it runs, and sends nothing; a later read that finds the record holding the text again
// (stillHeldInRecord) takes the mark off. The mark is on the save, not the note, so a release that
// forgets the note's let-go does not make the save send the text after all.
type HeldTextRun = { id: string; text: NoteText; dropped: boolean }
const heldTextRuns = new Set<HeldTextRun>()
// Discards of held note records running here, by record ID: from the press until the delete has ended and
// the page was told. A save does not send the record's text meanwhile (heldTextDiscardRunning).
const heldRecordDiscards = new Map<string, Promise<boolean>>()
// How often held text is written to a record that blocks the write, before it counts as only in this page.
const MAX_HELD_RECORD_TRIES = 3
// Per note, the chain of writes that make its held record match its held text, in order.
const heldRecordWrites = new Map<string, Promise<HeldTextDurability>>()
// Held text records replay held as read-only while the note's closing save ran, taken in once it ends.
const readOnlyAfterClosingSave = new Map<string, { ref: HeldNoteRecordRef; accountEpoch: number }>()
// Take-ins of records replay held as read-only, while they run.
const readOnlyTakeIns = new Set<Promise<void>>()
// List rows for reopened held text, used when the note list loads without the note.
const reopenedHeldRows = new Map<string, { row: StoredNote; accountEpoch: number }>()

/**
 * Per note, what this page's own accepted writes of it left behind. Etebase revisions
 * are random and never come back, and a note's history is one line, so a revision that
 * existed before one of this page's writes of the note was sent is older than the
 * revision that write was accepted at: a row at it can only come from a sync that read
 * the note before the write landed. The same holds for the live version Show newer version
 * reads. Revisions only, never note text.
 */
const ownNoteWrites = new Map<string, {
  /** Revisions this page's accepted writes moved past, oldest first. */
  superseded: string[]
  /**
   * The revision this page's last accepted save of the note was accepted at, or the version
   * Show newer version last put in its row; null after its delete.
   */
  committed: string | null
  accountEpoch: number
}>()
// A sync snapshot is seconds old; the oldest revisions of a note saved all session are dropped.
const MAX_SUPERSEDED_REVISIONS = 64

function getOwnNoteWrites(id: string) {
  const entry = ownNoteWrites.get(id)
  if (!entry) return undefined
  if (!isCurrentAccountEpoch(entry.accountEpoch)) {
    ownNoteWrites.delete(id)
    return undefined
  }
  return entry
}

/**
 * This page's own write of the note was accepted at `committed` (null for a delete), and
 * every revision in `older` existed before that write was sent. So did the revision of
 * this page's previous accepted save of the note, even when the write went over another
 * device's version (Show newer version). Show newer version also records the live version
 * it put in the row as `committed`, over the row's revision. Returns every revision this
 * page has moved past for the note.
 */
function noteWriteAccepted(id: string, committed: string | null, older: (string | null | undefined)[]): ReadonlySet<string> {
  const previous = getOwnNoteWrites(id)
  const superseded = previous?.superseded.filter((revision) => revision !== committed) ?? []
  for (const revision of [previous?.committed, ...older]) {
    if (revision && revision !== committed && !superseded.includes(revision)) superseded.push(revision)
  }
  superseded.splice(0, Math.max(0, superseded.length - MAX_SUPERSEDED_REVISIONS))
  ownNoteWrites.set(id, { superseded, committed, accountEpoch: getAccountEpoch() })
  return new Set(superseded)
}

// A replay may land without a reply. Only retire its proved revision once a later
// attempt succeeds, since a failed request alone proves no change on the server.
const replayProofs = new Map<string, { epoch: number; revisions: string[] }>()

export function rememberNoteReplayProof(id: string, revision: string): void {
  const prior = replayProofs.get(id)
  const revisions = prior && isCurrentAccountEpoch(prior.epoch) ? prior.revisions : []
  if (!revisions.includes(revision)) revisions.push(revision)
  if (revisions.length > MAX_SUPERSEDED_REVISIONS) revisions.shift()
  replayProofs.set(id, { epoch: getAccountEpoch(), revisions })
}

/** How many replayed writes of each note the server accepted in this tab; only compared with an earlier count. */
const replayedNoteWrites = new Map<string, number>()

/**
 * Offline replay wrote the note at `committed` (null for its delete) over `older`, and records
 * it as a live save or delete does. Not a replayed edit of a note this page does not list (its
 * list not loaded yet): a row read before the edit would then leave the note out of the list.
 */
export function noteReplayAccepted(id: string, committed: string | null, older: (string | null | undefined)[]): void {
  const proofs = replayProofs.get(id)
  replayProofs.delete(id)
  if (proofs && isCurrentAccountEpoch(proofs.epoch)) older = [...proofs.revisions, ...older]
  if (committed !== null && !useNoteStore.getState().notes.some((n) => n.id === id)) return
  if (committed !== null) replayedNoteWrites.set(id, (replayedNoteWrites.get(id) ?? 0) + 1)
  noteWriteAccepted(id, committed, older)
}

/**
 * Watches an edit of the note that the store queued on this device. Calls `onNotWaiting` once
 * the queue no longer has a record of the note that replay will send (held, discarded, or an
 * unreadable queue), unless replay in this tab had the server accept a write of the note meanwhile:
 * the server row that follows says so. Checks on each queue change in this tab and whenever the
 * tab is shown again. Returns the function that stops watching.
 */
export function watchQueuedNoteEdit(id: string, draft: { title: string; content: string }, onNotWaiting: () => void): () => void {
  const accountEpoch = getAccountEpoch()
  const replayed = replayedNoteWrites.get(id) ?? 0
  let watching = true
  const check = async () => {
    const waiting = await hasWaitingNoteCustody(id, draft)
    if (!watching || waiting || !isCurrentAccountEpoch(accountEpoch)) return
    if ((replayedNoteWrites.get(id) ?? 0) !== replayed) return
    watching = false
    stop()
    onNotWaiting()
  }
  // Replay in another tab changes the queue without telling this one: check again when this tab is shown.
  const onVisible = () => {
    if (document.visibilityState === 'visible') void check()
  }
  const unsubscribe = onCountChange(() => { void check() })
  document.addEventListener('visibilitychange', onVisible)
  const stop = () => {
    unsubscribe()
    document.removeEventListener('visibilitychange', onVisible)
  }
  void check()
  return () => {
    watching = false
    stop()
  }
}

/**
 * The record a save made here shows in place of the row it started from, while it runs and,
 * once queued offline, after; mapped to that row (what the save's rollback restores). Held
 * only as long as the record itself.
 */
const optimisticNoteRecords = new WeakMap<StoredNote, StoredNote>()

/**
 * Records of saves made here that the store queued on this device, until a server row replaces
 * them or the queue no longer holds an edit of the note that replay will send.
 */
const queuedNoteRecords = new WeakSet<StoredNote>()

/** Records of saves made here that still run: not yet accepted, refused, failed or queued. */
const runningNoteRecords = new WeakSet<StoredNote>()

/**
 * The last listed row a running or queued record was kept over, shown once that save is refused
 * or fails, or its edit no longer waits (rowUnderRecord). `overQueued`: a queued edit kept it out,
 * so it may be older than that edit, and a later save that fails ends on the edit, not on this row.
 */
interface KeptListing { row: StoredNote; overQueued: boolean }
const deferredListings = new WeakMap<StoredNote, KeptListing>()
/**
 * Records of saves made over a row they were not typed on: another device's edit came in while
 * the user kept typing. That row is not what the edit was typed on, so a listing of it is never
 * kept out, neither while the save runs nor once it joined the waiting edit.
 */
const typedOverOtherText = new WeakSet<StoredNote>()
/** The one watch of each note's queued records, by note id; the note's newest queued record takes it over. */
const queuedNoteWatches = new Map<string, { check: () => void; textChanged: () => void; stop: () => void }>()
/** How many watches are running (tests only read it). */
let runningQueuedNoteWatches = 0

/**
 * What the queue holds of the edit `record` shows: one replay will send with the record's text
 * ('waiting'), one replay will send with other text, as when another tab typed on it
 * ('replaced'), one it holds after its sends failed ('held': the server kept the copy this page
 * last had, as far as this page knows), one it holds for another reason ('held-changed': the
 * note changed elsewhere, its notebook is gone, or the edit cannot be read or sent, so the
 * server may have a newer copy), none ('none': sent or discarded), or nothing known ('unknown':
 * no account, or the queue or the waiting record cannot be read).
 */
async function queuedNoteEdit(id: string, record: StoredNote): Promise<'waiting' | 'replaced' | 'held' | 'held-changed' | 'none' | 'unknown'> {
  const { account, accountFingerprint } = useEtebaseStore.getState()
  const guard = captureOfflineQueueAccountGuard({ account, accountFingerprint })
  if (!guard) return 'unknown'
  try {
    const entries = (await getAll(guard)).filter((entry) => entry.collectionType === 'notes' && entry.itemUid === id)
    const counts = queueCounts(entries)
    if (counts.pendingQueueCount > 0) {
      const text = await waitingNoteCustodyText(id, record)
      // A record gone between the two reads, or one that cannot be opened, proves nothing.
      return text === 'same' ? 'waiting' : text === 'other' ? 'replaced' : 'unknown'
    }
    if (counts.heldQueueCount === 0) return 'none'
    const held = entries.filter((entry) => queueCounts([entry]).heldQueueCount > 0)
    return held.every((entry) => entry.held === 'retry-exhausted') ? 'held' : 'held-changed'
  } catch {
    return 'unknown'
  }
}

/**
 * Whether the store shows the record of a save of this page typed over `record`: one still
 * running, as a save that ended queued takes the watch over and one that ended otherwise is no
 * longer a record over it.
 */
function saveRunsOver(record: StoredNote): boolean {
  const shown = useNoteStore.getState().notes.find((note) => note.id === record.id)
  if (!shown || shown === record) return false
  // Each record maps to a row that existed before it, so the walk ends.
  for (let earlier = optimisticNoteRecords.get(shown); earlier; earlier = optimisticNoteRecords.get(earlier)) {
    if (earlier === record) return true
  }
  return false
}

/**
 * A queued record counts as queued only while the queue holds an edit of the note that replay
 * will send with the record's text. Once replay sends or holds it, it is discarded, or another
 * tab replaces it with other text, the record and the queued records it was typed over no longer
 * count, and the next listing replaces them. A held or replaced edit is not what the server has,
 * so the server's copy as this page last had it takes its place at once (showServerCopy): no
 * later listing may come. An edit held because the note changed elsewhere (or for another reason
 * than failed sends) stays shown until the next listing: the row it was typed on, and a listing
 * of that row kept out while the edit waited, are older than the server's copy, which comes with
 * the next listing. While a save of this page runs over the record, a held or replaced edit
 * changes nothing yet: that save either joins the queued edit and takes the watch over, or its
 * rollback shows the record again and asks the watch again. Nor does a held edit while this page
 * has text of the note it has not saved (typing in its editor, or text held after a failed save,
 * hasUnsavedNoteText): that text was typed on the record's, so its save joins the held edit and
 * must start from the record, not from a server copy shown meanwhile, or a listing of the row it
 * was typed on would replace it. A save that joins the edit takes the watch over; otherwise the
 * watch checks again when that save ends (its rollback) and whenever that text changes
 * (unsavedNoteTextChanged), and goes on once none is left. A replaced edit holds other text,
 * which this page's text cannot join: its saves are refused, so the server's copy shows at once.
 * A queue that cannot be read changes nothing.
 * Checks on each queue change in this tab, when the tab is shown again (another tab may have
 * changed the queue), and whenever a listing keeps the record. One watch per note: a newer
 * queued record replaces it.
 */
function watchQueuedRecord(id: string, record: StoredNote): void {
  queuedNoteWatches.get(id)?.stop()
  const accountEpoch = getAccountEpoch()
  let stopped = false
  let running = false
  let again = false
  // The last check found the edit held while this page had text of the note it has not saved.
  let waitsForText = false
  const check = async () => {
    if (stopped) return
    if (running) {
      again = true
      return
    }
    running = true
    try {
      // Runs again only for a change seen while the queue was read, so it ends.
      for (;;) {
        again = false
        if (!isCurrentAccountEpoch(accountEpoch) || !queuedNoteRecords.has(record)) return stop()
        const edit = await queuedNoteEdit(id, record)
        if (stopped) return
        waitsForText = (edit === 'held' || edit === 'held-changed') && hasUnsavedNoteText(id)
        if (edit === 'none' || ((edit === 'held' || edit === 'held-changed' || edit === 'replaced') && !saveRunsOver(record) && !waitsForText)) {
          if (isCurrentAccountEpoch(accountEpoch)) {
            for (let typed: StoredNote | undefined = record; typed; typed = optimisticNoteRecords.get(typed)) queuedNoteRecords.delete(typed)
            if (edit === 'held' || edit === 'replaced') showServerCopy(record)
          }
          return stop()
        }
        if (!again) return
      }
    } finally {
      running = false
    }
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible') void check()
  }
  const unsubscribe = onCountChange(() => { void check() })
  // Not where no real document exists (the Etebase SDK installs a stand-in outside a browser).
  const visibility = typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null
  visibility?.addEventListener('visibilitychange', onVisible)
  runningQueuedNoteWatches += 1
  const watch = {
    check: () => { void check() },
    textChanged: () => {
      if (waitsForText && !hasUnsavedNoteText(id)) void check()
    },
    stop: () => {
      if (stopped) return
      stopped = true
      runningQueuedNoteWatches -= 1
      if (queuedNoteWatches.get(id) === watch) queuedNoteWatches.delete(id)
      unsubscribe()
      visibility?.removeEventListener('visibilitychange', onVisible)
    },
  }
  const stop = watch.stop
  queuedNoteWatches.set(id, watch)
}

/**
 * Text of a note that this page has not saved changed (typing, the end of a save, held text
 * released, an editor closed): a watch that waited for such text checks again once none is left.
 */
function unsavedNoteTextChanged(): void {
  for (const watch of [...queuedNoteWatches.values()]) watch.textChanged()
}

/** How many watches of queued records are running (tests only). */
export function _queuedNoteWatchCountForTests(): number {
  return runningQueuedNoteWatches
}

/**
 * Shows the server's copy as this page last had it in place of a record that no longer counts
 * as queued, while the store still shows that record: the listed row the record was kept over,
 * or, when no listing came, the row the first of its saves started from (what their rollbacks
 * restore). Only after failed sends or another tab's replacement: when the note changed
 * elsewhere the server has a newer copy than both, and the next listing brings it. A listed row
 * is not shown over a row of this page's own write that the server accepted.
 */
function showServerCopy(record: StoredNote): void {
  if (!androidDomainVisible('notes')) return
  const shown = useNoteStore.getState().notes.find((note) => note.id === record.id)
  if (shown !== record) return
  // With no listing, not through the checks of a listed row: the first save's row has no known
  // revision when its base revision was unknown, and readBeforeOwnWrite refuses any such row over a record.
  const row = rowUnderRecord(record, false) ?? (keptListing(record) ? record : rowBeforeRunningSaves(record))
  if (row === record) return
  useNoteStore.setState((state) => ({ notes: state.notes.map((note) => (note === record ? row : note)) }))
}

/**
 * Whether the note's row is the record of a save made here that was queued on this device and
 * not yet replaced by a server row. In memory only, so a reload or another tab never shows it.
 */
export function isQueuedNoteRecord(row: StoredNote): boolean {
  return queuedNoteRecords.has(row)
}

/** For the record of a save made here, the row the first such save started from; any other row as it is. */
function rowBeforeRunningSaves(row: StoredNote): StoredNote {
  let current = row
  // Each record maps to a row that existed before it, so the walk ends.
  for (let earlier = optimisticNoteRecords.get(current); earlier; earlier = optimisticNoteRecords.get(current)) current = earlier
  return current
}

/** Whether a listed row is the server's copy of `typedOn`: by its revision, or by its title and body when that is unknown. */
function isListingOf(row: StoredNote, typedOn: StoredNote): boolean {
  if (typedOn.revision !== null) return row.revision === typedOn.revision
  // The server lists a blank title as "Untitled".
  return listedTitle(row.title) === listedTitle(typedOn.title) && row.content === typedOn.content
}

/**
 * Whether a listed row is the server's copy of text that a save waiting on this page, running or
 * queued, was typed over: the row the first of the saves started from, or an edit of this page
 * that the server has by now. Such a row says only that the waiting edit has not reached the
 * server yet, so its record stays shown until the save ends or replay sends the edit.
 */
function listedBeforeWaitingSave(row: StoredNote, shown: StoredNote | undefined): boolean {
  if (!shown) return false
  let waiting = false
  let typedOn = shown
  // Each record maps to a row that existed before it, so the walk ends.
  for (let earlier = optimisticNoteRecords.get(typedOn); earlier; earlier = optimisticNoteRecords.get(typedOn)) {
    if (queuedNoteRecords.has(typedOn)) {
      if (typedOverOtherText.has(typedOn)) return false
      waiting = true
    } else if (runningNoteRecords.has(typedOn) && !typedOverOtherText.has(typedOn)) {
      // One typed on other text keeps nothing out itself, but a queued edit under it still does.
      waiting = true
    }
    typedOn = earlier
    if (waiting && isListingOf(row, typedOn)) return true
  }
  return false
}

/** Whether `shown` is a queued record, or the record of a save typed over one. */
function showsOverQueuedRecord(shown: StoredNote): boolean {
  for (let typed: StoredNote | undefined = shown; typed; typed = optimisticNoteRecords.get(typed)) {
    if (queuedNoteRecords.has(typed)) return true
  }
  return false
}

/**
 * Whether a queued edit was typed over the text `row` lists. With several records of that text,
 * the oldest counts: the row may be the server's copy from before the edits typed over it.
 */
function queuedOverListed(row: StoredNote, shown: StoredNote): boolean {
  let queued = false
  let overListed = false
  let typedOn = shown
  for (let earlier = optimisticNoteRecords.get(typedOn); earlier; earlier = optimisticNoteRecords.get(typedOn)) {
    if (queuedNoteRecords.has(typedOn)) queued = true
    typedOn = earlier
    if (isListingOf(row, typedOn)) overListed = queued
  }
  return overListed
}

/**
 * Whether `row` lists text further back than the row `record` was typed over. Once the server has
 * accepted `record`, it had that row's text before it, so such a listing is older than the save,
 * even when the edits between no longer count as queued.
 */
function listsEarlierText(row: StoredNote, record: StoredNote): boolean {
  const typedOver = optimisticNoteRecords.get(record)
  for (let earlier = typedOver && optimisticNoteRecords.get(typedOver); earlier; earlier = optimisticNoteRecords.get(earlier)) {
    if (isListingOf(row, earlier)) return true
  }
  return false
}

/** The newest listing kept over `record` or over a record it was typed over. */
function keptListing(record: StoredNote): KeptListing | undefined {
  for (let typed: StoredNote | undefined = record; typed; typed = optimisticNoteRecords.get(typed)) {
    const kept = deferredListings.get(typed)
    if (kept) return kept
  }
  return undefined
}

/**
 * What the list shows in place of `record` once its save was refused or failed (`saveFailed`), or
 * its edit no longer waits: the newest record under it that still waits, which the kept listing
 * then waits under, or the kept listing. Undefined when neither is there, when that listing is
 * older than a save of this page that the server accepted, or, for a failed save, when a queued
 * edit kept it out: the list then ends on the row the save started from.
 */
function rowUnderRecord(record: StoredNote, saveFailed: boolean): StoredNote | undefined {
  const kept = keptListing(record)
  for (let earlier = optimisticNoteRecords.get(record); earlier; earlier = optimisticNoteRecords.get(earlier)) {
    // The server has that text, so the listing shows it, with its revision.
    if (kept && !kept.overQueued && isListingOf(kept.row, earlier)) break
    if (!runningNoteRecords.has(earlier) && !queuedNoteRecords.has(earlier)) continue
    if (kept) deferredListings.set(earlier, { row: kept.row, overQueued: kept.overQueued || queuedNoteRecords.has(earlier) })
    return earlier
  }
  if (!kept || (saveFailed && kept.overQueued) || readBeforeOwnWrite(kept.row, record)) return undefined
  return kept.row
}

/** A listing kept `shown`: its note's watch checks the queue again, as another tab may have changed it. */
function askQueuedRecordsAgain(shown: StoredNote): void {
  queuedNoteWatches.get(shown.id)?.check()
}

/**
 * The server listed a note whose edit waits here, so it answers again: the replay a note save that
 * failed online is owed may run now (one of its automatic sends, use-sync-store), not only at the
 * next poll that reads every collection.
 */
function serverListedWaitingNote(): void {
  const accountEpoch = getAccountEpoch()
  void import('@/app/stores/use-sync-store')
    .then(({ replayAfterServerAnswered }) => replayAfterServerAnswered(accountEpoch))
    .catch(() => {})
}

/** Whether a sync read the row before one of this page's own writes of the note landed. */
function readBeforeOwnWrite(row: StoredNote, shown: StoredNote | undefined): boolean {
  // A row from the display cache has no revision. It never replaces the record of a save
  // made here (running, or queued offline), which only that save replaces or rolls back.
  if (row.revision === null && shown && optimisticNoteRecords.has(shown)) return true
  const entry = getOwnNoteWrites(row.id)
  if (!entry) return false
  // Nor does it replace the row of this page's own accepted save, or bring back a note this
  // page deleted (`committed` is null only then).
  if (row.revision === null) return entry.committed === null || shown?.revision === entry.committed
  return entry.superseded.includes(row.revision)
}

/**
 * A sync that read the note at `staleRevision`, before this page's own save at `revision`
 * landed, also cached the SDK item it read (refreshCollection replaces cached items), while
 * the row and the editor's base stay at `revision`. A save checks the cached item's revision,
 * offline too, and Move takes its metadata, so the item at `revision` is read afresh and
 * cached in place of that older item, only while the cache still holds it. An edit typed
 * meanwhile saves from `revision` too, so its running record does not stop this. Online
 * only; any failed or different read changes nothing.
 */
async function recacheOwnNoteItem(id: string, notebookId: string | undefined, staleRevision: string, revision: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  const accountEpoch = getAccountEpoch()
  const cached = useEtebaseStore.getState().itemCache.get(id)
  if (cached === undefined) return
  const { savedRevisionOf } = await import('@silentsuite/core')
  if (!isCurrentAccountEpoch(accountEpoch) || savedRevisionOf(cached) !== staleRevision) return
  const read = await readLiveNote(id, notebookId)
  if (!isCurrentAccountEpoch(accountEpoch) || read.kind !== 'note' || read.revision !== revision) return
  publishFetchedNoteItem(id, cached, read.item)
}

/**
 * Where a note's held text is: in its sealed record; only in this page; 'blocked',
 * when a record of it exists that this page could not update; or 'other-tab', only
 * in this page because the record holds what another tab of this browser stored.
 */
type HeldTextDurability = 'stored' | 'page-only' | 'blocked' | 'other-tab'

type NoteText = { title: string; content: string }

const sameText = (a: NoteText, b: NoteText) => a.title === b.title && a.content === b.content

let unloadGuard: ((event: BeforeUnloadEvent) => void) | null = null

function getHeldNoteRecord(id: string): HeldRecordBelief | undefined {
  const entry = heldNoteRecords.get(id)
  if (!entry) return undefined
  if (!isCurrentAccountEpoch(entry.accountEpoch)) {
    heldNoteRecords.delete(id)
    return undefined
  }
  return entry
}

/**
 * Makes the note's held record match its held text as it is now (#1113 D1): writes
 * it (with the copy attempt's stored item) while text is held, and deletes the record
 * this page knows, at its revision, once the text is released. A record this page
 * neither wrote nor reopened is never deleted. Never rejects.
 */
async function writeHeldRecordNow(id: string, accountEpoch: number): Promise<HeldTextDurability> {
  try {
    listenForChangesInOtherTabs()
    if (!isCurrentAccountEpoch(accountEpoch)) return 'page-only'
    // Text let go of because another tab stored in its record may only have been stored there again by that tab
    // (its failed Save as a copy writes it twice): a record that still holds exactly this text takes the let-go
    // back first (stillHeldInRecord), so the text keeps its own reason below.
    const letGoHeld = getHeldNoteDraft(id)
    if (letGoHeld && letGoText(id, letGoHeld.draft)?.record) {
      await stillHeldInRecord(id, letGoHeld.draft)
      if (!isCurrentAccountEpoch(accountEpoch)) return 'page-only'
    }
    const held = getHeldNoteDraft(id)
    const known = getHeldNoteRecord(id)
    if (!held) {
      if (known) {
        // A tab that reopened the record at this revision and counted it as holding its text is told it is gone.
        if (await deleteHeldNoteRecord(known.ref, id)) postHeldRecordDiscarded(id, known.ref.id)
        if (heldNoteRecords.get(id)?.ref === known.ref) heldNoteRecords.delete(id)
      }
      return 'page-only'
    }
    // The known record's notebook, else the row's, else the one carried with the text (a delete
    // or sync that removed the row while the note's last save ran).
    const collectionUid = known?.collectionUid
      ?? useNoteStore.getState().notes.find((n) => n.id === id)?.notebookId
      ?? held.notebookId
    if (!collectionUid) return 'page-only'
    // Text the server has not confirmed without refusing it (a save that failed, or text
    // carried to a copy) is held as not confirmed, so it is saved again once it reopens. So is
    // text refused because its notebook was deleted or turned read-only: it did not change
    // elsewhere, and once it reopens in a notebook that is no longer listed, or listed read-only,
    // the editor says so and offers a copy; with write access back, it saves. Text this page let go of
    // (letGoHeldTexts) that goes into a record again (a session end, a failed Save as a copy) is held as
    // text the page could not confirm: it reopens as a refusal, which no editor saves on its own (text the
    // record was found above to still hold, as stored there again by another tab, is no longer let go of). So
    // is text whose copy runNoteCopy dropped while it may be on the server (noteCopiesOutOfView): the
    // record no longer carries that copy, so a reload would not know of it.
    const reason = held.failed === 'changed' || held.failed === 'unproved' || letGoText(id, held.draft)
      || noteCopiesOutOfView.get(id) === accountEpoch ? 'base-changed' : 'retry-exhausted'
    const write = () => writeHeldNoteRecord(id, collectionUid, held.draft, held.base, getNoteCopyAttempt(id)?.stored, known?.ref, reason)
    let ref = await write()
    // Another tab may store the same text again between that write's read of the record and its update (its
    // failed Save as a copy writes it twice): each further try reads and compares the record again.
    for (let tries = 1; ref === 'blocked' && tries < MAX_HELD_RECORD_TRIES && isCurrentAccountEpoch(accountEpoch); tries++) ref = await write()
    if (!isCurrentAccountEpoch(accountEpoch)) return 'page-only'
    if (ref === 'blocked' || ref === 'other-tab') {
      // 'blocked': the record still exists and may hold older text or another copy: it stays known,
      // so no copy goes out without it. 'other-tab': another tab stored its own text or copy there
      // since, which this page never replaces or deletes; it stays known, so later writes leave it
      // too, and once it is gone this page's text goes into a new record. Either way the text
      // counts as only in this page (leave prompt, Log out). The page's text that other tab's text
      // took the place of is let go of, as being told of that write would.
      if (known && ref === 'other-tab') letGoOfRecordText(id, known, known.ref.id)
      if (known && heldNoteRecords.get(id)?.ref === known.ref) {
        heldNoteRecords.set(id, { ...known, stored: null, mayHold: ref === 'blocked' ? recordText(known) : undefined, accountEpoch })
      }
      return ref
    }
    // Nothing written, or a Discard deleted the record while this write ran: one this page was told of, or the
    // new record it stored, gone before it learned the record's ID ('gone'), so that a Discard heard then could
    // not be matched to it.
    if (!ref || ref === 'gone' || heldRecordWasDiscarded(id, ref)) {
      if (ref) {
        // That Discard deleted the text this write had just stored: it is let go of, as being told of the
        // Discard once the write ended would.
        letGoOfHeldText(id, held.draft)
      } else if (known) {
        // The record this page knew may be gone (a Discard in a tab that never told, which may since have stored
        // newer text in a new record, so none was made here): found gone, its text is let go of, as being told
        // of that Discard would. A record that still holds it, or could not be read, lets go of nothing.
        const state = await heldNoteTextKeptState(id, known.ref).catch(() => 'unknown' as const)
        if (!isCurrentAccountEpoch(accountEpoch)) return 'page-only'
        if (state === 'gone') letGoOfRecordText(id, known, known.ref.id)
      }
      if (known && heldNoteRecords.get(id)?.ref === known.ref) heldNoteRecords.delete(id)
      return 'page-only'
    }
    // Other tabs that counted the record as holding their text, at an older revision, are told.
    postHeldRecordWritten(id, ref.id, ref.rev)
    knowHeldRecordPayload(ref)
    // Another tab stored its text there at a later revision while this write ran.
    const overtaken = heldRecordWrittenSince(id, ref)
    if (overtaken) letGoOfHeldText(id, held.draft, ref.id)
    // The known record was gone when this write ran, so it made a new one: a Discard of the old one heard
    // later is a Discard of the text it held, or may have held; never of another tab's, nor of text typed
    // since (forgetDiscardedHeldRecord). Later writes to the new record keep it.
    const replacedText = known && known.ref.id !== ref.id ? recordText(known) : undefined
    const replaced = known && replacedText ? { id: known.ref.id, text: replacedText } : known?.ref.id === ref.id ? known.replaced : undefined
    // That Discard may never be heard (no BroadcastChannel, a tab closed before it told): when the gone
    // record held this text, or may have, it is let go of now, as being told of the Discard would.
    if (!overtaken && replacedText && sameText(replacedText, held.draft)) letGoOfHeldText(id, held.draft)
    // A Discard let go of this text while the write ran, after its reason was chosen, or the record that
    // held it was gone: the record is written again, as text this page could not confirm (that write
    // cannot come back here). Until it is, the text counts as only in this page.
    const rewrite = !overtaken && reason === 'retry-exhausted' && letGoText(id, held.draft) !== undefined
    heldNoteRecords.set(id, {
      ref,
      collectionUid,
      stored: overtaken || rewrite ? null : held.draft,
      ...(rewrite ? { mayHold: held.draft } : {}),
      ...(replaced ? { replaced } : {}),
      accountEpoch,
    })
    if (rewrite) void storeHeldText(id)
    return overtaken ? 'other-tab' : 'stored'
  } catch (err) {
    if (isCurrentAccountEpoch(accountEpoch) && !(err instanceof AccountBoundaryChangedError)) {
      console.error('[note-store] Failed to store held note text', getSafeErrorDetails(err))
    }
    return 'page-only'
  } finally {
    syncUnloadGuard()
  }
}

/** Queues a write of the note's held record behind the earlier ones; resolves where the text is. */
function storeHeldText(id: string): Promise<HeldTextDurability> {
  const accountEpoch = getAccountEpoch()
  const earlier = heldRecordWrites.get(id) ?? Promise.resolve<HeldTextDurability>('page-only')
  const next = earlier.then(() => writeHeldRecordNow(id, accountEpoch))
  heldRecordWrites.set(id, next)
  void next.then(() => {
    if (heldRecordWrites.get(id) === next) heldRecordWrites.delete(id)
  })
  return next
}

/** Whether the note's record holds exactly this text. */
function recordHolds(id: string, text: NoteText): boolean {
  const stored = getHeldNoteRecord(id)?.stored
  return stored != null && sameText(stored, text)
}

/**
 * Notes with text that exists only in this page: held text its record does not hold,
 * an open editor's typing its record does not hold (waiting for its autosave or with
 * its save running), a closing save.
 */
function noteTextOnlyInPage(): Set<string> {
  const ids = new Set<string>()
  for (const id of [...heldNoteDrafts.keys()]) {
    const held = getHeldNoteDraft(id)
    if (held && !recordHolds(id, held.draft)) ids.add(id)
  }
  for (const id of [...mountedEditors.keys()]) {
    const editor = getMountedNoteEditor(id)
    if (!editor || editor.isClean()) continue
    const record = getHeldNoteRecord(id)
    const typed = editor.draft?.()
    if (!record || !typed || !recordHolds(id, typed)) ids.add(id)
  }
  for (const id of closingNoteSaves.keys()) ids.add(id)
  return ids
}

/** Whether an open editor has typing not yet saved, or a save still running. */
function editorHasUnsavedWork(): boolean {
  for (const id of [...mountedEditors.keys()]) {
    const editor = getMountedNoteEditor(id)
    if (editor && (!editor.isClean() || !editor.chainIdle())) return true
  }
  return false
}

/**
 * Whether an open editor's save is running and its held record does not hold the
 * editor's text. Its text may match what was last saved (typed back) and still be
 * lost: the running save leaves the server on the text it sends.
 */
function editorSaveRunsOverTextNotHeld(): boolean {
  for (const id of [...mountedEditors.keys()]) {
    const editor = getMountedNoteEditor(id)
    if (!editor || editor.chainIdle()) continue
    const typed = editor.draft?.()
    if (!typed || !recordHolds(id, typed)) return true
  }
  return false
}

/**
 * While held text, a held record, a closing save, a running copy, or an open editor's
 * unsaved typing or running save exists, a leave listener is installed; it asks only
 * when, at that moment, some text exists only in this page (held text or typing its
 * record does not hold, a closing save, a copy) or a save runs over text its record
 * does not hold. Every call also tells other tabs' Log out count whether this page
 * has such text (note-text-in-other-tabs).
 */
function syncUnloadGuard(): void {
  if (typeof window === 'undefined') return
  noteTextInPageChanged(noteTextOnlyInPage)
  const needed = heldNoteDrafts.size > 0 || heldNoteRecords.size > 0 || closingNoteSaves.size > 0 || noteCopiesInFlight.size > 0
    || editorHasUnsavedWork()
  if (needed && !unloadGuard) {
    unloadGuard = (event) => {
      if (noteCopiesInFlight.size === 0 && noteTextOnlyInPage().size === 0 && !editorSaveRunsOverTextNotHeld()) return
      event.preventDefault()
      // Older browsers show the prompt only when returnValue is set.
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', unloadGuard)
  } else if (!needed && unloadGuard) {
    window.removeEventListener('beforeunload', unloadGuard)
    unloadGuard = null
  }
}

/** The note's held text in this account, if any. */
export function getHeldNoteDraft(id: string): HeldNoteDraft | undefined {
  const entry = heldNoteDrafts.get(id)
  if (!entry) return undefined
  if (!isCurrentAccountEpoch(entry.accountEpoch)) {
    heldNoteDrafts.delete(id)
    syncUnloadGuard()
    return undefined
  }
  return entry.held
}

/**
 * Holds the note's text after a failed save, replacing any earlier text of it. Text this page let go
 * of (a save of it that passed its check before a Discard landed, then failed) stays in this page
 * only: a record of it would bring back text that was discarded or replaced.
 */
export function holdNoteDraft(id: string, held: HeldNoteDraft): void {
  if (letGoText(id, held.draft)) {
    heldNoteDrafts.set(id, { held, accountEpoch: getAccountEpoch() })
    syncUnloadGuard()
    return
  }
  void holdNoteText(id, held)
}

/** Holds the note's text; resolves where its record write left it. Other text ends any let-go. */
function holdNoteText(id: string, held: HeldNoteDraft): Promise<HeldTextDurability> {
  if (!letGoText(id, held.draft)) letGoHeldTexts.delete(id)
  heldNoteDrafts.set(id, { held, accountEpoch: getAccountEpoch() })
  syncUnloadGuard()
  // Held text also goes to its sealed record, so it outlives a reload (#1113 D1).
  return storeHeldText(id)
}

/**
 * Drops the note's held text once it is saved or no longer differs from the saved
 * text; with `only`, just when that exact record is still the one held. The held
 * record this page knows for it is deleted too.
 */
export function releaseHeldNoteDraft(id: string, only?: HeldNoteDraft): void {
  if (only && heldNoteDrafts.get(id)?.held !== only) return
  // The text a copy attempt was made for is saved or gone: a later refusal gets a new copy.
  noteCopyAttempts.delete(id)
  noteCopiesOutOfView.delete(id)
  letGoHeldTexts.delete(id)
  const releasing = heldNoteDrafts.get(id)?.held
  const released = heldNoteDrafts.delete(id)
  // A save of the released text that still runs sends nothing.
  if (releasing) markHeldTextRuns(id, releasing.draft, true)
  if (released) {
    syncUnloadGuard()
    unsavedNoteTextChanged()
  }
  if (released || heldNoteRecords.has(id)) void storeHeldText(id)
}

/**
 * The banner's Discard deleted a held note record (#1113 D1): the page no longer
 * counts it as holding the note's text, so text still held here counts as only in
 * this page again (leave prompt, Log out count). The other tabs of this browser
 * are told the note ID and record ID, and do the same.
 */
export function heldNoteRecordDiscarded(id: string, recordId: string): void {
  forgetDiscardedHeldRecord(id, recordId)
  postHeldRecordDiscarded(id, recordId)
}

/** Keeps at most MAX_REMEMBERED_HELD_RECORDS entries, dropping the oldest. */
function trimRemembered(remembered: Map<string, unknown>): void {
  for (const oldest of remembered.keys()) {
    if (remembered.size <= MAX_REMEMBERED_HELD_RECORDS) break
    remembered.delete(oldest)
  }
}

/**
 * This page wrote, took back or reopened the held record `ref`: it holds `ref.payload` at `ref.rev`. The same
 * payload as before keeps the revision it has been known since. Entries a held record belief here refers to, and
 * this one, are kept when the oldest are dropped.
 */
function knowHeldRecordPayload(ref: HeldNoteRecordRef): void {
  const was = heldRecordPayloadSince.get(ref.id)
  heldRecordPayloadSince.delete(ref.id)
  heldRecordPayloadSince.set(ref.id, { payload: ref.payload, since: was?.payload === ref.payload ? was.since : ref.rev })
  if (heldRecordPayloadSince.size <= MAX_REMEMBERED_HELD_RECORDS) return
  const inUse = new Set([ref.id, ...[...heldNoteRecords.values()].map((known) => known.ref.id)])
  for (const recordId of heldRecordPayloadSince.keys()) {
    if (heldRecordPayloadSince.size <= MAX_REMEMBERED_HELD_RECORDS) break
    if (!inUse.has(recordId)) heldRecordPayloadSince.delete(recordId)
  }
}

/** A Discard here, or another tab, deleted the note's held record `recordId`. */
function forgetDiscardedHeldRecord(id: string, recordId: string): void {
  discardedHeldRecords.delete(recordId)
  discardedHeldRecords.set(recordId, id)
  trimRemembered(discardedHeldRecords)
  const known = heldNoteRecords.get(id)
  if (known && known.ref.id !== recordId && known.replaced?.id === recordId) {
    // A record this page's write found gone and replaced was discarded: when it held the page's text, or
    // may have, that text is let go of, and its new record is written again as unconfirmed. Newer text
    // that record never held is not.
    const held = getHeldNoteDraft(id)
    if (held && sameText(known.replaced.text, held.draft)) {
      letGoOfHeldText(id, held.draft)
      heldNoteRecords.set(id, { ...known, stored: null, mayHold: recordText(known) })
      syncUnloadGuard()
      void storeHeldText(id)
    }
    return
  }
  if (known?.ref.id !== recordId) return
  // The page's text was in that record, or may have been (a write that could not finish, a read
  // that failed): it is let go of. Newer text the record never held is not.
  letGoOfRecordText(id, known)
  heldNoteRecords.delete(id)
  syncUnloadGuard()
}

/**
 * The banner's Discard of the held note record `recordId`: `remove` deletes it and resolves whether it did.
 * From the press on, no save here sends the text that record holds; one that stopped for it goes on when the
 * delete did not go through.
 */
export async function discardHeldNoteRecord(id: string, recordId: string, remove: () => Promise<boolean>): Promise<boolean> {
  const run = (async () => {
    const discarded = await remove()
    if (discarded) heldNoteRecordDiscarded(id, recordId)
    return discarded
  })()
  heldRecordDiscards.set(recordId, run)
  try {
    return await run
  } finally {
    if (heldRecordDiscards.get(recordId) === run) heldRecordDiscards.delete(recordId)
  }
}

/**
 * Taken as the banner's Discard of the note's held record `recordId`, shown at revision `rev`, is pressed. The
 * delete it returns is for when that Discard finds the record moved on since its row was read (another tab stored
 * the same text again): the record is deleted at its current revision when it still holds exactly the text this
 * page knew it to hold at the press (deleteHeldNoteRecord). Only when this page has known the record to hold that
 * text since the row's revision or earlier (heldRecordPayloadSince): text it stored there after the row was read
 * may be newer than the row's, and a record it no longer remembers is not deleted either. None for a row with no
 * revision, as casStub deletes nothing for one.
 */
export function knownHeldRecordDelete(id: string, recordId: string, rev: number | undefined): (() => Promise<boolean>) | undefined {
  if (typeof rev !== 'number') return undefined
  const known = getHeldNoteRecord(id)
  const payloadSince = heldRecordPayloadSince.get(recordId)
  if (!known || known.ref.id !== recordId || !payloadSince || payloadSince.payload !== known.ref.payload || payloadSince.since > rev) return undefined
  const { ref } = known
  return () => deleteHeldNoteRecord(ref, id)
}

/** A Discard running here of the record that holds this held text, or may hold it. */
function heldTextDiscardRunning(id: string, text: NoteText): Promise<boolean> | undefined {
  const known = getHeldNoteRecord(id)
  return known && heldInRecord(id, text) ? heldRecordDiscards.get(known.ref.id) : undefined
}

/** The text the record `known` holds as this page counts it, or may still hold; undefined when none of this page's. */
function recordText(known: HeldRecordBelief): NoteText | undefined {
  return known.stored ?? known.mayHold
}

/**
 * The record `known` was discarded, or holds other text now: the page's text that was in it, or may have
 * been (a write that could not finish, a read that failed), is let go of. Newer text it never held is not.
 */
function letGoOfRecordText(id: string, known: HeldRecordBelief, record?: string): void {
  const text = recordText(known)
  if (text) letGoOfHeldText(id, text, record)
}

/**
 * This page let go of the note's held text `text` (letGoHeldTexts), when it is the text the page
 * holds for the note: text typed since is not let go of.
 */
function letGoOfHeldText(id: string, text: NoteText, record?: string): void {
  // A save of that text that still runs sends nothing, also when the page holds other text by now.
  markHeldTextRuns(id, text, true)
  const held = getHeldNoteDraft(id)
  if (!held || !sameText(held.draft, text)) return
  letGoHeldTexts.set(id, { text, record, accountEpoch: getAccountEpoch() })
}

/** Marks the running saves of exactly this text of the note as dropped, or takes the mark off. */
function markHeldTextRuns(id: string, text: NoteText, dropped: boolean): void {
  for (const run of heldTextRuns) {
    if (run.id === id && sameText(run.text, text)) run.dropped = dropped
  }
}

/** Whether the note's held text is exactly `text`. */
function heldDraftIs(id: string, text: NoteText): boolean {
  const held = getHeldNoteDraft(id)
  return held !== undefined && sameText(held.draft, text)
}

/** Whether this page let go of exactly this text of the note. */
function letGoText(id: string, text: NoteText): { record?: string } | undefined {
  const entry = letGoHeldTexts.get(id)
  if (!entry) return undefined
  if (!isCurrentAccountEpoch(entry.accountEpoch)) {
    letGoHeldTexts.delete(id)
    return undefined
  }
  return sameText(entry.text, text) ? entry : undefined
}

function heldRecordWasDiscarded(id: string, ref: HeldNoteRecordRef): boolean {
  return discardedHeldRecords.get(ref.id) === id
}

/** Another tab stored its text in the note's held record `recordId`, which is now at `rev`. */
function heldRecordWrittenElsewhere(id: string, recordId: string, rev: number): void {
  const told = writtenHeldRecords.get(recordId)
  if (!told || told.id !== id || told.rev < rev) {
    writtenHeldRecords.delete(recordId)
    writtenHeldRecords.set(recordId, { id, rev })
    trimRemembered(writtenHeldRecords)
  }
  const known = heldNoteRecords.get(id)
  if (!known || known.ref.id !== recordId || known.ref.rev >= rev || !recordText(known)) return
  letGoOfRecordText(id, known, recordId)
  // The record keeps this page's ref, so this page's next write still finds it moved on and leaves it.
  heldNoteRecords.set(id, { ...known, stored: null, mayHold: undefined })
  syncUnloadGuard()
}

/** Whether another tab stored its text in the record after `ref`'s revision. */
function heldRecordWrittenSince(id: string, ref: HeldNoteRecordRef): boolean {
  const told = writtenHeldRecords.get(ref.id)
  return told !== undefined && told.id === id && told.rev > ref.rev
}

let listeningForReturn = false
let returnCheck: Promise<unknown> | null = null
// The signs of one return (the tab is visible, its window has the focus) come together: one check for them.
const RETURN_SIGNS_MS = 250

/**
 * Hears other tabs' Discards and record writes for the page's life. Called before this
 * page first reads or writes a held record, so a change that lands while a read or
 * write runs is always heard. A page may still miss some: while it was in the
 * back/forward cache, without BroadcastChannel, or when the other tab closed before it
 * told. So it checks its records again when the user comes back to it.
 */
function listenForChangesInOtherTabs(): void {
  listenForHeldRecordChanges({
    discarded: forgetDiscardedHeldRecord,
    written: heldRecordWrittenElsewhere,
    removed: () => { void recheckHeldRecords() },
    readOnly: takeInHeldRecordReadOnly,
  })
  if (listeningForReturn || typeof window === 'undefined') return
  listeningForReturn = true
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) void recheckHeldRecords()
  })
  // Two windows side by side are both visible: the focus is then the only sign.
  window.addEventListener('focus', recheckOnReturn)
  window.document.addEventListener('visibilitychange', () => {
    if (window.document.visibilityState === 'visible') recheckOnReturn()
  })
}

/** The user is back in this tab: one check, and none while no record is counted as holding this page's text. */
function recheckOnReturn(): void {
  if (returnCheck || ![...heldNoteRecords.values()].some((record) => record.stored !== null)) return
  const signs = new Promise((resolve) => setTimeout(resolve, RETURN_SIGNS_MS))
  returnCheck = Promise.all([recheckHeldRecords(), signs]).finally(() => { returnCheck = null })
}

type HeldRecordBelief = NonNullable<ReturnType<typeof heldNoteRecords.get>>

/**
 * When the user comes back, or after another tab removed held records for good: reads this
 * page's records again. A record write or reopen running meanwhile may have read its record
 * before the removal, so the records are read once more after it ends.
 */
async function recheckHeldRecords(): Promise<void> {
  const running = [...heldRecordWrites.values(), ...(heldTextReopen?.running ? [heldTextReopen.running] : []), ...readOnlyTakeIns]
  await readHeldRecordsAgain()
  if (running.length === 0) return
  await Promise.allSettled(running)
  await readHeldRecordsAgain()
}

/**
 * A record no longer counts as holding this page's text once neither it nor a copy a session
 * end kept of it holds exactly that text. A read that fails counts the same way. A check that
 * ends after the account changed does nothing. A record found gone or holding other text lets go
 * of the page's text there, as being told of the Discard or the write would (letGoHeldTexts).
 */
async function readHeldRecordsAgain(): Promise<void> {
  const accountEpoch = getAccountEpoch()
  for (const id of [...heldNoteRecords.keys()]) {
    const known = getHeldNoteRecord(id)
    if (!known || known.stored === null || known.onServer) continue
    const kept = await heldNoteTextStillKept(id, known.ref).catch(() => false)
    if (!isCurrentAccountEpoch(accountEpoch)) return
    const entry = heldNoteRecords.get(id)
    if (kept || entry?.ref !== known.ref) continue
    let unkept: HeldRecordBelief = { ...entry, stored: null, mayHold: recordText(entry) }
    heldNoteRecords.set(id, unkept)
    // Only a record found gone or holding other text lets go; one that could not be read does not.
    const state = await heldNoteTextKeptState(id, known.ref).catch(() => 'unknown' as const)
    if (!isCurrentAccountEpoch(accountEpoch)) return
    if (state === 'gone' && heldNoteRecords.get(id)?.ref === known.ref) {
      letGoOfHeldText(id, known.stored, known.ref.id)
      if (heldNoteRecords.get(id) === unkept) {
        unkept = { ...unkept, mayHold: undefined }
        heldNoteRecords.set(id, unkept)
      }
    }
    void clearIfOnServer(id, entry, unkept)
  }
  syncUnloadGuard()
}

/**
 * The record may be gone because replay, here or in another tab, sent this text: one read of the
 * server's copy tells. Until it does, and unless it holds exactly this text, the text counts as
 * only in this page.
 */
async function clearIfOnServer(id: string, was: HeldRecordBelief, unkept: HeldRecordBelief): Promise<void> {
  const read = await readLiveNote(id, was.collectionUid)
  if (!isCurrentAccountEpoch(was.accountEpoch) || heldNoteRecords.get(id) !== unkept) return
  if (read.kind !== 'note' || was.stored === null || !sameText(read, was.stored)) return
  heldNoteRecords.set(id, { ...was, onServer: true })
  syncUnloadGuard()
}

/** Replaces the held record only while it is still `current`. */
function replaceHeldNoteDraft(id: string, current: HeldNoteDraft, next: HeldNoteDraft): void {
  const entry = heldNoteDrafts.get(id)
  if (entry?.held !== current) return
  if (!letGoText(id, next.draft)) letGoHeldTexts.delete(id)
  heldNoteDrafts.set(id, { held: next, accountEpoch: entry.accountEpoch })
  void storeHeldText(id)
}

/** The note's running Save as a copy in this account, if any. */
export function getNoteCopyInFlight(id: string): Promise<NoteCopyResult> | undefined {
  const entry = noteCopiesInFlight.get(id)
  return entry && isCurrentAccountEpoch(entry.accountEpoch) ? entry.running : undefined
}

function getNoteCopyAttempt(id: string): NoteCopyAttempt | undefined {
  const entry = noteCopyAttempts.get(id)
  if (!entry) return undefined
  if (!isCurrentAccountEpoch(entry.accountEpoch)) {
    noteCopyAttempts.delete(id)
    return undefined
  }
  return entry.attempt
}

/** The notebook an earlier Save as a copy of this note's text was made for, if one is kept. */
export function getNoteCopyNotebook(id: string): string | undefined {
  return getNoteCopyAttempt(id)?.collectionUid
}

/**
 * Whether this attempt's item may be on the server, or may get there without this page: reopened after
 * a reload, possibly sent, or stored in the note's held record, from which another tab or a reload can
 * send it whatever this page's own upload found.
 */
function copyAttemptMayHaveLanded(id: string, attempt: NoteCopyAttempt): boolean {
  return attempt.item === null || attempt.dispatched === true
    || (attempt.stored !== undefined && getHeldNoteRecord(id) !== undefined)
}

/**
 * Whether a Save as a copy of the note's held text may already be on the server (see
 * copyAttemptMayHaveLanded), also after runNoteCopy dropped such an attempt: the editor then sends
 * that text only once it is edited.
 */
export function noteCopyMayHaveLanded(id: string): boolean {
  const attempt = getNoteCopyAttempt(id)
  if (attempt && copyAttemptMayHaveLanded(id, attempt)) return true
  const outOfView = noteCopiesOutOfView.get(id)
  if (outOfView === undefined) return false
  if (isCurrentAccountEpoch(outOfView)) return true
  noteCopiesOutOfView.delete(id)
  return false
}

/** Drops the note's copy attempt while it is still `attempt`, remembering one that may have landed. */
function dropNoteCopyAttempt(id: string, attempt: NoteCopyAttempt, accountEpoch: number): void {
  if (getNoteCopyAttempt(id) !== attempt) return
  if (copyAttemptMayHaveLanded(id, attempt)) noteCopiesOutOfView.set(id, accountEpoch)
  noteCopyAttempts.delete(id)
}

/** Whether a save of this text may be one of text this page let go of: checked without waiting. */
function mayHaveLetGo(id: string, text: NoteText): boolean {
  return letGoText(id, text) !== undefined || heldInRecord(id, text)
}

/**
 * Whether `text` is the note's held text and its record holds it as this page counts it, or may (a write
 * that could not finish, a read that failed), as for a Discard it is told of (forgetDiscardedHeldRecord); a
 * record that holds another tab's text, or other text, never held this.
 */
function heldInRecord(id: string, text: NoteText): boolean {
  const held = getHeldNoteDraft(id)
  const known = getHeldNoteRecord(id)
  if (!held || !sameText(held.draft, text) || !known || known.onServer) return false
  const inRecord = recordText(known)
  return inRecord !== undefined && sameText(inRecord, text)
}

/**
 * A save of exactly the note's held text that its record holds or may hold, as this page counts it, reads that
 * record again first: a Discard or a write in another tab that this page was never told of (no
 * BroadcastChannel, the back/forward cache, a tab closed before it told) lets go of the text here
 * as being told would. A read that fails or cannot open the record proves nothing: the save goes on.
 * So does a Discard or a write this page is told of while that read runs, whatever the read found.
 */
async function recordNoLongerHolds(id: string, text: NoteText): Promise<boolean> {
  const known = getHeldNoteRecord(id)
  if (!known || !heldInRecord(id, text)) return false
  const accountEpoch = getAccountEpoch()
  let kept: 'kept' | 'gone' | 'unknown'
  try {
    kept = await heldNoteTextKeptState(id, known.ref)
  } catch {
    kept = 'unknown'
  }
  if (!isCurrentAccountEpoch(accountEpoch)) return false
  if (kept !== 'gone' || heldNoteRecords.get(id)?.ref !== known.ref) return letGoText(id, text) !== undefined
  letGoOfHeldText(id, text, known.ref.id)
  heldNoteRecords.set(id, { ...known, stored: null, mayHold: undefined, accountEpoch })
  syncUnloadGuard()
  return letGoText(id, text) !== undefined
}

/**
 * Text this page let go of because another tab stored text in its record since: whether that record
 * now holds exactly this text again (that tab held it again unchanged). The page then counts the
 * record as holding it once more, and no longer lets go of it. A read that fails proves nothing. A record
 * that also holds a copy this page's own attempt does not (another tab's Save as a copy) stays that
 * tab's: this page's writes would store the text without that copy, and a reload would make another.
 * Another tab storing in the record again while it is read makes the page read it once more, at most
 * MAX_HELD_RECORD_TRIES reads in all; after the last the text stays let go of. While a Discard of that record
 * runs here (heldRecordDiscards), the text stays let go of: the record still holds it only until the delete.
 */
async function stillHeldInRecord(id: string, text: NoteText): Promise<boolean> {
  const accountEpoch = getAccountEpoch()
  for (let tries = 0; tries < MAX_HELD_RECORD_TRIES; tries++) {
    // Read afresh each time: a Discard heard meanwhile lets go of the text with no record to read.
    const letGo = letGoText(id, text)
    if (!letGo?.record || heldRecordDiscards.has(letGo.record)) return false
    const records = await openHeldNoteRecords({ id: letGo.record }).catch(() => 'not-ready' as const)
    if (!isCurrentAccountEpoch(accountEpoch) || records === 'not-ready') return false
    // Let go of again since that read began (a Discard, other text), or no longer (released, other text held): the
    // read no longer answers for the text, which stays as it is now. A write in another tab is read once more below.
    // A Discard of the record pressed here while it was read is not over yet.
    if (letGoText(id, text) !== letGo || heldRecordDiscards.has(letGo.record)) return false
    const record = records.find((candidate) => candidate.itemUid === id && candidate.ref.id === letGo.record)
    if (!record || !sameText(record.draft, text)) return false
    // Discarded since that read began.
    if (heldRecordWasDiscarded(id, record.ref)) return false
    // Stored in by another tab again since that read began: read once more.
    if (heldRecordWrittenSince(id, record.ref)) continue
    if (record.copy) {
      const own = getNoteCopyAttempt(id)?.stored
      if (!own || own.uid !== record.copy.uid || own.revision !== record.copy.revision) return false
    }
    letGoHeldTexts.delete(id)
    markHeldTextRuns(id, text, false)
    knowHeldRecordPayload(record.ref)
    const known = getHeldNoteRecord(id)
    if (known?.ref.id === record.ref.id) {
      // The queued text this page's own write found there stays known: later writes keep the base it was typed on.
      const ref: HeldNoteRecordRef = { ...record.ref, ...(known.ref.queued ? { queued: known.ref.queued } : {}) }
      heldNoteRecords.set(id, { ref, collectionUid: known.collectionUid, stored: text, accountEpoch })
    }
    syncUnloadGuard()
    return true
  }
  return false
}

/**
 * After a save stopped because its held text was discarded or replaced while it ran: whether that text is to
 * be sent after all, as a Discard that was still running did not go through, or another tab only stored this
 * same text in the record again. A save the page dropped (`run`) stays dropped, also once the note's let-go is
 * forgotten. A Discard running here of the record the text was let go of with is waited for too, so the press
 * ends first: the text then goes out only when that Discard did not go through.
 */
async function heldTextWantedAfterAll(id: string, text: NoteText, run: HeldTextRun): Promise<boolean> {
  await heldTextDiscardRunning(id, text)?.catch(() => false)
  const letGoRecord = letGoText(id, text)?.record
  if (letGoRecord) await heldRecordDiscards.get(letGoRecord)?.catch(() => false)
  return letGoText(id, text) ? stillHeldInRecord(id, text) : !run.dropped
}

/**
 * A save of text this page let go of (letGoHeldTexts) sends nothing. One fresh read tells whether
 * the server already holds exactly that text, as when another tab's save of it landed: the save
 * is then done at that revision. A note that moved on since the text's base, or was deleted, is
 * refused as changed, as its save would be. Otherwise the text waits for an edit or a copy
 * (onNotSent). A read that fails (offline, unreadable) concludes nothing: the next save reads again.
 */
async function savedElsewhereOnly(id: string, text: NoteText, capture: NoteSaveCapture, accountEpoch: number): Promise<boolean> {
  // While the note's notebook takes no writes from this account, nothing is read either; a
  // refusal would hold the text again.
  const shown = useNoteStore.getState()
  const now = shown.notes.find((n) => n.id === id)
  if (!now || !shown.canWriteNote(now)) {
    capture.onNotSent?.(false)
    return false
  }
  const read = await readNewerNoteVersion(id).catch((): NewerNoteVersion => ({ kind: 'unknown' }))
  if (!isCurrentAccountEpoch(accountEpoch)) return false
  // A blank title comes back as "Untitled" (noteFromEtebaseItem in packages/core).
  const sameTitle = read.kind === 'note' && (read.title === text.title || (!text.title.trim() && read.title === UNTITLED))
  if (read.kind === 'note' && read.revision && sameTitle && read.content === text.content) {
    capture.onSaved?.(read.revision)
    return true
  }
  const base = capture.base.revision
  if (read.kind === 'deleted' || (read.kind === 'note' && read.revision && base !== null && read.revision !== base)) {
    capture.onRefused?.('changed')
    return false
  }
  capture.onNotSent?.(read.kind === 'note')
  return false
}

/**
 * A fresh, read-only look at the note's server copy (#1113 D1). The version read
 * becomes the note's list row and cached SDK item together, as a sync of that one
 * note would, only while the note's text is unsaved here (so no editor adopts it)
 * and only over the exact row and cached item the read started from. A row with no
 * known revision (a running save's optimistic record, or one not yet paired with
 * its cached item) is left to the save or sync that pairs it.
 */
export async function readNewerNoteVersion(id: string): Promise<NewerNoteVersion> {
  const accountEpoch = getAccountEpoch()
  const shown = useNoteStore.getState().notes.find((n) => n.id === id)
  const cached = useEtebaseStore.getState().itemCache.get(id)
  const read = await readLiveNote(id, shown?.notebookId)
  if (
    read.kind === 'note' && read.revision && shown && shown.revision !== null && read.revision !== shown.revision
    && isCurrentAccountEpoch(accountEpoch) && hasUnsavedNoteText(id)
    && useNoteStore.getState().notes.includes(shown)
    && publishFetchedNoteItem(id, cached, read.item)
  ) {
    const { title, content, revision, updatedAt } = read
    // The version read is the live one, read after the row's revision and after this page's
    // writes, so it descends from them: a sync row at one of them is older, as after a write.
    noteWriteAccepted(id, revision, [shown.revision])
    useNoteStore.setState((state) => ({
      notes: state.notes.map((n) => (n === shown ? { ...n, title, content, revision, updated_at: updatedAt } : n)),
    }))
  }
  return read
}

/**
 * The copy itself: builds or revises the item and records it before the upload,
 * uploads it, and on a confirmed copy does everything a new note does here. Any
 * failure keeps the attempt, so a retry cannot make a second copy; a tombstone
 * for the copy's UID, or the release of the held text, retires it.
 */
async function runNoteCopy(
  id: string,
  held: HeldNoteDraft,
  accountEpoch: number,
  get: () => NoteState & NoteActions,
  set: (partial: (state: NoteState & NoteActions) => Partial<NoteState>) => void,
  chosenNotebookId?: string,
): Promise<NoteCopyResult> {
  const notesAccess = captureAndroidNotesAccess('notes')
  const failed = (reason: NoteCopyFailure): NoteCopyResult => ({ kind: 'failed', reason })
  try {
    let attempt = getNoteCopyAttempt(id)
    const { lists } = useNotebookStore.getState()
    const listed = (uid: string | undefined) => (uid ? lists.find((list) => list.id === uid) : undefined)
    // A notebook deleted elsewhere takes no copy, nor does one this account no longer lists once
    // Notes has loaded: the server would accept the copy there, out of view.
    const gone = (uid: string) => isNotebookKnownDeleted(uid)
      || (!listed(uid) && useEtebaseStore.getState().domainLoadState.notes === 'loaded')
    const ownId = get().notes.find((n) => n.id === id)?.notebookId
    const ownGone = !ownId || gone(ownId)
    // The copy goes into the note's own notebook. When that is gone, it goes only into a
    // notebook the user chose for it, which may be shared with other people. A notebook the
    // user chose is kept even when their own one reads as live again meanwhile.
    const target = () => (chosenNotebookId ? (!gone(chosenNotebookId) ? chosenNotebookId : undefined) : !ownGone ? ownId : undefined)
    // A notebook the editor offers for the copy: another shown, writable one.
    const offered = (uid: string) => {
      const notebook = listed(uid)
      return Boolean(notebook && uid !== ownId && notebook.visible && canWriteNotebook(notebook))
    }
    if (attempt?.item && gone(attempt.collectionUid)) {
      // Prepared for that notebook in this page: any copy of it that landed is out of view.
      dropNoteCopyAttempt(id, attempt, accountEpoch)
      attempt = undefined
    }
    if (attempt && !attempt.item && attempt.stored) {
      // Reopened after a reload from a record kept with the note's own notebook. A copy put in
      // another notebook before the reload is found by the listed notebook that opens it, so it
      // is sent again rather than made twice.
      const stored = attempt.stored
      const held = (uid: string) => useEtebaseStore.getState().collections.notes.some((notebook) => notebook.uid === uid)
      const candidates = [
        ...lists.filter((list) => list.id === attempt!.collectionUid),
        ...lists.filter((list) => list.id !== attempt!.collectionUid),
      ]
      let found: string | undefined
      // Whether every listed notebook was tried: one found deleted or unreadable since it was
      // listed (perhaps a one-off 404), or one not held in this page, may still hold the copy.
      let triedAll = true
      for (const list of candidates) {
        if (gone(list.id) || !held(list.id)) {
          triedAll = false
          continue
        }
        if (!await loadNoteCopyItem(list.id, stored)) continue
        found = list.id
        break
      }
      if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
      if (found) {
        if (found !== attempt.collectionUid) {
          attempt = { ...attempt, collectionUid: found }
          noteCopyAttempts.set(id, { attempt, accountEpoch })
        }
      } else if (gone(attempt.collectionUid)
        || (triedAll && useEtebaseStore.getState().domainLoadState.notes === 'loaded' && isOwnNoteCopyItem(attempt.collectionUid, stored))) {
        // The notebook it was made for is gone, or, with Notes loaded, every notebook this
        // account lists was tried and none opens this intact copy (it went to a notebook no
        // longer listed, or no longer decrypts): any copy of it that landed is taken as out of
        // view. One in a notebook marked deleted after a one-off 404 may still show up there.
        dropNoteCopyAttempt(id, attempt, accountEpoch)
        attempt = undefined
      }
      // Otherwise (before Notes has loaded, while a listed notebook could not be tried, or for a
      // record that does not load as its own item) the load below fails, and the stored copy is
      // never replaced by a new UID.
    }
    if (attempt && chosenNotebookId && attempt.collectionUid !== chosenNotebookId && listed(attempt.collectionUid)) {
      if ((attempt.item && !attempt.dispatched) || !offered(attempt.collectionUid)) {
        // Nothing of it left this page, or the notebook it may be in can no longer be picked to
        // take the text: the notebook picked now takes the copy.
        dropNoteCopyAttempt(id, attempt, accountEpoch)
        attempt = undefined
      } else {
        // It may already be on the server there: it is neither sent to another notebook nor made
        // twice, and the user is told where it may be.
        return failed('elsewhere')
      }
    }
    if (attempt && !chosenNotebookId && attempt.collectionUid !== ownId && listed(attempt.collectionUid)) {
      if (!offered(attempt.collectionUid)) {
        // An earlier copy of this text may be in another notebook that can no longer be picked
        // to take the text: the copy goes where it would without one.
        dropNoteCopyAttempt(id, attempt, accountEpoch)
        attempt = undefined
      } else {
        // An earlier copy of this text went to another notebook the user picked then (found
        // again after a reload), which may be shared with other people: newer text goes there
        // only when the user picks it again.
        return failed('elsewhere')
      }
    }
    const notebookId = attempt ? attempt.collectionUid : target()
    const notebook = listed(notebookId)
    // Its own notebook is gone and no other one was chosen: the user picks one.
    if (!notebookId) return failed(ownGone ? 'notebook-deleted' : 'no-notebook')
    if (!notebook) return failed('no-notebook')
    if (!useAuthStore.getState().canWrite() || !canWriteNotebook(notebook)) return failed('read-only')
    const blocked = freeNoteBlock(notebookId)
    if (blocked) return failed(blocked)
    // Nothing is built or sent while the browser knows it is offline.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return failed('offline')
    const { noteToItemMeta } = await import('@silentsuite/core')
    if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
    if (attempt && !attempt.item) {
      // Reopened from the held record after a reload: the stored item, as it may have been sent.
      const loaded = attempt.stored ? await loadNoteCopyItem(attempt.collectionUid, attempt.stored) : null
      if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
      // Never replaced by a new UID: the stored copy may already be on the server.
      if (!loaded || !attempt.stored) return failed('unconfirmed')
      // The revisions sent before the reload, any of which may be the one that landed.
      const earlier = attempt.stored.sent.slice(0, -1).map((revision) => ({ revision, text: null }))
      attempt = {
        ...attempt,
        item: loaded.item,
        title: loaded.title,
        content: loaded.content,
        createdAt: loaded.mtime !== null ? new Date(loaded.mtime) : attempt.createdAt,
        sent: [...earlier, { revision: loaded.item.etag, text: { title: loaded.title, content: loaded.content } }],
        dispatched: true,
      }
      noteCopyAttempts.set(id, { attempt, accountEpoch })
    }
    const title = conflictCopyTitle(held.draft.title)
    const content = held.draft.content
    // Once a copy was sent with the most revisions, newer text goes onto it after it is confirmed.
    const revisable = !attempt || attempt.sent.length < MAX_NOTE_COPY_REVISIONS
    if (!attempt || (revisable && (attempt.title !== title || attempt.content !== content))) {
      const createdAt = new Date()
      const meta = noteToItemMeta({ title, updated_at: createdAt })
      // Newer text under the same UID, never the older text again; else a new copy.
      const item = attempt
        ? await reviseNoteCopyItem(attempt.item, content, meta)
        : await prepareNoteCopyItem(notebookId, content, meta)
      if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
      if (!item) return failed('no-notebook')
      attempt = { item, collectionUid: notebookId, title, content, createdAt, sent: attempt?.sent ?? [], dispatched: attempt?.dispatched }
    }
    // Recorded before anything is sent: a lost response or a retry re-sends this same item.
    if (!attempt.sent.some((sent) => sent.revision === attempt!.item.etag)) {
      attempt.sent = [...attempt.sent, { revision: attempt.item.etag, text: { title: attempt.title, content: attempt.content } }]
    }
    if (attempt.stored?.revision !== attempt.item.etag) {
      attempt.stored = storeNoteCopyItem(attempt.collectionUid, attempt.item, attempt.sent.map((sent) => sent.revision)) ?? undefined
    }
    const hadRecord = getHeldNoteRecord(id) !== undefined
    noteCopyAttempts.set(id, { attempt, accountEpoch })
    // The copy goes into the held text's record before it is sent (#1113 D1), so a lost
    // response and a reload still re-send this same item. Text kept in its record is
    // never copied with an item the record does not hold. Text whose record another tab
    // has filled since is in no record, so it is copied from this page, as text that never
    // had one: a retry here re-sends this same item, and no reload can reopen the text.
    const where = await storeHeldText(id)
    if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
    if (where === 'stored' && !attempt.stored) return failed('unconfirmed')
    if (where === 'page-only' || where === 'blocked') {
      // The first write may have finished late or both reads after insertion may have
      // failed. Check whether the stored draft lacks this copy before uploading it.
      // If storage is unavailable and the page knows no record, allow a page-only copy.
      if (hadRecord || getHeldNoteRecord(id) !== undefined) return failed('unconfirmed')
      const onDisk = await heldRecordHoldsTextWithoutCopy(id, held.draft, attempt.stored)
      if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
      if (onDisk === true) return failed('unconfirmed')
    }
    if (!notesAccess()) return { kind: 'stale' }
    // Counts as sent from here on, unless the upload reports that nothing it sent landed:
    // nothing left this page, or the server refused the copy.
    const wasDispatched = attempt.dispatched
    attempt.dispatched = true
    const upload = await uploadNoteCopyItem(attempt.collectionUid, attempt.item, { title: attempt.title, content: attempt.content })
    if ((upload.kind === 'unconfirmed' && upload.unsent) || upload.kind === 'no-notebook' || upload.kind === 'note-limit' || upload.kind === 'refused' || upload.kind === 'notebook-deleted') {
      attempt.dispatched = wasDispatched
    }
    if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
    if (upload.kind === 'deleted') {
      if (getNoteCopyAttempt(id) === attempt) noteCopyAttempts.delete(id)
      return failed('deleted')
    }
    if (upload.kind === 'refused') return failed('read-only')
    if (upload.kind !== 'copied') return failed(upload.kind)
    const copyId: string = upload.item.uid
    const copy: StoredNote = {
      id: copyId,
      uid: copyId,
      title: upload.title,
      content: upload.content,
      notebookId: attempt.collectionUid,
      created_at: attempt.createdAt,
      updated_at: attempt.createdAt,
      revision: upload.revision,
    }
    set((state) => (state.notes.some((n) => n.id === copyId) ? {} : { notes: [...state.notes, copy] }))
    // The server held another revision of the copy (a 409).
    if (upload.title !== title || upload.content !== content) {
      const ours = attempt.sent.find((sent) => sent.revision === upload.revision)
      if (!ours) {
        // Another device changed the copy since it landed. When every revision this tab sent
        // holds this text, the one that landed did too, and the copy is confirmed. Otherwise
        // nothing shows this text reached the server: it stays held here, and its record drops
        // the copy, so the next Save as a copy makes a new one.
        if (!attempt.sent.every((sent) => sent.text !== null && sameText(sent.text, { title, content }))) {
          if (getNoteCopyAttempt(id) === attempt) noteCopyAttempts.delete(id)
          await storeHeldText(id)
          if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
          return failed('changed')
        }
      } else {
        // An earlier revision this tab sent: the current text goes onto it as an edit of that
        // revision. Text the copy already holds here (typing in it, or its own failed save)
        // is never replaced.
        if (isNoteSaveClosing(copyId) || hasUnsavedNoteText(copyId)) return failed('unconfirmed')
        // The revision holds the text it was sent with, which the server just returned.
        const sentText = ours.text ?? { title: upload.title, content: upload.content }
        const carried: HeldNoteDraft = { draft: { title, content }, base: { ...sentText, revision: ours.revision } }
        // The newer text stays recoverable until the server confirms it: it goes into the
        // copy's own record before this note's record is released. Stored text whose copy
        // record cannot be written stays held here, and a retry carries it again.
        const kept = await holdNoteText(copyId, carried)
        if (!isCurrentAccountEpoch(accountEpoch)) return { kind: 'stale' }
        if (kept !== 'stored' && where === 'stored') {
          releaseHeldNoteDraft(copyId, carried)
          return failed('unconfirmed')
        }
      }
    }
    if (getNoteCopyAttempt(id) === attempt) noteCopyAttempts.delete(id)
    return { kind: 'copied', id: copyId, notebookId }
  } catch (err) {
    if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return { kind: 'stale' }
    console.error('[note-store] Failed to save a note copy', getSafeErrorDetails(err))
    // Unknown, as anything after a send can be: the attempt stays for a retry.
    return failed('unconfirmed')
  }
}

/** Whether an editor that closed still has a save of this note running. */
export function isNoteSaveClosing(id: string): boolean {
  return closingNoteSaves.has(id)
}

/** An editor closed with a save still to finish; the note opens read-only until it does. */
export function beginClosingNoteSave(id: string): void {
  closingNoteSaves.set(id, (closingNoteSaves.get(id) ?? 0) + 1)
  useNoteStore.setState({ closingNoteIds: [...closingNoteSaves.keys()] })
  syncUnloadGuard()
}

export function endClosingNoteSave(id: string): void {
  const count = closingNoteSaves.get(id)
  if (count === undefined) return
  if (count > 1) closingNoteSaves.set(id, count - 1)
  else closingNoteSaves.delete(id)
  useNoteStore.setState({ closingNoteIds: [...closingNoteSaves.keys()] })
  syncUnloadGuard()
  // Replay held this note's text as read-only while the closing save ran: taken in now.
  const deferred = closingNoteSaves.has(id) ? undefined : readOnlyAfterClosingSave.get(id)
  if (deferred) {
    readOnlyAfterClosingSave.delete(id)
    if (isCurrentAccountEpoch(deferred.accountEpoch)) takeInHeldRecordReadOnly(id, deferred.ref.id)
  }
}

/** The note's current reconciliation obligation in this account, if any. */
export function getNoteObligation(id: string): object | undefined {
  const entry = noteObligations.get(id)
  if (!entry) return undefined
  if (!isCurrentAccountEpoch(entry.accountEpoch)) {
    noteObligations.delete(id)
    return undefined
  }
  return entry.obligation
}

/** Sets the note's obligation if absent (triggers T1–T3) and returns the current one. */
export function markNoteObligation(id: string): object {
  const existing = getNoteObligation(id)
  if (existing) return existing
  const obligation = {}
  noteObligations.set(id, { obligation, accountEpoch: getAccountEpoch() })
  return obligation
}

/** Releases the note's obligation only if it is still this exact object. */
export function releaseNoteObligation(id: string, obligation: object): void {
  if (noteObligations.get(id)?.obligation === obligation) noteObligations.delete(id)
}

/** Registers a mounted editor; the returned function removes only this registration. */
export function registerNoteEditor(id: string, editor: MountedNoteEditor): () => void {
  const entry = { editor, accountEpoch: getAccountEpoch() }
  mountedEditors.set(id, entry)
  return () => {
    if (mountedEditors.get(id) === entry) mountedEditors.delete(id)
    syncUnloadGuard()
    unsavedNoteTextChanged()
  }
}

/** An open editor's typing or save state changed: the leave prompt and the watches of held edits follow it. */
export function noteEditorStateChanged(): void {
  syncUnloadGuard()
  unsavedNoteTextChanged()
}

/** The note's mounted editor in this account, if any. */
export function getMountedNoteEditor(id: string): MountedNoteEditor | undefined {
  const entry = mountedEditors.get(id)
  if (!entry || !isCurrentAccountEpoch(entry.accountEpoch)) return undefined
  return entry.editor
}

/**
 * Whether the note has text this page has not saved: typing in its open editor,
 * or text held after a failed save (#1113 D1). Destructive and refresh paths keep
 * such a note, as they keep an open editor's unsaved typing (#744).
 */
export function hasUnsavedNoteText(id: string): boolean {
  return getMountedNoteEditor(id)?.isClean() === false || getHeldNoteDraft(id) !== undefined
}

/** T3: this context's own proved sealed write of a note obliges its mounted editor. */
export function noteSealedWriteAccepted(id: string): void {
  if (getMountedNoteEditor(id)) markNoteObligation(id)
}

/** T2: outstanding custody observed for a note obliges it in this account. */
export async function observeNoteCustody(id: string): Promise<void> {
  const accountEpoch = getAccountEpoch()
  const outstanding = await hasOutstandingNoteCustody(id)
  if (outstanding && isCurrentAccountEpoch(accountEpoch)) markNoteObligation(id)
}

/** Whether a fresh live copy proves the note still equals `base` with nothing outstanding. */
export async function proveNoteBase(id: string, base: SealedEditingBase): Promise<boolean> {
  const accountEpoch = getAccountEpoch()
  const proved = await proveLiveNoteBase(id, base)
  return proved && isCurrentAccountEpoch(accountEpoch)
}

/**
 * Account reset: drops every obligation and editor registration, with the
 * callbacks that hold draft text, and all held text. Epoch tags stay as a
 * second line of defence.
 */
export function resetNoteLifecycle(): void {
  noteObligations.clear()
  mountedEditors.clear()
  heldNoteDrafts.clear()
  closingNoteSaves.clear()
  noteCopyAttempts.clear()
  noteCopiesOutOfView.clear()
  noteCopiesInFlight.clear()
  // The records stay on the device: sign-out deletes them only after its own count and confirmation.
  heldNoteRecords.clear()
  discardedHeldRecords.clear()
  writtenHeldRecords.clear()
  heldRecordPayloadSince.clear()
  letGoHeldTexts.clear()
  heldRecordWrites.clear()
  reopenedHeldRows.clear()
  ownNoteWrites.clear()
  replayProofs.clear()
  replayedNoteWrites.clear()
  for (const watch of [...queuedNoteWatches.values()]) watch.stop()
  heldTextReopen = null
  // The preview keeps the last body it parsed in time, the last body the reader chose
  // to format anyway and the last one whose forced parse failed: all decrypted text.
  clearNotePreviewVerdict()
  readOnlyAfterClosingSave.clear()
  useNoteStore.setState({ closingNoteIds: [], heldTextReopen: 'idle', heldTextReopenedNotes: {} })
  syncUnloadGuard()
}

let heldTextReopen: { accountEpoch: number; running: Promise<void> | null; done: boolean; tries: number } | null = null
// A reopen that found the key not ready tries again a few times; the records stay as they are meanwhile.
const REOPEN_TRIES = 5
const REOPEN_RETRY_MS = 2000
// A queue that does not answer (a blocked database) keeps notes closed no longer than this.
const REOPEN_TIMEOUT_MS = 5000

/**
 * Takes reopened held texts into this page, unless the page already holds newer text for the note.
 * With `refusal`, each is taken as text refused for that reason rather than for its record's.
 * With `noOtherCustody` (the queue read after the record was opened shows no other outstanding custody
 * of the note), text moved onto the record's base drops the note's obligation, as a page start has none.
 */
function adoptReopenedHeldNotes(records: ReopenedHeldNote[], accountEpoch: number, refusal?: NoteRefusal, options: { noOtherCustody?: boolean } = {}): void {
  const rows: StoredNote[] = []
  for (const record of records) {
    const id = record.itemUid
    const recordBase: SealedEditingBase = { title: '', content: '', revision: record.base.revision, digestOnly: record.base.digest, prior: record.prior }
    // The same base for text typed on the record's text, which joins the texts replaced on it: a queued edit
    // may have reached the server with its answer lost.
    const typedOnRecordBase: SealedEditingBase = { ...recordBase, prior: [...record.prior, record.digest].slice(-32) }
    // The obligation (#744 T2) was owed by the lineage typed on the queued edit. Text moved onto the
    // record's base (digest-only) could seldom meet it: an obligated save needs a text proof, which such a
    // base gives only for a text replaced on it. A running save keeps the obligation it captured; an editor that sees other
    // custody later is obliged again (observeNoteCustody).
    const releaseObligation = () => {
      if (!options.noOtherCustody) return
      const owed = getNoteObligation(id)
      if (owed) releaseNoteObligation(id, owed)
    }
    // A base this page's editor or held text has from a queued save of exactly the record's text.
    const typedOnRecord = (base: SealedEditingBase) => base.digestOnly === undefined && base.revision === null
      && base.title === record.draft.title && base.content === record.draft.content
    // The page knows the record from now on, holding the text it opened to, unless a Discard
    // deleted it after it was read or another tab stored its own text in it since.
    const knowRecord = () => {
      if (heldRecordWasDiscarded(id, record.ref)) {
        letGoOfHeldText(id, record.draft)
        return
      }
      const writtenSince = heldRecordWrittenSince(id, record.ref)
      if (writtenSince) letGoOfHeldText(id, record.draft, record.ref.id)
      knowHeldRecordPayload(record.ref)
      heldNoteRecords.set(id, {
        ref: record.ref,
        collectionUid: record.collectionUid,
        stored: writtenSince ? null : record.draft,
        accountEpoch,
      })
    }
    const heldHere = getHeldNoteDraft(id)
    if (heldHere) {
      const known = getHeldNoteRecord(id)
      // The base this page's own write kept when it found the queued text in this record.
      const kept = known?.ref.id === record.ref.id ? known.ref.queued : undefined
      // Text a save held while replay held the record (the save ran across it): typed on exactly
      // the record's text, it goes on from the record's base and is stored in that record.
      if (refusal === 'read-only' && !known && !heldHere.copy && !record.copy && typedOnRecord(heldHere.base)) {
        heldNoteDrafts.set(id, { held: { ...heldHere, base: typedOnRecordBase, failed: 'read-only' }, accountEpoch })
        knowRecord()
        releaseObligation()
        const editor = getMountedNoteEditor(id)
        const from = editor?.base()
        if (editor && from && typedOnRecord(from)) editor.rebase?.(from, typedOnRecordBase)
        void storeHeldText(id)
      } else if (
        refusal === 'read-only' && kept && kept.base.revision !== null && !heldHere.copy && !record.copy
        && heldHere.failed !== 'changed' && heldHere.base.digestOnly === undefined && heldHere.base.revision === null
      ) {
        // That text's own write went into the record first (writeHeldNoteRecord), before or since the record
        // was read here: the page moves onto the base that write kept all the same, also when the note was typed
        // on again meanwhile, and keeps the record it knows, which may be newer than the one read. Never onto a
        // base with no revision, which nothing proves.
        const queuedText = heldHere.base
        const base: SealedEditingBase = { title: '', content: '', revision: kept.base.revision, digestOnly: kept.base.digest, prior: kept.prior }
        heldNoteDrafts.set(id, { held: { ...heldHere, base, failed: 'read-only' }, accountEpoch })
        releaseObligation()
        const editor = getMountedNoteEditor(id)
        const from = editor?.base()
        if (editor && from && from.digestOnly === undefined && from.revision === null && sameText(from, queuedText)) editor.rebase?.(from, base)
        // That write held it as not proved: it is written again, as text refused as read-only is held.
        if (heldHere.failed === 'unproved') void storeHeldText(id)
      }
      continue
    }
    // Typing in an open editor, or a closing editor's save, is newer than the record; the
    // record stays as custody, for the banner and the next load.
    const editor = getMountedNoteEditor(id)
    if (editor?.isClean() === false || closingNoteSaves.has(id)) {
      // Typing on exactly the record's text (the edit replay held, then typed on) goes on from the
      // record's base, and the page knows the record, so the typing's held text is stored in it.
      // Typing on any other text never replaces the record.
      if (refusal === 'read-only' && editor && !closingNoteSaves.has(id) && !getHeldNoteRecord(id) && !record.copy) {
        const from = editor.base()
        if (typedOnRecord(from) && editor.rebase?.(from, typedOnRecordBase)) {
          knowRecord()
          releaseObligation()
          syncUnloadGuard()
        }
      }
      // A closing save may still hold this text when it ends: the record is taken in then.
      if (refusal === 'read-only' && closingNoteSaves.has(id)) readOnlyAfterClosingSave.set(id, { ref: record.ref, accountEpoch })
      continue
    }
    // Taken in mid-session, a record a Discard, or a save its text went into, deleted after it was
    // read brings no text back: that text is gone or on the server.
    if (refusal && heldRecordWasDiscarded(id, record.ref)) continue
    heldNoteDrafts.set(id, {
      held: {
        draft: record.draft,
        // Only the base's revision and digest were stored: the reopened text always counts as unsaved.
        base: recordBase,
        // Failed text saves again when its editor opens; refused text waits for an edit or a copy.
        failed: refusal ?? (record.reason === 'retry-exhausted' ? 'error' : 'unproved'),
        ...(record.copy ? { copy: 'unconfirmed' as const } : {}),
        notebookId: record.collectionUid,
      },
      accountEpoch,
    })
    // A record a Discard deleted after it was read is not kept, and one another tab stored its text
    // in after it was read no longer holds this text: either way it is only in this page.
    knowRecord()
    releaseObligation()
    if (record.copy) {
      noteCopyAttempts.set(id, {
        attempt: {
          item: null,
          stored: record.copy,
          collectionUid: record.collectionUid,
          title: '',
          content: '',
          createdAt: new Date(record.mtime),
          sent: [],
        },
        accountEpoch,
      })
    }
    const row = heldNoteRow(id, record.collectionUid, record.draft, record.mtime)
    reopenedHeldRows.set(id, { row, accountEpoch })
    rows.push(row)
  }
  if (rows.length === 0) return
  // A held note the loaded list does not show is listed from its record, as a held note the server
  // stops listing stays listed; before the list loads, the load lists it (syncFromRemote).
  if (useEtebaseStore.getState().domainLoadState.notes === 'loaded') {
    useNoteStore.setState((state) => ({
      notes: [...state.notes, ...rows.filter((row) => !state.notes.some((n) => n.id === row.id))],
    }))
  }
  if (refusal) {
    // Taken in mid-session: only these notes' editors reopen, never another note's open editor.
    useNoteStore.setState((state) => {
      const reopened = { ...state.heldTextReopenedNotes }
      for (const row of rows) reopened[row.id] = (reopened[row.id] ?? 0) + 1
      return { heldTextReopenedNotes: reopened }
    })
  } else {
    useNoteStore.setState((state) => ({ heldTextReopenGen: state.heldTextReopenGen + 1 }))
  }
  syncUnloadGuard()
}

function heldNoteRow(id: string, notebookId: string, draft: { title: string; content: string }, mtime: number): StoredNote {
  const at = new Date(Number.isFinite(mtime) ? mtime : 0)
  return { id, uid: id, title: draft.title, content: draft.content, notebookId, created_at: at, updated_at: at, revision: null }
}

/**
 * Replay held a note's queued edit as its held text record, because this account can no longer
 * edit the note's notebook: this page takes that record, by its id (at its revision when given), as text
 * refused for that reason, so a clean open editor of the note reopens with it, says why and
 * offers Save as a copy. It saves again only once the notebook is listed writable. The skips of a
 * page start's reopen stay: text this page already holds for the note, typing in an open editor
 * (which goes on from the record's base when it was typed on the record's text), a closing save.
 * Another record, a record of another note, or one that moved on changes nothing.
 */
export async function heldNoteRecordReadOnly(id: string, ref: { id: string; rev?: number }, options: { tellOtherTabs?: boolean } = {}): Promise<void> {
  const notesAccess = captureAndroidNotesAccess('notes')
  if (!notesAccess()) return
  const accountEpoch = getAccountEpoch()
  // A removal of held records for good while this runs is read again once it ends (recheckHeldRecords).
  const takeIn = (async () => {
    try {
      listenForChangesInOtherTabs()
      const records = await openHeldNoteRecords(ref)
      if (!isCurrentAccountEpoch(accountEpoch) || !notesAccess() || records === 'not-ready') return
      // Replay holds read-only text as 'retry-exhausted'; a record held for another reason keeps it, but for
      // one this page's own write of text refused as not proved marked 'base-changed' since (below).
      const record = records.find((candidate) => candidate.itemUid === id && candidate.ref.id === ref.id && candidate.reason !== 'target-missing')
      if (!record) return
      // Read after the record: the held record itself is not custody; a queue that cannot be read counts as other custody.
      const outstanding = await hasOutstandingNoteCustody(id)
      if (!isCurrentAccountEpoch(accountEpoch) || !notesAccess()) return
      if (record.reason === 'base-changed' && (getHeldNoteRecord(id)?.ref.id !== ref.id || getHeldNoteDraft(id)?.failed !== 'unproved')) return
      adoptReopenedHeldNotes([record], accountEpoch, 'read-only', { noOtherCustody: !outstanding })
    } finally {
      // The replaying tab tells the others, whatever it took itself: each decides by its own page.
      if (options.tellOtherTabs && isCurrentAccountEpoch(accountEpoch)) postHeldRecordReadOnly(id, ref.id)
    }
  })()
  readOnlyTakeIns.add(takeIn)
  try {
    await takeIn
  } finally {
    readOnlyTakeIns.delete(takeIn)
  }
}

/**
 * Takes in a record replay held as read-only, here after a closing save or in another tab, as its own
 * replay would, at whatever revision it has now (this tab or another may have stored newer text in it).
 */
function takeInHeldRecordReadOnly(noteId: string, recordId: string): void {
  heldNoteRecordReadOnly(noteId, { id: recordId }).catch((err) => {
    if (!(err instanceof AccountBoundaryChangedError)) console.error('[note-store] Failed to take in note text held as read-only', getSafeErrorDetails(err))
  })
}

/**
 * Reopens this account's held note text (#1113 D1) once per account: each note's
 * editor then starts from its text, with the reason and Save as a copy, and a copy
 * attempt stored with it is re-sent rather than made again. While this runs, the
 * notes page opens no editor. When the key is not available yet, nothing is
 * reopened, and it tries again up to REOPEN_TRIES times in all, REOPEN_RETRY_MS
 * apart; the records stay as they are.
 */
export function reopenHeldNoteText(): Promise<void> {
  const notesAccess = captureAndroidNotesAccess('notes')
  if (!notesAccess()) return Promise.resolve()
  // From the page's first reopen on, text another tab's replay holds as read-only reopens here too.
  listenForChangesInOtherTabs()
  const accountEpoch = getAccountEpoch()
  if (heldTextReopen?.accountEpoch === accountEpoch) {
    if (heldTextReopen.done) return Promise.resolve()
    if (heldTextReopen.running) return heldTextReopen.running
  }
  const tries = heldTextReopen?.accountEpoch === accountEpoch ? heldTextReopen.tries + 1 : 1
  const reopen = { accountEpoch, running: null as Promise<void> | null, done: false, tries }
  heldTextReopen = reopen
  useNoteStore.setState({ heldTextReopen: 'running' })
  reopen.running = (async () => {
    let done = false
    // Past the time limit the reopen stops for this page: notes open, the records stay
    // in the queue (the banner lists them) and the next load reopens them.
    let gaveUp = false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      listenForChangesInOtherTabs()
      const opening = openHeldNoteRecords()
      opening.catch(() => {})
      const timedOut = new Promise<'timed-out'>((resolve) => { timer = setTimeout(() => resolve('timed-out'), REOPEN_TIMEOUT_MS) })
      const records = await Promise.race([opening, timedOut])
      if (records === 'timed-out') {
        gaveUp = true
        return
      }
      if (!isCurrentAccountEpoch(accountEpoch) || !notesAccess() || records === 'not-ready') return
      adoptReopenedHeldNotes(records, accountEpoch)
      done = true
    } catch (err) {
      if (isCurrentAccountEpoch(accountEpoch) && !(err instanceof AccountBoundaryChangedError)) {
        console.error('[note-store] Failed to reopen held note text', getSafeErrorDetails(err))
      }
    } finally {
      clearTimeout(timer)
      if (heldTextReopen === reopen) {
        reopen.running = null
        reopen.done = done || gaveUp
        useNoteStore.setState({ heldTextReopen: done ? 'done' : 'idle' })
        if (!done && !gaveUp && tries < REOPEN_TRIES) {
          setTimeout(() => {
            if (heldTextReopen === reopen && isCurrentAccountEpoch(accountEpoch)) void reopenHeldNoteText()
          }, REOPEN_RETRY_MS)
        }
      }
    }
  })()
  return reopen.running
}

/**
 * Notes whose unsaved text exists only in this page: held text not in its record,
 * an open editor's unsaved typing, a closing save.
 */
export function noteIdsWithTextOnlyInPage(): ReadonlySet<string> {
  return noteTextOnlyInPage()
}

/** How many notes have text only in this page (noteIdsWithTextOnlyInPage). */
export function countNoteTextOnlyInPage(): number {
  return noteTextOnlyInPage().size
}

/** Local Notes obligations that must stay with this editor. */
export function hasUnsettledNoteText(): boolean {
  return editorHasUnsavedWork() || closingNoteSaves.size > 0 || noteCopiesInFlight.size > 0 ||
    heldNoteDrafts.size > 0 || heldRecordWrites.size > 0
}

/**
 * Saves what the open note editors hold and waits for the held records to be
 * written, so a count taken afterwards sees them (sign-out Sync now).
 */
export async function settleNoteTextForCount(): Promise<void> {
  const editors = [...mountedEditors.keys()].map((id) => getMountedNoteEditor(id)).filter((editor) => editor !== undefined)
  await Promise.all(editors.map((editor) => editor.flushAndWait().catch(() => undefined)))
  await Promise.all([...heldRecordWrites.values()])
}

/** A note's text that existed only in this page when a session end began (#1267). */
export interface PageNoteText {
  id: string
  held: HeldNoteDraft
}

/** How long a session end waits for closing saves and record writes before holding what it read. */
const SESSION_END_WAIT_MS = 5000

/** The text to hold for a note: an open editor's unsaved typing, else its held text. */
function pageTextOf(id: string): HeldNoteDraft | undefined {
  const held = getHeldNoteDraft(id)
  const editor = getMountedNoteEditor(id)
  const typed = editor && !editor.isClean() ? editor.draft?.() : undefined
  if (!editor || !typed) return held
  return {
    draft: typed,
    base: editor.base(),
    // A refusal stays with text typed on after it; anything else is held as not confirmed.
    failed: held?.failed ?? 'error',
    copy: held?.copy === 'running' ? undefined : held?.copy,
    notebookId: held?.notebookId,
  }
}

/**
 * Reads, synchronously and before a session end closes any editor (#1267), each
 * note whose text exists only in this page: an open editor's unsaved typing, or
 * held text its record does not hold. A closing save carries its own text; its
 * end holds it when it fails.
 */
/** A session end keeps changes while still signed in (#1267): editors are read-only until it ends or stays. */
export function pauseNoteEditing(paused: boolean): void {
  useNoteStore.setState({ editingPaused: paused })
}

export function readNoteTextOnlyInPage(): PageNoteText[] {
  const read: PageNoteText[] = []
  for (const id of noteTextOnlyInPage()) {
    const held = pageTextOf(id)
    if (held) read.push({ id, held })
  }
  return read
}

/**
 * Saves, on this device, open editors' typing on notes with queued work: such text
 * goes into that work, as the editor's own save does, and a held record of it would
 * be refused. Waits for those saves until `deadline` at most.
 */
async function saveTypingOverQueuedWork(deadline: number): Promise<void> {
  const saves: Promise<unknown>[] = []
  for (const id of [...mountedEditors.keys()]) {
    const editor = getMountedNoteEditor(id)
    if (!editor || editor.isClean() || !await hasOutstandingNoteCustody(id)) continue
    saves.push(editor.flushAndWait().catch(() => undefined))
  }
  if (saves.length === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all(saves),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())) }),
  ])
  clearTimeout(timer)
}

/**
 * Before a session end clears this page (#1267): saves typing on notes with queued
 * work into that work, waits, at most `timeoutMs` in all, for closing saves and held
 * record writes to end, then writes each note's text that is still only in this
 * page to its held record (the text as it is now, else as `read` found it), so the
 * session end can keep it with the other changes. Resolves false when storage did
 * not take any of that text (a write that failed, such as a full disk, or a record
 * that could not be updated), a closing save was still running, or the account changed.
 */
export async function holdNoteTextOnlyInPage(read: readonly PageNoteText[], timeoutMs = SESSION_END_WAIT_MS): Promise<boolean> {
  const accountEpoch = getAccountEpoch()
  const deadline = Date.now() + timeoutMs
  await saveTypingOverQueuedWork(deadline)
  if (!isCurrentAccountEpoch(accountEpoch)) return false
  while ((closingNoteSaves.size > 0 || heldRecordWrites.size > 0) && Date.now() < deadline) {
    // Each round ends on a timer turn: a closing save needs the event loop to finish, and a
    // race won by writes that already ended (or by none) would spin here until the deadline.
    await Promise.race([
      Promise.all([...heldRecordWrites.values()]).then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))),
      new Promise<void>((resolve) => setTimeout(resolve, 50)),
    ])
    if (!isCurrentAccountEpoch(accountEpoch)) return false
  }
  const remaining = noteTextOnlyInPage()
  const ids = new Set([...read.map((entry) => entry.id), ...remaining])
  // A closing save still running carries text no record holds: that text is not stored.
  let stored = closingNoteSaves.size === 0
  for (const id of ids) {
    if (!remaining.has(id) || !isCurrentAccountEpoch(accountEpoch)) continue
    const held = pageTextOf(id) ?? read.find((entry) => entry.id === id)?.held
    if (!held || recordHolds(id, held.draft)) continue
    // Text this page let go of is kept too, as text it could not confirm (writeHeldRecordNow).
    if (await holdNoteText(id, held) !== 'stored') stored = false
  }
  await Promise.all([...heldRecordWrites.values()])
  return stored && isCurrentAccountEpoch(accountEpoch)
}

/**
 * Whether the note's open editor holds typing begun after a destructive action was
 * authorized against `authorized` in `period` (#744 §9): an unsaved draft, or the same
 * editor in a later period. Such typing keeps its note shown.
 */
function typedSince(id: string, authorized: MountedNoteEditor | undefined, period: number | undefined): boolean {
  const current = getMountedNoteEditor(id)
  if (!current) return false
  return !current.isClean() || (current === authorized && current.periodGen() !== period)
}

// Shown when a save failed for a reason the server or this browser reported, never for a refusal
// or an offline save. The text stays in the editor, held as not saved.
const NOTE_SAVE_FAILED_TOAST = 'Note not saved: the server did not confirm the change. Your text is still here.'

// Shown when a delete is refused because the note's latest text is not saved yet (see deleteNote).
const NOTE_DELETE_TEXT_NOT_SAVED_TOAST =
  'Note not deleted: its latest text is not saved yet.'

/** A move this store refused before anything was written; `toast` says why and that nothing moved. */
class NoteMoveRefusedError extends Error {
  constructor(name: string, message: string, readonly toast: string) {
    super(message)
    this.name = name
  }
}

/** The source item's metadata cannot be decoded, or is not a map of fields. */
class NoteMetaUnreadableError extends NoteMoveRefusedError {
  constructor() {
    super(
      'NoteMetaUnreadableError',
      'Note metadata is unreadable',
      'Note not moved: some of its details could not be read. It stays in its notebook, unchanged.',
    )
  }
}

/**
 * The note's latest text is not saved: the save of an editor that closed still runs, or the text
 * is held after a failed save. A move would delete the item that text is saved or held against.
 */
class NoteMoveTextNotSavedError extends NoteMoveRefusedError {
  constructor() {
    super(
      'NoteMoveTextNotSavedError',
      'Note text is not saved yet',
      'Note not moved: its latest text is not saved yet.',
    )
  }
}

/** The cached source item is not saved at the revision the move removes. */
class NoteMoveSourceChangedError extends NoteMoveRefusedError {
  constructor() {
    super(
      'NoteMoveSourceChangedError',
      'Cached note is not at the revision being moved',
      'Note not moved: it changed since this page loaded it. It stays in its notebook. Move it again after sync finishes.',
    )
  }
}

/** Another client gave the source item a type other than a Markdown note. */
class NoteMoveNotANoteError extends NoteMoveRefusedError {
  constructor() {
    super(
      'NoteMoveNotANoteError',
      'Note item has a non-note type',
      'Note not moved: another app changed it into an item that is not a note. It stays in its notebook, unchanged.',
    )
  }
}

/**
 * The moved copy's metadata: every field of the source item, including fields
 * other clients wrote, with `own` (title and last-edit time) on top. Metadata
 * that cannot be decoded or is not a map is never dropped: the move is refused.
 * Metadata that decodes to null or undefined holds no fields, as on save. An
 * item `isNote` rejects is refused too, so a move never lands a non-note copy
 * that every client skips while it deletes the source.
 */
function movedNoteMeta(source: { getMeta?: () => unknown }, own: ItemMeta, isNote: (meta: ItemMeta) => boolean): ItemMeta {
  if (typeof source.getMeta !== 'function') throw new NoteMetaUnreadableError()
  let decoded: unknown
  try {
    decoded = source.getMeta()
  } catch {
    // The SDK error is not passed on: only this error's name is ever logged.
    throw new NoteMetaUnreadableError()
  }
  if (decoded == null) return { ...own }
  const prototype = typeof decoded === 'object' ? Object.getPrototypeOf(decoded) : undefined
  if (prototype !== Object.prototype && prototype !== null) throw new NoteMetaUnreadableError()
  if (!isNote(decoded as ItemMeta)) throw new NoteMoveNotANoteError()
  return { ...(decoded as ItemMeta), ...own }
}

interface NoteState {
  notes: StoredNote[]
  syncStatus: SyncStatus
  /** Notes whose closed editor still has a save running; they open read-only until it ends. */
  closingNoteIds: string[]
  /** Reopening this account's held note text (#1113 D1): no editor opens while it runs. */
  heldTextReopen: 'idle' | 'running' | 'done'
  /** Moves on when reopened held text was taken in, so an editor opened earlier starts again from it. */
  heldTextReopenGen: number
  /**
   * Per note, moves on when replay's held text of that note is taken into this page (its notebook
   * turned read-only), so only that note's clean open editor reopens with it.
   */
  heldTextReopenedNotes: Readonly<Record<string, number>>
  /** A session end keeps this account's changes while still signed in (#1267): editors are read-only. */
  editingPaused: boolean
}

/**
 * Every action captures the account epoch before its first await. Once logout
 * or an account switch moves the epoch on, a late result belongs to the old
 * account: it is never written into the store and never reported to the user.
 */
interface NoteActions {
  /**
   * Creates the note in Etebase first and only then adds it locally; throws if
   * that fails, or quietly with AccountBoundaryChangedError if the account changed.
   */
  createNote: (note?: NewNote) => Promise<StoredNote>
  /**
   * Resolves true once the change is saved remotely or queued for offline replay.
   * With a capture, the save goes only through the captured editing base (#744):
   * a refused save rolls back only its own optimistic record.
   */
  updateNote: (id: string, patch: Partial<Pick<Note, 'title' | 'content'>>, capture?: NoteSaveCapture) => Promise<boolean>
  /**
   * Resolves false (and restores the note) when the server delete fails, and
   * false without restoring anything when the account changed meanwhile.
   */
  deleteNote: (id: string) => Promise<boolean>
  /**
   * Moves a note to another notebook. An Etebase item belongs to one
   * collection, so the note is recreated there and removed from its old
   * notebook. Resolves with the note's new id, or null when nothing moved
   * or the account changed meanwhile.
   */
  moveNote: (id: string, notebookId: string) => Promise<string | null>
  /**
   * Saves a note's text as a new note in the same notebook, titled
   * "<title> (conflicted copy)" (#1113 D1). When that notebook is gone, the copy goes
   * into `notebookId`, a notebook the user chose; without one it fails with
   * 'notebook-deleted'. The text is held from the call on; a second call while one
   * runs gets the same result.
   */
  saveNoteCopy: (id: string, held: HeldNoteDraft, notebookId?: string) => Promise<NoteCopyResult>
  canWriteNote: (note: Note) => boolean
  /**
   * Replaces the list with a sync's rows. Returns, for the display cache, the listed rows
   * as saved: a row read before this page's own write of the note landed is replaced by
   * this page's saved row, or left out for a note this page deleted.
   */
  syncFromRemote: (notes: StoredNote[], touched?: ReadonlySet<string>) => StoredNote[]
}

/** The starred notebook when it is shown and writable, else the first such notebook by name. */
function defaultNotebookId(): string | undefined {
  const { lists, activeListId } = useNotebookStore.getState()
  return newNoteNotebook(lists, activeListId)?.id
}

function freeNoteBlock(notebookId: string): 'read-only' | 'note-limit' | null {
  if (useAuthStore.getState().hostedPlan !== 'free') return null
  const usage = currentUsage()
  if (collectionPaused(notebookId, usage)) return 'read-only'
  if (!usage?.incomingCollections.includes(notebookId)
    && ownNotes(useNoteStore.getState().notes, usage).length >= FREE_NOTES) return 'note-limit'
  return null
}

export const useNoteStore = create<NoteState & NoteActions>()(
  (set, get) => ({
    notes: [],
    syncStatus: 'synced' as SyncStatus,
    closingNoteIds: [],
    heldTextReopen: 'idle',
    heldTextReopenGen: 0,
    heldTextReopenedNotes: {},
    editingPaused: false,

    createNote: async (newNote: NewNote = {}) => {
      if (!androidDomainCanWrite('notes')) throw new NoteNotCreatedError('unavailable')
      if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
      const notebookId = newNote.notebookId ?? defaultNotebookId()
      const notebook = useNotebookStore.getState().lists.find((list) => list.id === notebookId)
      const blocked = notebook && freeNoteBlock(notebook.id)
      if (!notebook || !canWriteNotebook(notebook) || blocked === 'read-only') throw new Error('No writable notebook is available.')
      if (blocked === 'note-limit') throw new Error('Free includes up to 10 notes. Upgrade to Premium to add more.')

      const now = new Date()
      const draft: Omit<Note, 'id' | 'uid'> = {
        title: newNote.title?.trim() ? newNote.title : 'Untitled',
        content: newNote.content ?? '',
        notebookId,
        created_at: now,
        updated_at: now,
      }

      // The list only ever shows notes that already have an Etebase item UID,
      // so there is no window in which an entry exists but cannot be saved.
      const accountEpoch = getAccountEpoch()
      const notesAccess = captureAndroidNotesAccess('notes')
      let itemUid: string | null = null
      // Unknown until the committed item reports its saved revision (#744).
      let committedRevision: string | null = null
      // Why no note was added, once known. The page words it; no generic toast is shown here.
      // Without a reason from createItem, the session was there but a queue guard or the collection was not.
      let refusal: NoteNotCreatedReason = 'unavailable'
      try {
        const { noteToItemMeta, savedRevisionOf } = await import('@silentsuite/core')
        // Check before the lower store sees anything: a late call would run as the next account.
        if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
        if (!notesAccess()) throw new AccountBoundaryChangedError()
        const etebase = useEtebaseStore.getState()
        if (!etebase.account) refusal = 'no-session'
        itemUid = etebase.account
          ? await etebase.createItem('notes', draft.content, undefined, notebookId, noteToItemMeta(draft), (item) => {
            // Content and revision come from the same committed SDK object.
            if (isCurrentAccountEpoch(accountEpoch)) committedRevision = savedRevisionOf(item)
          }, {
            // The page words the failure itself; a refusal is not a "try again".
            suppressErrorToast: true,
            onRefused: (reason) => { refusal = reason },
            onQueued: () => { refusal = 'queued' },
          })
          : null
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) {
          throw new AccountBoundaryChangedError()
        }
        console.error('[note-store] Failed to sync new note to Etebase', getSafeErrorDetails(err))
        refusal = 'failed'
      }
      if (!isCurrentAccountEpoch(accountEpoch)) throw new AccountBoundaryChangedError()
      if (!itemUid) throw new NoteNotCreatedError(refusal)

      const note: StoredNote = { id: itemUid, uid: itemUid, ...draft, revision: committedRevision }
      set((state) => ({ notes: [...state.notes, note] }))
      return note
    },

    updateNote: async (id, patch, capture) => {
      if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
      // Held text this page let go of is sent only once it is edited. Only a save of exactly the held
      // text waits for this check, so any other save sets its optimistic record at once, as before.
      const shown = capture ? get().notes.find((n) => n.id === id) : undefined
      const text = shown && { title: patch.title ?? shown.title, content: patch.content ?? shown.content }
      const heldAtStart = text !== undefined && (capture?.heldWhenCaptured === true || heldDraftIs(id, text))
      if (capture && text && mayHaveLetGo(id, text)) {
        const accountEpoch = getAccountEpoch()
        if ((letGoText(id, text) || await recordNoLongerHolds(id, text)) && !await stillHeldInRecord(id, text)) {
          if (!isCurrentAccountEpoch(accountEpoch)) return false
          return savedElsewhereOnly(id, text, capture, accountEpoch)
        }
        if (!isCurrentAccountEpoch(accountEpoch)) return false
      }
      // Read after that check: the row may have changed while the record was read.
      const existing = get().notes.find((n) => n.id === id)
      if (!existing || !get().canWriteNote(existing)) {
        // A note listed in a notebook this account may only read is refused for that reason, with
        // nothing sent, so its text waits as text refused as read-only does. Not a list entry built from
        // the offline copy, which lists every notebook at level 0 (display-only-notebooks.ts).
        const listed = existing && useNotebookStore.getState().lists.find((list) => list.id === existing.notebookId)
        if (capture && androidDomainCanWrite('notes') && !notebookListedFromCopy(listed?.id) && listed?.accessLevel === 0) capture.onRefused?.('read-only')
        return false
      }

      const accountEpoch = getAccountEpoch()
      const notesAccess = captureAndroidNotesAccess('notes')
      if (capture) {
        // The optimistic record has no known revision until its own save is accepted.
        const pending: StoredNote = { ...existing, ...patch, updated_at: new Date(), revision: null }
        optimisticNoteRecords.set(pending, existing)
        // Typed on the row it replaces, or on text another device's row has since replaced.
        const typedOnShown = capture.base.revision !== null
          ? capture.base.revision === existing.revision
          : !capture.base.digestOnly && listedTitle(capture.base.title) === listedTitle(existing.title) && capture.base.content === existing.content
        if (!typedOnShown) typedOverOtherText.add(pending)
        set((state) => ({ notes: state.notes.map((n) => (n.id === id ? pending : n)) }))
        // Only this save's own record is ever rolled back; a newer published one stays. A listing
        // kept out while the save ran is shown in its place, as it would have been without the save.
        const rollback = () => {
          if (!isCurrentAccountEpoch(accountEpoch)) return
          if (get().notes.includes(pending)) {
            const row = rowUnderRecord(pending, true) ?? existing
            set((state) => ({ notes: state.notes.map((n) => (n === pending ? row : n)) }))
          }
          // A queued record this save was typed over is shown again; its watch waited for this save.
          queuedNoteWatches.get(id)?.check()
        }
        if (!useEtebaseStore.getState().account) {
          rollback()
          return false
        }
        // Held text let go of or released since the editor captured the save, or since it started (the check
        // above), is not sent.
        const run: HeldTextRun | undefined = text && { id, text, dropped: heldAtStart && !heldDraftIs(id, text) }
        if (run) heldTextRuns.add(run)
        runningNoteRecords.add(pending)
        try {
          const { noteToItemMeta } = await import('@silentsuite/core')
          if (!isCurrentAccountEpoch(accountEpoch)) return false
          if (!notesAccess()) {
            rollback()
            return false
          }
          // Obligated if the captured obligation or the current map entry exists at dispatch (#744 §5).
          const owed = capture.obligation ?? getNoteObligation(id)
          const obligated = Boolean(capture.obligation || getNoteObligation(id))
          // Its held text was discarded, or another tab's took its place, while the save ran: nothing was sent.
          let stopped = false
          const heldText = run && {
            readAgain: () => recordNoLongerHolds(id, run.text),
            wanted: () => {
              stopped = run.dropped || letGoText(id, run.text) !== undefined || heldTextDiscardRunning(id, run.text) !== undefined
              return !stopped
            },
            countedInRecord: () => heldInRecord(id, run.text),
          }
          const save = () => useEtebaseStore.getState().updateItem('notes', id, pending.content, {
            meta: noteToItemMeta(pending),
            heldText,
            persistEncryptedOfflineContent: true,
            collectionUid: existing.notebookId,
            sealIntent: 'note',
            base: capture.base,
            obligated,
            onCustodyObserved: () => {
              if (isCurrentAccountEpoch(accountEpoch)) markNoteObligation(id)
            },
            onRefused: (reason) => {
              if (isCurrentAccountEpoch(accountEpoch)) capture.onRefused?.(reason)
            },
            onSaved: (etag, replaced) => {
              if (!isCurrentAccountEpoch(accountEpoch)) return
              // The base, the row the save started from and the revision it replaced are all
              // older than this save: a row at one of them, read by a sync while the save ran,
              // gives way to the save's own record.
              const older = noteWriteAccepted(id, etag, [capture.base.revision, existing.revision, replaced])
              const saved: StoredNote = { ...pending, revision: etag }
              const givesWay = (n: StoredNote) => n === pending || (n.id === id && n.revision !== null && older.has(n.revision))
              // A listing kept out while the save ran, at a revision this page has not moved past, may
              // be newer than this save: it is shown, not the saved text.
              const shown = get().notes.find((n) => n.id === id)
              const kept = shown && keptListing(shown)
              const other = kept && kept.row.revision !== null && !older.has(kept.row.revision) && !listsEarlierText(kept.row, pending) ? kept.row : undefined
              // A later save typed over this one is shown: if it is refused, the list ends on this one's row.
              if (shown && !other && saveRunsOver(pending)) deferredListings.set(shown, { row: saved, overQueued: false })
              set((state) => ({ notes: state.notes.map((n) => (givesWay(n) ? other ?? saved : n)) }))
              capture.onSaved?.(etag)
            },
          })
          let outcome = await save()
          if (outcome === false && stopped && run) {
            let wanted = await heldTextWantedAfterAll(id, run.text, run)
            if (!isCurrentAccountEpoch(accountEpoch)) return false
            if (wanted) {
              stopped = false
              outcome = await save()
              // Stopped a second time, the save ends: text still wanted then counts as a failed save.
              wanted = outcome !== false || !stopped || await heldTextWantedAfterAll(id, run.text, run)
              if (!isCurrentAccountEpoch(accountEpoch)) return false
            }
            if (!wanted) {
              rollback()
              return savedElsewhereOnly(id, run.text, capture, accountEpoch)
            }
          }
          if (!isCurrentAccountEpoch(accountEpoch)) return false
          if (outcome === false) {
            rollback()
            return false
          }
          if (outcome === 'queued') {
            queuedNoteRecords.add(pending)
            const kept = deferredListings.get(pending)
            if (kept) kept.overQueued = true
            watchQueuedRecord(id, pending)
            capture.onQueued?.()
          }
          // Proved acceptance releases only the obligation this save owed, if the map still holds it.
          if (obligated && owed) releaseNoteObligation(id, owed)
          return true
        } catch (err) {
          if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
          console.error('[note-store] Failed to sync note update to Etebase', getSafeErrorDetails(err))
          // A refused session token (401) ends the session and keeps this text (#1267): no try-again toast.
          if (!isSyncSessionRefusal(err) || !await endSessionOnSyncRefusal(err)) showErrorToast(NOTE_SAVE_FAILED_TOAST)
          rollback()
          return false
        } finally {
          runningNoteRecords.delete(pending)
          if (run) heldTextRuns.delete(run)
        }
      }

      const updated: StoredNote = { ...existing, ...patch, updated_at: new Date() }
      set((state) => ({ notes: state.notes.map((n) => (n.id === id ? updated : n)) }))

      if (!useEtebaseStore.getState().account) return false

      try {
        const { noteToItemMeta } = await import('@silentsuite/core')
        // Check before the lower store sees anything: a late call would run as the next account.
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        if (!notesAccess()) {
          set(state => ({ notes: state.notes.map(n => n === updated ? existing : n) }))
          return false
        }
        const etebase = useEtebaseStore.getState()
        const outcome = await etebase.updateItem('notes', id, updated.content, {
          meta: noteToItemMeta(updated),
          // Offline edits keep their body and title in the encrypted local
          // cache; the queue entry itself stays content-free.
          persistEncryptedOfflineContent: true,
          // After a reload while offline the note is known only from the local
          // cache, with no Etebase item in memory; the store then queues the
          // edit by UID under its notebook instead of dropping it.
          collectionUid: existing.notebookId,
        })
        return isCurrentAccountEpoch(accountEpoch) && outcome !== false
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
        console.error('[note-store] Failed to sync note update to Etebase', getSafeErrorDetails(err))
        if (!isSyncSessionRefusal(err) || !await endSessionOnSyncRefusal(err)) showErrorToast(NOTE_SAVE_FAILED_TOAST)
        return false
      }
    },

    deleteNote: async (id) => {
      if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
      const note = get().notes.find((n) => n.id === id)
      // Deleting an excess note remains possible after a downgrade.
      if (!note || !androidDomainCanWrite('notes')
        || !canWriteNotebook(useNotebookStore.getState().lists.find(list => list.id === note.notebookId))) return false

      const accountEpoch = getAccountEpoch()
      const notesAccess = captureAndroidNotesAccess('notes')
      if (!useEtebaseStore.getState().account) return false
      try {
        // Editor-bound authorization first (#744 §9): a mounted editor flushes, then must
        // show exactly the shown note, saved and idle. Not optimistic: nothing leaves first.
        const editor = getMountedNoteEditor(id)
        if (editor) {
          await editor.flushAndWait()
          if (!isCurrentAccountEpoch(accountEpoch)) return false
        }
        const shown = get().notes.find((n) => n.id === id)
        if (!shown) return false
        if (editor && !noteEditorMatches(editor, shown)) {
          // An open editor that keeps text not saved yet (held after a failed save, or a closing
          // save still running) does not show the row: nothing is sent, and the toast says why.
          if (isNoteSaveClosing(id) || getHeldNoteDraft(id) !== undefined) showErrorToast(NOTE_DELETE_TEXT_NOT_SAVED_TOAST)
          return false
        }
        const period = editor?.periodGen()
        const obligated = Boolean(getNoteObligation(id))
        let revision = shown.revision
        if (obligated || !revision) {
          // An obligated note or an unknown revision is proved against a fresh live copy first.
          const proved = await proveNoteRevision(id, { title: shown.title, content: shown.content, revision: shown.revision })
          if (!isCurrentAccountEpoch(accountEpoch) || !proved) return false
          revision = proved.revision
        }
        if (!notesAccess()) return false
        // Offline, a queued delete refuses every later record of the note (insertIfNoOutstanding),
        // so it is not admitted while the note's latest text is not saved: the last save of a closed
        // editor still runs, or the text is held after a failed save. That save's record, or the
        // held text's, stays possible.
        let refusedUnsaved = false
        // Text held only after this point was held by a save that failed while the delete ran.
        const heldBefore = getHeldNoteDraft(id) !== undefined
        const outcome = await useEtebaseStore.getState().deleteItem('notes', id, {
          collectionUid: shown.notebookId,
          conditional: true,
          expectedRevision: revision,
          offlineAllowed: !obligated,
          // Repeated inside the offline admission transaction.
          admit: () => {
            if (isNoteSaveClosing(id) || getHeldNoteDraft(id) !== undefined) {
              refusedUnsaved = true
              return false
            }
            const current = getMountedNoteEditor(id)
            return !current || noteEditorMatches(current, shown)
          },
        })
        if (!isCurrentAccountEpoch(accountEpoch)) return false
        if (outcome === false) {
          // Held text has its record waiting in the queue, which refuses the delete's offline
          // admission before the check above runs.
          if (refusedUnsaved || getHeldNoteDraft(id) !== undefined) showErrorToast(NOTE_DELETE_TEXT_NOT_SAVED_TOAST)
          return false
        }
        // Deleted on the server at that revision: a sync that read the note before stays without it.
        // A queued delete has not reached the server, which still lists the note.
        if (outcome === 'remote') noteWriteAccepted(id, null, [revision, shown.revision])
        // Typing begun on the open editor while the delete was in flight stays shown, and can only be refused.
        // So does a note whose closed editor's last save still runs: if that save fails, its text is
        // held on this row and in its notebook. A save that already failed while the delete ran
        // left its text held here: the row stays for it too.
        if (typedSince(id, editor, period) || isNoteSaveClosing(id)) return true
        if (!heldBefore && getHeldNoteDraft(id) !== undefined) return true
        set((state) => ({ notes: state.notes.filter((n) => n.id !== id) }))
        return true
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return false
        console.error('[note-store] Failed to sync note deletion to Etebase', getSafeErrorDetails(err))
        showErrorToast('Note not deleted: the delete could not be completed. The note is still in your list.')
        return false
      }
    },

    moveNote: async (id, notebookId) => {
      if (!useAuthStore.getState().canWrite()) throw new Error('Your subscription has ended. Upgrade to make changes.')
      const existing = get().notes.find((n) => n.id === id)
      if (!existing || !get().canWriteNote(existing)) return null
      if (existing.notebookId === notebookId) return id
      const target = useNotebookStore.getState().lists.find((list) => list.id === notebookId)
      if (!target || !canWriteNotebook(target)) return null

      const accountEpoch = getAccountEpoch()
      const notesAccess = captureAndroidNotesAccess('notes')
      const { account, itemCache } = useEtebaseStore.getState()
      if (!account || !itemCache.has(id)) return null

      try {
        // A move deletes the source, so it is authorized like a delete (#744 §9): a mounted
        // editor flushes and must show exactly the shown note, saved and idle.
        const editor = getMountedNoteEditor(id)
        if (editor) {
          await editor.flushAndWait()
          if (!isCurrentAccountEpoch(accountEpoch)) return null
        }
        const shown = get().notes.find((n) => n.id === id)
        if (!shown) return null
        // A closed editor's save still running, or text held after a failed save, is not saved yet:
        // nothing is read or written. That save's text, or the held text, stays with this item.
        // Checked before the open editor is: an editor that keeps held text does not show the row.
        if (isNoteSaveClosing(id) || getHeldNoteDraft(id) !== undefined) throw new NoteMoveTextNotSavedError()
        if (editor && !noteEditorMatches(editor, shown)) return null
        const period = editor?.periodGen()
        const obligated = Boolean(getNoteObligation(id))
        let revision = shown.revision
        // The copy's metadata and the revision the source delete uses always come from one read.
        let source: { getMeta?: () => unknown } | undefined
        if (obligated || !revision) {
          // A fresh proof: the copy takes the metadata of that same fresh read.
          const proved = await proveNoteRevision(id, { title: shown.title, content: shown.content, revision: shown.revision })
          if (!isCurrentAccountEpoch(accountEpoch) || !proved) return null
          revision = proved.revision
          source = proved.item
        }
        const { isMarkdownNoteItem, noteToItemMeta, savedRevisionOf } = await import('@silentsuite/core')
        // Check before the lower store sees anything: a late call would run as the next account.
        if (!isCurrentAccountEpoch(accountEpoch)) return null
        if (!notesAccess()) return null
        const etebase = useEtebaseStore.getState()
        // Otherwise the shown revision is paired with the cached item it was read or saved
        // from; a cached item at any other revision cannot supply the copy's metadata.
        const cached = etebase.itemCache.get(id)
        if (!source && (!cached || savedRevisionOf(cached) !== revision)) throw new NoteMoveSourceChangedError()
        // A move is not an edit: the title and last-edit time travel with the note, and
        // every other field, including those other clients wrote, stays as it was.
        const meta = movedNoteMeta(source ?? cached, noteToItemMeta(shown), isMarkdownNoteItem)
        const movedId = await etebase.moveItem('notes', id, shown.content, notebookId, shown.notebookId, meta, {
          sourceRevision: revision,
          offlineAllowed: !obligated,
          // A source delete that lost its connection may have landed: taking the copy back could lose the note.
          keepBothOnNetworkError: true,
        })
        if (!movedId || !isCurrentAccountEpoch(accountEpoch)) return null
        // The moved note is a new item: its revision is unknown until a paired read (#744).
        const moved: StoredNote = { ...shown, id: movedId, uid: movedId, notebookId, revision: null }
        if (typedSince(id, editor, period)) {
          // Typing begun while the move was in flight stays on the open editor's note; the copy joins the list.
          set((state) => ({ notes: [...state.notes, moved] }))
          return id
        }
        set((state) => ({ notes: state.notes.map((n) => (n.id === id ? moved : n)) }))
        return movedId
      } catch (err) {
        if (!isCurrentAccountEpoch(accountEpoch) || err instanceof AccountBoundaryChangedError) return null
        console.error('[note-store] Failed to move note', getSafeErrorDetails(err))
        showErrorToast(err instanceof NoteMoveRefusedError ? err.toast : 'Note not moved: the server did not confirm the move, or the note changed since this page loaded it. Move it again after sync finishes.')
        return null
      }
    },

    saveNoteCopy: (id, held, notebookId) => runAndroidDomainWrite<NoteCopyResult>('notes', { kind: 'stale' }, () => {
      const running = getNoteCopyInFlight(id)
      if (running) return running
      const accountEpoch = getAccountEpoch()
      // Held before the first await: an editor closing now leaves its text here.
      const record: HeldNoteDraft = { ...held, copy: 'running' }
      holdNoteDraft(id, record)
      const settled: Promise<NoteCopyResult> = runNoteCopy(id, record, accountEpoch, get, set, notebookId).then((result) => {
        if (result.kind === 'copied') releaseHeldNoteDraft(id, record)
        else if (result.kind === 'failed') replaceHeldNoteDraft(id, record, { ...record, copy: result.reason })
        if (noteCopiesInFlight.get(id)?.running === settled) noteCopiesInFlight.delete(id)
        syncUnloadGuard()
        return result
      })
      noteCopiesInFlight.set(id, { running: settled, accountEpoch })
      syncUnloadGuard()
      return settled
    }),

    canWriteNote: (note) => {
      if (!androidDomainCanWrite('notes')) return false
      if (!useAuthStore.getState().canWrite()) return false
      const notebook = useNotebookStore.getState().lists.find((list) => list.id === note.notebookId)
      if (useAuthStore.getState().hostedPlan === 'free') {
        if (collectionPaused(note.notebookId)) return false
        if (!currentUsage()?.incomingCollections.includes(note.notebookId ?? '') && !editableNotes(get().notes).includes(note.id)) return false
      }
      return canWriteNotebook(notebook)
    },

    syncFromRemote: (remoteNotes, touched) => {
      if (!androidDomainVisible('notes')) return get().notes
      const shown = new Map(get().notes.map((n) => [n.id, n]))
      const rows: StoredNote[] = []
      const saved: StoredNote[] = []
      let keptWaiting = false
      for (const row of remoteNotes) {
        const own = shown.get(row.id)
        if (!readBeforeOwnWrite(row, own)) {
          // An edit that has not reached the server, its save running or queued, stays shown; the
          // display cache gets the server's text, as for any listed row.
          if (own && listedBeforeWaitingSave(row, own)) {
            rows.push(own)
            const overQueued = showsOverQueuedRecord(own)
            // A listing of an edit this page still counts as queued says that another tab sent it:
            // only an edit queued over that one kept it out.
            deferredListings.set(own, { row, overQueued: queuedOverListed(row, own) })
            // A save that only runs has nothing in the queue to check or to send again.
            if (overQueued) {
              askQueuedRecordsAgain(own)
              keptWaiting = true
            }
          } else {
            rows.push(row)
          }
          saved.push(row)
          continue
        }
        // A row read before this page's own write of the note landed gives way to the row
        // this page holds, and a note this page deleted stays away.
        if (!own) continue
        rows.push(own)
        if (row.revision !== null && own.revision !== null) {
          void recacheOwnNoteItem(row.id, own.notebookId, row.revision, own.revision).catch(() => {})
        }
        // The display cache gets saved text only: not the text of a save still running, which
        // may yet be refused, and not a note this page deleted that typing keeps shown.
        if (getOwnNoteWrites(row.id)?.committed !== null) saved.push(rowBeforeRunningSaves(own))
      }
      // A note the server no longer lists stays shown while its open editor holds unsaved typing (#744),
      // while its text is held after a failed save (#1113 D1), or while the last save of its closed
      // editor runs: a failure of that save holds its text on this row and in its notebook.
      const remoteIds = new Set(rows.map((n) => n.id))
      const kept = get().notes.filter((n) => !remoteIds.has(n.id) && (hasUnsavedNoteText(n.id) || isNoteSaveClosing(n.id)))
      // Held text reopened from its record before the list loaded, for a note the list does not show.
      const listed = new Set([...remoteIds, ...kept.map((n) => n.id)])
      const reopened: StoredNote[] = []
      for (const [id, entry] of [...reopenedHeldRows]) {
        if (!isCurrentAccountEpoch(entry.accountEpoch)) reopenedHeldRows.delete(id)
        else if (!listed.has(id) && getHeldNoteDraft(id)) reopened.push(entry.row)
      }
      let next = [...rows, ...kept, ...reopened]
      if (touched) {
        const incoming = new Map(next.map(row => [row.id, row]))
        const merged: StoredNote[] = []
        for (const old of get().notes) {
          if (!touched.has(old.id)) merged.push(old)
          else if (incoming.has(old.id)) merged.push(incoming.get(old.id)!)
          incoming.delete(old.id)
        }
        next = merged.concat(Array.from(incoming.values()))
      }
      set({ notes: next, syncStatus: 'synced' })
      if (keptWaiting) serverListedWaitingNote()
      return saved
    },
  }),
)

export type { NewNote }

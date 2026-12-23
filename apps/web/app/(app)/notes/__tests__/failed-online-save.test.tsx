// @vitest-environment node
import { act, fireEvent, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import messages from '@/messages/en.json'

/**
 * Node's realm for bytes, encoders and crypto, as the pinned SDK and libsodium
 * require; a real jsdom supplies only the DOM names Node lacks. The shared setup
 * file loads react-dom before this file runs, and react-dom decides at load
 * whether a DOM exists, so a fresh react-dom client is loaded once the DOM is up.
 * The same harness as web744-note-editor.test.tsx.
 */
const harness = vi.hoisted(() => {
  const nodeProcess = (globalThis as any).process
  const { createRequire } = nodeProcess.getBuiltinModule('node:module')
  const path = nodeProcess.getBuiltinModule('node:path')
  const requireWeb = createRequire(path.resolve(__dirname, '../../../../package.json'))
  // IndexedDB belongs to Node's global, as in the node-environment store tests; with a
  // window present the auto installer would put it on the window instead.
  requireWeb('fake-indexeddb/auto')
  const { JSDOM } = requireWeb('jsdom')
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const window = jsdom.window
  const replaced: [string, PropertyDescriptor | undefined][] = []
  const install = (name: string, value: unknown) => {
    replaced.push([name, Object.getOwnPropertyDescriptor(globalThis, name)])
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  install('window', window)
  for (const name of Object.getOwnPropertyNames(window)) {
    // DOM names only: never anything Node already provides.
    if (name in globalThis) continue
    const value = window[name]
    install(name, typeof value === 'function' && !/^[A-Z]/.test(name) ? value.bind(window) : value)
  }
  // The browser says it is online, unless a case says otherwise: only the server cannot be reached.
  const navigatorOnLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
  for (const id of Object.keys(requireWeb.cache)) {
    if (/[\\/]react-dom[\\/](client\.js|cjs[\\/]react-dom-client\.)/.test(id)) delete requireWeb.cache[id]
  }
  const client = requireWeb('react-dom/client')
  return {
    window,
    createRoot: client.createRoot as (container: Element) => { render: (node: ReactNode) => void; unmount: () => void },
    restore() {
      for (const [name, descriptor] of replaced.reverse()) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
      }
      if (navigatorOnLine) Object.defineProperty(globalThis.navigator, 'onLine', navigatorOnLine)
      else delete (globalThis.navigator as any).onLine
      window.close()
    },
  }
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn(), reset: vi.fn() }) },
}))
// Only external UI widgets are replaced; the editor, stores, core and SDK are real.
vi.mock('@/app/components/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/app/components/MobileCollectionSheet', () => ({
  MobileCollectionSheet: () => null,
}))
vi.mock('react-markdown', () => ({
  default: ({ children }: { children: string }) => <div>{children}</div>,
}))
vi.mock('../MarkdownEditor', () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel, readOnly }: { value: string; onChange: (value: string) => void; ariaLabel: string; readOnly?: boolean }) => (
    <textarea aria-label={ariaLabel} value={value} readOnly={readOnly} onChange={(event) => onChange(event.target.value)} />
  ),
}))

import NotesPage from '../page'
import { PendingSyncBanner } from '@/app/components/PendingSyncBanner'
import { _resetOwedReplayForTests, isFullRefreshPending, replayAfterServerAnswered, useSyncStore } from '@/app/stores/use-sync-store'
import { _resetForTests as resetOfflineQueue, getAll } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { _resetDeletedNotebooksForTests, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isQueuedNoteRecord, resetNoteLifecycle, useNoteStore } from '@/app/stores/use-note-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSidebarStore } from '@/app/stores/use-sidebar-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import {
  EtebaseRequest,
  FINGERPRINT,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
  respond,
  serverText,
} from '@/app/stores/__tests__/web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title 265'
const BASE_BODY = 'BASE BODY R0 265'
const TYPED_TITLE = 'Typed title while the server was down 265'
const TYPED_BODY = 'TYPED WHILE THE SERVER WAS DOWN 265'
const MORE_BODY = 'TYPED WHILE THE SERVER WAS DOWN 265, AND MORE AFTER A LISTING'
const PEER_BODY = 'ANOTHER DEVICE WROTE THIS 265'
const AFTER_BODY = 'TYPED AFTER THE HELD EDIT WAS DISCARDED 265'
const NEWER_BODY = 'TYPED IN ANOTHER TAB ON THE WAITING EDIT 265'
const OTHER_TITLE = 'Another note 265'
const OTHER_BODY = 'ANOTHER NOTE BODY R0 265'
const OTHER_TYPED = 'TYPED IN ANOTHER NOTE WHILE THE SERVER WAS DOWN 265'
const ONLINE_LABEL = 'Saved on this device. Waiting to sync.'
const HELD_TEXT = messages.SharedSync.heldBaseChanged
const RETRIES_TEXT = messages.SharedSync.heldRetryExhausted

const mounted: { unmount: () => void }[] = []

function ui() {
  return within(document.body)
}

function renderNotesPage({ withBanner = false } = {}) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = harness.createRoot(container)
  act(() => {
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        {/* The shared banner, as the app shell mounts it above every page. */}
        {withBanner && <PendingSyncBanner />}
        <NotesPage />
      </NextIntlClientProvider>,
    )
  })
  let unmounted = false
  const view = {
    unmount: () => {
      if (unmounted) return
      unmounted = true
      act(() => root.unmount())
      container.remove()
    },
  }
  mounted.push(view)
  return view
}

/** Lets the real editor chain, SDK crypto and IndexedDB work finish. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  })
}

function hideTab() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  document.dispatchEvent(new harness.window.Event('visibilitychange'))
}

const titleBox = () => ui().getByRole('textbox', { name: 'Note title' }) as HTMLInputElement
const bodyBox = () => ui().getByRole('textbox', { name: 'Note body' }) as HTMLTextAreaElement
const label = () => ui().getByTestId('note-save-state').textContent
const shown = () => ({ title: titleBox().value, body: bodyBox().value, label: label() })

function showTab() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  document.dispatchEvent(new harness.window.Event('visibilitychange'))
}

/** Removes the note's queue records straight in IndexedDB, as another tab does: this tab is not told. */
async function removeInAnotherTab(itemUid: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('silentsuite-offline-queue')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('mutations', 'readwrite')
      const store = tx.objectStore('mutations')
      const all = store.getAll()
      all.onsuccess = () => {
        for (const record of all.result) if (record.itemUid === itemUid) store.delete(record.id)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

function storedNote(uid: string): any {
  return useNoteStore.getState().notes.find((note) => note.id === uid)
}

async function queuedEntries() {
  return (await getAll(queueGuard())).map((entry) => `${entry.type}:${entry.itemUid}${entry.held ? `:held ${entry.held}` : ''}`)
}

describe('a note save that fails while the browser stays online', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer
  let stopSync: () => void

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    _resetOwedReplayForTests()
    server = new ReferenceServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    useAuthStore.setState({ canWrite: () => true } as any)
    useExperimentalStore.setState({ hydrated: true, notesAccounts: [FINGERPRINT] } as any)
    useSidebarStore.setState({ isExpanded: true } as any)
    useSyncStore.setState({ isOnline: true })
    // The sync store's listeners, as the sync provider starts them for the app.
    stopSync = useSyncStore.getState().initializeSync()
  })

  afterEach(async () => {
    while (mounted.length > 0) mounted.pop()!.unmount()
    stopSync()
    // Unmount flushes finish against this case's reference server, never the real transport.
    await settle()
    await _resetDeletedNotebooksForTests()
    EtebaseRequest.default = originalRequest
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
    _resetOwedReplayForTests()
  })

  afterAll(() => {
    harness.restore()
  })

  async function openSavedNote({ withBanner = false, revisionKnown = true, secondNote = false } = {}) {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    // A second saved note in the same notebook, listed but not opened.
    let other: any = null
    if (secondNote) {
      other = await account.getCollectionManager().getItemManager(collection).create({ name: OTHER_TITLE, mtime: 1 }, OTHER_BODY)
      other.encryptedItem.__markSaved()
    }
    server.seed(collection, other ? [item, other] : [item])
    installNoteAccount(account, collection, item)
    if (other) {
      useEtebaseStore.setState((state) => ({
        itemCache: new Map([...state.itemCache, [other.uid, other]]),
        itemTypeMap: new Map([...state.itemTypeMap, [other.uid, 'notes']]),
        itemCollectionMap: new Map([...state.itemCollectionMap, [other.uid, collection.uid]]),
      }) as any)
    }
    useNotebookStore.setState({
      lists: [{ id: collection.uid, name: 'Notebook 265', color: '#fff', visible: true, accessLevel: 2 }],
      activeListId: 'all',
    } as any)
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [
        { id: item.uid, uid: item.uid, title: BASE_TITLE, content: BASE_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: revisionKnown ? item.etag : null },
        ...(other ? [{ id: other.uid, uid: other.uid, title: OTHER_TITLE, content: OTHER_BODY, notebookId: collection.uid, created_at: at, updated_at: at, revision: other.etag }] : []),
      ],
    } as any)
    renderNotesPage({ withBanner })
    fireEvent.click(ui().getByRole('button', { name: new RegExp(BASE_TITLE) }))
    await settle()
    // The note is open before a case starts, also on a busy machine.
    await act(() => vi.waitFor(() => expect(bodyBox().value).toBe(BASE_BODY), { timeout: 10_000 }))
    return { account, collection, item, other }
  }

  /** As the sync handler does: lists the notebook from the server and hands the rows to the note store. */
  async function syncNotes(collection: any) {
    const core = await import('@silentsuite/core')
    await useEtebaseStore.getState().refreshCollection('notes', collection.uid)
    const items = await useEtebaseStore.getState().fetchAllItems('notes')
    const rows = items.map((item) => ({ ...core.noteFromEtebaseItem(item.uid, item.content, item.meta, item.collectionUid), revision: item.revision }))
    act(() => useNoteStore.getState().syncFromRemote(rows))
    await settle()
    return rows
  }

  /** The server cannot be reached while the browser says it is online; the typed edit is queued. */
  async function saveFailsOnline(item: any, edit: { title?: string; body?: string }) {
    expect(navigator.onLine).toBe(true)
    expect(useSyncStore.getState().isOnline).toBe(true)
    server.offline = true
    if (edit.title !== undefined) fireEvent.change(titleBox(), { target: { value: edit.title } })
    if (edit.body !== undefined) fireEvent.change(bodyBox(), { target: { value: edit.body } })
    hideTab()
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(label()).toBe(ONLINE_LABEL)
  }

  /**
   * The server lists notes again but every write of a note fails as if the connection dropped, so
   * the sends a listing starts keep the edit waiting. Returns the function that lets writes through.
   */
  function writesFailOnNetwork() {
    const transport = EtebaseRequest.default
    EtebaseRequest.default = async (url: string, options: any) => {
      const method = String(options?.method ?? 'get').toLowerCase()
      const path = new URL(url).pathname.split('/').filter(Boolean).join('/')
      if (method === 'post' && path.endsWith('item/transaction')) throw new TypeError('Network request failed')
      return transport(url, options)
    }
    return () => { EtebaseRequest.default = transport }
  }

  /** The server answers again, but every write of a note gets a server error. Returns the function that lets writes through. */
  function writesGetServerErrors() {
    const transport = EtebaseRequest.default
    EtebaseRequest.default = async (url: string, options: any) => {
      const method = String(options?.method ?? 'get').toLowerCase()
      const path = new URL(url).pathname.split('/').filter(Boolean).join('/')
      if (method === 'post' && path.endsWith('item/transaction')) return respond(500, { detail: 'Server error' })
      return transport(url, options)
    }
    return () => { EtebaseRequest.default = transport }
  }

  /** The banner's button `name` on the notice of a held edit that says `text`. */
  function noticeButton(text: string, name: 'Retry' | 'Discard') {
    const notice = ui().getByText(text).closest('div')!.parentElement!
    return within(notice).getByRole('button', { name })
  }

  /** As the sync provider does after a successful poll. */
  async function successfulPoll() {
    let replayed = 0
    await act(async () => { replayed = await replayAfterServerAnswered(getAccountEpoch()) })
    await settle()
    return replayed
  }

  /** A replay of the whole queue, as a reconnect, Sync now and a page start run it. */
  async function replayWholeQueue() {
    let replayed = -1
    await act(async () => { replayed = await useSyncStore.getState().replayOfflineQueue() })
    await settle()
    return replayed
  }

  /** The note as a tab opened now lists it: the server's rows with the edits waiting in this browser's queue shown over them. */
  async function listedInNewTab(uid: string) {
    const before = useEtebaseStore.getState().offlineReplayBlocked
    useEtebaseStore.setState({ offlineReplayBlocked: false } as any)
    try {
      return (await useEtebaseStore.getState().fetchAllItems('notes', getAccountEpoch(), true)).find((row) => row.uid === uid)
    } finally {
      useEtebaseStore.setState({ offlineReplayBlocked: before } as any)
    }
  }

  /**
   * A reload: the page and every note state in memory go, and the page starts again as the app
   * does with the offline copy on, listing the notes with this browser's waiting edits shown over
   * them, then replaying the queue. The account and its SDK items stay in memory: they are the
   * server's copies, as the offline copy a start restores holds only item-list responses
   * (lib/offline-copy.ts). The replay runs as every other replay of this file. Resolves to what
   * it confirmed.
   */
  async function reload(uid: string) {
    while (mounted.length > 0) mounted.pop()!.unmount()
    resetNoteLifecycle()
    _resetOwedReplayForTests()
    useNoteStore.setState({ notes: [] })
    // The waiting edits are shown over the listing only once a start has its offline copy.
    const before = useEtebaseStore.getState().offlineReplayBlocked
    useEtebaseStore.setState({ offlineReplayBlocked: false } as any)
    const items = await useEtebaseStore.getState().fetchAllItems('notes', getAccountEpoch(), true)
      .finally(() => useEtebaseStore.setState({ offlineReplayBlocked: before } as any))
    const core = await import('@silentsuite/core')
    const rows = items.map((row) => ({ ...core.noteFromEtebaseItem(row.uid, row.content, row.meta, row.collectionUid), revision: row.revision }))
    act(() => useNoteStore.getState().syncFromRemote(rows))
    renderNotesPage({ withBanner: true })
    fireEvent.click(ui().getByRole('button', { name: new RegExp(storedNote(uid).title) }))
    await settle()
    // The note is open again before the replay, also on a busy machine.
    await act(() => vi.waitFor(() => expect(bodyBox().value).toBe(storedNote(uid).content), { timeout: 10_000 }))
    return replayWholeQueue()
  }

  it('keeps the typed text and the waiting label through listings of the server row it was typed on', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { title: TYPED_TITLE, body: TYPED_BODY })

    // The server is back but writes still fail, and syncs list the note at the edit's base.
    server.offline = false
    writesFailOnNetwork()
    for (let listing = 0; listing < 2; listing++) {
      const rows = await syncNotes(collection)
      expect(rows.find((row) => row.id === item.uid)).toMatchObject({ revision: item.etag, title: BASE_TITLE, content: BASE_BODY })
      expect(shown()).toEqual({ title: TYPED_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })
      // The note's row in the list keeps the typed title.
      expect(ui().getByRole('button', { name: new RegExp(TYPED_TITLE) })).toBeTruthy()
      expect(isQueuedNoteRecord(storedNote(item.uid))).toBe(true)
    }
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
  })

  it('with the base revision unknown, keeps the typed text through a listing with the text it was typed on', async () => {
    const { collection, item } = await openSavedNote({ revisionKnown: false })
    await saveFailsOnline(item, { body: TYPED_BODY })

    server.offline = false
    writesFailOnNetwork()
    const rows = await syncNotes(collection)
    expect(rows.find((row) => row.id === item.uid)).toMatchObject({ revision: item.etag, content: BASE_BODY })
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
  })

  it('shows the newer version another device wrote and clears the label; the automatic send then holds the edit with Retry and Discard', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })

    server.offline = false
    const peerItem = item._clone()
    await peerItem.setContent(PEER_BODY)
    await account.getCollectionManager().getItemManager(collection).transaction([peerItem])
    const rows = await syncNotes(collection)
    expect(rows.find((row) => row.id === item.uid)?.revision).not.toBe(item.etag)
    expect(shown()).toEqual({ title: BASE_TITLE, body: PEER_BODY, label: '' })

    // The next successful poll sends the edit, which replay holds: it was typed on an older version.
    expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held base-changed`])
    expect(await serverText(account, collection, item.uid)).toBe(PEER_BODY)
    const notice = ui().getByText(HELD_TEXT).closest('div')!.parentElement!
    expect(within(notice).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(within(notice).getByRole('button', { name: 'Discard' })).toBeTruthy()
    expect(shown()).toEqual({ title: BASE_TITLE, body: PEER_BODY, label: '' })
  })

  it('keeps the typed text when the automatic send holds the edit because the note changed elsewhere after a listing of the row it was typed on, until the newer version is listed', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })

    // A listing of the row the edit was typed on comes while the edit waits; its send loses its connection.
    server.offline = false
    const letWritesThrough = writesFailOnNetwork()
    const rows = await syncNotes(collection)
    expect(rows.find((row) => row.id === item.uid)).toMatchObject({ revision: item.etag, content: BASE_BODY })
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    // Another device then writes a newer version, which this tab has not listed.
    letWritesThrough()
    const peerItem = item._clone()
    await peerItem.setContent(PEER_BODY)
    await account.getCollectionManager().getItemManager(collection).transaction([peerItem])
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    // The next automatic send holds the edit: it was typed on an older version.
    expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held base-changed`])
    expect(ui().getByText(HELD_TEXT)).toBeTruthy()
    // The listing it was kept over is as old as the row it was typed on: the editor keeps the text.
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: '' })

    // The next listing reads the newer version, and the editor shows it.
    const newer = await syncNotes(collection)
    expect(newer.find((row) => row.id === item.uid)).toMatchObject({ content: PEER_BODY })
    expect(newer.find((row) => row.id === item.uid)?.revision).not.toBe(item.etag)
    expect(shown()).toEqual({ title: BASE_TITLE, body: PEER_BODY, label: '' })
    expect(await serverText(account, collection, item.uid)).toBe(PEER_BODY)
  })

  it('sends the waiting edit once a listing shows the server answers, with no Sync now and no reload, and then says Saved', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { title: TYPED_TITLE, body: TYPED_BODY })

    server.offline = false
    const rows = await syncNotes(collection)
    expect(rows.find((row) => row.id === item.uid)).toMatchObject({ revision: item.etag, content: BASE_BODY })
    expect([titleBox().value, bodyBox().value]).toEqual([TYPED_TITLE, TYPED_BODY])

    await act(() => vi.waitFor(async () => expect(await serverText(account, collection, item.uid)).toBe(TYPED_BODY), { timeout: 10_000 }))
    expect(await queuedEntries()).toEqual([])
    // A listing with the sent text: Saved.
    await syncNotes(collection)
    expect(shown()).toEqual({ title: TYPED_TITLE, body: TYPED_BODY, label: 'Saved' })
    expect(storedNote(item.uid)).toMatchObject({ title: TYPED_TITLE, content: TYPED_BODY })
  })

  it('sends the waiting edit at the next successful poll when no listing shows the note, and then says Saved', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { title: TYPED_TITLE, body: TYPED_BODY })

    server.offline = false
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(await successfulPoll()).toBe(1)
    expect(await serverText(account, collection, item.uid)).toBe(TYPED_BODY)
    expect(await queuedEntries()).toEqual([])
    await syncNotes(collection)
    expect(shown()).toEqual({ title: TYPED_TITLE, body: TYPED_BODY, label: 'Saved' })
  })

  it('sends, at the next successful poll, typing that joined an offline edit while the reconnect sent it, and then says Saved', async () => {
    const { account, collection, item } = await openSavedNote()
    const online = Object.getOwnPropertyDescriptor(navigator, 'onLine')!
    onTestFinished(() => { Object.defineProperty(navigator, 'onLine', online) })
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })
    act(() => { window.dispatchEvent(new harness.window.Event('offline')) })
    server.offline = true
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    hideTab()
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(label()).toBe('Saved on this device. Waiting for a connection.')
    act(() => showTab())

    // Back online: the reconnect has read the queue and waits on its listing of the notebook's items.
    const listing = server.holdNext((method, path) => method === 'get' && path === `api/v1/collection/${collection.uid}/item`)
    onTestFinished(() => listing.release(false))
    server.offline = false
    Object.defineProperty(navigator, 'onLine', online)
    act(() => { window.dispatchEvent(new harness.window.Event('online')) })
    await act(() => listing.arrived)

    // More typing is saved meanwhile: it replaces the edit the reconnect read, which then sends nothing.
    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    hideTab()
    await settle()
    listing.release(false)
    await act(() => vi.waitFor(() => expect(isFullRefreshPending(getAccountEpoch())).toBe(false), { timeout: 10_000 }))
    await settle()
    expect(server.transactions).toHaveLength(0)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })

    // No Sync now and no reload.
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions).toHaveLength(1)
    expect(await serverText(account, collection, item.uid)).toBe(MORE_BODY)
    expect(await queuedEntries()).toEqual([])
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: 'Saved' })
  })

  it('shows the server copy once failed sends hold the edit, and after Discard the note saves as usual', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })

    // The server answers again, but every write gets a server error.
    server.offline = false
    const letWritesThrough = writesGetServerErrors()
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    // The three automatic sends each fail; the queue then holds the edit, and a fourth poll sends nothing.
    for (let n = 0; n < 4; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    // The held edit is no longer shown as if it waited: the page shows the server's copy, as the listing said.
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })

    fireEvent.click(noticeButton(RETRIES_TEXT, 'Discard'))
    await settle()
    expect(await queuedEntries()).toEqual([])

    // The next edit is typed on the server's copy and saves.
    letWritesThrough()
    fireEvent.change(bodyBox(), { target: { value: AFTER_BODY } })
    hideTab()
    await settle()
    expect(await serverText(account, collection, item.uid)).toBe(AFTER_BODY)
    expect(shown()).toEqual({ title: BASE_TITLE, body: AFTER_BODY, label: 'Saved' })
  })

  it.each([true, false])('shows the row the edit was typed on once failed sends hold it while no listing came, and after Discard the next edit saves (base revision known: %s)', async (revisionKnown) => {
    const { account, collection, item } = await openSavedNote({ withBanner: true, revisionKnown })
    await saveFailsOnline(item, { body: TYPED_BODY })

    // The server answers again and every write gets a server error. No sync lists the note:
    // a poll that finds no change lists nothing.
    server.offline = false
    const letWritesThrough = writesGetServerErrors()
    // The three sends each get a server error, so the queue holds the edit.
    for (let n = 0; n < 4; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    // The held edit is no longer shown as if it waited: the page shows the server's copy it was typed on.
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })
    expect(storedNote(item.uid)).toMatchObject({ content: BASE_BODY, revision: revisionKnown ? item.etag : null })

    fireEvent.click(noticeButton(RETRIES_TEXT, 'Discard'))
    await settle()
    expect(await queuedEntries()).toEqual([])
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })

    // The next edit is typed on the server's copy and saves; it is not refused as typed on other text.
    letWritesThrough()
    fireEvent.change(bodyBox(), { target: { value: AFTER_BODY } })
    hideTab()
    await settle()
    expect(await serverText(account, collection, item.uid)).toBe(AFTER_BODY)
    expect(shown()).toEqual({ title: BASE_TITLE, body: AFTER_BODY, label: 'Saved' })
    expect(await queuedEntries()).toEqual([])
  })

  it('sends a held edit at the next successful poll after the banner\'s Retry lost its connection, with the browser online', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const stopServerErrors = writesGetServerErrors()
    for (let n = 0; n < 4; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    stopServerErrors()

    // Retry makes the edit one replay sends; that replay loses its connection, so it waits again.
    const letWritesThrough = writesFailOnNetwork()
    const writes = server.transactions.length
    fireEvent.click(noticeButton(RETRIES_TEXT, 'Retry'))
    await settle()
    expect(navigator.onLine).toBe(true)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(server.transactions.length).toBe(writes)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)

    // The server takes writes again: the next successful poll sends it, with no Sync now and no reload.
    letWritesThrough()
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions.length).toBe(writes + 1)
    expect(await serverText(account, collection, item.uid)).toBe(TYPED_BODY)
    expect(await queuedEntries()).toEqual([])
  })

  it('sends at the next successful poll an edit typed on the held one, after the automatic sends were spent', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const stopServerErrors = writesGetServerErrors()
    for (let n = 0; n < 4; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    stopServerErrors()

    // An editor that still shows the held text (typing not saved yet when the edit was held, or
    // another tab) saves more on it: the save joins the held edit, which replay then sends again.
    const outcome = await useEtebaseStore.getState().updateItem('notes', item.uid, MORE_BODY, {
      meta: { name: BASE_TITLE, mtime: 2000 },
      persistEncryptedOfflineContent: true,
      collectionUid: collection.uid,
      sealIntent: 'note',
      base: { title: BASE_TITLE, content: TYPED_BODY, revision: null },
    } as any)
    expect(outcome).toBe('queued')
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(navigator.onLine).toBe(true)

    const writes = server.transactions.length
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions.length).toBe(writes + 1)
    expect(await serverText(account, collection, item.uid)).toBe(MORE_BODY)
    expect(await queuedEntries()).toEqual([])
  })

  it('allows no fourth automatic send for more typing on an edit that still waits after the three were spent', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const letWritesThrough = writesFailOnNetwork()
    // The three automatic sends each lose their connection: the edit still waits, not held.
    for (let n = 0; n < 3; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    // More typing joins the waiting edit.
    act(() => showTab())
    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    hideTab()
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })

    // Writes go through again, but the next successful poll sends nothing.
    letWritesThrough()
    const writes = server.transactions.length
    expect(await successfulPoll()).toBe(0)
    expect(server.transactions.length).toBe(writes)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    // The edit is one a replay sends, as Sync now or a reload does.
    expect(await replayWholeQueue()).toBe(1)
    expect(await serverText(account, collection, item.uid)).toBe(MORE_BODY)
    expect(await queuedEntries()).toEqual([])
  })

  it('keeps the typed text and the waiting label when typing not saved yet joins an edit the third failed send held, through a listing of the row it was typed on', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const stopServerErrors = writesGetServerErrors()
    // Two of the three automatic sends get a server error; the edit still waits.
    for (let n = 0; n < 2; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    // More typing, which the editor saves 1.5 seconds later; the third send gets a server error first.
    act(() => showTab())
    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    expect(await successfulPoll()).toBe(0)
    // Held before the typing was saved: a save of it would have joined the edit and sent it again.
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: 'Unsaved changes' })
    stopServerErrors()

    // The typing saves: it joins the held edit, which replay sends again.
    hideTab()
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })

    // A listing of the row the edit was typed on; the send it starts loses its connection.
    const letWritesThrough = writesFailOnNetwork()
    const rows = await syncNotes(collection)
    expect(rows.find((row) => row.id === item.uid)).toMatchObject({ revision: item.etag, content: BASE_BODY })
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })
    expect(isQueuedNoteRecord(storedNote(item.uid))).toBe(true)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)

    // A later poll sends it, and the next listing says Saved.
    letWritesThrough()
    expect(await successfulPoll()).toBe(1)
    expect(await serverText(account, collection, item.uid)).toBe(MORE_BODY)
    expect(await queuedEntries()).toEqual([])
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: 'Saved' })
  })

  it('shows the row the edit was typed on once typing not saved yet when the third failed send held it is typed back', async () => {
    const { account, collection, item } = await openSavedNote({ withBanner: true })
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const letWritesThrough = writesGetServerErrors()
    for (let n = 0; n < 2; n++) expect(await successfulPoll()).toBe(0)
    act(() => showTab())
    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: 'Unsaved changes' })

    // Typed back to the held text before it saves: nothing is left to join the held edit.
    fireEvent.change(bodyBox(), { target: { value: TYPED_BODY } })
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })

    fireEvent.click(noticeButton(RETRIES_TEXT, 'Discard'))
    await settle()
    expect(await queuedEntries()).toEqual([])
    letWritesThrough()
    fireEvent.change(bodyBox(), { target: { value: AFTER_BODY } })
    hideTab()
    await settle()
    expect(await serverText(account, collection, item.uid)).toBe(AFTER_BODY)
    expect(shown()).toEqual({ title: BASE_TITLE, body: AFTER_BODY, label: 'Saved' })
  })

  it('takes the server copy at the next listing once the tab is shown again after another tab discarded the edit', async () => {
    const { collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    writesFailOnNetwork()
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    await removeInAnotherTab(item.uid)
    expect(await queuedEntries()).toEqual([])
    // Nothing in this tab heard of it yet.
    await settle()
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    act(() => showTab())
    await settle()
    // The label no longer claims the edit waits; the next listing shows what the server has.
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: '' })
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })
  })

  it('typing more while the edit waits joins the waiting edit, also after a listing of the unchanged row', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })

    server.offline = false
    const letWritesThrough = writesFailOnNetwork()
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    hideTab()
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)

    // The two listings each started one automatic send; the third is left for a poll (one that
    // comes while an earlier send still runs sends nothing and spends nothing).
    letWritesThrough()
    let sent = 0
    for (let n = 0; n < 3 && sent === 0; n++) sent = await successfulPoll()
    expect(sent).toBe(1)
    expect(await serverText(account, collection, item.uid)).toBe(MORE_BODY)
  })

  it('writes nothing after Discard in the banner: not when the server answers, not at a replay, not after a reload; the next automatic send writes only the next edit', async () => {
    const { account, collection, item, other } = await openSavedNote({ withBanner: true, secondNote: true })
    await saveFailsOnline(item, { body: TYPED_BODY })
    // The server answers again, but every write gets a server error, so the sends hold the edit.
    server.offline = false
    const letWritesThrough = writesGetServerErrors()
    await syncNotes(collection)
    for (let n = 0; n < 4; n++) expect(await successfulPoll()).toBe(0)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}:held retry-exhausted`])
    fireEvent.click(noticeButton(RETRIES_TEXT, 'Discard'))
    await settle()
    expect(await queuedEntries()).toEqual([])

    // Writes go through from here on. A save of the other note fails online, so this tab owes an
    // automatic send again: the next poll writes that edit alone, never the discarded one.
    letWritesThrough()
    const writes = server.transactions.length
    server.offline = true
    const outcome = await useEtebaseStore.getState().updateItem('notes', other.uid, OTHER_TYPED, {
      meta: { name: OTHER_TITLE, mtime: 2000 },
      persistEncryptedOfflineContent: true,
      collectionUid: collection.uid,
      sealIntent: 'note',
      base: { title: OTHER_TITLE, content: OTHER_BODY, revision: other.etag },
    } as any)
    expect(outcome).toBe('queued')
    expect(await queuedEntries()).toEqual([`sealed-update:${other.uid}`])
    server.offline = false
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions.slice(writes).map((transaction) => transaction.items.map((sent: any) => sent.uid))).toEqual([[other.uid]])
    expect(await serverText(account, collection, other.uid)).toBe(OTHER_TYPED)
    expect(await queuedEntries()).toEqual([])

    // None is made for the discarded edit.
    await syncNotes(collection)
    expect(await successfulPoll()).toBe(0)
    expect(await replayWholeQueue()).toBe(0)
    await syncNotes(collection)
    expect(server.transactions.length).toBe(writes + 1)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })

    expect(await reload(item.uid)).toBe(0)
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })
    expect(server.transactions.length).toBe(writes + 1)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(await queuedEntries()).toEqual([])

    // The next edit fails online too, so this tab owes an automatic send again: it writes that edit once.
    await saveFailsOnline(item, { body: AFTER_BODY })
    server.offline = false
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions.length).toBe(writes + 2)
    expect(await serverText(account, collection, item.uid)).toBe(AFTER_BODY)
    expect(await queuedEntries()).toEqual([])
  })

  it('writes nothing once another tab discarded the edit, while this tab still shows it as waiting', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const letWritesThrough = writesFailOnNetwork()
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    // Another tab's sends held the edit and its banner's Discard deleted it; this tab is not told.
    await removeInAnotherTab(item.uid)
    expect(await queuedEntries()).toEqual([])
    await settle()
    expect(isQueuedNoteRecord(storedNote(item.uid))).toBe(true)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    letWritesThrough()
    const writes = server.transactions.length
    // Hiding the tab is when the editor saves what it has not saved yet.
    hideTab()
    await settle()
    expect(await successfulPoll()).toBe(0)
    expect(await replayWholeQueue()).toBe(0)
    await syncNotes(collection)
    expect(await successfulPoll()).toBe(0)
    await syncNotes(collection)
    expect(server.transactions.length).toBe(writes)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })
    expect(await queuedEntries()).toEqual([])
  })

  it('shows the server copy, not this tab\'s older text, once another tab replaced the waiting edit, and sends the newer edit once', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    const letWritesThrough = writesFailOnNetwork()
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    // A tab opened while the edit waits shows it, and its user types on it.
    expect(await listedInNewTab(item.uid)).toMatchObject({ content: TYPED_BODY, revision: null })
    const outcome = await useEtebaseStore.getState().updateItem('notes', item.uid, NEWER_BODY, {
      meta: { name: BASE_TITLE, mtime: 2000 },
      persistEncryptedOfflineContent: true,
      collectionUid: collection.uid,
      sealIntent: 'note',
      base: { title: BASE_TITLE, content: TYPED_BODY, revision: null },
    } as any)
    expect(outcome).toBe('queued')
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    act(() => showTab())
    await settle()
    // This tab's text is no longer the edit that waits: the page shows the server's copy as last listed.
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })
    expect(isQueuedNoteRecord(storedNote(item.uid))).toBe(false)
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: BASE_BODY, label: '' })

    // The newer edit is sent once at the next successful poll, and listed.
    letWritesThrough()
    const writes = server.transactions.length
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions.length).toBe(writes + 1)
    expect(await serverText(account, collection, item.uid)).toBe(NEWER_BODY)
    expect(await queuedEntries()).toEqual([])
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: NEWER_BODY, label: '' })
  })

  it('keeps the waiting record while a save of this tab runs over it, and shows the server copy once that save is refused because another tab replaced the edit', async () => {
    const { collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false
    writesFailOnNetwork()
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })
    const waitingRecord = storedNote(item.uid)
    expect(isQueuedNoteRecord(waitingRecord)).toBe(true)

    // This tab's next save waits before it reads the queue.
    const { updateItem } = useEtebaseStore.getState()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let arrived!: () => void
    const atGate = new Promise<void>((resolve) => { arrived = resolve })
    useEtebaseStore.setState({
      updateItem: async (...args: Parameters<typeof updateItem>) => {
        arrived()
        await gate
        return updateItem(...args)
      },
    } as any)
    onTestFinished(() => {
      release()
      useEtebaseStore.setState({ updateItem } as any)
    })
    act(() => showTab())
    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    hideTab()
    await act(() => atGate)

    // Meanwhile a tab opened while the edit waits types on it; this tab's watch reads the queue.
    expect(await updateItem('notes', item.uid, NEWER_BODY, {
      meta: { name: BASE_TITLE, mtime: 2000 },
      persistEncryptedOfflineContent: true,
      collectionUid: collection.uid,
      sealIntent: 'note',
      base: { title: BASE_TITLE, content: TYPED_BODY, revision: null },
    } as any)).toBe('queued')
    await settle()
    // The save still runs: its record stays shown and the record it was typed over still counts as queued.
    expect(storedNote(item.uid)).toMatchObject({ content: MORE_BODY })
    expect(isQueuedNoteRecord(waitingRecord)).toBe(true)

    // The save was typed on text the queue no longer holds, so it is refused and rolled back; the
    // page then shows the server's copy as last listed, with no listing needed.
    release()
    await settle()
    expect(storedNote(item.uid)).toMatchObject({ content: BASE_BODY, revision: item.etag })
    expect(isQueuedNoteRecord(storedNote(item.uid))).toBe(false)
    // The editor keeps the text it could not save.
    expect(bodyBox().value).toBe(MORE_BODY)
  })

  it('sends the newer edit another tab typed on the waiting one, not the older one, when it is stored after this tab\'s send read the queue', async () => {
    const { account, collection, item } = await openSavedNote()
    await saveFailsOnline(item, { body: TYPED_BODY })
    server.offline = false

    // This tab's automatic send has read the queue and waits on its listing of the notebook's items,
    // the request right before it proves the edit and checks the queue again.
    const hold = server.holdNext((method, path) => method === 'get' && path === `api/v1/collection/${collection.uid}/item`)
    onTestFinished(() => hold.release(false))
    const writes = server.transactions.length
    const firstSend = replayAfterServerAnswered(getAccountEpoch())
    await hold.arrived

    // Meanwhile a tab opened while the edit waits shows it, and its user types on it.
    expect(await listedInNewTab(item.uid)).toMatchObject({ content: TYPED_BODY, revision: null })
    const outcome = await useEtebaseStore.getState().updateItem('notes', item.uid, NEWER_BODY, {
      meta: { name: BASE_TITLE, mtime: 2000 },
      persistEncryptedOfflineContent: true,
      collectionUid: collection.uid,
      sealIntent: 'note',
      base: { title: BASE_TITLE, content: TYPED_BODY, revision: null },
    } as any)
    expect(outcome).toBe('queued')
    expect(server.transactions.length).toBe(writes)

    hold.release(false)
    let sent = -1
    await act(async () => { sent = await firstSend })
    await settle()
    // The send found its record replaced and wrote nothing.
    expect(sent).toBe(0)
    expect(server.transactions.length).toBe(writes)
    expect(await serverText(account, collection, item.uid)).toBe(BASE_BODY)
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    // The next automatic send writes the newer edit, once.
    expect(await successfulPoll()).toBe(1)
    expect(server.transactions.length).toBe(writes + 1)
    expect(await serverText(account, collection, item.uid)).toBe(NEWER_BODY)
    expect(await queuedEntries()).toEqual([])
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: NEWER_BODY, label: '' })
  })

  /** Types `body` into the open note and holds its save's upload while a sync lists the note at its old revision. */
  async function listedWhileSaving(note: { collection: any; item: any }, body: string) {
    const upload = server.holdNext((method, path) => method === 'post' && path.endsWith('item/transaction'))
    onTestFinished(() => upload.release(false))
    fireEvent.change(bodyBox(), { target: { value: body } })
    hideTab()
    await act(() => upload.arrived)
    const rows = await syncNotes(note.collection)
    expect(rows.find((row) => row.id === note.item.uid)).toMatchObject({ content: BASE_BODY, revision: note.item.etag })
    return upload
  }

  it('keeps the typed text when a sync lists the note during its save and that save then loses its connection', async () => {
    const note = await openSavedNote()
    const upload = await listedWhileSaving(note, TYPED_BODY)
    // The list does not fall back to the old text while the save runs.
    expect(storedNote(note.item.uid)).toMatchObject({ content: TYPED_BODY })

    server.offline = true
    upload.release(true)
    await settle()

    expect(await queuedEntries()).toEqual([`sealed-update:${note.item.uid}`])
    expect(storedNote(note.item.uid)).toMatchObject({ content: TYPED_BODY })
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })
  })

  it('opens again on the text of such a save, takes typing on it, and sends the last text once the server answers', async () => {
    const { account, collection, item, other } = await openSavedNote({ secondNote: true })
    const upload = await listedWhileSaving({ collection, item }, TYPED_BODY)
    server.offline = true
    upload.release(true)
    await settle()
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    act(() => showTab())
    fireEvent.click(ui().getByRole('button', { name: new RegExp(OTHER_TITLE) }))
    await settle()
    expect(bodyBox().value).toBe(OTHER_BODY)
    fireEvent.click(ui().getByRole('button', { name: new RegExp(BASE_TITLE) }))
    await settle()
    expect(shown()).toEqual({ title: BASE_TITLE, body: TYPED_BODY, label: ONLINE_LABEL })

    fireEvent.change(bodyBox(), { target: { value: MORE_BODY } })
    hideTab()
    await settle()
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: ONLINE_LABEL })
    expect(await queuedEntries()).toEqual([`sealed-update:${item.uid}`])

    server.offline = false
    act(() => showTab())
    await successfulPoll()
    expect(await serverText(account, collection, item.uid)).toBe(MORE_BODY)
    expect(await serverText(account, collection, other.uid)).toBe(OTHER_BODY)
    expect(await queuedEntries()).toEqual([])
    await syncNotes(collection)
    expect(shown()).toEqual({ title: BASE_TITLE, body: MORE_BODY, label: 'Saved' })
  })
})

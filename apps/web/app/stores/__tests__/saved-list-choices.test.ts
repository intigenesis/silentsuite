// Which lists are hidden and which one is the default belong to the account that chose them, with the real
// auth store, secure storage, session scope and list stores. Billing and sign-in are stubbed. All data is
// synthetic. The stores' own actions make every choice; a reload is a fresh copy of every module over the
// same browser storage.
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const CUSTOM_SERVER = 'https://dav.synthetic.invalid'

vi.mock('@/app/lib/self-hosted', () => ({
  isSelfHosted: false,
  isCustomServer: (serverUrl?: string) => Boolean(serverUrl && serverUrl !== 'https://server.silentsuite.io'),
}))
vi.mock('@/app/stores/use-toast-store', () => ({ showErrorToast: vi.fn(), clearToasts: vi.fn() }))
vi.mock('@/app/lib/etebase-auth', () => ({
  etebaseLogIn: vi.fn(async () => ({ authToken: 'synthetic-token', savedSession: 'SYNTHETIC-SESSION-LOGIN' })),
  etebaseSignUp: vi.fn(),
  issueBillingLinkProof: vi.fn(async () => 'synthetic-link-proof-value-with-at-least-43-characters'),
}))

type Account = 'A' | 'B'
const USERS = {
  A: { id: 'synthetic-user-A', email: 'a@synthetic.invalid', planId: 'pro', isAdmin: false },
  B: { id: 'synthetic-user-B', email: 'b@synthetic.invalid', planId: 'pro', isAdmin: false },
}

const billing = vi.fn<(url: string) => Promise<Response>>()
const realFetch = globalThis.fetch
vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  return url.includes('/auth/') || url.endsWith('/subscription') ? billing(url) : realFetch(input, init)
})
vi.stubGlobal('BroadcastChannel', undefined)

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function billingAnswers(account: Account, rememberDevice: boolean) {
  billing.mockImplementation(async (url) => json(url.endsWith('/subscription') ? { status: 'active' } : { ...USERS[account], rememberDevice }))
}
const billingFails = () => billing.mockImplementation(async () => json({}, 503))
const billingUnreachable = () => billing.mockImplementation(async () => { throw new TypeError('Failed to fetch') })

/** What the server lists on every load. It knows no choices, so every list says visible. */
const serverLists = (account: Account) => [1, 2].map((n) => (
  { id: `${account}-${n}`, name: `Account ${account} list ${n}`, color: '#10b981', visible: true, accessLevel: 1 }
))

/** A page load: every module is new, the browser's storage is what the last page left. */
async function loadPage() {
  // Background imports of the last page finish first, and every store is loaded before the auth store resets
  // it: otherwise a module cycle can hand that reset a store that is not there yet.
  await vi.dynamicImportSettled()
  vi.resetModules()
  await import('../use-etebase-store')
  await import('../use-calendar-store')
  await import('../use-task-store')
  await import('../use-contact-store')
  await import('../use-note-store')
  await import('../use-sync-store')
  const { useNotebookStore: notebooks } = await import('../use-notebook-store')
  const { useTaskListStore: taskLists } = await import('../use-task-list-store')
  const { useContactListStore: contactLists } = await import('../use-contact-list-store')
  const { useCalendarListStore: calendars } = await import('../use-calendar-list-store')
  const { useLabelColorStore: labelColors } = await import('../use-label-color-store')
  const { useAuthStore: auth } = await import('../use-auth-store')
  const scope = await import('@/app/lib/session-scope')
  const listStore = (store: typeof notebooks | typeof taskLists | typeof contactLists) => ({
    fromServer: (account: Account) => store.getState().replaceListsFromRemote(serverLists(account)),
    hide: (id: string) => store.getState().toggleVisibility(id),
    makeDefault: (id: string) => store.getState().setActiveList(id),
    choices: () => ({
      hidden: store.getState().lists.filter((list) => !list.visible).map((list) => list.id),
      default: store.getState().activeListId,
    }),
    names: () => store.getState().lists.map((list) => list.name).join(),
    subscribe: (listener: () => void) => store.subscribe(listener),
  })
  return {
    auth,
    scope,
    labelColors,
    notebooks: { ...listStore(notebooks), store: notebooks },
    taskLists: listStore(taskLists),
    contactLists: listStore(contactLists),
    calendars: {
      fromServer: (account: Account) => calendars.getState().replaceCalendarsFromRemote(serverLists(account)),
      hide: (id: string) => calendars.getState().toggleVisibility(id),
      makeDefault: (id: string) => calendars.getState().setDefaultCalendar(id),
      choices: () => ({
        hidden: calendars.getState().calendars.filter((list) => !list.visible).map((list) => list.id),
        default: calendars.getState().defaultCalendarId,
      }),
      names: () => calendars.getState().calendars.map((list) => list.name).join(),
      subscribe: (listener: () => void) => calendars.subscribe(listener),
    },
  }
}
type Page = Awaited<ReturnType<typeof loadPage>>

const KEYS = {
  notebooks: 'silentsuite-notebooks',
  taskLists: 'silentsuite-task-lists',
  contactLists: 'silentsuite-contact-lists',
  calendars: 'silentsuite-calendar-lists',
} as const
type Kind = keyof typeof KEYS

const savedCopies = (kind: Kind) => [localStorage, sessionStorage].flatMap((storage) => storage.getItem(KEYS[kind]) ?? [])

const CHOSEN = { hidden: ['A-1'], default: 'A-2' }

/** Account A signs in, sees its lists, hides the first one and makes the second one the default. */
async function signInAndChoose(kind: Kind, rememberDevice: boolean, serverUrl?: string) {
  billingAnswers('A', rememberDevice)
  const page = await loadPage()
  await page.auth.getState().login(USERS.A.email, 'synthetic-password', serverUrl, rememberDevice)
  expect(page.auth.getState().user?.id).toBe(serverUrl ? 'self-hosted' : USERS.A.id)
  page[kind].fromServer('A')
  page[kind].hide('A-1')
  page[kind].makeDefault('A-2')
  expect(page[kind].choices()).toEqual(CHOSEN)
  expect((rememberDevice ? localStorage : sessionStorage).getItem(KEYS[kind])).toContain('"A-2"')
  return page
}

/** Notes when the store holds a list of `account`, from this moment on. */
function watchFor(page: Page, kind: Kind, account: Account) {
  const seen: string[] = []
  const look = () => {
    const names = page[kind].names()
    if (names.includes(`Account ${account}`)) seen.push(names)
  }
  look()
  page[kind].subscribe(look)
  return seen
}

/** Runs `work` in a second tab: the same localStorage, its own sessionStorage. */
async function inAnotherTab(work: () => Promise<unknown>) {
  const own = Object.entries({ ...sessionStorage }) as [string, string][]
  sessionStorage.clear()
  await work()
  sessionStorage.clear()
  for (const [key, value] of own) sessionStorage.setItem(key, value)
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
  billing.mockReset()
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => { vi.restoreAllMocks() })

const DEVICE_AND_TAB = [['a remembered device', true], ['this tab only', false]] as const

describe.each(['notebooks', 'taskLists', 'contactLists'] as const)('the saved choices for %s', (kind) => {
  describe.each(DEVICE_AND_TAB)('on %s', (_name, rememberDevice) => {
    const storage = () => (rememberDevice ? localStorage : sessionStorage)

    it('are kept by a reload, which never saves the placeholder over them', async () => {
      await signInAndChoose(kind, rememberDevice)
      const page = await loadPage()
      const write = vi.spyOn(Storage.prototype, 'setItem')
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user?.id).toBe(USERS.A.id)
      expect(write.mock.calls.filter(([key]) => key === KEYS[kind])).toEqual([])
      expect(page[kind].choices()).toEqual(CHOSEN)
      page[kind].fromServer('A')
      expect(page[kind].choices()).toEqual(CHOSEN)
      expect(JSON.parse(storage().getItem(KEYS[kind])!).state.activeListId).toBe('A-2')
    })

    it('are never shown to another account that a reload restores', async () => {
      await signInAndChoose(kind, rememberDevice)
      if (!rememberDevice) {
        await inAnotherTab(async () => {
          billingAnswers('B', false)
          await (await loadPage()).auth.getState().login(USERS.B.email, 'synthetic-password', undefined, false)
        })
      }
      expect(storage().getItem(KEYS[kind])).toContain('Account A')
      const page = await loadPage()
      const seen = watchFor(page, kind, 'A')
      billingAnswers('B', rememberDevice)
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user?.id).toBe(USERS.B.id)
      expect(savedCopies(kind).join()).not.toContain('Account A')
      page[kind].fromServer('B')
      expect(seen).toEqual([])
      expect(page[kind].choices()).toEqual({ hidden: [], default: 'all' })
    })

    it('are ignored once when an older version saved them, and a new choice is kept', async () => {
      await signInAndChoose(kind, rememberDevice)
      const { owner: _owner, ...older } = JSON.parse(storage().getItem(KEYS[kind])!)
      storage().setItem(KEYS[kind], JSON.stringify(older))

      const page = await loadPage()
      await page.auth.getState().restoreSession()
      page[kind].fromServer('A')
      expect(page[kind].choices()).toEqual({ hidden: [], default: 'all' })
      page[kind].hide('A-2')
      page[kind].makeDefault('A-1')

      const reloaded = await loadPage()
      await reloaded.auth.getState().restoreSession()
      reloaded[kind].fromServer('A')
      expect(reloaded[kind].choices()).toEqual({ hidden: ['A-2'], default: 'A-1' })
    })

    it('leave the browser at Log out', async () => {
      const page = await signInAndChoose(kind, rememberDevice)
      await page.auth.getState().logout()
      expect(page.auth.getState().user).toBeNull()
      expect(savedCopies(kind)).toEqual([])
    })

    it('are removed when another account signs in without a Log out', async () => {
      await signInAndChoose(kind, rememberDevice)
      const page = await loadPage()
      billingFails()
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user).toBeNull()
      const seen = watchFor(page, kind, 'A')
      billingAnswers('B', rememberDevice)
      await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, rememberDevice)
      expect(page.auth.getState().user?.id).toBe(USERS.B.id)
      expect(savedCopies(kind).join()).not.toContain('Account A')
      expect(seen).toEqual([])
    })

    it('are kept when the same account signs in again without a Log out', async () => {
      await signInAndChoose(kind, rememberDevice)
      const page = await loadPage()
      billingFails()
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user).toBeNull()
      billingAnswers('A', rememberDevice)
      await page.auth.getState().login(USERS.A.email, 'synthetic-password', undefined, rememberDevice)
      expect(page.auth.getState().user?.id).toBe(USERS.A.id)
      page[kind].fromServer('A')
      expect(page[kind].choices()).toEqual(CHOSEN)
    })

    it('are removed, also those an older version saved, by a sign-in to another server', async () => {
      await signInAndChoose(kind, rememberDevice)
      const { owner: _owner, ...older } = JSON.parse(storage().getItem(KEYS[kind])!)
      storage().setItem(KEYS[kind], JSON.stringify(older))
      const page = await loadPage()
      const seen = watchFor(page, kind, 'A')
      billingFails()
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user).toBeNull()
      expect(storage().getItem(KEYS[kind])).toContain('Account A')
      await page.auth.getState().login(USERS.B.email, 'synthetic-password', CUSTOM_SERVER)
      expect(page.auth.getState().user?.id).toBe('self-hosted')
      expect(page.scope.getSessionScope()).toBe('device')
      expect(seen).toEqual([])
      expect(savedCopies(kind).join()).not.toContain('Account A')
    })

    it('are not touched by a tab with no signed-in account', async () => {
      await signInAndChoose(kind, rememberDevice)
      const page = await loadPage()
      billingFails()
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user).toBeNull()
      const before = [localStorage.getItem(KEYS[kind]), sessionStorage.getItem(KEYS[kind])]
      page[kind].makeDefault('default')
      page[kind].makeDefault('all')
      if (kind === 'notebooks') {
        // Leaving the Notes page.
        page.notebooks.store.getState().narrowTo('default')
        page.notebooks.store.getState().clearNarrowing()
      }
      expect([localStorage.getItem(KEYS[kind]), sessionStorage.getItem(KEYS[kind])]).toEqual(before)
    })
  })

  it('are read without an owner on a self-hosted server', async () => {
    await signInAndChoose(kind, true, CUSTOM_SERVER)
    expect(JSON.parse(localStorage.getItem(KEYS[kind])!)).not.toHaveProperty('owner')
    const page = await loadPage()
    await page.auth.getState().restoreSession()
    expect(page.auth.getState().user?.id).toBe('self-hosted')
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
  })
})

describe.each(['notebooks', 'taskLists', 'contactLists', 'calendars'] as const)('a change of account or a Billing outage, %s', (kind) => {
  /** Runs `write` once the read scope names account B, before the reset has emptied the stores. */
  function onceTheScopeIsB(page: Page, write: () => void) {
    const runs: { user: string | undefined; names: string }[] = []
    const { setSessionScope } = page.scope
    vi.spyOn(page.scope, 'setSessionScope').mockImplementation((scope, owner) => {
      setSessionScope(scope, owner)
      if (owner !== USERS.B.id) return
      void Promise.resolve().then(() => {
        runs.push({ user: page.auth.getState().user?.id, names: page[kind].names() })
        write()
      })
    })
    return runs
  }
  const stillA = { user: USERS.A.id, names: 'Account A list 1,Account A list 2' }
  /** Every way a signed-in page asks Billing whose session it has; only a restore says nothing back. */
  const CHECKS = ['refreshSession', 'retryBillingConnection', 'restoreSession'] as const
  const checked = (action: typeof CHECKS[number]) => (action === 'restoreSession' ? undefined : true)

  describe.each(DEVICE_AND_TAB)('signed in on %s', (_name, rememberDevice) => {
    it.each(CHECKS)('%s that answers another account saves nothing of the first under the second', async (action) => {
      const page = await signInAndChoose(kind, rememberDevice)
      const runs = onceTheScopeIsB(page, () => page[kind].hide('A-2'))
      billingAnswers('B', true)
      expect(await page.auth.getState()[action]()).toBe(checked(action))
      expect(runs).toEqual([stillA])
      expect(page.auth.getState().user?.id).toBe(USERS.B.id)
      expect(page[kind].names()).not.toContain('Account A')
      expect(savedCopies(kind).join()).not.toContain('Account A')
      // The second account's own choices are saved again from here on.
      page[kind].fromServer('B')
      page[kind].hide('B-1')
      const reloaded = await loadPage()
      await reloaded.auth.getState().restoreSession()
      reloaded[kind].fromServer('B')
      expect(reloaded[kind].choices().hidden).toEqual(['B-1'])
    })
  })

  /** Account A signed in to this tab, with what a sign-in to the second account in another tab saved. */
  async function besideChoicesOfB() {
    // The second account's are made first: two pages at once would share the modules that a reset imports.
    billingAnswers('B', true)
    const other = await loadPage()
    await other.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, true)
    other[kind].fromServer('B')
    other[kind].hide('B-1')
    const savedByB = localStorage.getItem(KEYS[kind])!
    expect(savedByB).toContain('Account B')
    localStorage.clear()

    const page = await signInAndChoose(kind, false)
    localStorage.setItem(KEYS[kind], savedByB)
    return { page, savedByB }
  }

  it('reads nothing of the second account while a store that does not load stops the change', async () => {
    const { page, savedByB } = await besideChoicesOfB()
    billingAnswers('B', true)
    vi.doMock('../use-sync-store', () => { throw new Error('synthetic chunk load failure') })
    await expect(import('../use-sync-store')).rejects.toThrow()
    expect(await page.auth.getState().refreshSession()).toBe(false)
    vi.doUnmock('../use-sync-store')
    expect([page.auth.getState().user?.id, page.scope.getDeviceOwner()]).toEqual([USERS.A.id, USERS.B.id])
    expect(page[kind].names()).not.toContain('Account')
    page[kind].fromServer('A')
    expect(localStorage.getItem(KEYS[kind])).toBe(savedByB)
  })

  it.each(CHECKS)('%s removes what another account left in this tab only', async (action) => {
    const page = await signInAndChoose(kind, false)
    const left = sessionStorage.getItem(KEYS[kind])!
    billingAnswers('B', false)
    await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, false)
    // As a sign-up leaves it, which removes no saved copy.
    sessionStorage.setItem(KEYS[kind], left)
    expect(await page.auth.getState()[action]()).toBe(checked(action))
    expect(page.auth.getState().user?.id).toBe(USERS.B.id)
    expect(savedCopies(kind)).toEqual([])
  })

  it('reads the second account\'s saved names only once the first one\'s are cleared', async () => {
    const { page } = await besideChoicesOfB()
    const runs = onceTheScopeIsB(page, () => {})
    billingAnswers('B', true)
    expect(await page.auth.getState().refreshSession()).toBe(true)
    expect(runs).toEqual([stillA])
    expect(page.auth.getState().user?.id).toBe(USERS.B.id)
    expect(page[kind].names()).not.toContain('Account A')
    expect(page[kind].choices().hidden).toEqual(['B-1'])
  })

  it.each(CHECKS)('saves choices again when a change of account is given up and %s confirms the first account', async (action) => {
    const page = await signInAndChoose(kind, true)
    const saved = localStorage.getItem(KEYS[kind])
    // Something else replaces the user record meanwhile, so the refresh gives up without a reset.
    const runs = onceTheScopeIsB(page, () => page.auth.getState().setUser({ ...page.auth.getState().user! }))
    billingAnswers('B', true)
    expect(await page.auth.getState().refreshSession()).toBe(false)
    expect(runs).toEqual([stillA])
    page[kind].hide('A-2')
    expect(localStorage.getItem(KEYS[kind])).toBe(saved)
    billingAnswers('A', true)
    expect(await page.auth.getState()[action]()).toBe(checked(action))
    page[kind].makeDefault('A-1')
    const copy = localStorage.getItem(KEYS[kind])!
    expect(JSON.parse(copy).owner).toBe(USERS.A.id)
    expect(copy).toContain('"A-1"')
    expect(copy).not.toBe(saved)
  })

  it('gives up a change of account when an older answer for the first one arrives meanwhile', async () => {
    const page = await signInAndChoose(kind, true)
    let answerSubscription = (_response: Response) => {}
    const subscription = new Promise<Response>((resolve) => { answerSubscription = resolve })
    const answers = [USERS.A, USERS.B]
    billing.mockImplementation(async (url) => (url.endsWith('/subscription') ? subscription : json({ ...answers.shift()!, rememberDevice: true })))
    const mixed: string[] = []
    page.auth.subscribe(({ user }) => {
      if (user?.id === USERS.B.id && page[kind].names().includes('Account A')) mixed.push(page[kind].names())
    })
    const retry = page.auth.getState().retryBillingConnection()
    await vi.waitFor(() => expect(billing.mock.calls.filter(([url]) => url.endsWith('/subscription'))).toHaveLength(1))

    // The refresh is answered with the second account. While it removes the first one's stored session the
    // retry goes on with its older answer, up to where it moves the scope back to the first account.
    const scopes: unknown[] = []
    const { setSessionScope } = page.scope
    const movedBack = new Promise<void>((resolve) => {
      vi.spyOn(page.scope, 'setSessionScope').mockImplementation((scope, owner) => {
        setSessionScope(scope, owner)
        scopes.push(owner)
        if (owner === USERS.A.id) resolve()
      })
    })
    const storage = await import('@/app/lib/secure-storage')
    const { secureRemoveIfEqual } = storage
    vi.spyOn(storage, 'secureRemoveIfEqual').mockImplementationOnce(async (...args) => {
      await secureRemoveIfEqual(...args)
      answerSubscription(json({ status: 'active' }))
      await movedBack
    })
    const refresh = page.auth.getState().refreshSession()
    const results = await Promise.all([retry, refresh])
    expect(scopes).toEqual([USERS.B.id, USERS.A.id])
    expect(mixed).toEqual([])
    expect(results).toEqual([true, false])
    expect(page.auth.getState().user?.id).toBe(USERS.A.id)
    expect(page[kind].choices()).toEqual(CHOSEN)
  })

  it('shows nothing of the second account when a newer subscription request stops the retry after its reset', async () => {
    const { page, savedByB } = await besideChoicesOfB()
    billingAnswers('B', true)
    const mixed: string[] = []
    page[kind].subscribe(() => {
      if (page.auth.getState().user?.id === USERS.A.id && page[kind].names().includes('Account B')) mixed.push(page[kind].names())
    })
    // The retry looks for a stored session once its reset has run.
    const storage = await import('@/app/lib/secure-storage')
    const { secureGet } = storage
    const newer: { names: string; done: Promise<void> }[] = []
    vi.spyOn(storage, 'secureGet').mockImplementation(async (key, options) => {
      const value = await secureGet(key, options)
      if (options?.storedOnly && newer.length === 0) newer.push({ names: page[kind].names(), done: page.auth.getState().fetchSubscription() })
      return value
    })
    expect(await page.auth.getState().retryBillingConnection()).toBe(false)
    expect(newer).toHaveLength(1)
    expect(newer[0].names).not.toContain('Account')
    await newer[0].done
    expect(mixed).toEqual([])
    expect(page.auth.getState().user?.id).toBe(USERS.A.id)
    expect(page[kind].names()).not.toContain('Account')
    page[kind].fromServer('A')
    expect(localStorage.getItem(KEYS[kind])).toBe(savedByB)

    expect(await page.auth.getState().retryBillingConnection()).toBe(true)
    expect(page.auth.getState().user?.id).toBe(USERS.B.id)
    expect(page[kind].names()).not.toContain('Account A')
    expect(page[kind].choices().hidden).toEqual(['B-1'])
  })

  it('reads the saved choices once a reset that failed is followed by an answer for the same account', async () => {
    await signInAndChoose(kind, true)
    const saved = localStorage.getItem(KEYS[kind])
    const page = await loadPage()
    const { usePreferencesStore: preferences } = await import('../use-preferences-store')
    const { resetSyncedPreferences } = preferences.getState()
    const full = vi.fn(() => {
      preferences.setState({ resetSyncedPreferences })
      throw new DOMException('synthetic: full', 'QuotaExceededError')
    })
    preferences.setState({ resetSyncedPreferences: full })
    await page.auth.getState().restoreSession()
    expect(full).toHaveBeenCalledTimes(1)
    expect(page.auth.getState()).toMatchObject({ user: { id: USERS.A.id }, subscriptionStatus: 'billing_unavailable' })
    page[kind].fromServer('A')
    expect(localStorage.getItem(KEYS[kind])).toBe(saved)
    expect(await page.auth.getState().retryBillingConnection()).toBe(true)
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
    expect(JSON.parse(localStorage.getItem(KEYS[kind])!).owner).toBe(USERS.A.id)
  })

  it.each(DEVICE_AND_TAB)('keeps the choices on %s when Billing cannot be reached during a reload', async (_name, rememberDevice) => {
    await signInAndChoose(kind, rememberDevice)
    const page = await loadPage()
    billingUnreachable()
    await page.auth.getState().restoreSession()
    expect(page.auth.getState()).toMatchObject({ user: { id: USERS.A.id }, subscriptionStatus: 'billing_unavailable' })
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
    billingAnswers('A', rememberDevice)
    expect(await page.auth.getState().retryBillingConnection()).toBe(true)
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
  })

  it('keeps a choice the full browser storage refused when the session is refreshed', async () => {
    const page = await signInAndChoose(kind, false)
    const { setItem } = Storage.prototype
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === KEYS[kind]) throw new DOMException('synthetic: full', 'QuotaExceededError')
      setItem.call(this, key, value)
    })
    page[kind].hide('A-2')
    expect(await page.auth.getState().refreshSession()).toBe(true)
    expect(page[kind].choices().hidden).toEqual(['A-1', 'A-2'])
  })
})

describe.each(['notebooks', 'taskLists', 'contactLists', 'calendars'] as const)('a sign-in without a Log out, %s', (kind) => {
  /** Where a page can show the sign-in form while the saved choices of the last sign-in are still there. */
  const signInPages = {
    'still signed in': async (page: Page) => {
      expect(page.auth.getState().user?.id).toBe(USERS.A.id)
      expect(page.scope.getSessionScope()).not.toBeNull()
      return page
    },
    'signed out by a Billing outage': async () => {
      const page = await loadPage()
      billingFails()
      await page.auth.getState().restoreSession()
      expect(page.auth.getState().user).toBeNull()
      expect(page.scope.getSessionScope()).toBeNull()
      return page
    },
  }

  describe.each(Object.keys(signInPages) as (keyof typeof signInPages)[])('%s', (state) => {
    it.each([[true, true], [true, false], [false, true], [false, false]])('keeps the same account\'s choices, "Keep me signed in" %s and then %s', async (before, now) => {
      const chosen = await signInAndChoose(kind, before)
      chosen.labelColors.setState({ colors: { synthetic: '#ef4444' } })
      const page = await signInPages[state](chosen)
      billingAnswers('A', now)
      await page.auth.getState().login(USERS.A.email, 'synthetic-password', undefined, now)
      expect(page.auth.getState().user).toMatchObject({ id: USERS.A.id, rememberDevice: now })
      page[kind].fromServer('A')
      expect(page[kind].choices()).toEqual(CHOSEN)
      expect(page.labelColors.getState().colors).toEqual({ synthetic: '#ef4444' })
      expect((now ? localStorage : sessionStorage).getItem(KEYS[kind])).toContain('Account A')
      expect((now ? sessionStorage : localStorage).getItem(KEYS[kind])).toBeNull()
    })

    it.each(DEVICE_AND_TAB)('removes another account\'s names on %s', async (_name, rememberDevice) => {
      const page = await signInPages[state](await signInAndChoose(kind, rememberDevice))
      billingAnswers('B', rememberDevice)
      await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, rememberDevice)
      expect(page.auth.getState().user?.id).toBe(USERS.B.id)
      expect(page[kind].names()).not.toContain('Account A')
      expect(savedCopies(kind).join()).not.toContain('Account A')
    })
  })

  it('keeps the choices when the session cannot be saved on the device', async () => {
    const page = await signInAndChoose(kind, true)
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('synthetic: full', 'QuotaExceededError') })
    await page.auth.getState().login(USERS.A.email, 'synthetic-password', undefined, true)
    expect(page.auth.getState().user?.id).toBe(USERS.A.id)
    expect(page.scope.getSessionScope()).toBe('tab')
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
  })

  it.each([
    ['a full browser storage', undefined], ['the offline queue', undefined], ['the offline queue', CUSTOM_SERVER],
  ])('keeps the choices when a sign-in on a page still signed in stops at %s (server %s)', async (cause, server) => {
    const page = await signInAndChoose(kind, true, server)
    const shown = page.auth.getState().user
    const refused = () => { throw new DOMException('synthetic: refused', 'QuotaExceededError') }
    const { usePreferencesStore: preferences } = await import('../use-preferences-store')
    const failing = cause === 'the offline queue'
      ? vi.spyOn(await import('@/app/lib/offline-queue'), 'clearAll').mockImplementationOnce(refused)
      : vi.spyOn(preferences.getState(), 'resetSyncedPreferences').mockImplementationOnce(refused)
    await page.auth.getState().login(USERS.A.email, 'synthetic-password', undefined, true)
    expect(failing).toHaveBeenCalledTimes(1)
    expect(page.auth.getState()).toMatchObject({ user: { id: shown!.id }, isLoading: false, error: expect.any(String) })
    // Back in the app the server's lists arrive, which know no choices.
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
    page[kind].hide('A-2')
    expect(localStorage.getItem(KEYS[kind])!.match(/"visible":false/g)).toHaveLength(2)
  })

  /** Where a sign-in can stop once its password was accepted, before Billing says whose session it is. */
  const STOPS = ['the link proof', 'an unreadable answer from Billing'] as const
  /** Account B's sign-in stops there. Returns the session the tab reads afterwards. */
  async function signInOfBStops(page: Page, stop: typeof STOPS[number]) {
    const { etebaseLogIn, issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
    const { secureGet } = await import('@/app/lib/secure-storage')
    vi.mocked(etebaseLogIn).mockResolvedValueOnce({ authToken: 'synthetic-token', savedSession: 'SYNTHETIC-SESSION-B', accountFingerprint: null })
    let inTab: string | null = null
    vi.mocked(issueBillingLinkProof).mockImplementationOnce(async () => {
      inTab = await secureGet('etebase_session')
      if (stop === 'the link proof') throw new Error('synthetic: no answer')
      return 'synthetic-link-proof-value-with-at-least-43-characters'
    })
    billing.mockImplementation(async () => new Response('not JSON'))
    await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, true)
    expect(inTab).toBe('SYNTHETIC-SESSION-B')
    expect(page.auth.getState()).toMatchObject({ isLoading: false, error: expect.any(String) })
    return secureGet('etebase_session')
  }

  describe.each(DEVICE_AND_TAB)('on a page still signed in on %s', (_name, rememberDevice) => {
    it.each(STOPS)('another sign-in that stops at %s gives the session and the choices back', async (stop) => {
      const page = await signInAndChoose(kind, rememberDevice)
      const place = [page.scope.getSessionScope(), page.scope.getDeviceOwner()]
      expect(await signInOfBStops(page, stop)).toBe('SYNTHETIC-SESSION-LOGIN')
      expect([page.scope.getSessionScope(), page.scope.getDeviceOwner()]).toEqual(place)
      page[kind].fromServer('A')
      expect(page[kind].choices()).toEqual(CHOSEN)
      // A reload decides by the page's own Billing marker: in this tab only always, else while Billing is out of reach.
      if (rememberDevice) billingUnreachable()
      else billingAnswers('A', false)
      const reloaded = await loadPage()
      await reloaded.auth.getState().restoreSession()
      expect(reloaded.auth.getState().user?.id).toBe(USERS.A.id)
      reloaded[kind].fromServer('A')
      expect(reloaded[kind].choices()).toEqual(CHOSEN)
    })

    it('a Log out in another tab still ends the page after another sign-in stopped', async () => {
      const page = await signInAndChoose(kind, rememberDevice)
      const { watchSignedOutElsewhere } = await import('../use-auth-store')
      const { LOGOUT_GENERATION_KEY, writeLogoutGeneration } = await import('@/app/lib/account-epoch')
      const stopWatching = watchSignedOutElsewhere()
      await signInOfBStops(page, 'the link proof')
      window.dispatchEvent(new StorageEvent('storage', { key: LOGOUT_GENERATION_KEY, newValue: writeLogoutGeneration() }))
      await vi.dynamicImportSettled()
      expect(page.auth.getState().user).toBeNull()
      expect(page[kind].names()).not.toContain('Account A')
      stopWatching()
    })

    it.each(['before', 'after'])('an answer for the first account while another one signs in, %s its session is saved, leaves nothing of the first', async (moment) => {
      const page = await signInAndChoose(kind, true)
      page.labelColors.setState({ colors: { synthetic: '#ef4444' } })
      const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
      const { secureGet } = await import('@/app/lib/secure-storage')
      const answer = vi.fn(async () => {
        expect(await secureGet('etebase_session')).toBe('SYNTHETIC-SESSION-LOGIN')
        expect(page.scope.getSessionScope()).toBe(moment === 'before' ? 'device' : 'tab')
        expect(await page.auth.getState().refreshSession()).toBe(true)
        expect(page[kind].names()).toContain('Account A')
        billingAnswers('B', rememberDevice)
      })
      if (moment === 'before') vi.spyOn(await import('@/app/lib/offline-queue'), 'clearAll').mockImplementationOnce(answer)
      else vi.mocked(issueBillingLinkProof).mockImplementationOnce(async () => { await answer(); return 'synthetic-link-proof' })
      await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, rememberDevice)
      expect(answer).toHaveBeenCalledTimes(1)
      expect(page.auth.getState().user?.id).toBe(USERS.B.id)
      expect(await secureGet('etebase_session')).toBe('SYNTHETIC-SESSION-LOGIN')
      expect(page[kind].names()).not.toContain('Account A')
      expect(page.labelColors.getState().colors).toEqual({})
      page[kind].fromServer('B')
      expect(JSON.parse((rememberDevice ? localStorage : sessionStorage).getItem(KEYS[kind])!).owner).toBe(USERS.B.id)
    })
  })

  it('keeps the session of another sign-in that fails once Billing confirmed it', async () => {
    const page = await signInAndChoose(kind, true)
    billingAnswers('B', true)
    page.auth.subscribe(({ user, error }) => { if (user?.id === USERS.B.id && !error) throw new Error('synthetic: a listener') })
    await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, true)
    expect(page.auth.getState()).toMatchObject({ user: { id: USERS.B.id }, error: expect.any(String) })
    expect([page.scope.getSessionScope(), page.scope.getDeviceOwner()]).toEqual(['device', USERS.B.id])
  })

  it('leaves a session that something else saved in the tab before the sign-in stopped', async () => {
    const page = await signInAndChoose(kind, true)
    const { issueBillingLinkProof } = await import('@/app/lib/etebase-auth')
    const { secureGet, secureSet } = await import('@/app/lib/secure-storage')
    vi.mocked(issueBillingLinkProof).mockImplementationOnce(async () => {
      await secureSet('etebase_session', 'SYNTHETIC-SESSION-SIGN-UP')
      throw new Error('synthetic: no answer')
    })
    await page.auth.getState().login(USERS.B.email, 'synthetic-password', undefined, true)
    expect(await secureGet('etebase_session')).toBe('SYNTHETIC-SESSION-SIGN-UP')
  })

  it('leaves no session on a page of another server when a sign-in stops, and an unlock reads the choices', async () => {
    const page = await signInAndChoose(kind, true, CUSTOM_SERVER)
    expect(await signInOfBStops(page, 'the link proof')).toBeNull()
    await page.auth.getState().unlockEtebaseSession(USERS.A.email, 'synthetic-password', CUSTOM_SERVER)
    page[kind].fromServer('A')
    expect(page[kind].choices()).toEqual(CHOSEN)
  })

  it.each(STOPS)('leaves the choices of the account that never logged out when another sign-in stops at %s', async (stop) => {
    const page = await signInPages['signed out by a Billing outage'](await signInAndChoose(kind, true))
    const saved = localStorage.getItem(KEYS[kind])
    expect(JSON.parse(saved!).owner).toBe(USERS.A.id)
    const seen = watchFor(page, kind, 'A')
    expect(await signInOfBStops(page, stop)).toBeNull()
    // Nobody is signed in, and what arrives now is saved for nobody.
    expect([page.auth.getState().user, page.scope.getSessionScope()]).toEqual([null, null])
    expect(seen).toEqual([])
    page[kind].fromServer('B')
    page[kind].hide('B-1')
    expect(savedCopies(kind)).toEqual([saved])
    billingAnswers('A', true)
    const reloaded = await loadPage()
    const seenOfB = watchFor(reloaded, kind, 'B')
    await reloaded.auth.getState().restoreSession()
    reloaded[kind].fromServer('A')
    expect(reloaded[kind].choices()).toEqual(CHOSEN)
    expect(seenOfB).toEqual([])
  })

  it('keeps the choices over an unlock on a self-hosted server', async () => {
    const page = await signInAndChoose(kind, true, CUSTOM_SERVER)
    await page.auth.getState().unlockEtebaseSession(USERS.A.email, 'synthetic-password', CUSTOM_SERVER)
    expect(page.auth.getState()).toMatchObject({ user: { id: 'self-hosted' }, isLoading: false, error: null })
    page[kind].fromServer('A')
    expect(JSON.parse(localStorage.getItem(KEYS[kind])!)).not.toHaveProperty('owner')
    const reloaded = await loadPage()
    await reloaded.auth.getState().restoreSession()
    expect(reloaded.auth.getState().user?.id).toBe('self-hosted')
    reloaded[kind].fromServer('A')
    expect(reloaded[kind].choices()).toEqual(CHOSEN)
  })
})

it('keeps the names held while the scope names another account than the one shown', async () => {
  const { scope } = await loadPage()
  scope.setSessionScope('device', USERS.B.id)
  scope.holdOwnedPreferences(true)
  scope.releaseOwnedPreferences(USERS.A.id)
  expect(scope.holdOwnedPreferences(false)).toBe(true)
})

it('keeps label colors when Billing cannot be reached during a reload in this tab only', async () => {
  const page = await signInAndChoose('calendars', false)
  page.labelColors.setState({ colors: { synthetic: '#ef4444' } })
  const reloaded = await loadPage()
  billingUnreachable()
  await reloaded.auth.getState().restoreSession()
  expect(reloaded.auth.getState().subscriptionStatus).toBe('billing_unavailable')
  expect(reloaded.labelColors.getState().colors).toEqual({ synthetic: '#ef4444' })
})

it.each(DEVICE_AND_TAB)('keeps hidden calendars, the default one and label colors on %s when the same account signs in again without a Log out', async (_name, rememberDevice) => {
  const page = await signInAndChoose('calendars', rememberDevice)
  page.labelColors.setState({ colors: { synthetic: '#ef4444' } })
  const reloaded = await loadPage()
  billingFails()
  await reloaded.auth.getState().restoreSession()
  expect(reloaded.auth.getState().user).toBeNull()
  billingAnswers('A', rememberDevice)
  await reloaded.auth.getState().login(USERS.A.email, 'synthetic-password', undefined, rememberDevice)
  expect(reloaded.auth.getState().user?.id).toBe(USERS.A.id)
  reloaded.calendars.fromServer('A')
  expect(reloaded.calendars.choices()).toEqual(CHOSEN)
  expect(reloaded.labelColors.getState().colors).toEqual({ synthetic: '#ef4444' })
})

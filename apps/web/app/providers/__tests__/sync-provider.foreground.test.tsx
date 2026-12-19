import { useAuthStore } from '@/app/stores/use-auth-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeMfaRequest as encodeMsgpack, SyncEngine, SyncPageDeferred } from '@silentsuite/core'
import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { runPollRecovery, useSyncStore } from '@/app/stores/use-sync-store'
import { SyncProvider } from '../sync-provider'

const connected = vi.hoisted(() => vi.fn())
vi.mock('@/app/stores/connected-calendars', () => ({ refreshConnectedCalendars: connected }))
vi.mock('@/app/stores/use-preferences-sync-store', () => ({
  usePreferencesSyncStore: { getState: () => ({ initialize: async () => {}, loadFromRemote: async () => {} }) },
}))
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ initialize: async () => {}, seedFromVisibleItems: vi.fn() }) },
}))
vi.mock('@/app/lib/offline-queue', () => ({
  getPendingCount: async () => 0, getFailedCount: async () => 0, getHeldCount: async () => 0,
  onCountChange: () => () => {}, onEnqueue: () => () => {},
}))

describe('foreground calendar sync', () => {
  const page = { data: [], done: true, stoken: 'first' }
  const list = vi.fn(async () => page)
  const reconcile = vi.fn(async () => {})
  const replay = vi.fn(async () => 0)
  let engine: SyncEngine
  let unmount: () => void

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    reconcile.mockReset().mockResolvedValue(undefined)
    replay.mockReset().mockResolvedValue(0)
    list.mockReset().mockResolvedValue(page)
    const account = { getCollectionManager: () => ({
      fetch: async () => ({ uid: 'calendar' }), getItemManager: () => ({ list }),
    }) }
    engine = new SyncEngine({ serverUrl: 'https://example.test' }, undefined, {
      owns: () => true, begin: () => async () => {},
    })
    engine.trackCollection('etebase.vevent', 'calendar')
    await engine.start(account as unknown as Parameters<SyncEngine['start']>[0])
    useEtebaseStore.setState({
      account, accountFingerprint: 'test', isInitialized: true, syncEngine: engine,
      initialize: async () => {}, reconcileCollections: reconcile,
    })
    useSyncStore.setState({ replayOfflineQueue: replay })
    unmount = render(<SyncProvider><div /></SyncProvider>).unmount
    await waitFor(() => expect(connected).toHaveBeenCalledOnce())
    expect(engine.getStoken('calendar')).toBe('first')
    vi.clearAllMocks()
  })

  afterEach(() => {
    unmount()
    engine.stop()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useSyncStore.setState(useSyncStore.getInitialState(), true)
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  function foreground() {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  }

  it('skips fresh returns and coalesces stale returns into one incremental read', async () => {
    vi.setSystemTime(Date.now() + 29_999)
    foreground()
    await waitFor(() => expect(connected).toHaveBeenCalledOnce())
    expect(reconcile).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 1)
    list.mockResolvedValueOnce({ ...page, stoken: 'new' })
    foreground()
    await waitFor(() => expect(engine.getStoken('calendar')).toBe('new'))
    expect(reconcile).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stoken: 'first' }))
    expect(connected).toHaveBeenCalledTimes(2)
  })

  it.each(['success', 'failure', 'logout', 'unmount', 'pause', 'offline'])(
    'waits for the pre-return read and rechecks eligibility after %s', async outcome => {
      vi.setSystemTime(Date.now() + 31_000)
      let finish!: () => void
      list.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => outcome === 'failure' ? reject(new Error('offline')) : resolve(page)
      }))
      const old = engine.syncNow()
      await waitFor(() => expect(list).toHaveBeenCalledOnce())
      foreground()
      await vi.dynamicImportSettled()
      expect(reconcile).not.toHaveBeenCalled()
      if (outcome === 'logout') bumpAccountEpoch()
      if (outcome === 'unmount') unmount()
      if (outcome === 'pause') engine.pause()
      if (outcome === 'offline') useSyncStore.getState().setOnline(false)
      finish()
      await old
      if (outcome === 'failure') foreground()
      await vi.dynamicImportSettled()
      if (outcome === 'success') {
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
        expect(reconcile).toHaveBeenCalledOnce()
      } else {
        expect(reconcile).not.toHaveBeenCalled()
        expect(list).toHaveBeenCalledOnce()
      }
    },
  )

  it('does not repeat a scheduled read completed during foreground discovery', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    reconcile.mockImplementationOnce(async () => { await engine.syncOnReturn() })
    foreground()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    await vi.dynamicImportSettled()
    expect(reconcile).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledOnce()
  })

  it('does not duplicate a reconnect that has already started reconciliation', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    reconcile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(reconcile).toHaveBeenCalledOnce())
    foreground()
    await vi.dynamicImportSettled()
    finish()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(connected).toHaveBeenCalledOnce()
  })

  it('replays only after discovery permits it and before reading deltas', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    useEtebaseStore.setState({ offlineReplayBlocked: true })
    reconcile.mockImplementationOnce(async () => { useEtebaseStore.setState({ offlineReplayBlocked: false }) })
    window.dispatchEvent(new Event('focus'))
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(reconcile).toHaveBeenCalledBefore(replay)
    expect(replay).toHaveBeenCalledBefore(list)
  })

  it('does not retry discovery on every focus after a failure', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    reconcile.mockRejectedValueOnce(new Error('offline'))
    foreground()
    await waitFor(() => expect(useSyncStore.getState().syncStatus).toBe('error'))
    foreground()
    await vi.dynamicImportSettled()
    expect(reconcile).toHaveBeenCalledOnce()
    expect(list).not.toHaveBeenCalled()
  })

  it('does not mark a deferred foreground read as fresh', async () => {
    const previous = useSyncStore.getState().lastSyncedAt
    vi.setSystemTime(Date.now() + 31_000)
    list.mockRejectedValueOnce(new SyncPageDeferred())
    foreground()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    await vi.dynamicImportSettled()
    expect(useSyncStore.getState().lastSyncedAt).toEqual(previous)
  })

  it('respects backoff if a poll fails while waiting for recovery', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    runPollRecovery(getAccountEpoch(), () => new Promise(resolve => { finish = resolve }))
    foreground()
    await vi.dynamicImportSettled()
    list.mockRejectedValueOnce(new Error('offline'))
    await engine.syncNow()
    finish()
    await vi.dynamicImportSettled()
    expect(reconcile).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledOnce()
  })

  it('does not interrupt startup replay on a stale mounted account', async () => {
    unmount()
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    replay.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(0) }))
    unmount = render(<SyncProvider><div /></SyncProvider>).unmount
    await waitFor(() => expect(replay).toHaveBeenCalledOnce())
    foreground()
    await vi.dynamicImportSettled()
    finish()
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('skips an import pause even if polling resumes before the next microtask', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    engine.pause()
    foreground()
    engine.resume()
    await vi.dynamicImportSettled()
    expect(reconcile).not.toHaveBeenCalled()
  })

  it('lets reconnect replay finish before a single refresh', async () => {
    vi.setSystemTime(Date.now() + 31_000)
    let finish!: () => void
    replay.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(1) }))
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
    expect(useSyncStore.getState().isOnline).toBe(true)
    foreground()
    await vi.dynamicImportSettled()
    expect(reconcile).not.toHaveBeenCalled()
    finish()
    await waitFor(() => expect(list).toHaveBeenCalledOnce())
    expect(reconcile).toHaveBeenCalledOnce()
    expect(connected).toHaveBeenCalledOnce()
  })

  describe('live calendar updates', () => {
    const protocol = 'silentsuite.hints.v1'
    const ticket = 'x'.repeat(43)
    const token = 'a'.repeat(40)
    const request = vi.fn()
    const sockets: Socket[] = []
    class Socket {
      protocol = protocol
      close = vi.fn()
      onopen?: () => void
      onmessage?: (event: { data: unknown }) => void
      onclose?: (event: { code: number }) => void
      constructor(public url: string, public protocols: string[]) { sockets.push(this) }
    }
    function response(value = ticket + '=') {
      return new Response(new Uint8Array(encodeMsgpack({ ticket: value })))
    }
    beforeEach(() => {
      vi.stubGlobal('isSecureContext', true)
      vi.stubGlobal('WebSocket', Socket)
      vi.stubGlobal('fetch', request.mockReset().mockResolvedValue(response()))
      act(() => {
        useAuthStore.setState({ isAuthenticated: true, user: { id: 'one', email: 'one@example.test', planId: null } })
        useEtebaseStore.setState({
          account: Object.assign(useEtebaseStore.getState().account, { serverUrl: 'https://example.test/', authToken: token }),
          collections: { ...useEtebaseStore.getState().collections, calendar: [{ uid: 'calendar' }, { uid: 'other' }] },
          domainLoadState: { ...useEtebaseStore.getState().domainLoadState, calendar: 'loaded' },
        })
        useCalendarListStore.setState({
          defaultCalendarId: 'calendar',
          calendars: [{ id: 'calendar', name: 'Personal', visible: true, color: '', accessLevel: 1, birthdayMarker: 'none' }],
        })
      })
      expect(request).not.toHaveBeenCalled()
    })
    afterEach(() => {
      unmount()
      useExperimentalStore.getState().setLiveCalendarEnabled('test', false)
      useAuthStore.setState(useAuthStore.getInitialState(), true)
      useCalendarListStore.setState(useCalendarListStore.getInitialState(), true)
      sockets.length = 0
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    })

    function enable() {
      act(() => useExperimentalStore.getState().setLiveCalendarEnabled('test', true))
    }

    it('uses a fresh ticket and collapses exact hints into one guarded incremental read', async () => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      expect(request).toHaveBeenCalledExactlyOnceWith('https://example.test/api/v1/collection/calendar/item/subscription-ticket/', expect.objectContaining({
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        headers: expect.objectContaining({ Authorization: 'Token ' + token }),
      }))
      expect(request.mock.calls[0][1].body).toBeUndefined()
      const socket = sockets[0]
      expect(socket.url).toBe('wss://example.test/api/v1/ws/hints/v1/')
      expect(socket.protocols).toEqual([protocol, 'ticket.' + ticket])
      socket.onopen!()
      expect(list).not.toHaveBeenCalled()
      list.mockResolvedValueOnce({ ...page, stoken: 'later' })
      for (let i = 0; i < 100; i++) socket.onmessage!({ data: 'changed' })
      await waitFor(() => expect(engine.getStoken('calendar')).toBe('later'))
      expect(list).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stoken: 'first' }))
      expect(reconcile).toHaveBeenCalledOnce()
      expect(connected).not.toHaveBeenCalled()
    })

    it('suspends while hidden and cancels pending work on logout', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      enable()
      expect(request).not.toHaveBeenCalled()
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      await waitFor(() => expect(sockets).toHaveLength(1))
      const socket = sockets[0]
      socket.onopen!()
      socket.onmessage!({ data: 'changed' })
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      expect(socket.close).toHaveBeenCalledOnce()
      let finish!: (value: Response) => void
      request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      act(() => document.dispatchEvent(new Event('visibilitychange')))
      await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
      act(() => useAuthStore.setState({ user: null, isAuthenticated: false }))
      expect(request.mock.calls[1][1].signal.aborted).toBe(true)
      finish(response())
      await vi.dynamicImportSettled()
      expect(sockets).toHaveLength(1)
      expect(list).not.toHaveBeenCalled()
    })

    it.each(['disabled', 'offline', 'membership', 'user', 'account', 'managed'])('closes on %s and ignores stale hints', async reason => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      const socket = sockets[0]
      socket.onopen!()
      const stale = socket.onmessage!
      act(() => {
        if (reason === 'disabled') useExperimentalStore.getState().setLiveCalendarEnabled('test', false)
        if (reason === 'offline') useSyncStore.getState().setOnline(false)
        if (reason === 'membership') useEtebaseStore.setState({ collections: { ...useEtebaseStore.getState().collections, calendar: [] } })
        if (reason === 'user') useAuthStore.setState({ user: null })
        if (reason === 'account') useEtebaseStore.setState({ accountFingerprint: 'other' })
        if (reason === 'managed') useCalendarListStore.getState().updateCalendar('calendar', { birthdayMarker: 'active' })
      })
      expect(socket.close).toHaveBeenCalledOnce()
      stale({ data: 'changed' })
      expect(request).toHaveBeenCalledOnce()
    })

    it('retires the old socket when the default changes and rejects a redirected ticket', async () => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      sockets[0].onopen!()
      const redirected = response()
      Object.defineProperty(redirected, 'redirected', { value: true })
      request.mockResolvedValueOnce(redirected)
      const calendar = useCalendarListStore.getState().calendars[0]
      act(() => useCalendarListStore.setState({
        calendars: [calendar, { ...calendar, id: 'other' }], defaultCalendarId: 'other',
      }))
      await vi.dynamicImportSettled()
      expect(sockets[0].close).toHaveBeenCalledOnce()
      expect(request.mock.calls[1][0]).toBe('https://example.test/api/v1/collection/other/item/subscription-ticket/')
      expect(sockets).toHaveLength(1)
      expect(useExperimentalStore.getState().liveCalendarConnected).toBeNull()
    })

    it('backs off after disconnect and reconciles once on reconnect using a new ticket', async () => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      vi.useFakeTimers()
      sockets[0].onopen!()
      sockets[0].onclose!({ code: 1006 })
      request.mockResolvedValueOnce(response('y'.repeat(43)))
      await vi.advanceTimersByTimeAsync(999)
      expect(request).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(2000)
      expect(sockets).toHaveLength(2)
      expect(sockets[1].protocols[1]).toBe('ticket.' + 'y'.repeat(43))
      sockets[1].onopen!()
      await vi.advanceTimersByTimeAsync(300)
      await vi.dynamicImportSettled()
      expect(list).toHaveBeenCalledOnce()
      sockets[1].onclose!({ code: 1008 })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(request).toHaveBeenCalledTimes(2)
    })

    it.each(['wrong protocol', 'binary', 'payload'])('rejects %s without polling', async reason => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      const socket = sockets[0]
      if (reason === 'wrong protocol') socket.protocol = 'other'
      socket.onopen!()
      if (reason !== 'wrong protocol') socket.onmessage!({ data: reason === 'binary' ? new Uint8Array() : 'changed ' })
      expect(socket.close).toHaveBeenCalledOnce()
      expect(reconcile).not.toHaveBeenCalled()
    })

    it.each([501, 403, 401, 404, 200])('leaves normal polling in control after unsupported or malformed response %s', async status => {
      request.mockResolvedValueOnce(status === 200 ? response('invalid') : new Response(null, { status }))
      enable()
      await vi.dynamicImportSettled()
      expect(request).toHaveBeenCalledOnce()
      expect(sockets).toHaveLength(0)
      expect(reconcile).not.toHaveBeenCalled()
    })

    it('does not repeat a poll started during discovery after a hint', async () => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      sockets[0].onopen!()
      reconcile.mockImplementationOnce(async () => { await engine.syncOnReturn() })
      sockets[0].onmessage!({ data: 'changed' })
      await waitFor(() => expect(list).toHaveBeenCalledOnce())
      await vi.dynamicImportSettled()
      expect(reconcile).toHaveBeenCalledOnce()
      expect(list).toHaveBeenCalledOnce()
    })

    it('coalesces a hint during a poll into one bounded follow-up after the poll', async () => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      sockets[0].onopen!()
      let finish!: () => void
      list.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(page) }))
      const prior = engine.syncNow()
      await waitFor(() => expect(list).toHaveBeenCalledOnce())
      vi.useFakeTimers()
      for (let i = 0; i < 10; i++) sockets[0].onmessage!({ data: 'changed' })
      await vi.advanceTimersByTimeAsync(500)
      expect(reconcile).not.toHaveBeenCalled()
      finish()
      await prior
      await vi.advanceTimersByTimeAsync(2000)
      await vi.dynamicImportSettled()
      expect(list).toHaveBeenCalledTimes(2)
      expect(reconcile).toHaveBeenCalledOnce()
    })

    it('limits sustained messages and leaves failed sync to ordinary recovery', async () => {
      enable()
      await waitFor(() => expect(sockets).toHaveLength(1))
      sockets[0].onopen!()
      vi.useFakeTimers()
      for (let i = 0; i < 5; i++) {
        sockets[0].onmessage!({ data: 'changed' })
        await vi.advanceTimersByTimeAsync(300)
        await vi.dynamicImportSettled()
      }
      expect(reconcile).toHaveBeenCalledOnce()
      useSyncStore.setState({ syncStatus: 'error' })
      await vi.advanceTimersByTimeAsync(3000)
      expect(reconcile).toHaveBeenCalledOnce()
    })

    it.each(['http://example.test', 'https://other@example.test', 'https://example.test/?x', 'https://example.test/proxy'])(
      'never requests tickets at an ineligible endpoint %s', async serverUrl => {
        act(() => useEtebaseStore.setState({ account: { ...useEtebaseStore.getState().account, serverUrl } }))
        enable()
        await vi.dynamicImportSettled()
        expect(request).not.toHaveBeenCalled()
      },
    )
  })
})

'use client'

import { useEffect } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'

/**
 * UI-less document for the Android background sync probe (debug builds only). Only the
 * app's headless host view loads it and only that view has the `silentsuiteProbe` channel;
 * anywhere else it renders nothing and does nothing.
 */
interface ProbeChannel {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

type Adopted = { ok: true; session: string; cursors: Record<string, string>; next?: string; maxPages: number; deadlineMs: number }

export default function SyncProbePage() {
  useEffect(() => {
    const channel = (window as unknown as { silentsuiteProbe?: ProbeChannel }).silentsuiteProbe
    const token = /^#t=([A-Za-z0-9_-]{43})$/.exec(window.location.hash)?.[1]
    // The token is single use; drop it from the address before anything else runs.
    history.replaceState(null, '', window.location.pathname)
    if (!isAndroidBundle || !channel || !token) return
    const controller = new AbortController()
    let adopted = false
    channel.addEventListener('message', (event) => {
      if (adopted || typeof event.data !== 'string') return
      adopted = true
      void run(channel, event.data, controller.signal)
    })
    channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token }))
    return () => controller.abort()
  }, [])
  return null
}

async function run(channel: ProbeChannel, raw: string, signal: AbortSignal) {
  let reply: Adopted | { ok: false }
  try { reply = JSON.parse(raw) } catch { return }
  if (!reply.ok) return
  const [{ restoreSession, parseVCalendar, parseVCard, parseVTodo }, { runProbe }] = await Promise.all([
    import('@silentsuite/core'), import('@/app/lib/sync-probe'),
  ])
  let result
  try {
    const account = await restoreSession('', reply.session)
    const collections = account.getCollectionManager()
    result = await runProbe({
      account: {
        listCollections: (type, limit) => collections.list(type, { limit }),
        listItems: (collection, stoken, limit) =>
          collections.getItemManager(collection as unknown as Parameters<typeof collections.getItemManager>[0]).list({ stoken, limit }),
      },
      parsers: { calendar: parseVCalendar, contacts: (text) => parseVCard(text), tasks: parseVTodo },
      cursors: reply.cursors,
      next: reply.next,
      maxPages: reply.maxPages,
      deadlineMs: reply.deadlineMs,
      signal,
    })
  } catch {
    result = { code: 'failed' as const }
  }
  channel.postMessage(JSON.stringify({ v: 1, op: 'report', result }))
}

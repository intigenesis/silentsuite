'use client'

import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { captureSignOutAccount, readLocalOnlyChanges } from '@/app/lib/local-only-changes'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

/**
 * Android handles sign-out for the current account on this device. The web home opens the native
 * question and sends only what the page alone knows, before the native screen covers (and pauses) it:
 * - how many changes exist only in this page's storage, or -1 when they cannot be counted (never 0 then);
 * - this page's own sync token, so Android can log it out once the account is gone. A page that shares the
 *   Android account's session sends the same token, which Android's own logout ends anyway.
 * Nothing sent here can remove anything: only the tap on the native question can.
 */
export async function reviewDeviceSignOut(): Promise<'opened' | 'failed' | 'unavailable'> {
  const client = connectAndroidSettings()
  // Without the native bridge (not the Android home) the page keeps its own sign-out.
  if (!client) return 'unavailable'
  try {
    let webCount = -1
    try {
      const changes = await readLocalOnlyChanges(captureSignOutAccount())
      if (changes && Number.isSafeInteger(changes.count) && changes.count >= 0) webCount = changes.count
    } catch {
      // Uncounted stays unknown.
    }
    const token = ownSyncToken()
    await client.request({ operation: 'reviewDeviceSignOut', args: token ? { webCount, webToken: token } : { webCount } })
    return 'opened'
  } catch {
    return 'failed'
  } finally {
    client.close()
  }
}

function ownSyncToken(): string | undefined {
  try {
    const token = (useEtebaseStore.getState().account as { authToken?: unknown } | null)?.authToken
    // The bridge frame is bounded; a token that does not fit is not sent and simply expires on the server.
    return typeof token === 'string' && token.length > 0 && new TextEncoder().encode(token).length <= 512 ? token : undefined
  } catch {
    return undefined
  }
}

/**
 * Sync first, chosen on the native question: Android dispatches `devicesignoutsync` when the home is back in
 * front. The page sends what it holds, waits for Android's own syncs, and opens the question again with a fresh
 * count. Returns the cleanup.
 */
export function watchDeviceSignOutSync(): () => void {
  if (typeof window === 'undefined') return () => {}
  let running = false
  const onSync = async () => {
    if (running) return
    running = true
    try {
      const [{ settleNoteTextForCount }, { useSyncStore }] = await Promise.all([
        import('@/app/stores/use-note-store'), import('@/app/stores/use-sync-store'),
      ])
      try {
        await settleNoteTextForCount()
        await useSyncStore.getState().replayOfflineQueue()
      } catch {
        // The fresh count says what is still only here.
      }
      const client = connectAndroidSettings()
      if (client) {
        try {
          await client.request({ operation: 'awaitDeviceSync', args: {} })
        } catch {
          // Android's count says what is still unsent.
        } finally {
          client.close()
        }
      }
      await reviewDeviceSignOut()
    } finally {
      running = false
    }
  }
  const listener = () => { void onSync() }
  window.addEventListener('devicesignoutsync', listener)
  return () => window.removeEventListener('devicesignoutsync', listener)
}

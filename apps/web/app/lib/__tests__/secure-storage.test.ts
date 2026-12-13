import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { secureClear, secureClearIfSession, secureGet, secureRemoveIfEqual, secureSet } from '../secure-storage'

describe('secureRemoveIfEqual', () => {
  beforeEach(async () => {
    await secureClear()
  })

  it('removes the key while it still holds the expected value', async () => {
    await secureSet('etebase_session', 'cancelled-session')
    await secureRemoveIfEqual('etebase_session', 'cancelled-session')
    expect(await secureGet('etebase_session')).toBeNull()
  })

  it('keeps a different value', async () => {
    await secureSet('etebase_session', 'newer-session')
    await secureRemoveIfEqual('etebase_session', 'cancelled-session')
    expect(await secureGet('etebase_session')).toBe('newer-session')
  })

  it('cannot remove a newer write issued after it, as a separate read then delete could', async () => {
    await secureSet('etebase_session', 'cancelled-session')
    const removal = secureRemoveIfEqual('etebase_session', 'cancelled-session')
    const newerWrite = secureSet('etebase_session', 'newer-session')
    await Promise.all([removal, newerWrite])
    expect(await secureGet('etebase_session')).toBe('newer-session')
  })

  it('keeps a newer write queued before it behind a pending cancelled write', async () => {
    const cancelledWrite = secureSet('etebase_session', 'cancelled-session')
    const newerWrite = secureSet('etebase_session', 'newer-session')
    await Promise.all([cancelledWrite, newerWrite])
    await secureRemoveIfEqual('etebase_session', 'cancelled-session')
    expect(await secureGet('etebase_session')).toBe('newer-session')
  })
})

/** Another tab's write or read of the stored session: straight to the store, not through this tab's queue. */
function inAnotherTab<T>(fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-secure', 1)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const tx = open.result.transaction('keyval', 'readwrite')
      const req = fn(tx.objectStore('keyval'))
      tx.oncomplete = () => { open.result.close(); resolve(req.result) }
      tx.onerror = () => reject(tx.error)
    }
  })
}

describe('secureClearIfSession', () => {
  beforeEach(async () => {
    await secureClear()
  })

  it('clears while the stored session is one it accepts', async () => {
    await secureSet('etebase_session', 'own-session', { persist: true })
    expect(await secureClearIfSession(async (session) => session === 'own-session')).toBe(true)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBeNull()
  })

  it('keeps a stored session it does not accept', async () => {
    await secureSet('etebase_session', 'newer-session', { persist: true })
    expect(await secureClearIfSession(async (session) => session === 'own-session')).toBe(false)
    expect(await secureGet('etebase_session', { storedOnly: true })).toBe('newer-session')
  })

  it('keeps a session another tab stores after it was read, before it is cleared', async () => {
    await secureSet('etebase_session', 'own-session', { persist: true })
    const cleared = await secureClearIfSession(async (session) => {
      await inAnotherTab((store) => store.put('newer-session', 'etebase_session'))
      return session === 'own-session'
    })
    expect(cleared).toBe(false)
    expect(await inAnotherTab((store) => store.get('etebase_session'))).toBe('newer-session')
  })

  it('keeps a wrapped session another tab writes after it was read, before it is cleared', async () => {
    await secureSet('etebase_session', 'own-session', { persist: true })
    // This tab's own write is wrapped too: a newer write differs from it in its IV.
    expect(await inAnotherTab((store) => store.get('etebase_session'))).toMatchObject({ v: 1 })
    const newer = { v: 1, iv: new Uint8Array(12).fill(7), ct: new ArrayBuffer(16) }
    const cleared = await secureClearIfSession(async (session) => {
      await inAnotherTab((store) => store.put(newer, 'etebase_session'))
      return session === 'own-session'
    })
    expect(cleared).toBe(false)
    const stored = await inAnotherTab((store) => store.get('etebase_session')) as { iv: Uint8Array }
    expect(Array.from(stored.iv)).toEqual(Array.from(newer.iv))
  })

  it('keeps a session another tab stores while none was stored', async () => {
    const cleared = await secureClearIfSession(async (session) => {
      await inAnotherTab((store) => store.put('newer-session', 'etebase_session'))
      return session === null
    })
    expect(cleared).toBe(false)
    expect(await inAnotherTab((store) => store.get('etebase_session'))).toBe('newer-session')
  })

  it('keeps a stored copy it cannot read', async () => {
    // A wrapped copy whose key is gone: it cannot be opened, so it is not known to be one it accepts.
    await inAnotherTab((store) => store.put({ v: 1, iv: new Uint8Array(12), ct: new ArrayBuffer(16) }, 'etebase_session'))
    expect(await secureClearIfSession(async () => true)).toBe(false)
    expect(await inAnotherTab((store) => store.get('etebase_session'))).toMatchObject({ v: 1 })
  })
})

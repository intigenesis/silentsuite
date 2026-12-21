// The reference server of web744-sdk-fixture.ts, plus an owner's sharing change: a notebook made
// read-only for this member answers every item write with 403 no_write_access and reads back with
// access level 0, as the Etebase server does (server/etebase_server/fastapi/routers/collection.py,
// has_write_access). A notebook in `writeDenied` refuses item writes with 403 the same way while
// it still reads back writable, as a server write permission other than access would. A notebook
// in `failingReads` answers reads of itself with a server error, and one in `unreadable` reads
// and writes with a 404, as for a member removed from it. A notebook in `hostedLimited` answers
// as the hosted plan limits do (#1511, server/etebase_server/fastapi/hosted.py): 'writes' refuses
// item writes with 403 hosted_limit and reads as before (the account's own notebook, paused on the
// Free plan); 'share' refuses item writes and reads of the notebook with 403 hosted_limit (a share
// whose owner is on the Free plan). One item write can be held on its way, as a member's save
// was held in the browser runs.
import { EtebaseHelpers, ReferenceServer, respond } from './web744-sdk-fixture'

const { msgpackEncode, msgpackDecode } = EtebaseHelpers

export type LoggedRequest = { method: string; path: string; status: number | 'network' }

export class SharingServer extends ReferenceServer {
  readOnly = new Set<string>()
  writeDenied = new Set<string>()
  failingReads = new Set<string>()
  unreadable = new Set<string>()
  hostedLimited = new Map<string, 'writes' | 'share'>()
  requests: LoggedRequest[] = []
  /** Runs once a refused item write has arrived and before the 403 is answered. */
  onRefusedWrite: (() => Promise<void>) | null = null
  private writeGate: { arrived: () => void; open: Promise<void> } | null = null

  holdNextWrite(): { arrived: Promise<void>; release: () => void } {
    let arrived = () => {}
    const arrivedPromise = new Promise<void>((resolve) => { arrived = resolve })
    let release = () => {}
    const open = new Promise<void>((resolve) => { release = resolve })
    this.writeGate = { arrived, open }
    return { arrived: arrivedPromise, release }
  }

  /** Item writes this server answered, in order, with their status. */
  writes(): LoggedRequest[] {
    return this.requests.filter((request) => request.method === 'post' && request.path.includes('/item/'))
  }

  async handle(url: string, options: any = {}) {
    const method = String(options.method ?? 'get').toLowerCase()
    const parts = new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const path = parts.join('/')
    const collectionUid = parts[3] ?? ''
    const isWrite = method === 'post' && (path.endsWith('item/transaction') || path.endsWith('item/batch'))
    if (isWrite && this.writeGate) {
      const gate = this.writeGate
      this.writeGate = null
      gate.arrived()
      await gate.open
    }
    if (isWrite && !this.offline && this.unreadable.has(collectionUid)) {
      // A member removed from a collection gets 404 for writes too.
      this.requests.push({ method, path, status: 404 })
      return respond(404, { detail: 'Not found.' })
    }
    if (isWrite && !this.offline && this.hostedLimited.has(collectionUid)) {
      this.requests.push({ method, path, status: 403 })
      return respond(403, { code: 'hosted_limit', detail: 'This action exceeds your hosted plan.' })
    }
    if (isWrite && !this.offline && (this.readOnly.has(collectionUid) || this.writeDenied.has(collectionUid))) {
      const refused = this.onRefusedWrite
      this.onRefusedWrite = null
      if (refused) await refused()
      this.requests.push({ method, path, status: 403 })
      return respond(403, { code: 'no_write_access', detail: 'You need write access to write to this collection' })
    }
    const isCollectionRead = method === 'get' && parts.length === 4 && parts[2] === 'collection'
    if (isCollectionRead && !this.offline && this.failingReads.has(collectionUid)) {
      this.requests.push({ method, path, status: 500 })
      return respond(500, { detail: 'Server error' })
    }
    if (isCollectionRead && !this.offline && this.hostedLimited.get(collectionUid) === 'share') {
      this.requests.push({ method, path, status: 403 })
      return respond(403, { code: 'hosted_limit', detail: 'This action exceeds your hosted plan.' })
    }
    if (isCollectionRead && !this.offline && this.unreadable.has(collectionUid)) {
      this.requests.push({ method, path, status: 404 })
      return respond(404, { detail: 'Not found.' })
    }
    let response: any
    try {
      response = await super.handle(url, options)
    } catch (err) {
      this.requests.push({ method, path, status: 'network' })
      throw err
    }
    this.requests.push({ method, path, status: response.status })
    // The access level this member now has, as the server reports it.
    if (isCollectionRead && this.readOnly.has(collectionUid) && response.status === 200) {
      const body = msgpackDecode(response.body)
      return respond(200, { ...body, accessLevel: 0 })
    }
    if (method === 'post' && path.endsWith('collection/list_multi') && response.status === 200) {
      const body = msgpackDecode(response.body)
      // A notebook this member can no longer read is not listed either.
      const data = body.data
        .filter((entry: any) => !this.unreadable.has(entry.item.uid))
        .map((entry: any) => (this.readOnly.has(entry.item.uid) ? { ...entry, accessLevel: 0 } : entry))
      return { ...response, body: msgpackEncode({ ...body, data }) }
    }
    return response
  }
}

async function readAllRecords(dbName: string, storeName: string): Promise<any[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    if (!db.objectStoreNames.contains(storeName)) return []
    return await new Promise<any[]>((resolve, reject) => {
      const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll()
      request.onsuccess = () => resolve(request.result ?? [])
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

/** A queue record's sealed payload, opened with the browser's stored key, as a page would. */
export async function openRecordPayload(record: any, fingerprint: string): Promise<any | null> {
  const [key] = await readAllRecords('silentsuite-data-cache', 'crypto')
  if (!record?.sealed || !(key instanceof CryptoKey)) return null
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: Uint8Array.from(record.sealed.iv),
        additionalData: new TextEncoder().encode(`${fingerprint}|${record.collectionType}|${record.itemUid}`),
      },
      key,
      Uint8Array.from(record.sealed.ct),
    )
    return JSON.parse(new TextDecoder().decode(plaintext))
  } catch {
    return null
  }
}

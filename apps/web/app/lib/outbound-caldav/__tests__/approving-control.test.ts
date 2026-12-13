import { beforeEach, expect, it, vi } from 'vitest'
import { createOwnerControl, type Grant, type OwnerControl } from '../control'
import type { NativeAccount } from '../wire'

const approval = vi.hoisted(() => ({ write: vi.fn(), remove: vi.fn() }))
vi.mock('../approval', () => ({ ExistingApprovalError: class extends Error {}, writeGrantApproval: approval.write, deleteGrantApproval: approval.remove }))

import { approvingControl } from '../approving-control'

const grant = { id: 'new-grant', mode: 'full', accessLevel: 'read_only', sources: [{ uid: 'source', token: 'token', kind: 'notes' }] } as Grant
const input = { mode: 'full', label: 'Recipient', zone: 'UTC', accessLevel: 'read_only', sources: [{ uid: 'source', kind: 'notes' }] } as const
const account = { serverUrl: 'https://native.fixture.invalid/', authToken: 'synthetic' } as NativeAccount
const assertCurrent = () => undefined

function fakeOwner() {
  return {
    create: vi.fn(async () => ({ grant, username: 'recipient', password: 'synthetic-secret', davUrl: 'https://dav.fixture.invalid/' })),
    revoke: vi.fn(async () => undefined),
  }
}

function control(owner: ReturnType<typeof fakeOwner>) {
  return approvingControl({ account, assertCurrent, signal: new AbortController().signal }, owner as unknown as OwnerControl)
}

beforeEach(() => {
  approval.write.mockReset().mockResolvedValue(undefined)
  approval.remove.mockReset().mockResolvedValue(undefined)
})

it('approves a new share for the grant the server confirmed', async () => {
  const owner = fakeOwner()
  await expect(control(owner).create(input)).resolves.toMatchObject({ grant })
  expect(approval.write).toHaveBeenCalledWith(grant, expect.objectContaining({ account, assertCurrent }))
  expect(owner.revoke).not.toHaveBeenCalled()
})

it('revokes a new share whose approval could not be saved', async () => {
  const owner = fakeOwner()
  approval.write.mockRejectedValue(new Error('approval upload failed'))
  await expect(control(owner).create(input)).rejects.toThrow('approval upload failed')
  expect(owner.revoke).toHaveBeenCalledWith('new-grant')
})

it('deletes the approval after the server revokes a share, and only then', async () => {
  const owner = fakeOwner()
  await control(owner).revoke('old-grant')
  expect(owner.revoke).toHaveBeenCalledWith('old-grant')
  expect(approval.remove).toHaveBeenCalledWith('old-grant', expect.objectContaining({ account }))
  // A failed cleanup does not turn a completed revoke into an error.
  approval.remove.mockRejectedValue(new Error('offline'))
  await expect(control(owner).revoke('old-grant')).resolves.toBeUndefined()
  approval.remove.mockClear()
  owner.revoke.mockRejectedValue(new Error('server refused'))
  await expect(control(owner).revoke('old-grant')).rejects.toThrow('server refused')
  expect(approval.remove).not.toHaveBeenCalled()
})

const requestId = '578d7e44-74ba-4ec3-8772-5ef690f17cde'
const id = '13e75d4d-a56b-494e-a0c7-639d1de3e86e'
const userCode = ['ABCDE', '23456'].join('-')
const share = { ...input, sources: [...input.sources] }
const prepared = {
  ...grant, id, label: share.label, zone: 'UTC', sourceUid: 'source', sourceToken: 'token',
  generation: 0, phase: 'unpublished', lastPublishedAt: null, coverageStart: null, coverageEnd: null,
  sources: [{ ...grant.sources[0], davPath: `/outbound-caldav/notes/${id}/notes-1/` }],
  pendingCopies: 0, publishFailure: null,
}

function pairingFixture() {
  const expiresAt = new Date(Date.now() + 300_000).toISOString()
  const review = { requestId, expiresAt, label: 'Desk assistant', kinds: ['notes'], accessLevel: 'read_write' } as const
  const responses: Record<string, () => Response> = {
    '/pairings/lookup': () => Response.json(review),
    '/pairings/prepare': () => Response.json({ grant: prepared, expiresAt }, { status: 201 }),
    '/pairings/finish': () => new Response(null, { status: 204 }),
    '/pairings': () => Response.json({ pairings: [] }),
    '/grants': () => Response.json({ grants: [] }),
    [`/grants/${id}`]: () => new Response(null, { status: 204 }),
  }
  const scope = { account, signal: new AbortController().signal, assertCurrent: vi.fn() }
  const actions: string[] = []
  const send = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname.replace('/api/v1/outbound-caldav', '')
    if (init?.method !== 'GET') actions.push(path)
    return responses[path]!()
  })
  const client = approvingControl(scope, createOwnerControl(scope, send))
  const pair = () => client.approvePairing({ ...review, kinds: [...review.kinds], userCode }, share)
  return { pair, client, scope, send, responses, review, expiresAt, actions }
}

it('binds the reviewed code to prepare and writes only the selected approval before finish', async () => {
  const { client, pair, actions, send, review } = pairingFixture()
  expect(await client.lookupPairing(userCode)).toEqual(review)
  approval.write.mockImplementation(async () => { actions.push('write') })
  await expect(pair()).resolves.toMatchObject({ grantId: id })
  expect(actions).toEqual(['/pairings/lookup', '/pairings/prepare', 'write', '/pairings/finish'])
  expect(approval.write.mock.calls[0]![0]).toEqual({
    id, mode: 'full', accessLevel: 'read_only', sources: [{ ...share.sources[0], token: null }],
  })
  for (const [url, options] of send.mock.calls) {
    expect(String(url)).toMatch(/^https:\/\/native.fixture.invalid\/api\/v1\/outbound-caldav\/[a-z/]+\?kinds=1$/)
    expect(options).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Token synthetic' } })
  }
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { userCode }, { userCode, requestId, share }, { requestId, grantId: id },
  ])
})

it('rejects expired or out-of-scope decisions and non-ASCII codes before submission', async () => {
  const { client, actions, review } = pairingFixture()
  const restricted = { ...review, userCode, accessLevel: 'read_only', kinds: ['notes'] } as const
  await expect(client.lookupPairing('ſ' + userCode.slice(1))).rejects.toThrow()
  await expect(client.approvePairing({ ...restricted, kinds: ['notes'] }, { ...share, accessLevel: 'read_write' })).rejects.toThrow()
  await expect(client.approvePairing({ ...restricted, kinds: ['events'] }, share)).rejects.toThrow()
  await expect(client.approvePairing({ ...restricted, kinds: ['notes'], expiresAt: new Date(0).toISOString() }, share)).rejects.toThrow()
  expect(actions).toEqual([])
})

it('rejects malformed or changed preparations without saving, releasing or revoking the returned ID', async () => {
  const { pair, actions, responses, expiresAt } = pairingFixture()
  for (const change of [
    { id: 'opaque' }, { mode: 'scheduler' }, { label: 'other' }, { zone: 'GMT' }, { generation: 1 },
    { accessLevel: undefined }, { accessLevel: 'read_write' }, { password: 'unexpected' },
    { sources: [{ ...prepared.sources[0], kind: undefined }] },
    { sources: [{ ...prepared.sources[0], davPath: '/other/' }] },
    { sourceUid: 'other', sources: [{ ...prepared.sources[0], uid: 'other' }] },
  ]) {
    responses['/pairings/prepare'] = () => Response.json({ grant: { ...prepared, ...change }, expiresAt }, { status: 201 })
    await expect(pair()).rejects.toThrow()
  }
  responses['/pairings/prepare'] = () => Response.json({ grant: prepared, expiresAt, username: 'unexpected' }, { status: 201 })
  await expect(pair()).rejects.toThrow()
  responses['/pairings/prepare'] = () => Response.json({ grant: prepared, expiresAt }, { status: 201 })
  responses['/grants'] = () => Response.json({ grants: [prepared] })
  await expect(pair()).rejects.toThrow()
  expect(actions.every((path) => path === '/pairings/prepare')).toBe(true)
  expect(approval.write).not.toHaveBeenCalled()
  expect(approval.remove).not.toHaveBeenCalled()
})

it('rolls back a failed approval upload and cleans up only after confirmed revoke', async () => {
  const { pair, actions, responses } = pairingFixture()
  approval.write.mockRejectedValue(new Error('upload interrupted'))
  await expect(pair()).rejects.toThrow()
  expect(actions).toEqual(['/pairings/prepare', `/grants/${id}`])
  expect(approval.remove).toHaveBeenCalledWith(id, expect.anything())
  approval.remove.mockClear()
  responses[`/grants/${id}`] = () => new Response(null, { status: 503 })
  await expect(pair()).rejects.toThrow()
  expect(approval.remove).not.toHaveBeenCalled()
})

it('leaves an uncertain finish for reconciliation and never continues in a changed session', async () => {
  const { pair, actions, responses, scope } = pairingFixture()
  responses['/pairings/finish'] = () => { throw new Error('lost reply') }
  await expect(pair()).resolves.toEqual({ grantId: id, finished: false })
  expect(actions).toEqual(['/pairings/prepare', '/pairings/finish'])
  actions.length = 0
  approval.write.mockImplementation(async () => { scope.assertCurrent.mockImplementation(() => { throw new Error('signed out') }) })
  await expect(pair()).rejects.toThrow()
  expect(actions).toEqual(['/pairings/prepare'])
})

it('never revokes a reused approval and refuses reordered mixed sources even with matching DAV paths', async () => {
  const { ExistingApprovalError } = await import('../approval')
  const { pair, actions, client, responses, review, expiresAt } = pairingFixture()
  approval.write.mockRejectedValueOnce(new ExistingApprovalError())
  await expect(pair()).rejects.toBeInstanceOf(ExistingApprovalError)
  expect(actions).toEqual(['/pairings/prepare'])
  expect(approval.remove).not.toHaveBeenCalled()

  const task = { uid: 'tasks', kind: 'tasks' } as const
  const ordered = { ...share, sources: [...share.sources, task], accessLevel: 'read_write' as const }
  const decision = () => client.approvePairing({ ...review, userCode, kinds: ['notes', 'tasks'] }, ordered)
  const mixed = { ...prepared, accessLevel: 'read_write', sourceToken: 'combined', sources: [
    ...prepared.sources, { ...task, token: 'task-token', davPath: `/outbound-caldav/calendars/${id}/tasks-2/` },
  ] }
  responses['/pairings/prepare'] = () => Response.json({
    expiresAt, grant: { ...mixed, sourceUid: task.uid, sources: [
      { ...mixed.sources[1], davPath: `/outbound-caldav/calendars/${id}/tasks-1/` },
      { ...mixed.sources[0], davPath: `/outbound-caldav/notes/${id}/notes-2/` },
    ] },
  }, { status: 201 })
  await expect(decision()).rejects.toThrow()
  expect(approval.write).toHaveBeenCalledTimes(1)
  responses['/pairings/prepare'] = () => Response.json({ expiresAt, grant: mixed }, { status: 201 })
  await expect(decision()).resolves.toEqual({ grantId: id, finished: true })
  expect(approval.write.mock.calls[1]![0]).toMatchObject({ accessLevel: 'read_write', sources: ordered.sources })
})

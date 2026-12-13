import type { ApprovalGrant } from './approval'
import { ControlError, createOwnerControl, type ControlScope, type CreateGrant, type OwnerControl, type PairingReview, type PairingShare } from './control'
import type { NativeAccount } from './wire'

/** Keep each share's encrypted approval in step with the server. */
export function approvingControl(
  scope: ControlScope & { account: NativeAccount }, owner: OwnerControl = createOwnerControl(scope),
) {
  const { assertCurrent } = scope
  const context = { account: scope.account, assertCurrent }

  async function revoke(id: string) {
    assertCurrent()
    await owner.revoke(id)
    try {
      const { deleteGrantApproval } = await import('./approval')
      assertCurrent()
      await deleteGrantApproval(id, context)
    } catch {
      // Best effort: an approval left for a revoked share approves nothing.
    }
  }

  async function approve(grant: ApprovalGrant, pairing = false) {
    let approval: typeof import('./approval') | undefined
    assertCurrent()
    try {
      approval = await import('./approval')
      assertCurrent()
      if (pairing) await approval.writeGrantApproval(grant, context, 'create')
      else await approval.writeGrantApproval(grant, context)
    } catch (error) {
      // A repeated ID may belong to another share. Leave both its grant and its record alone.
      if (!pairing || !approval || !(error instanceof approval.ExistingApprovalError)) await revoke(grant.id).catch(() => undefined)
      throw error
    }
    assertCurrent()
  }

  return {
    ...owner,
    revoke,
    async create(input: CreateGrant) {
      const created = await owner.create(input)
      assertCurrent()
      await approve(created.grant)
      return created
    },
    async approvePairing(review: PairingReview, input: PairingShare) {
      const share = { ...input, sources: input.sources.map(({ uid, kind }) => ({ uid, kind })) }
      assertCurrent()
      // A prepared ID must be new even among legacy shares without an encrypted approval.
      const waiting = await owner.pairings()
      assertCurrent()
      const grants = await owner.list()
      assertCurrent()
      const grantId = await owner.preparePairing(review, share)
      assertCurrent()
      if (waiting.some((p) => p.grantId === grantId) || grants.some((g) => g.id === grantId)) throw new ControlError(0)
      await approve({
        id: grantId, mode: 'full', accessLevel: share.accessLevel,
        sources: share.sources.map((s) => ({ ...s, token: null })),
      }, true)
      assertCurrent()
      // A lost finish reply may mean the agent already has access. Reconcile both lists instead of rolling back.
      const finished = await owner.finishPairing(review.requestId, grantId).then(() => true, () => false)
      assertCurrent()
      return { grantId, finished }
    },
  }
}

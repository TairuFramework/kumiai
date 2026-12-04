import { normalizeDID, type OwnIdentity, randomIdentity, stringifyToken } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  ledgerEntryDigest,
  processWelcome,
  removeMember,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { concatBytes } from '@sozai/bytes'
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, wireformats } from 'ts-mls'

import { type IndependentPeer, independentPeer } from './independent-peer.js'
export type LedgerEntrySlot = {
  resolve: (ids: Array<string>) => Promise<Array<string>>
  install: (resolver: ((ids: Array<string>) => Promise<Array<string>>) | undefined) => void
}
export type RealMember = {
  peer?: IndependentPeer
  identity: OwnIdentity
  handle: GroupHandle
  slot: LedgerEntrySlot
}

/**
 * A real MLS group with a COMMITTER outside the member list.
 *
 * Every commit the conformance suites hand a port is authored here rather than by one of the
 * ports under test, which is what makes them all RECEIVED commits - the case `processCommit`'s
 * contract is about, and the case a double that models a commit as a value to adopt gets wrong.
 */
export type RealGroup = {
  commits: Array<Uint8Array>
  committer: RealMember
  members: Array<RealMember>
  /** Every ledger-entry body any commit in this group names, by digest. */
  bodies: Map<string, string>
  /** What a `CommitContext` carries: the bodies riding a commit's own frame. */
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
}

export function createRealGroupFactory(createLedgerEntrySlot: () => LedgerEntrySlot) {
  return async function createRealGroup(size: number, groupID: string): Promise<RealGroup> {
    const bodies = new Map<string, string>()
    const resolveLedgerEntries = async (ids: Array<string>) =>
      ids.map((id) => {
        const token = bodies.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      })

    const makeSlot = (): LedgerEntrySlot => {
      const slot = createLedgerEntrySlot()
      // Installed so joining and restoring resolve; `processCommit` swaps in the commit's own
      // resolver for its duration and clears it again, which is the contract this slot exists for.
      slot.install(resolveLedgerEntries)
      return slot
    }

    const committerIdentity = randomIdentity()
    const committerSlot = makeSlot()
    const { group } = await createGroup({
      now: Date.now,
      identity: committerIdentity,
      groupID,
      resolveLedgerEntries: committerSlot.resolve,
    })
    const committer: RealMember = {
      identity: committerIdentity,
      handle: group,
      slot: committerSlot,
    }

    const commits: Array<Uint8Array> = []
    const members: Array<RealMember> = []
    for (let index = 0; index < size; index++) {
      const identity = randomIdentity()
      const slot = makeSlot()
      const { invite } = await createInvite({
        group: committer.handle,
        identity: committerIdentity,
        recipientDID: identity.id,
        permission: 'member',
      })
      for (const token of invite.ledgerEntries) bodies.set(ledgerEntryDigest(token), token)
      const peer = await independentPeer(identity)
      const bundle = peer.bundle
      const added = await commitInvite({
        now: Date.now,
        group: committer.handle,
        keyPackage: bundle.publicPackage,
        invite,
      })
      commits.push(added.commitMessage)
      committer.handle = added.newGroup
      // The members already in the group walk forward over the same commit the newcomer's
      // Welcome describes, so the whole group ends at one epoch.
      for (const member of members) {
        await member.handle.processMessage({ message: added.commitMessage })
        if (member.peer != null) await member.peer.process(added.commitMessage)
      }
      await peer.welcome(added.welcomeMessage)
      const { group: joined } = await processWelcome({
        identity,
        invite,
        welcome: added.welcomeMessage,
        keyPackageBundle: bundle,
        options: { resolveLedgerEntries: slot.resolve },
      })
      members.push({ identity, handle: joined, slot, peer })
    }

    return { committer, members, bodies, resolveLedgerEntries, commits }
  }
}

/** A Commit the committer authors and adopts, framed at the epoch every member is still at. */
export async function buildRealCommit(
  group: RealGroup,
  options: { removes?: number } = {},
): Promise<Uint8Array> {
  if (options.removes != null) {
    const member = group.members[options.removes]
    if (member == null) throw new Error(`no member at index ${options.removes}`)
    const leafIndex = group.committer.handle.findMemberLeafIndex(member.identity.id)
    if (leafIndex == null) throw new Error(`no leaf for ${member.identity.id}`)
    const removed = await removeMember({ group: group.committer.handle, leafIndex })
    group.committer.handle = removed.newGroup
    return removed.commitMessage
  }
  // A plain advance. MLS has no bare "move on" commit reachable from this surface, so the
  // committer adds a throwaway member - a commit that changes the epoch and carries entries,
  // which is also the shape a receiving port has to resolve bodies for.
  const newcomer = randomIdentity()
  const { invite } = await createInvite({
    group: group.committer.handle,
    identity: group.committer.identity,
    recipientDID: newcomer.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) group.bodies.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: newcomer })
  const added = await commitInvite({
    now: Date.now,
    group: group.committer.handle,
    keyPackage: bundle.publicPackage,
    invite,
  })
  group.committer.handle = added.newGroup
  return added.commitMessage
}

/**
 * A genuine external commit - `members[rejoining]` rejoining the group it is already in - and the
 * forgery of it a publisher holding no key can produce: the same frame with ONLY the UpdatePath
 * leaf's credential identity rewritten. The leaf's signature key is untouched, so the frame is
 * still a well-formed external commit at the same epoch whose signature no longer matches its
 * content.
 */
export async function buildRealExternalCommit(
  group: RealGroup,
  params: { rejoining: number; forgeAs: string },
): Promise<{ genuine: Uint8Array; forged: Uint8Array }> {
  const member = group.members[params.rejoining]
  if (member == null) throw new Error(`no member at index ${params.rejoining}`)
  const { groupInfo } = await exportGroupInfo({ group: group.committer.handle })
  if (member.peer == null) throw new Error('missing independent rejoining member')
  const commitMessage = await member.peer.external(groupInfo, true)
  return {
    genuine: commitMessage,
    forged: rewriteExternalCommitIdentity(commitMessage, params.forgeAs),
  }
}

function rewriteExternalCommitIdentity(commit: Uint8Array, did: string): Uint8Array {
  const decoded = decode(mlsMessageDecoder, commit)
  if (decoded == null || decoded.wireformat !== wireformats.mls_public_message) {
    throw new Error('not a public message')
  }
  const content = decoded.publicMessage.content as unknown as {
    commit: { path: { leafNode: { credential: { identity: Uint8Array } } } }
  }
  const path = content.commit.path
  return encode(mlsMessageEncoder, {
    ...decoded,
    publicMessage: {
      ...decoded.publicMessage,
      content: {
        ...content,
        commit: {
          ...content.commit,
          path: {
            ...path,
            leafNode: {
              ...path.leafNode,
              credential: {
                ...path.leafNode.credential,
                identity: new TextEncoder().encode(JSON.stringify({ id: did })),
              },
            },
          },
        },
      },
    },
  } as never)
}

/** Seal a signed payload without the port's author-side shape guard. */
export async function sealRealRecoveryVerdict(
  member: Pick<RealMember, 'identity' | 'handle' | 'peer'>,
  request: Uint8Array,
  verdict: Record<string, unknown>,
): Promise<Uint8Array> {
  const token = await member.identity.signToken({
    payload: { ...verdict, type: 'kumiai.recovery-verdict' },
    embedLongForm: true,
  })
  if (member.peer == null) throw new Error('Missing independent responder')
  const verified = await verifyRecoveryRequest({ token: new TextDecoder().decode(request) })
  const text = new TextEncoder()
  const field = (value: string) => {
    const bytes = text.encode(value)
    const header = new Uint8Array(4)
    new DataView(header.buffer).setUint32(0, bytes.length)
    return concatBytes([header, bytes])
  }
  const { hpke } = member.peer.context.cipherSuite
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(verified.ephemeralPublicKey),
    text.encode(stringifyToken(token)),
    text.encode('kumiai/mls/recovery-verdict/v1'),
    concatBytes([
      text.encode('kumiai/mls/recovery-verdict-aad/v1'),
      field(verified.groupID),
      field(normalizeDID(verified.requesterDID)),
      field(verified.requestID),
    ]),
  )
  return concatBytes([new Uint8Array([1]), enc, ct])
}

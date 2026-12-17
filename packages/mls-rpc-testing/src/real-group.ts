import { type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  type HubAnchorKeys,
  ledgerEntryDigest,
  processWelcome,
  removeMember,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { concatBytes } from '@sozai/bytes'
import {
  contentTypes,
  decode,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'

import { randomDeviceIdentity } from './device-identity.js'
import { type IndependentPeer, independentPeer } from './independent-peer.js'
export type LedgerEntrySlot = {
  resolve: (ids: Array<string>) => Promise<Array<string>>
  install: (resolver: ((ids: Array<string>) => Promise<Array<string>>) | undefined) => void
}
export type RealMember = {
  peer?: IndependentPeer
  identity: MultiKeyIdentity
  handle: GroupHandle
  slot: LedgerEntrySlot
}

export type RealGroup = {
  commits: Array<Uint8Array>
  committer: RealMember
  members: Array<RealMember>
  bodies: Map<string, string>
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
}

export type CreateRealGroupFactoryParams = {
  hub?: HubAnchorKeys
  committerIdentity?: MultiKeyIdentity
  yield?: false
}

export function createRealGroupFactory(
  createLedgerEntrySlot: () => LedgerEntrySlot,
  params: CreateRealGroupFactoryParams = {},
) {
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

      slot.install(resolveLedgerEntries)
      return slot
    }

    const committerIdentity = params.committerIdentity ?? (await randomDeviceIdentity())
    const committerSlot = makeSlot()
    const { group } = await createGroup({
      now: Date.now,
      identity: committerIdentity,
      groupID,
      hub: params.hub,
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
      const identity = await randomDeviceIdentity()
      const slot = makeSlot()
      const { invite } = await createInvite({
        ...(params.yield === false ? { yield: false } : {}),
        group: committer.handle,
        identity: committerIdentity,
        recipientDID: identity.id,
        permission: 'member',
      })
      for (const token of invite.ledgerEntries) bodies.set(ledgerEntryDigest(token), token)
      const peer = await independentPeer({ identity })
      const bundle = peer.bundle
      const added = await commitInvite({
        now: Date.now,
        ...(params.yield === false ? { yield: false } : {}),
        group: committer.handle,
        identity: committerIdentity,
        keyPackage: bundle.publicPackage,
        invite,
      })
      commits.push(added.commitMessage)
      committer.handle = added.newGroup

      for (const member of members) {
        await member.handle.processMessage({
          message: added.commitMessage,
          resolveCarriedTokens: async () => added.carriedTokens,
        })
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

export async function buildRealCommit(
  group: RealGroup,
  options: { removes?: number } = {},
): Promise<Uint8Array> {
  if (options.removes != null) {
    const member = group.members[options.removes]
    if (member == null) throw new Error(`no member at index ${options.removes}`)
    const leafIndex = group.committer.handle.findMemberLeafIndex(member.identity.id)
    if (leafIndex == null) throw new Error(`no leaf for ${member.identity.id}`)
    const removed = await removeMember({
      group: group.committer.handle,
      identity: group.committer.identity,
      leafIndex,
    })
    group.committer.handle = removed.newGroup
    return removed.commitMessage
  }

  const newcomer = await randomDeviceIdentity()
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
    identity: group.committer.identity,
    keyPackage: bundle.publicPackage,
    invite,
  })
  group.committer.handle = added.newGroup
  return added.commitMessage
}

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
  const content = decoded.publicMessage.content
  if (content.contentType !== contentTypes.commit || content.commit.path == null)
    throw new Error('Missing commit path')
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
  })
}

export type SealRealRecoveryVerdictParams = {
  member: Pick<RealMember, 'identity' | 'handle' | 'peer'>
  request: Uint8Array
  verdict: Record<string, unknown>
}

export async function sealRealRecoveryVerdict({
  member,
  request,
  verdict,
}: SealRealRecoveryVerdictParams): Promise<Uint8Array> {
  const token = await member.identity.signAuthorityToken({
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

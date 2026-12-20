import { encodeFrame, type HubFrameMessageBody } from '@kumiai/hub-tunnel'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  processWelcome,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory, type RealGroup, type RealMember } from '@kumiai/mls-rpc-testing'

import { fixtureOptions } from './capability-tokens.js'
import { fixtureResolveControllerChain } from './controller-head.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

export type EncryptorGroup = {
  group: RealGroup
  alice: RealMember
  bob: RealMember
}

export async function encryptorGroup(groupID: string): Promise<EncryptorGroup> {
  const group = await createRealGroup(2, groupID)
  const [alice, bob] = group.members
  if (alice == null || bob == null) throw new Error('missing members')
  return { group, alice, bob }
}

export async function readmit(group: RealGroup, member: RealMember): Promise<Uint8Array> {
  const { invite } = await createInvite({
    group: group.committer.handle,
    identity: group.committer.identity,
    recipientDID: member.identity.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) group.bodies.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: member.identity }),
  )
  const added = await commitInvite({
    identity: group.committer.identity,
    now: Date.now,
    group: group.committer.handle,
    keyPackage: bundle.publicPackage,
    invite,
  })
  group.committer.handle = added.newGroup
  const { group: joined } = await processWelcome({
    identity: member.identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: member.slot.resolve,
    },
  })
  member.handle = joined
  return added.commitMessage
}

export type MessageFrameParams = {
  sessionID: string
  seq: number
  payload: HubFrameMessageBody['payload']
}

export function messageFrame({ sessionID, seq, payload }: MessageFrameParams): Uint8Array {
  return encodeFrame({ v: 1, sessionID, seq, kind: 'message', body: { header: {}, payload } })
}

export function endFrame(sessionID: string, seq: number): Uint8Array {
  return encodeFrame({ v: 1, sessionID, seq, kind: 'session-end' })
}

import type { CryptoProvider } from '@kokuin/crypto'
import type { MultiKeyIdentity } from '@kokuin/token'

import { commitInvite, commitWithEntries, createInvite } from '../../src/group-commit.js'
import { createGroup } from '../../src/group-create.js'
import { createKeyPackageBundle } from '../../src/group-credential.js'
import { deriveGroup, type GroupHandle } from '../../src/group-handle.js'
import { processWelcome } from '../../src/group-welcome.js'
import { ledgerEntryDigest } from '../../src/ledger.js'
import { fixtureResolveControllerChain } from './controller-head.js'
import type { DelegatedMember } from './delegated-member.js'
import { identityForGroup, randomIdentity } from './device.js'

export type TestMember = Partial<DelegatedMember> & {
  identity: MultiKeyIdentity
  crypto?: CryptoProvider
}

const ledgerTokens = new Map<string, string>()

export async function resolveTestEntries(ids: Array<string>): Promise<Array<string>> {
  return ids.map((id) => {
    const token = ledgerTokens.get(id)
    if (token == null) throw new Error(`Unknown ledger entry ${id}`)
    return token
  })
}

export function publishTestEntries(tokens: Array<string>): void {
  for (const token of tokens) ledgerTokens.set(ledgerEntryDigest(token), token)
}

export type AddTestMemberParams = {
  author: GroupHandle
  others?: Array<GroupHandle>
  member: TestMember
}

export async function addTestMember({ author, others = [], member }: AddTestMemberParams) {
  const identity = identityForGroup(author)
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: member.identity,
    controller: member.binding,
    capabilityTokens: member.capabilityTokens,
  })
  const { invite } = await createInvite({
    group: author,
    identity,
    recipientDID: member.identity.id,
    ...(author.anchor.controller == null ? { permission: 'member' as const } : {}),
  })
  publishTestEntries([...invite.ledgerEntries, ...author.ledgerTokens])
  const result = await commitInvite({
    identity,
    now: Date.now,
    group: author,
    invite,
    keyPackage: bundle.publicPackage,
  })
  publishTestEntries(result.newGroup.ledgerTokens)
  const { group: joined } = await processWelcome({
    identity: member.identity,
    invite: result.invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: resolveTestEntries,
      crypto: member.crypto,
    },
  })
  for (const other of others) await other.processMessage({ message: result.commitMessage })
  return { ...result, joined }
}

export async function commitEmpty(group: GroupHandle) {
  const result = await commitWithEntries({
    identity: identityForGroup(group),
    group,
    proposals: [],
    enacted: [],
    requireAdmin: false,
  })
  const newGroup = await deriveGroup({
    group,
    state: result.state,
    capabilityTokens: result.capabilityTokens,
  })
  return { commitMessage: result.commit, newGroup }
}

export type TestTrioParams = {
  groupID?: string
  aliceCrypto?: CryptoProvider
  bobCrypto?: CryptoProvider
}

export async function testTrio({
  groupID = 'tunnel-group',
  aliceCrypto,
  bobCrypto,
}: TestTrioParams = {}) {
  const identity = await randomIdentity()
  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    groupID,
    crypto: aliceCrypto,
    resolveLedgerEntries: resolveTestEntries,
  })
  const withBob = await addTestMember({
    author: created,
    member: { identity: await randomIdentity(), crypto: bobCrypto },
  })
  const withCarol = await addTestMember({
    author: withBob.newGroup,
    others: [withBob.joined],
    member: { identity: await randomIdentity() },
  })
  return { alice: withCarol.newGroup, bob: withBob.joined, carol: withCarol.joined }
}

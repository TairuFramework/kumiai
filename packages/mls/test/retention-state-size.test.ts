import { createCommit, encode, mlsMessageEncoder } from 'ts-mls'
import { expect, test } from 'vitest'

import type { NativeState as EngineState } from '../src/engine/native-state.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '../src/group.js'
import { KUMIAI_KEY_RETENTION_CONFIG } from '../src/group-context.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  reconstructGroup as deriveGroup,
  encodeEngine,
  engineCheckpoint,
  engineContext,
  engineState,
} from './fixtures/engine.js'

async function group(size: number): Promise<Array<GroupHandle>> {
  const admin = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => tokens.get(id) as string)
  let { group: adminGroup } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: admin,
    groupID: `measure-${size}`,
    resolveLedgerEntries,
  })
  const members: Array<GroupHandle> = []
  for (let i = 1; i < size; i++) {
    const identity = await randomIdentity()
    const { invite } = await createInvite({
      group: adminGroup,
      identity: admin,
      recipientDID: identity.id,
      permission: 'member',
    })
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
    })
    const added = await commitInvite({
      identity: identityForGroup(adminGroup),
      now: Date.now,
      group: adminGroup,
      keyPackage: bundle.publicPackage,
      invite,
    })
    for (const member of members) await member.processMessage({ message: added.commitMessage })
    const { group: joined } = await processWelcome({
      identity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
    })
    adminGroup = added.newGroup
    members.push(joined)
  }
  return [adminGroup, ...members]
}

test('a receiver in a three-member group keeps its persisted state bounded at steady state', async () => {
  const [first, receiver, other] = (await group(3)) as [GroupHandle, GroupHandle, GroupHandle]
  let admin = first
  const peers = 2
  const frames = KUMIAI_KEY_RETENTION_CONFIG.retainGenerations * 2 + peers
  for (let epoch = 0; epoch < 5; epoch++) {
    for (const sender of [admin, other]) {
      for (let i = 0; i < frames; i++) {
        const sealed = await sender.encrypt({ plaintext: new Uint8Array([i & 0xff]) })
        if (i % peers === 0) await receiver.decrypt({ message: sealed })
      }
    }
    if (epoch === 4) break
    const built = await createCommit({ context: engineContext(admin), state: engineState(admin) })
    const frame = encode(mlsMessageEncoder, built.commit)
    await receiver.processMessage({ message: frame })
    await other.processMessage({ message: frame })
    admin = await deriveGroup({ group: admin, state: built.newState as EngineState })
    admin.confirmAdopted()
  }
  const bytes = encodeEngine(engineCheckpoint(receiver)).length
  const documentBytes = receiver
    .listMembers()
    .reduce((total, member) => total + new TextEncoder().encode(member.longForm).length, 0)
  // Each retained tree now includes three-key device documents.
  expect(bytes).toBeLessThan(
    80 * 1024 + (KUMIAI_KEY_RETENTION_CONFIG.retainEpochs + 1) * documentBytes,
  )
}, 120_000)

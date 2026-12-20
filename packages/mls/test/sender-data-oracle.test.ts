import {
  contentTypes,
  createApplicationMessage,
  createCommit,
  createProposal,
  defaultProposalTypes,
  encode,
  mlsMessageEncoder,
  type PrivateMessage,
  wireformats,
} from 'ts-mls'
import { expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  processWelcome,
} from '../src/index.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState } from './fixtures/engine.js'

async function oracleGroup(groupID: string) {
  const creator = await randomIdentity()
  const identity = await randomIdentity()
  const bodies = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = bodies.get(id)
      if (token == null) throw new Error('missing ledger entry')
      return token
    })
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: creator,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group,
    identity: creator,
    recipientDID: identity.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) bodies.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
  })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const joined = await processWelcome({
    identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  return { committer: { handle: added.newGroup }, members: [{ handle: joined.group }] }
}

import { readSenderData } from '@kumiai/mls-testing'

test('the sender-data oracle agrees with public ratchets on real frames', async () => {
  const group = await oracleGroup('sender-data-oracle')
  const sender = group.members[0]?.handle
  if (sender == null) throw new Error('missing sender')
  const receiver = group.committer.handle
  let state = engineState(sender)
  const leafIndex = state.privatePath.leafIndex
  const generations: Array<number> = []
  for (let i = 0; i < 3; i++) {
    const proposal = await createProposal({
      context: engineContext(sender),
      state,
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } },
    })
    if (proposal.message.wireformat !== wireformats.mls_private_message) {
      throw new Error('not a private proposal')
    }
    const observed = await readSenderData({
      message: proposal.message.privateMessage,
      senderDataSecret: engineState(receiver).keySchedule.senderDataSecret,
      cipherSuite: engineContext(receiver).cipherSuite,
    })
    expect(observed.leafIndex).toBe(leafIndex)
    expect(observed.reuseGuard).toHaveLength(4)
    generations.push(observed.generation)

    await receiver.processMessage({ message: encode(mlsMessageEncoder, proposal.message) })
    expect(
      engineState(receiver).secretTree.leafNodes[Number(leafIndex) * 2]?.handshake.generation,
    ).toBe(observed.generation + 1)
    state = { ...state, secretTree: proposal.newState.secretTree }
  }
  expect(generations).toEqual([0, 1, 2])

  const application = await createApplicationMessage({
    context: engineContext(sender),
    state,
    message: new TextEncoder().encode('independent application ratchet'),
  })
  const commit = await createCommit({ context: engineContext(sender), state: application.newState })
  for (const [message, generation, contentType] of [
    [application.message, 0, contentTypes.application],
    [commit.commit, 3, contentTypes.commit],
  ] as const) {
    if (message.wireformat !== wireformats.mls_private_message) throw new Error('not private')
    const observed = await readSenderData({
      message: message.privateMessage,
      senderDataSecret: engineState(receiver).keySchedule.senderDataSecret,
      cipherSuite: engineContext(receiver).cipherSuite,
    })
    expect(message.privateMessage.contentType).toBe(contentType)
    expect(observed.leafIndex).toBe(leafIndex)
    expect(observed.generation).toBe(generation)
    if (contentType === contentTypes.application) {
      expect(
        new TextDecoder().decode(
          (await receiver.decrypt({ message: encode(mlsMessageEncoder, message) })).payload,
        ),
      ).toBe('independent application ratchet')
    }
  }
})

test('the sender-data oracle authenticates the header and ciphertext sample', async () => {
  const group = await oracleGroup('sender-data-authentication')
  const sender = group.members[0]?.handle
  if (sender == null) throw new Error('missing sender')
  const built = await createCommit({ context: engineContext(sender), state: engineState(sender) })
  if (built.commit.wireformat !== wireformats.mls_private_message) throw new Error('not private')
  const message = built.commit.privateMessage
  const read = (message: PrivateMessage) =>
    readSenderData({
      message,
      senderDataSecret: engineState(group.committer.handle).keySchedule.senderDataSecret,
      cipherSuite: engineContext(group.committer.handle).cipherSuite,
    })
  const flip = (bytes: Uint8Array): Uint8Array => {
    const changed = bytes.slice()
    changed[0] = (changed[0] ?? 0) ^ 1
    return changed
  }
  await expect(read(message)).resolves.toMatchObject({
    leafIndex: engineState(sender).privatePath.leafIndex,
    generation: 0,
  })
  for (const changed of [
    { ...message, groupId: flip(message.groupId) },
    { ...message, epoch: message.epoch + 1n },
    { ...message, contentType: contentTypes.application },
    { ...message, ciphertext: flip(message.ciphertext) },
    { ...message, encryptedSenderData: flip(message.encryptedSenderData) },
  ]) {
    await expect(read(changed)).rejects.toThrow()
  }
})

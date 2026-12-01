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

import { createRealGroup } from './fixtures/real-group.js'
import { readSenderData } from './fixtures/sender-data-oracle.js'

test('the sender-data oracle agrees with public ratchets on real frames', async () => {
  const group = await createRealGroup(1, 'sender-data-oracle')
  const sender = group.members[0]?.handle
  if (sender == null) throw new Error('missing sender')
  const receiver = group.committer.handle
  let state = sender.state
  const leafIndex = state.privatePath.leafIndex
  const generations: Array<number> = []
  for (let i = 0; i < 3; i++) {
    const proposal = await createProposal({
      context: sender.context,
      state,
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: leafIndex } },
    })
    if (proposal.message.wireformat !== wireformats.mls_private_message) {
      throw new Error('not a private proposal')
    }
    const observed = await readSenderData({
      message: proposal.message.privateMessage,
      senderDataSecret: receiver.state.keySchedule.senderDataSecret,
      cipherSuite: receiver.context.cipherSuite,
    })
    expect(observed.leafIndex).toBe(leafIndex)
    expect(observed.reuseGuard).toHaveLength(4)
    generations.push(observed.generation)
    // An independent receiver authenticates each frame and advances its public handshake ratchet.
    await receiver.processMessage({ message: encode(mlsMessageEncoder, proposal.message) })
    expect(receiver.state.secretTree.leafNodes[Number(leafIndex) * 2]?.handshake.generation).toBe(
      observed.generation + 1,
    )
    state = { ...state, secretTree: proposal.newState.secretTree }
  }
  expect(generations).toEqual([0, 1, 2])

  const application = await createApplicationMessage({
    context: sender.context,
    state,
    message: new TextEncoder().encode('independent application ratchet'),
  })
  const commit = await createCommit({ context: sender.context, state: application.newState })
  for (const [message, generation, contentType] of [
    [application.message, 0, contentTypes.application],
    [commit.commit, 3, contentTypes.commit],
  ] as const) {
    if (message.wireformat !== wireformats.mls_private_message) throw new Error('not private')
    const observed = await readSenderData({
      message: message.privateMessage,
      senderDataSecret: receiver.state.keySchedule.senderDataSecret,
      cipherSuite: receiver.context.cipherSuite,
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
  const group = await createRealGroup(1, 'sender-data-authentication')
  const sender = group.members[0]?.handle
  if (sender == null) throw new Error('missing sender')
  const built = await createCommit({ context: sender.context, state: sender.state })
  if (built.commit.wireformat !== wireformats.mls_private_message) throw new Error('not private')
  const message = built.commit.privateMessage
  const read = (message: PrivateMessage) =>
    readSenderData({
      message,
      senderDataSecret: group.committer.handle.state.keySchedule.senderDataSecret,
      cipherSuite: group.committer.handle.context.cipherSuite,
    })
  const flip = (bytes: Uint8Array): Uint8Array => {
    const changed = bytes.slice()
    changed[0] = (changed[0] ?? 0) ^ 1
    return changed
  }
  await expect(read(message)).resolves.toMatchObject({
    leafIndex: sender.state.privatePath.leafIndex,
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

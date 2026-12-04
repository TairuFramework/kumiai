import { randomIdentity } from '@kokuin/token'
import {
  clientStateEncoder,
  createProposal,
  createUpdateProposal,
  defaultProposalTypes,
  encode,
  mlsMessageEncoder,
  createCommit as rawCommit,
  processMessage as rawProcess,
} from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { commitWithEntries } from '../src/group-commit.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  GroupHandle,
  processWelcome,
  proposeSelfRemoval,
  restoreGroup,
  StandaloneProposalRefusedError,
} from '../src/index.js'

const refused = { name: 'StandaloneProposalRefusedError', code: 'STANDALONE_PROPOSAL_REFUSED' }

async function pair() {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const { group } = await createGroup({ now: Date.now, identity: alice, groupID: 'standalone' })
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const result = await commitInvite({
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    identity: bob,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundle,
  })
  return { author: result.newGroup, joined }
}

async function proposal(group: GroupHandle, kind: 'add' | 'update', wireAsPublicMessage = false) {
  if (kind === 'update')
    return await createUpdateProposal({
      context: group.context,
      state: group.state,
      wireAsPublicMessage,
    })
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: randomIdentity() })
  return await createProposal({
    context: group.context,
    state: group.state,
    wireAsPublicMessage,
    proposal: { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
  })
}

for (const wireAsPublicMessage of [true, false]) {
  for (const kind of ['add', 'update'] as const) {
    test(`a received standalone ${kind} is refused before an accept-all policy runs (${wireAsPublicMessage ? 'public' : 'private'})`, async () => {
      const { author, joined } = await pair()
      const pending = await proposal(joined, kind, wireAsPublicMessage)
      const snapshot = structuredClone(author.state)
      const policy = vi.fn(() => 'accept' as const)
      const persist = vi.fn()
      await expect(
        author.processMessage({
          message: encode(mlsMessageEncoder, pending.message),
          commitPolicy: policy,
          persist,
        }),
      ).rejects.toMatchObject(refused)
      expect(policy).not.toHaveBeenCalled()
      expect(persist).not.toHaveBeenCalled()
      expect(author.state).toEqual(snapshot)
      expect(Object.values(author.state.unappliedProposals)).toEqual([])
    })
  }
}

test('a standalone self-Remove is still accepted', async () => {
  const { author, joined } = await pair()
  const removal = await proposeSelfRemoval(joined)
  await expect(author.processMessage({ message: removal.frame })).resolves.toBeNull()
  expect(Object.values(author.state.unappliedProposals)).toEqual(
    Object.values(joined.state.unappliedProposals),
  )
})

for (const kind of ['add', 'update'] as const) {
  test(`constructing a handle with a pending ${kind} is refused`, async () => {
    const { joined } = await pair()
    const pending = await proposal(joined, kind)
    await expect(
      GroupHandle.create({
        state: pending.newState,
        context: joined.context,
        credential: joined.credential,
      }),
    ).rejects.toThrow(StandaloneProposalRefusedError)
  })

  test(`decoding or restoring a state that holds a pending ${kind} is refused`, async () => {
    const { joined } = await pair()
    const pending = await proposal(joined, kind)
    expect(() => encodeClientState(pending.newState)).toThrow(StandaloneProposalRefusedError)
    const payload = encode(clientStateEncoder, pending.newState)
    const bytes = new Uint8Array(10 + payload.length)
    bytes.set([4, 0, 1, 0, 1, 0])
    new DataView(bytes.buffer).setUint32(6, payload.length)
    bytes.set(payload, 10)
    expect(decodeClientState(bytes)).toBeUndefined()
    await expect(
      restoreGroup({ state: pending.newState, credential: joined.credential }),
    ).rejects.toMatchObject(refused)
  })

  test(`creating a commit refuses pending ${kind} proposals`, async () => {
    const { author, joined } = await pair()
    const pending = await proposal(joined, kind)
    await expect(
      commitWithEntries({
        group: author,
        enacted: [],
        extraProposals: [],
        pendingProposals: pending.newState.unappliedProposals,
      }),
    ).rejects.toMatchObject(refused)
  })

  test(`processing a commit that references an ${kind} is refused`, async () => {
    const { author, joined } = await pair()
    const pending = await proposal(joined, kind, true)
    const received = await rawProcess({
      context: author.context,
      state: author.state,
      message: pending.message,
      callback: () => 'accept',
    })
    Object.assign(author.state.unappliedProposals, received.newState.unappliedProposals)
    const commit = await rawCommit({
      context: author.context,
      state: author.state,
      extraProposals: [],
    })
    Object.assign(joined.state, pending.newState)
    const snapshot = structuredClone(joined.state)
    await expect(
      joined.processMessage({
        message: encode(mlsMessageEncoder, commit.commit),
        commitPolicy: () => 'accept',
      }),
    ).rejects.toMatchObject(refused)
    expect(joined.state).toEqual(snapshot)
  })
}

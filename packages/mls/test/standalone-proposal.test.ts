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

import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { commitWithEntries } from '../src/group-commit.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  proposeSelfRemoval,
  StandaloneProposalRefusedError,
} from '../src/index.js'
import { fixtureCarriedTokens, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  constructFromEngine,
  decodeEngine,
  encodeEngine,
  engineContext,
  engineKeyPackage,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'

const refused = {
  name: 'StandaloneProposalRefusedError',
  code: 'KM02',
  reason: 'STANDALONE_PROPOSAL_REFUSED',
}

async function pair() {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: alice, groupID: 'standalone' }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
  const result = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundle,
  })
  return { author: result.newGroup, joined }
}

type ProposalParams = {
  group: GroupHandle
  kind: 'add' | 'update'
  wireAsPublicMessage?: boolean
}

async function proposal({ group, kind, wireAsPublicMessage = false }: ProposalParams) {
  if (kind === 'update')
    return await createUpdateProposal({
      context: engineContext(group),
      state: engineState(group),
      wireAsPublicMessage,
    })
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: await randomIdentity() }),
  )
  return await createProposal({
    context: engineContext(group),
    state: engineState(group),
    wireAsPublicMessage,
    proposal: {
      proposalType: defaultProposalTypes.add,
      add: { keyPackage: engineKeyPackage(bundle.publicPackage) },
    },
  })
}

for (const wireAsPublicMessage of [true, false]) {
  for (const kind of ['add', 'update'] as const) {
    test(`a received standalone ${kind} is refused before an accept-all policy runs (${wireAsPublicMessage ? 'public' : 'private'})`, async () => {
      const { author, joined } = await pair()
      const pending = await proposal({ group: joined, kind, wireAsPublicMessage })
      const snapshot = structuredClone(engineState(author))
      const policy = vi.fn(() => 'accept' as const)
      const persist = vi.fn()
      await expect(
        author.processMessage({
          resolveCarriedTokens: async () =>
            fixtureCarriedTokens(encode(mlsMessageEncoder, pending.message)),
          message: encode(mlsMessageEncoder, pending.message),
          commitPolicy: policy,
          persist,
        }),
      ).rejects.toMatchObject(refused)
      expect(policy).not.toHaveBeenCalled()
      expect(persist).not.toHaveBeenCalled()
      expect(engineState(author)).toEqual(snapshot)
      expect(author.pendingProposals()).toEqual([])
    })
  }
}

test('a standalone self-Remove is still accepted', async () => {
  const { author, joined } = await pair()
  const removal = await proposeSelfRemoval(joined, { persist: () => {} })
  await expect(
    author.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(removal.frame),
      message: removal.frame,
    }),
  ).resolves.toBeNull()
  expect(author.pendingProposals()).toEqual(joined.pendingProposals())
})

for (const kind of ['add', 'update'] as const) {
  test(`constructing a handle with a pending ${kind} is refused`, async () => {
    const { joined } = await pair()
    const pending = await proposal({ group: joined, kind })
    await expect(
      constructFromEngine({
        state: pending.newState,
        context: engineContext(joined),
        credential: joined.credential,
      }),
    ).rejects.toThrow(StandaloneProposalRefusedError)
  })

  test(`decoding or restoring a state that holds a pending ${kind} is refused`, async () => {
    const { joined } = await pair()
    const pending = await proposal({ group: joined, kind })
    expect(() => encodeEngine({ state: pending.newState, reservation: null })).toThrow(
      StandaloneProposalRefusedError,
    )
    const payload = encode(clientStateEncoder, pending.newState)
    const bytes = new Uint8Array(10 + payload.length)
    bytes.set([4, 0, 1, 0, 1, 0])
    new DataView(bytes.buffer).setUint32(6, payload.length)
    bytes.set(payload, 10)
    expect(decodeEngine(bytes)?.state).toBeUndefined()
    await expect(
      restoreFromState({ state: pending.newState, credential: joined.credential }),
    ).rejects.toMatchObject(refused)
  })

  test(`creating a commit refuses pending ${kind} proposals`, async () => {
    const { author, joined } = await pair()
    const pending = await proposal({ group: joined, kind })
    await expect(
      commitWithEntries({
        identity: identityForGroup(author),
        group: author,
        enacted: [],
        proposals: [],
        pendingState: pending.newState as EngineState,
      }),
    ).rejects.toMatchObject(refused)
  })

  test(`processing a commit that references an ${kind} is refused`, async () => {
    const { author, joined } = await pair()
    const pending = await proposal({ group: joined, kind, wireAsPublicMessage: true })
    const received = await rawProcess({
      context: engineContext(author),
      state: engineState(author),
      message: pending.message,
      callback: () => 'accept',
    })
    Object.assign(engineState(author).unappliedProposals, received.newState.unappliedProposals)
    const commit = await rawCommit({
      context: engineContext(author),
      state: engineState(author),
      extraProposals: [],
    })
    Object.assign(engineState(joined), pending.newState)
    const snapshot = structuredClone(engineState(joined))
    await expect(
      joined.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, commit.commit)),
        message: encode(mlsMessageEncoder, commit.commit),
        commitPolicy: () => 'accept',
      }),
    ).rejects.toMatchObject(refused)
    expect(engineState(joined)).toEqual(snapshot)
  })
}

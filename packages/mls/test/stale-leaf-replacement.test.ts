import { createAdd, digestOf, foldLog } from '@kokuin/controller'
import { encodePublicKey, type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import {
  type DefaultProposal,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  type KeyPackage,
  mlsMessageEncoder,
  nodeTypes,
} from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { ControllerBinding } from '../src/credential.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { leafFacts } from '../src/engine/incoming.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { commitWithEntries } from '../src/group-commit.js'
import { defaultKeyPackageLifetime } from '../src/group-credential.js'
import type { GroupHandle } from '../src/group-handle.js'
import { bindingIssuedAt } from '../src/index.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { leafAt, validateEntry } from '../src/lifecycle.js'
import { assertNewerBinding } from '../src/stale-leaf.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  fixtureTokenExtensions,
} from './fixtures/capability-tokens.js'
import {
  fixtureChain,
  fixtureHead,
  fixtureResolveControllerChain,
} from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  bundleBytes,
  commitProposals,
  reconstructGroup as deriveGroup,
  engineContext,
  engineState,
  publicPackageBytes,
} from './fixtures/engine.js'
import { controllerID, controllerSeed, inception } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  lowLevelWelcome,
  pipelineGroup,
  rawBundle,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(150_000))
afterEach(() => vi.restoreAllMocks())

const utf8 = new TextEncoder()

test('assertNewerBinding orders a membership binding against a capability binding by bindingIssuedAt', async () => {
  const { group, identity } = await pipelineGroup()
  const capability = await timedBinding({ identity, iat: 100, exp: 200 })
  const membership: ControllerBinding = {
    id: capability.id,
    head: fixtureHead(fixtureChain(capability.head)),
    member: { add: 'member-add', g: 0 },
    iat: 120,
  }
  const old = (await rawBundle({ group, identity, binding: capability })).publicPackage.leafNode
  const next = { ...old, credential: makeMLSCredential({ identity, controller: membership }) }
  expect(bindingIssuedAt(capability, fixtureLookup())).toBe(100)
  expect(bindingIssuedAt(membership, fixtureLookup())).toBe(120)
  expect(() => assertNewerBinding(leafFacts(next), leafFacts(old), fixtureLookup())).not.toThrow()
  expect(() => assertNewerBinding(leafFacts(old), leafFacts(next), fixtureLookup())).toThrow(
    expect.objectContaining({ detail: 'renewal-order' }),
  )
  expect(() => assertNewerBinding(leafFacts(next), leafFacts(next), fixtureLookup())).toThrow(
    expect.objectContaining({ detail: 'renewal-order' }),
  )
})

async function staleGroup(bobIssuedAt = 100, providedBob?: MultiKeyIdentity) {
  const bob = providedBob ?? (await agent(51))
  const setup = await pipelineGroup()
  const carol = await agent(52)
  const bobBinding = await timedBinding({ identity: bob, iat: bobIssuedAt, exp: 200 })
  const withBob = await lowLevelWelcome({ group: setup.group, identity: bob, binding: bobBinding })
  const withCarol = await lowLevelWelcome({
    group: withBob.author,
    identity: carol,
    binding: await timedBinding({ identity: carol, iat: 100, exp: 200 }),
  })
  const author = withCarol.author
  const staleIndex = author.findMemberLeafIndex(bob.id)
  if (staleIndex == null) throw new Error('Missing stale leaf')
  const { invite } = await createInvite({
    group: author,
    identity: setup.identity,
    recipientDID: bob.id,
  })
  return {
    ...setup,
    author,
    bob,
    bobBinding,
    carol,
    carolGroup: withCarol.joined,
    invite,
    staleIndex,
  }
}

function leavesOf(group: GroupHandle, did: string) {
  return group.listMembers().filter(({ id }) => normalizeDID(id) === normalizeDID(did))
}

function replacement(staleIndex: number, keyPackage: KeyPackage): Array<DefaultProposal> {
  return [
    { proposalType: defaultProposalTypes.remove, remove: { removed: staleIndex } },
    { proposalType: defaultProposalTypes.add, add: { keyPackage } },
  ]
}

type PackageForParams = {
  group: GroupHandle
  holder: MultiKeyIdentity
  binding: ControllerBinding
  signer: MultiKeyIdentity
}

async function packageFor({ group, holder, binding, signer }: PackageForParams) {
  const own = engineState(group).ratchetTree[0]
  return generateKeyPackageWithKey({
    extensions: fixtureTokenExtensions(
      makeMLSCredential({ identity: holder, controller: binding }),
    ),
    lifetime: defaultKeyPackageLifetime(),
    credential: makeMLSCredential({ identity: holder, controller: binding }),
    signatureKeyPair: { signKey: signer.writeKey.privateKey, publicKey: signer.writeKey.publicKey },
    cipherSuite: engineContext(group).cipherSuite,
    capabilities: own?.nodeType === nodeTypes.leaf ? own.leaf.capabilities : undefined,
  })
}

test('admitting a fresh key package replaces the stale leaf of the same DID', async () => {
  const { author, bob, carol, carolGroup, invite, staleIndex } = await staleGroup()
  const bundle = await rawBundle({
    group: author,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 120, exp: 200 }),
  })
  const result = await commitInvite({
    identity: identityForGroup(author),
    now: Date.now,
    group: author,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })

  for (const group of [result.newGroup]) {
    expect(leavesOf(group, bob.id)).toHaveLength(1)
    const index = group.findMemberLeafIndex(bob.id)
    expect(index).toBeDefined()
    expect(leafAt(engineState(group).ratchetTree, index ?? -1)?.hpkePublicKey).toEqual(
      bundle.publicPackage.leafNode.hpkePublicKey,
    )
  }
  await expect(
    carolGroup.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
    }),
  ).resolves.toBeNull()
  expect(carolGroup.epoch).toBe(result.newGroup.epoch)
  expect(leavesOf(carolGroup, bob.id)).toHaveLength(1)
  expect(
    leafAt(engineState(carolGroup).ratchetTree, carolGroup.findMemberLeafIndex(bob.id) ?? -1)
      ?.hpkePublicKey,
  ).toEqual(bundle.publicPackage.leafNode.hpkePublicKey)
  expect(carolGroup.listMembers()).toHaveLength(3)
  expect(staleIndex).toBeGreaterThan(0)

  const { group: bobGroup } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: bob.id }),
  })
  expect(bobGroup.epoch).toBe(result.newGroup.epoch)
  const fromBob = await bobGroup.encrypt({ plaintext: utf8.encode('back again') })
  for (const receiver of [result.newGroup, carolGroup]) {
    const opened = await receiver.decrypt({ message: fromBob })
    expect(new TextDecoder().decode(opened.payload)).toBe('back again')
    expect(opened.senderDID).toBe(bob.id)
  }
  const fromCarol = await carolGroup.encrypt({ plaintext: utf8.encode('welcome back') })
  const opened = await bobGroup.decrypt({ message: fromCarol })
  expect(new TextDecoder().decode(opened.payload)).toBe('welcome back')
  expect(opened.senderDID).toBe(carol.id)
})

test('the delivered input invite includes the stale replacement preservation clock', async () => {
  const f = await staleGroup(140)
  const parent = fixtureToken(f.author.bindingOfDID(f.identity.id)?.capabilityDigest)
  if (parent == null) throw new Error('Missing inviter capability')
  const bundle = await rawBundle({
    group: f.author,
    identity: f.bob,
    binding: await timedBinding({
      identity: f.bob,
      iat: 145,
      exp: 200,
      parent,
      issuer: f.identity,
    }),
  })
  const before = [...f.invite.ledgerEntries]
  const result = await commitInvite({
    identity: identityForGroup(f.author),
    now: Date.now,
    group: f.author,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite: f.invite,
  })
  const clock = await signLedgerEntry({
    identity: f.identity,
    entry: {
      type: 'kumiai.device',
      groupID: f.author.groupID,
      subject: controllerID,
      value: { op: 'clock', time: 140 },
    },
  })
  expect(result.newGroup.ledgerTokens).toEqual([...before, clock])
  for (const token of f.invite.ledgerEntries) f.tokens.set(ledgerEntryDigest(token), token)
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: f.bob,
    invite: f.invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: f.bob.id }),
  })
  expect(result.invite).toBe(f.invite)
  expect(joined.ledgerTokens).toEqual([...before, clock])
  expect(joined.registry.controllers.get(controllerID)?.timeFloor).toBe(140)
  await f.carolGroup.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  expect(f.carolGroup.registry).toEqual(joined.registry)
  const payload = utf8.encode('replacement with preserved time')
  await expect(
    f.carolGroup.decrypt({ message: await joined.encrypt({ plaintext: payload }) }),
  ).resolves.toMatchObject({
    payload,
    senderDID: f.bob.id,
  })
})

function admissionsOf(group: GroupHandle): Array<string> {
  return group.listMembers().flatMap(({ admission }) => (admission == null ? [] : [admission]))
}

test("a replacement brings a fresh admission; the re-added member's own path only drops it", async () => {
  const { author, bob, carolGroup, invite } = await staleGroup()
  const before = admissionsOf(carolGroup)
  const bundle = await rawBundle({
    group: author,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 120, exp: 200 }),
  })
  const result = await commitInvite({
    identity: identityForGroup(author),
    now: Date.now,
    group: author,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  await carolGroup.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })

  for (const group of [result.newGroup, carolGroup]) {
    expect(new Set(group.listMembers().map(({ id }) => normalizeDID(id)))).toEqual(
      new Set(carolGroup.listMembers().map(({ id }) => normalizeDID(id))),
    )
    const fresh = admissionsOf(group).filter((admission) => !before.includes(admission))
    expect(fresh).toHaveLength(1)
    expect(leavesOf(group, bob.id)[0]?.admission).toBe(fresh[0])
  }

  const { group: bobGroup } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: bob.id }),
  })
  const replaced = admissionsOf(carolGroup)
  const path = await commitWithEntries({
    identity: identityForGroup(bobGroup),
    group: bobGroup,
    proposals: [],
    enacted: [],
  })
  await carolGroup.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(path.commit),
    message: path.commit,
  })
  expect(carolGroup.epoch).toBe(result.newGroup.epoch + 1n)
  expect(admissionsOf(carolGroup).filter((admission) => !replaced.includes(admission))).toEqual([])
  expect(leavesOf(carolGroup, bob.id)[0]?.admission).toBeUndefined()
})

test('a Remove paired with an Add of a different DID stays unauthorised', async () => {
  const { author, carolGroup, staleIndex } = await staleGroup()
  const dave = await agent(53)
  const bundle = await rawBundle({
    group: author,
    identity: dave,
    binding: await timedBinding({ identity: dave, iat: 120, exp: 200 }),
  })
  const proposals = replacement(staleIndex, bundle.publicPackage)
  await expect(
    commitWithEntries({
      identity: identityForGroup(author),
      ratchetTreeExtension: true,
      group: author,
      proposals: commitProposals(proposals),
      enacted: [],
    }),
  ).rejects.toThrow('Unauthorised Remove')
  const forged = await rawCommit({ group: author, proposals })
  const snapshot = structuredClone(engineState(carolGroup))
  await expect(
    carolGroup.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, forged.commit)),
      message: encode(mlsMessageEncoder, forged.commit),
    }),
  ).rejects.toMatchObject({ name: 'CommitRejectedError', detail: 'invalid' })
  expect(engineState(carolGroup)).toEqual(snapshot)
})

test.each([
  {
    name: 'a key the DID does not hold',
    build: async (group: GroupHandle, bob: MultiKeyIdentity) =>
      packageFor({
        group,
        holder: bob,
        binding: await timedBinding({ identity: bob, iat: 120, exp: 200 }),
        signer: await agent(66),
      }),
    reason: 'identity-change',
  },
  {
    name: 'a controller binding for another DID',
    build: async (group: GroupHandle, bob: MultiKeyIdentity) =>
      packageFor({
        group,
        holder: bob,
        binding: await timedBinding({ identity: await agent(52), iat: 120, exp: 200 }),
        signer: bob,
      }),
    reason: 'audience-mismatch',
  },
  {
    name: 'a binding older than the stale leaf',
    build: async (group: GroupHandle, bob: MultiKeyIdentity) =>
      packageFor({
        group,
        holder: bob,
        binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
        signer: bob,
      }),
    reason: 'renewal-order',
  },
])('a replacement with $name is refused', async ({ build, reason }) => {
  const { author, bob, carolGroup, invite, staleIndex } = await staleGroup()
  const bundle = await build(author, bob)
  const authorSnapshot = structuredClone(engineState(author))
  await expect(
    commitInvite({
      identity: identityForGroup(author),
      now: Date.now,
      group: author,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    name: 'LeafBindingError',
    detail: reason,
  })
  expect(engineState(author)).toEqual(authorSnapshot)

  const forged = await rawCommit({
    group: author,
    proposals: replacement(staleIndex, bundle.publicPackage),
  })
  const snapshot = structuredClone(engineState(carolGroup))
  const rejected = await carolGroup
    .processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, forged.commit)),
      message: encode(mlsMessageEncoder, forged.commit),
    })
    .then(
      () => null,
      (error: unknown) => error,
    )
  expect(rejected).toMatchObject({ name: 'CommitRejectedError' })
  expect((rejected as Error).cause).toMatchObject({ name: 'LeafBindingError', detail: reason })
  expect(engineState(carolGroup)).toEqual(snapshot)
  expect(carolGroup.findMemberLeafIndex(bob.id)).toBe(staleIndex)
})

test("a key package under the live leaf's own binding cannot evict that leaf", async () => {
  const { author, bob, bobBinding, carolGroup, invite, staleIndex } = await staleGroup()
  const bundle = await rawBundle({ group: author, identity: bob, binding: bobBinding })
  const authorSnapshot = structuredClone(engineState(author))
  await expect(
    commitInvite({
      identity: identityForGroup(author),
      now: Date.now,
      group: author,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    name: 'LeafBindingError',
    detail: 'renewal-order',
  })
  expect(engineState(author)).toEqual(authorSnapshot)

  const forged = await rawCommit({
    group: author,
    proposals: replacement(staleIndex, bundle.publicPackage),
  })
  const snapshot = structuredClone(engineState(carolGroup))
  const rejected = await carolGroup
    .processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, forged.commit)),
      message: encode(mlsMessageEncoder, forged.commit),
    })
    .then(
      () => null,
      (error: unknown) => error,
    )
  expect(rejected).toMatchObject({ name: 'CommitRejectedError' })
  expect((rejected as Error).cause).toMatchObject({
    name: 'LeafBindingError',
    detail: 'renewal-order',
  })
  expect(engineState(carolGroup)).toEqual(snapshot)
  expect(carolGroup.findMemberLeafIndex(bob.id)).toBe(staleIndex)
})

test('a group without a lifecycle controller still refuses re-adding a present DID', async () => {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error('Missing test token')
      return token
    })
  const { group: created } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: 'stale-leaf-standard',
      resolveLedgerEntries,
    }),
  )
  const first = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of first.invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const added = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: (await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob })))
      .publicPackage,
    invite: first.invite,
  })
  const group = added.newGroup
  expect(group.anchor.controller).toBeUndefined()
  expect(leavesOf(group, bob.id)).toHaveLength(1)
  const second = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const snapshot = structuredClone(engineState(group))
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: (await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob })))
        .publicPackage,
      invite: second.invite,
    }),
  ).rejects.toThrow('signature keys not unique')
  expect(engineState(group)).toEqual(snapshot)
  expect(leavesOf(group, bob.id)).toHaveLength(1)
})

test('two leaves for the admitted DID are refused as ambiguous', async () => {
  const { author, bob, carol, invite, staleIndex } = await staleGroup()
  const carolIndex = author.findMemberLeafIndex(carol.id)
  if (carolIndex == null) throw new Error('Missing leaf')
  const tree = engineState(author).ratchetTree.slice()
  tree[carolIndex * 2] = tree[staleIndex * 2]
  const duplicated = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group: author,
    state: {
      ...engineState(author),
      ratchetTree: tree,
    } as EngineState,
  })
  expect(leavesOf(duplicated, bob.id)).toHaveLength(2)
  const bundle = await rawBundle({
    group: author,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 120, exp: 200 }),
  })
  await expect(
    commitInvite({
      identity: identityForGroup(duplicated),
      now: Date.now,
      group: duplicated,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    name: 'DuplicateMemberLeafError',
  })
  await expect(
    commitWithEntries({
      identity: identityForGroup(duplicated),
      ratchetTreeExtension: true,
      group: duplicated,
      proposals: commitProposals(replacement(staleIndex, bundle.publicPackage)),
      enacted: [],
    }),
  ).rejects.toThrow('Unauthorised Remove')
})

async function staleMembership() {
  const bob = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(51) })
  const f = await staleGroup(100, bob)
  const folded = await foldLog({ did: controllerID, input: { chain: [inception], events: [] } })
  if (!folded.ok) throw new Error(folded.reason)
  const add = await createAdd({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    head: folded.head,
    parents: [folded.head.epoch],
    member: {
      did: bob.longForm,
      key: encodePublicKey({ publicKey: f.bob.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 1000,
    },
  })
  const membership = await foldLog({
    did: controllerID,
    input: { chain: [inception], events: [add] },
  })
  if (!membership.ok) throw new Error(membership.reason)
  expect(membership.applied).toContain(digestOf(add.event))
  await f.author.applyLedgerEntries([
    await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: 'kumiai.device',
        groupID: f.author.groupID,
        subject: controllerID,
        value: { op: 'log', proof: { chain: [], events: [add] } },
      },
    }),
  ])
  const binding: ControllerBinding = {
    id: controllerID,
    head: fixtureHead([inception]),
    member: { add: digestOf(add.event), g: 0 },
    iat: 100,
  }
  const old = leafAt(engineState(f.author).ratchetTree, f.staleIndex)
  if (old == null) throw new Error('Missing stale leaf')
  old.credential = makeMLSCredential({ identity: f.bob, controller: binding })
  const { invite } = await createInvite({
    group: f.author,
    identity: f.identity,
    recipientDID: f.bob.id,
  })
  return { ...f, binding, old, invite }
}

test('membership key package replaces a stale leaf only when newer', async () => {
  const f = await staleMembership()
  for (const iat of [90, 100, 120]) {
    const bundle = await rawBundle({
      group: f.author,
      identity: f.bob,
      binding: { ...f.binding, iat },
    })
    const result = commitInvite({
      identity: identityForGroup(f.author),
      now: Date.now,
      group: f.author,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite: f.invite,
    })
    if (iat <= 100) await expect(result).rejects.toMatchObject({ detail: 'renewal-order' })
    else {
      const { newGroup } = await result
      expect(leavesOf(newGroup, f.bob.id)).toHaveLength(1)
      expect(newGroup.bindingOfDID(f.bob.id)).toMatchObject({ member: f.binding.member, iat })
    }
  }
})

test('membership renewal with an older iat is refused', async () => {
  const f = await staleMembership()
  const leaf = (
    await rawBundle({ group: f.author, identity: f.bob, binding: { ...f.binding, iat: 99 } })
  ).publicPackage.leafNode
  await expect(
    validateEntry({
      judging: {
        tokens: fixtureLookup(),
        registry: f.author.registry,
        stage: 'full',
        mode: 'admit',
      },
      group: f.author,
      leaf: ownedLeaf(leaf),
      previous: ownedLeaf(f.old),
    }),
  ).rejects.toMatchObject({
    detail: 'renewal-order',
  })
})

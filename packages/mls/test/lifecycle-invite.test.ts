import { audienceConfirmation } from '@kokuin/capability'
import { createRenew, createRotate, epochHeads } from '@kokuin/controller'
import type { CryptoProvider } from '@kokuin/crypto'
import { normalizeDID, stringifyToken } from '@kokuin/token'
import { defaultProposalTypes, encode, mlsMessageEncoder, nodeTypes } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import type { ControllerBinding } from '../src/credential.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { incomingFacts } from '../src/engine/incoming.js'
import { type NativeState as EngineState, nativeState } from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  exportGroupInfo,
  joinGroupExternal,
  processWelcome,
} from '../src/group.js'
import { commitWithEntries } from '../src/group-commit.js'
import { addDevice } from '../src/group-device.js'
import { buildCommitPolicyContext, deriveGroup } from '../src/group-handle.js'
import { HISTORY_HORIZON, historySize } from '../src/history.js'
import { leafExpiry } from '../src/index.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import {
  attestedTreeTime,
  isLapsed,
  leafAt,
  prepareLifecycleGate,
  treeTime,
  validateEntry,
  validateWelcomeTree,
} from '../src/lifecycle.js'
import { verifyLifecycleProof } from '../src/lifecycle-proof.js'
import { DEVICE_ENTRY_TYPE } from '../src/registry.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import {
  bindingTokens,
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { snapshotForChain } from './fixtures/controller-chain.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { countingProvider } from './fixtures/counting-provider.js'
import { identityForGroup } from './fixtures/device.js'
import { buildBoundKeyPackageBundle, joinBoundDevice } from './fixtures/device-harness.js'
import {
  bundleBytes,
  commitProposals,
  engineState,
  publicPackageBytes,
  treeSnapshot,
  welcomeBytes,
} from './fixtures/engine.js'
import { controllerSeed, inception } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  controllerID,
  lowLevelWelcome,
  pipelineGroup,
  rawAdd,
  rawBundle,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'
import { freezeRegistry, groupAtFloor, registryScenario } from './fixtures/lifecycle-scenario.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

afterEach(() => vi.restoreAllMocks())

function authorClock(time = 150) {
  vi.spyOn(Date, 'now').mockReturnValue(time * 1000)
}

async function admission(entries: Array<string> = []) {
  authorClock()
  const { group, identity } = await pipelineGroup()
  const bob = await agent(61)
  const { invite } = await createInvite({ group, identity, recipientDID: bob.id, entries })
  const { bundle } = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
  })
  return { group, identity, bob, invite, bundle }
}

test('membership and Welcome require a recipient and no role token', async () => {
  const { group, bob, invite, bundle } = await admission()
  const [seed] = structuredClone(group.ledger)
  if (seed == null) throw new Error('Missing seed')
  expect(seed.verified.entry.value).toMatchObject({ op: 'seed' })
  expect(group.ledgerTokens).toEqual([seed.token])
  expect(invite.recipientDID).toBe(bob.id)
  expect(invite.ledgerEntries).toEqual([seed.token])
  const result = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: bob.id }),
  })
  expect(joined.listMembers()).toHaveLength(2)
  expect(joined.listMembers().every((member) => member.controller === controllerID)).toBe(true)
  expect(joined.ledgerTokens).toEqual([seed.token])
  expect(joined.ledger).toEqual([seed])
  await expect(
    createInvite({ group: joined, identity: bob, recipientDID: (await agent(62)).id }),
  ).resolves.toBeDefined()
})

test('the recipient binds both commit and Welcome, independent of ledger entries', async () => {
  const { group, bob, invite, bundle } = await admission()
  const other = await agent(62)
  const wrong = { ...invite, recipientDID: other.id }
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite: wrong,
    }),
  ).rejects.toMatchObject({
    name: 'InviteRecipientMismatchError',
    expectedDID: other.id,
    actualDID: bob.id,
  })
  const result = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  await expect(
    processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: wrong,
      welcome: result.welcomeMessage,
      keyPackageBundle: bundleBytes({ ...bundle, ownerDID: bob.id }),
    }),
  ).rejects.toThrow(/recipient/)
})

test('consumer entries ride Add atomically and a concurrent consent loses the epoch race', async () => {
  authorClock()
  const setup = await pipelineGroup()
  const carol = await agent(62)
  const { author: group, joined: receiver } = await lowLevelWelcome({
    group: setup.group,
    identity: carol,
    binding: await timedBinding({ identity: carol, iat: 100, exp: 200 }),
  })
  const bob = await agent(61)
  const { bundle } = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
  })
  const token = await signLedgerEntry({
    identity: setup.identity,
    entry: {
      type: 'app.consumed',
      groupID: group.groupID,
      subject: bob.id,
      value: 'consent-id',
    },
  })
  setup.tokens.set(ledgerEntryDigest(token), token)
  const { invite } = await createInvite({
    group,
    identity: setup.identity,
    recipientDID: bob.id,
    entries: [token],
  })
  const first = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const second = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const consumer = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: first.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: bob.id }),
  })
  expect(consumer.group.ledgerTokens).toEqual([...group.ledgerTokens, token])
  await receiver.processMessage({
    resolveCarriedTokens: async () => first.carriedTokens,
    message: first.commitMessage,
  })
  await expect(
    receiver.processMessage({
      resolveCarriedTokens: async () => second.carriedTokens,
      message: second.commitMessage,
    }),
  ).rejects.toThrow()
  const consentConsumptions = receiver.ledger.filter(
    ({ verified }) => verified.entry.type === 'app.consumed',
  ).length
  expect(consentConsumptions).toBe(1)
  expect(receiver.findMemberLeafIndex(bob.id)).toBeDefined()
  expect(first.newGroup.ledgerTokens).toEqual([...group.ledgerTokens, token])
  const retry = await createInvite({ group: receiver, identity: carol, recipientDID: bob.id })
  expect(retry.invite.ledgerEntries).toEqual([...group.ledgerTokens, token])
})

test('an inviter and consumer issuer need a pre-commit leaf', async () => {
  const { group, identity, bob, invite, bundle } = await admission()
  const [seed] = structuredClone(group.ledger)
  if (seed == null) throw new Error('Missing seed')
  expect(seed.verified.entry.value).toMatchObject({ op: 'seed' })
  expect(group.ledgerTokens).toEqual([seed.token])
  const outsider = await agent(62)
  await expect(createInvite({ group, identity: outsider, recipientDID: bob.id })).rejects.toThrow(
    /authority identity must match/,
  )
  const token = await signLedgerEntry({
    identity: outsider,
    entry: {
      type: 'app.consumed',
      groupID: group.groupID,
      subject: bob.id,
      value: 'consent-id',
    },
  })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite: {
        ...invite,
        ledgerEntries: [...group.ledgerTokens, token],
      },
    }),
  ).rejects.toThrow(/pre-commit/)
  expect(group.ledgerTokens).toEqual([seed.token])
  expect(group.ledger).toEqual([seed])
  expect(group.findMemberLeafIndex(identity.id)).toBeDefined()
})

test('Add refuses floating and malformed bindings and expired author capability', async () => {
  const { group, bob, invite } = await admission()
  const floating = await rawAdd({ group, identity: bob })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(floating.bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    detail: 'floating-refused',
  })
  const malformed = await rawAdd({
    group,
    identity: bob,
    binding: {
      ...(await timedBinding({ identity: bob, iat: 100, exp: 200 })),
      id: 'did:key:wrong',
    },
  })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(malformed.bundle.publicPackage),
      invite,
    }),
  ).rejects.toThrow()
  const expired = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 100, exp: 150 }),
  })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(expired.bundle.publicPackage),
      invite,
    }),
  ).rejects.toThrow(/authoring time/)
})

test('Add of a leaf lapsed at tree time rejects as lapsed before the author-time check', async () => {
  const { group, bob, invite } = await admission()
  const lapsed = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp: 99 }),
  })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(lapsed.bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({ name: 'LeafLapsedError', detail: 'lapsed' })
})

test('Welcome admits a live leaf while preserving a lapsed existing leaf', async () => {
  const { group, bob, invite } = await admission()
  const added = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 201, exp: 300 }),
  })
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: encode(mlsMessageEncoder, added.result.welcome),
    keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: bob.id }),
  })
  const old = engineState(joined).ratchetTree[0]
  expect(old?.nodeType).toBe(nodeTypes.leaf)
  expect(joined.listMembers()).toHaveLength(2)
})

test.each([99, 100])('Welcome refuses admitted expiry %s at tree time 100', async (exp) => {
  const { group, bob, invite } = await admission()
  const added = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp }),
  })
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  await expect(
    processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeBytes(added.result.welcome.welcome),
      keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: bob.id }),
    }),
  ).rejects.toMatchObject({ detail: 'lapsed' })
})

test.each([
  { limit: 86400, lifetime: 86400, accepted: true },
  { limit: 86400, lifetime: 86401, accepted: false },
  { limit: 3600, lifetime: 3600, accepted: true },
  { limit: 3600, lifetime: 3601, accepted: false },
])(
  'public Welcome and external direct and chained child limits: $limit/$lifetime',
  async ({ limit, lifetime, accepted }) => {
    authorClock()
    for (const chained of [false, true]) {
      const { group, identity } = await pipelineGroup({ leafLifetime: limit })
      const bob = await agent(61)
      const trusted = await agent(71)
      const parent = fixtureToken(
        (await timedBinding({ identity: trusted, iat: 90, exp: 2592090 })).capabilityDigest,
      )
      const binding = await timedBinding({
        identity: bob,
        iat: 100,
        exp: 100 + lifetime,
        ...(chained ? { parent, issuer: trusted } : {}),
      })
      const { invite } = await createInvite({ group, identity, recipientDID: bob.id })
      const added = await rawAdd({ group, identity: bob, binding })
      if (added.result.welcome == null) throw new Error('Missing Welcome')
      const welcome = processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: bob,
        invite,
        welcome: welcomeBytes(added.result.welcome.welcome),
        keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: bob.id }),
      })
      if (accepted) await expect(welcome).resolves.toBeDefined()
      else await expect(welcome).rejects.toMatchObject({ detail: 'lifetime-cap' })
      const { author, joined } = await lowLevelWelcome({
        group,
        identity: bob,
        binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
      })
      const { groupInfo } = await exportGroupInfo({ group: author })
      const external = joinGroupExternal({
        options: {
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: bindingTokens(binding),
        },
        now: Date.now,
        identity: bob,
        groupInfo,
        credential: joined.credential,
        controller: binding,
        resync: true,
      })
      if (accepted) {
        const result = await external
        await expect(
          author.processMessage({
            resolveCarriedTokens: async () => result.carriedTokens,
            message: result.commitMessage,
          }),
        ).resolves.toBeNull()
      } else await expect(external).rejects.toMatchObject({ detail: 'lifetime-cap' })
    }
  },
)

test.each([
  { limit: 2592000, lifetime: 2592000, accepted: true },
  { limit: 2592000, lifetime: 2592001, accepted: false },
  { limit: 86400, lifetime: 86400, accepted: true },
  { limit: 86400, lifetime: 86401, accepted: false },
])(
  'public Welcome and external trusted grant limits: $limit/$lifetime',
  async ({ limit, lifetime, accepted }) => {
    authorClock()
    const { group, identity } = await pipelineGroup({ trustedGrantLifetime: limit })
    const bob = await agent(61)
    const trusted = await agent(71)
    const parent = fixtureToken(
      (await timedBinding({ identity: trusted, iat: 90, exp: 90 + lifetime })).capabilityDigest,
    )
    const binding = await timedBinding({
      identity: bob,
      iat: 100,
      exp: 200,
      parent,
      issuer: trusted,
    })
    const { invite } = await createInvite({ group, identity, recipientDID: bob.id })
    const added = await rawAdd({ group, identity: bob, binding })
    if (added.result.welcome == null) throw new Error('Missing Welcome')
    const welcome = processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeBytes(added.result.welcome.welcome),
      keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: bob.id }),
    })
    if (accepted) await expect(welcome).resolves.toBeDefined()
    else await expect(welcome).rejects.toMatchObject({ detail: 'lifetime-cap' })
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
    })
    const { groupInfo } = await exportGroupInfo({ group: author })
    const external = joinGroupExternal({
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: bindingTokens(binding),
      },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: joined.credential,
      controller: binding,
      resync: true,
    })
    if (accepted) await expect(external).resolves.toBeDefined()
    else await expect(external).rejects.toMatchObject({ detail: 'lifetime-cap' })
  },
)

test.each(['floating', 'foreign', 'malformed'] as const)(
  'Welcome and GroupInfo authenticate a pre-existing %s leaf',
  async (kind) => {
    authorClock()
    const { group, identity } = await pipelineGroup()
    const own = engineState(group).ratchetTree[0]
    if (own?.nodeType !== nodeTypes.leaf) throw new Error('Missing creator')
    const binding = await timedBinding({ identity, iat: 100, exp: 200 })
    own.leaf.credential = makeMLSCredential({
      identity,
      controller:
        kind === 'floating'
          ? undefined
          : { ...binding, id: kind === 'foreign' ? 'did:kokuin:foreign' : 'did:key:wrong' },
    })
    const invalid = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: (await rawCommit({ group })).newState as EngineState,
    })
    const bob = await agent(61)
    const added = await rawAdd({
      group: invalid,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
    })
    if (added.result.welcome == null) throw new Error('Missing Welcome')
    const invite = {
      groupID: group.groupID,
      inviterID: identity.id,
      recipientDID: bob.id,
      ledgerEntries: [],
    }
    await expect(
      processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: bob,
        invite,
        welcome: welcomeBytes(added.result.welcome.welcome),
        keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: bob.id }),
      }),
    ).rejects.toThrow()
    const { groupInfo } = await exportGroupInfo({ group: invalid })
    await expect(
      joinGroupExternal({
        options: {
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: bindingTokens(binding),
        },
        now: Date.now,
        identity,
        groupInfo,
        credential: group.credential,
        controller: binding,
        resync: true,
      }),
    ).rejects.toThrow()
  },
)

test("Welcome refuses a recipient using another member's joining key package", async () => {
  const { group, bob, invite } = await admission()
  const other = await agent(62)
  const added = await rawAdd({
    group,
    identity: other,
    binding: await timedBinding({ identity: other, iat: 100, exp: 200 }),
  })
  if (added.result.welcome == null) throw new Error('Missing Welcome')
  await expect(
    processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeBytes(added.result.welcome.welcome),
      keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: other.id }),
    }),
  ).rejects.toThrow(/recipient/)
})

test.each([
  { iat: 100, exp: 151 },
  { iat: 152, exp: 200 },
])('standard addDevice rejects author time $iat/$exp', async ({ iat, exp }) => {
  authorClock()
  const setup = await joinBoundDevice()
  vi.mocked(Date.now).mockReturnValue(151000)
  const seed = new Uint8Array(32).fill(43)
  const leaf = await buildBoundLeaf({ deviceSeed: seed, capabilityOverrides: { iat, exp } })
  const bundle = await buildBoundKeyPackageBundle(leaf, seed)
  const { capability } = await buildManagementCapability({
    managerDID: setup.deviceID,
    managerKey: setup.deviceIdentity.writeKey.publicKey,
  })
  const previous = engineState(setup.deviceGroup)
  await expect(
    addDevice({
      now: Date.now,
      group: setup.deviceGroup,
      identity: setup.deviceIdentity,
      keyPackage: bundle.publicPackage,
      device: leaf.deviceID,
      controller: setup.controllerID,
      capability: capability,
    }),
  ).rejects.toThrow(/authoring time/)
  expect(engineState(setup.deviceGroup)).toBe(previous)
})

async function oversizedJoinGroup() {
  authorClock()
  const setup = await pipelineGroup()
  const rotation = await createRotate({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    prior: inception.event,
    snapshot: await snapshotForChain(controllerID, [inception]),
    seal: 'h'.repeat(Math.ceil(HISTORY_HORIZON / 2)),
  })
  const prefix = [inception, rotation]
  let group = setup.group
  for (let index = 0; index < 3; index++) {
    const identity = await agent(80 + index)
    const fixture = await lowLevelWelcome({
      group,
      identity,
      binding: await timedBinding({
        identity,
        iat: index === 0 ? 102 : 100,
        exp: index === 2 ? 101 : 300,
        prefix,
      }),
    })
    group = fixture.author
  }
  expect(historySize({ tree: group.members(), entries: [] })).toBe(0)
  return { group, identity: setup.identity, target: await agent(82) }
}

test('external replacement does not count resolved leaf history', async () => {
  const { group, target } = await oversizedJoinGroup()
  const sizeBefore = historySize({ tree: group.members(), entries: [] })
  const { groupInfo } = await exportGroupInfo({ group })
  const result = await joinGroupExternal({
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: bindingTokens(await timedBinding({ identity: target, iat: 150, exp: 300 })),
    },
    now: Date.now,
    identity: target,
    groupInfo,
    credential: { id: target.id, groupID: group.groupID },
    resync: true,
    controller: await timedBinding({ identity: target, iat: 150, exp: 300 }),
  })
  const sizeAfter = historySize({ tree: result.group.members(), entries: [] })
  expect(sizeAfter).toBe(0)
  expect(sizeAfter).toBe(sizeBefore)
  await group.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  expect(group.epoch).toBe(result.group.epoch)
  expect(engineState(group).groupContext.treeHash).toEqual(
    engineState(result.group).groupContext.treeHash,
  )
  expect(historySize({ tree: group.members(), entries: [] })).toBe(sizeAfter)
})

test('Welcome accepts Remove and Add without counting resolved leaf history', async () => {
  const { group, identity, target } = await oversizedJoinGroup()
  const sizeBefore = historySize({ tree: group.members(), entries: [] })
  const bob = await agent(61)
  const { invite } = await createInvite({ group, identity, recipientDID: bob.id })
  const added = await rawAdd({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 102, exp: 300 }),
  })
  const removed = group.findMemberLeafIndex(target.id)
  if (removed == null) throw new Error('Missing target')
  const result = await commitWithEntries({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    proposals: commitProposals([
      { proposalType: defaultProposalTypes.remove, remove: { removed } },
      { proposalType: defaultProposalTypes.add, add: { keyPackage: added.bundle.publicPackage } },
    ]),
    enacted: [],
    ratchetTreeExtension: true,
  })
  if (result.welcome == null) throw new Error('Missing Welcome')
  expect(result.commit).toBeInstanceOf(Uint8Array)
  expect(result.welcome).toBeInstanceOf(Uint8Array)
  expect(Object.keys(result).sort()).toEqual([
    'capabilityTokens',
    'carriedTokens',
    'commit',
    'enacted',
    'state',
    'welcome',
  ])
  const sizeAfter = historySize({
    tree: treeSnapshot(nativeState(nativeState(result.state)).ratchetTree),
    entries: [],
  })
  expect(sizeAfter).toBe(0)
  expect(sizeAfter).toBe(sizeBefore)
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: result.welcome,
    keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: bob.id }),
  })
  expect(engineState(joined).groupContext.treeHash).toEqual(
    nativeState(nativeState(result.state)).groupContext.treeHash,
  )
  expect(joined.epoch).toBe(nativeState(nativeState(result.state)).groupContext.epoch)
  expect(historySize({ tree: joined.members(), entries: [] })).toBe(sizeAfter)
  expect(joined.findMemberLeafIndex(target.id)).toBeUndefined()
  expect(joined.findMemberLeafIndex(bob.id)).toBeDefined()
})

test('the commit gate admits additional heads without leaf history growth', async () => {
  const { group } = await oversizedJoinGroup()
  const added = await rawAdd({
    group,
    identity: await agent(61),
    binding: await timedBinding({ identity: await agent(61), iat: 102, exp: 300 }),
  })
  expect(historySize({ tree: treeSnapshot(added.result.newState.ratchetTree), entries: [] })).toBe(
    historySize({ tree: group.members(), entries: [] }),
  )
  const author = group.clone()
  const previous = engineState(group)
  await expect(
    group.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
      message: added.message,
    }),
  ).resolves.toBeNull()
  expect(engineState(group)).not.toBe(previous)
  await expect(
    commitWithEntries({
      identity: identityForGroup(author),
      now: Date.now,
      ratchetTreeExtension: true,
      group: author,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.add, add: { keyPackage: added.bundle.publicPackage } },
      ]),
      enacted: [],
    }),
  ).resolves.toMatchObject({ commit: expect.any(Uint8Array) })
  expect(author.epoch).toBe(previous.groupContext.epoch)
})

async function membershipLeaf(lease = 1000) {
  authorClock()
  const epoch = await buildEpoch({ members: 1, renewEvery: lease })
  const member = epoch.members[0]
  if (member == null) throw new Error('Missing member')
  const { group, identity } = await pipelineGroup({ controllerLog: epoch.log })
  const binding: ControllerBinding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    member: { add: member.add, g: epoch.head.gen },
    iat: 9_000_000,
  }
  const leaf = (await rawBundle({ group, identity: member.identity, binding })).publicPackage
    .leafNode
  engineState(group).ratchetTree.push(undefined, { nodeType: nodeTypes.leaf, leaf })
  freezeRegistry(group.registry)
  const floor = (timeFloor: number) =>
    registryScenario({
      registry: group.registry,
      controller: epoch.did,
      timeFloor,
    })
  return { ...epoch, group, identity, member, binding, leaf, floor }
}

test('judging an unchanged recorded projection reuses its verified fold', async () => {
  const f = await membershipLeaf()
  let registry = registryScenario({ registry: f.group.registry, controller: f.did })
  const live = structuredClone(f.group.registry)
  const judge = async ({ crypto }: { crypto: CryptoProvider }) => {
    await attestedTreeTime({
      tokens: fixtureLookup(),
      tree: f.group.members(),
      registry,
      controllerID: f.did,
      crypto,
    })
    return await leafExpiry({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      binding: f.binding,
      registry,
      controller: f.did,
      crypto,
    })
  }
  const first = countingProvider()
  expect(await judge(first)).toBe(1000)
  expect([...first.counts.values()]).toEqual([1, 1])
  expect(await judge(first)).toBe(1000)
  expect([...first.counts.values()]).toEqual([1, 1])

  const log = registry.controllers.get(normalizeDID(f.did))?.recordedLog
  if (log == null) throw new Error('Missing recorded log')
  registry = registryScenario({ registry, controller: f.did, recordedLog: log })
  const replaced = countingProvider()
  expect(await judge(replaced)).toBe(1000)
  expect([...replaced.counts.values()]).toEqual([1, 1])
  const renew = await createRenew({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: f.member.add,
    lease: 2000,
  })
  const held = registry.controllers.get(normalizeDID(f.did))?.recordedLog
  if (held == null) throw new Error('Missing recorded log')
  held.events.push(renew)
  const renewed = countingProvider()
  expect(await judge(renewed)).toBe(2000)
  expect([...renewed.counts.values()]).toEqual([1, 1, 1])
  registry = registryScenario({ registry, controller: f.did, recordedLog: { ...log, events: [] } })
  const incomplete = countingProvider()
  expect(await judge(incomplete)).toBeUndefined()
  expect([...incomplete.counts.values()]).toEqual([1])
  expect(f.group.registry).toEqual(live)
})

test('membership leaf lapses at its lease end by tree time', async () => {
  const f = await membershipLeaf()
  expect(
    await leafExpiry({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      binding: f.binding,
      registry: f.group.registry,
      controller: f.did,
    }),
  ).toBe(1000)
  const registry = f.floor(1000)
  expect(await isLapsed({ group: f.group, leaf: ownedLeaf(f.leaf), registry })).toBe(false)
  await expect(
    validateEntry({
      group: f.group,
      leaf: ownedLeaf(f.leaf),
      judging: { tokens: fixtureLookup(), registry, stage: 'full', mode: 'admit' },
    }),
  ).rejects.toMatchObject({ detail: 'lapsed' })
  expect(await isLapsed({ group: f.group, leaf: ownedLeaf(f.leaf), registry: f.floor(1001) })).toBe(
    true,
  )
  expect(f.group.registry.controllers.get(f.did)?.timeFloor).toBe(0)
})

test('renewal reaches a membership leaf through a log entry', async () => {
  const f = await membershipLeaf()
  const renew = await createRenew({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: f.member.add,
    lease: 2000,
  })
  await f.group.applyLedgerEntries([
    await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: f.group.groupID,
        subject: f.did,
        value: { op: 'log', proof: { chain: [], events: [renew] } },
      },
    }),
  ])
  const registry = f.floor(1500)
  expect(
    await leafExpiry({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      binding: f.binding,
      registry,
      controller: f.did,
    }),
  ).toBe(2000)
  expect(await isLapsed({ group: f.group, leaf: ownedLeaf(f.leaf), registry })).toBe(false)
  await expect(
    validateEntry({
      group: f.group,
      leaf: ownedLeaf(f.leaf),
      judging: { tokens: fixtureLookup(), registry, stage: 'full', mode: 'admit' },
    }),
  ).resolves.toBeUndefined()
})

test('phone member keeps its leaf 30 days on a 90-day lease', async () => {
  const f = await membershipLeaf(7_776_000)
  const registry = f.floor(2_592_000)
  expect(await isLapsed({ group: f.group, leaf: ownedLeaf(f.leaf), registry })).toBe(false)
  await expect(
    validateEntry({
      group: f.group,
      leaf: ownedLeaf(f.leaf),
      judging: { tokens: fixtureLookup(), registry, stage: 'full', mode: 'admit' },
    }),
  ).resolves.toBeUndefined()
})

test('membership leaf attests no tree time', async () => {
  const f = await membershipLeaf()
  expect(await treeTime({ group: f.group, controllerID: f.did })).toBe(100)
  await expect(
    verifyLifecycleProof({
      group: f.group,
      verified: {
        issuer: f.identity.id,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: f.group.groupID,
          subject: f.did,
          value: { op: 'clock', time: 101 },
        },
      },
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('an unavailable membership lease keeps existing leaves and refuses admission', async () => {
  const f = await membershipLeaf()
  const registry = { ...structuredClone(f.group.registry), controllers: new Map() }
  expect(
    await leafExpiry({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      binding: f.binding,
      registry,
      controller: f.did,
    }),
  ).toBeUndefined()
  expect(await isLapsed({ group: f.group, leaf: ownedLeaf(f.leaf), registry })).toBe(false)
  await expect(
    validateEntry({
      group: f.group,
      leaf: ownedLeaf(f.leaf),
      judging: { tokens: fixtureLookup(), registry, stage: 'full', mode: 'admit' },
    }),
  ).rejects.toMatchObject({
    detail: 'member-unavailable',
  })
})

async function stagedWelcome(membership = false, carriesAdd = true) {
  authorClock()
  const epoch = await buildEpoch({ members: 1 })
  const member = epoch.members[0]
  if (member == null) throw new Error('Missing member')
  const { group, identity } = await pipelineGroup({
    controllerLog: { chain: epoch.log.chain, events: [] },
  })
  const joiner = membership ? member.identity : await agent(61)
  const binding: ControllerBinding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    ...(membership
      ? { member: { add: member.add, g: epoch.head.gen }, iat: 100 }
      : {
          capabilityDigest: rememberToken(
            stringifyToken(
              await member.identity.signAuthorityToken({
                payload: {
                  sub: epoch.did,
                  aud: joiner.id,
                  act: 'authenticate',
                  res: 'kumiai/mls-leaf',
                  cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: joiner.writeKey.publicKey }),
                  iat: 100,
                  exp: 200,
                  mbr: { add: member.add, g: epoch.head.gen },
                },
                embedLongForm: true,
              }),
            ),
          ),
        }),
  }
  const entries = carriesAdd
    ? [
        await signLedgerEntry({
          identity,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: group.groupID,
            subject: epoch.did,
            value: { op: 'log', proof: { chain: [], events: epoch.log.events } },
          },
        }),
      ]
    : []
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: joiner.id,
  })
  const bundle = await rawBundle({ group, identity: joiner, binding })
  const result = await rawCommit({
    group,
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
    tokens: entries,
  })
  if (result.welcome == null) throw new Error('Missing Welcome')
  return {
    ...epoch,
    member,
    identity,
    binding,
    params: {
      identity: joiner,
      invite: { ...invite, ledgerEntries: [...invite.ledgerEntries, ...entries] },
      welcome: welcomeBytes(result.welcome.welcome),
      keyPackageBundle: bundleBytes({ ...bundle, ownerDID: joiner.id }),
    },
  }
}

test.each([
  ['entry', 100, 1001, true],
  ['entry', 1001, 100, false],
  ['proposal', 100, 1001, true],
  ['proposal', 1001, 100, false],
  ['Welcome', 100, 1001, true],
  ['Welcome', 1001, 100, false],
] as const)(
  '%s judges membership expiry with current floor %s and judging floor %s',
  async (path, currentFloor, judgingFloor, lapsed) => {
    const f = await stagedWelcome(true)
    const { group: source } = await processWelcome(f.params)
    freezeRegistry(source.registry)
    const sourceRegistry = structuredClone(source.registry)
    const group = await groupAtFloor({
      group: source,
      identity: f.identity,
      timeFloor: currentFloor,
    })
    freezeRegistry(group.registry)
    const registry = registryScenario({
      registry: group.registry,
      controller: f.did,
      timeFloor: judgingFloor,
    })
    const current = group.registry.controllers.get(f.did)
    const judging = registry.controllers.get(f.did)
    if (current == null || judging == null) throw new Error('Missing projection')
    const leaf = leafAt(engineState(group).ratchetTree, group.ownLeafIndex)
    if (leaf == null) throw new Error('Missing joiner')
    expect(
      await leafExpiry({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup(),
        binding: f.binding,
        registry,
        controller: f.did,
      }),
    ).toBe(1000)
    const validate = async () => {
      if (path === 'entry')
        return validateEntry({
          group,
          leaf: ownedLeaf(leaf),
          judging: { tokens: fixtureLookup(), registry, stage: 'full', mode: 'admit' },
        })
      if (path === 'Welcome')
        return validateWelcomeTree(group, { registry, stage: 'full', mode: 'rejudge' })
      const bundle = await rawBundle({ group, identity: f.member.identity, binding: f.binding })
      const gate = await prepareLifecycleGate({
        group,
        entries: [],
        candidateRegistry: registry,
        context: buildCommitPolicyContext(group, {
          baseRoster: group.roster,
          candidateRoster: group.roster,
          entryIDs: [],
          enactedDeviceEntries: [],
          enactedRemovals: [],
        }),
      })
      await gate.check(
        incomingFacts(engineState(group) as EngineState, {
          kind: 'proposal',
          proposal: {
            senderLeafIndex: undefined,
            proposal: {
              proposalType: defaultProposalTypes.add,
              add: { keyPackage: bundle.publicPackage },
            },
          },
        }),
      )
    }
    const result = validate()
    if (lapsed)
      await expect(result).rejects.toMatchObject({ name: 'LeafLapsedError', detail: 'lapsed' })
    else await expect(result).resolves.toBeUndefined()
    expect(source.registry).toEqual(sourceRegistry)
    expect(current.timeFloor).toBe(currentFloor)
    expect(judging.timeFloor).toBe(judgingFloor)
  },
)

test("Welcome with an mbr leaf joins once the ledger carries the member's add", async () => {
  const f = await stagedWelcome()
  const entries = [...f.params.invite.ledgerEntries]
  const { group } = await processWelcome(f.params)
  expect(group.memberCount).toBe(2)
  expect(group.ledgerTokens).toEqual(entries)
  expect(f.params.invite.ledgerEntries).toEqual(entries)
  expect(group.sendAdmission()).toMatchObject({ admissible: true })
})

test('Welcome with an mbr leaf whose member the ledger lacks is refused', async () => {
  const f = await stagedWelcome(false, false)
  await expect(processWelcome(f.params)).rejects.toMatchObject({
    name: 'LeafBindingError',
    detail: 'member-unavailable',
  })
})

test('Welcome joiner with a membership leaf takes admission from the folded registry', async () => {
  const f = await stagedWelcome(true)
  const { group } = await processWelcome(f.params)
  expect(group.sendAdmission()).toMatchObject({ admissible: true })
  await group.applyLedgerEntries([
    await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: f.did,
        value: { op: 'clock', time: 1000 },
      },
    }),
  ])
  expect(group.sendAdmission()).toMatchObject({ admissible: true })
  await group.applyLedgerEntries([
    await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: f.did,
        value: { op: 'clock', time: 1001 },
      },
    }),
  ])
  expect(group.sendAdmission()).toMatchObject({ admissible: false, reason: 'lapsed' })
  await expect(group.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toMatchObject({
    detail: 'lapsed',
  })
})

test('membership key package needs controllerLog', async () => {
  const f = await stagedWelcome(true)
  for (const build of [createKeyPackageBundle, createLastResortKeyPackageBundle]) {
    await expect(
      build(fixtureOptions({ now: Date.now, identity: f.member.identity, controller: f.binding })),
    ).rejects.toMatchObject({
      detail: 'member-unavailable',
    })
    const bundle = await build(
      fixtureOptions({
        now: Date.now,
        identity: f.member.identity,
        controller: f.binding,
        controllerLog: f.log,
      }),
    )
    expect(bundle.ownerDID).toBe(f.member.identity.id)
  }
})

test('mbr key package verifies against controllerLog', async () => {
  const f = await stagedWelcome()
  for (const build of [createKeyPackageBundle, createLastResortKeyPackageBundle]) {
    await expect(
      build(fixtureOptions({ now: Date.now, identity: f.params.identity, controller: f.binding })),
    ).rejects.toMatchObject({
      detail: 'member-unavailable',
    })
    const bundle = await build(
      fixtureOptions({
        now: Date.now,
        identity: f.params.identity,
        controller: f.binding,
        controllerLog: f.log,
      }),
    )
    expect(bundle.ownerDID).toBe(f.params.identity.id)
    await expect(
      build(
        fixtureOptions({
          now: Date.now,
          identity: f.params.identity,
          controller: f.binding,
          controllerLog: { chain: f.log.chain, events: [] },
        }),
      ),
    ).rejects.toMatchObject({ detail: 'member-unavailable' })
  }
})

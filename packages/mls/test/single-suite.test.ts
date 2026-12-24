import {
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateKeyPackage,
  getCiphersuiteImpl,
  mlsMessageEncoder,
  nodeTypes,
  createGroup as stockCreateGroup,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'
import { expect, test } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import { joinEngineExternal } from '../src/engine/join.js'
import { nativeState } from '../src/engine/native-state.js'
import { GroupStateMismatchError, UnsupportedCiphersuiteError } from '../src/errors.js'
import {
  addDevice,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  exportGroupInfo,
  processWelcome,
  processWelcomeOnce,
} from '../src/group.js'
import { commitWithEntries } from '../src/group-commit.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { readKeyPackageInfo } from '../src/index.js'
import { fixtureToken } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  bundleBytes,
  encodeEngine,
  engineKeyPackage,
  engineState,
  welcomeBytes,
} from './fixtures/engine.js'
import { bindingFor } from './fixtures/lifecycle-ledger.js'

const oldName = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519'
const refusal = (ciphersuite: number | string) => ({
  name: 'UnsupportedCiphersuiteError',
  code: 'KM11',
  reason: 'UNSUPPORTED_CIPHERSUITE',
  ciphersuite,
  message: `Unsupported ciphersuite ${ciphersuite}; only MLS_256_XWING_AES256GCM_SHA512_Ed25519 (0xf00d) is supported`,
})

async function solo() {
  const identity = await randomIdentity()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    groupID: 'single-suite',
  })
  return { identity, group }
}

async function oldFixture() {
  const cipherSuite = await getCiphersuiteImpl(oldName)
  const context = { cipherSuite, authService: unsafeTestingAuthenticationService }
  const credential = { credentialType: defaultCredentialTypes.basic, identity: new Uint8Array([1]) }
  const alice = await generateKeyPackage({ cipherSuite, credential })
  const bob = await generateKeyPackage({
    cipherSuite,
    credential: { ...credential, identity: new Uint8Array([2]) },
  })
  const state = await stockCreateGroup({
    context,
    groupId: new TextEncoder().encode('old-suite'),
    keyPackage: alice.publicPackage,
    privateKeyPackage: alice.privatePackage,
  })
  const added = await createCommit({
    context,
    state,
    ratchetTreeExtension: true,
    extraProposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bob.publicPackage } },
    ],
  })
  if (added.welcome == null) throw new Error('Expected stock Welcome')
  const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(state, [], cipherSuite)
  return {
    state,
    bob,
    groupInfo: encode(mlsMessageEncoder, {
      version: 1,
      wireformat: wireformats.mls_group_info,
      groupInfo,
    }),
    welcome: welcomeBytes(added.welcome.welcome),
  }
}

test('providerSupportsOnlyXWing', async () => {
  const provider = createNobleCryptoProvider()
  await expect(provider.getCiphersuiteImpl(0xf00d)).resolves.toBeDefined()
  for (const id of [1, 3]) {
    await expect(provider.getCiphersuiteImpl(id)).rejects.toBeInstanceOf(
      UnsupportedCiphersuiteError,
    )
    await expect(provider.getCiphersuiteImpl(id)).rejects.toMatchObject(refusal(id))
  }
})

test('groupsUseXWingByDefault', async () => {
  const { group } = await solo()
  const state = engineState(group)
  expect(state.groupContext.cipherSuite).toBe(0xf00d)
  const node = state.ratchetTree[0]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Expected creator leaf')
  expect(node.leaf.hpkePublicKey).toHaveLength(1216)
})

test('oldSuiteNameRefused', async () => {
  await expect(
    createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'old-name',
      ciphersuiteName: oldName,
    }),
  ).rejects.toMatchObject(refusal(oldName))
})

test('authoredLeavesAdvertiseOnlyXWing', async () => {
  const { group, identity } = await solo()
  const node = engineState(group).ratchetTree[0]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Expected creator leaf')
  expect(node.leaf.capabilities.ciphersuites).toEqual([0xf00d])
  for (const create of [createKeyPackageBundle, createLastResortKeyPackageBundle]) {
    const bundle = await create({ now: Date.now, identity })
    expect(engineKeyPackage(bundle.publicPackage).leafNode.capabilities.ciphersuites).toEqual([
      0xf00d,
    ])
  }
})

test('restoreRefusesOldSuiteState', async () => {
  const { state } = await oldFixture()
  const { group } = await solo()
  const serialized = {
    ...serializeGroupState(group),
    mlsState: encodeEngine({ state, reservation: null }),
    epoch: Number(state.groupContext.epoch),
  }
  await expect(
    restoreGroupState({ resolveControllerChain: fixtureResolveControllerChain, serialized }),
  ).rejects.toBeInstanceOf(GroupStateMismatchError)
  await expect(
    restoreGroupState({ resolveControllerChain: fixtureResolveControllerChain, serialized }),
  ).rejects.toMatchObject({
    name: 'GroupStateMismatchError',
    field: 'ciphersuite',
  })
})

test('oldSuiteKeyPackageRefused', async () => {
  const { bob } = await oldFixture()
  const { group, identity } = await solo()
  const recipient = await randomIdentity()
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const bundle = bundleBytes({ ...bob, ownerDID: recipient.id })
  expect(() => readKeyPackageInfo(bundle.publicPackage)).toThrow(
    expect.objectContaining(refusal(1)),
  )
  const epoch = group.epoch
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      invite,
      keyPackage: bundle.publicPackage,
    }),
  ).rejects.toMatchObject(refusal(1))
  expect(group.epoch).toBe(epoch)
})

test('oldSuiteWelcomeRefused', async () => {
  const { bob, welcome } = await oldFixture()
  const identity = await randomIdentity()
  const params = {
    identity,
    welcome,
    keyPackageBundle: bundleBytes({ ...bob, ownerDID: identity.id }),
    invite: {
      groupID: 'old-suite',
      inviterID: identity.id,
      recipientDID: identity.id,
      ledgerEntries: [],
    },
  }
  await expect(processWelcome(params)).rejects.toMatchObject(refusal(1))
  await expect(processWelcomeOnce({ ...params, joined: ['old-suite'] })).rejects.toMatchObject(
    refusal(1),
  )
})

test('addDevice refuses a stock suite 1 KeyPackage before credential validation', async () => {
  const { bob } = await oldFixture()
  const { group, identity } = await solo()
  const bundle = bundleBytes({ ...bob, ownerDID: identity.id })
  const binding = await bindingFor({ identity })
  const capability = fixtureToken(binding.capabilityDigest)
  const epoch = group.epoch
  await expect(
    addDevice({
      now: Date.now,
      group,
      identity,
      keyPackage: bundle.publicPackage,
      device: identity.id,
      controller: binding.id,
      capability,
    }),
  ).rejects.toMatchObject(refusal(1))
  expect(group.epoch).toBe(epoch)
})

test('commitWithEntries refuses a stock suite 1 Add KeyPackage', async () => {
  const { bob } = await oldFixture()
  const { group, identity } = await solo()
  const bundle = bundleBytes({ ...bob, ownerDID: identity.id })
  const epoch = group.epoch
  await expect(
    commitWithEntries({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      proposals: [{ kind: 'add', keyPackage: bundle.publicPackage }],
      enacted: [],
      ratchetTreeExtension: true,
    }),
  ).rejects.toMatchObject(refusal(1))
  expect(group.epoch).toBe(epoch)
})

function capabilityOverride() {
  const base = controlCapabilities()
  return {
    versions: [...base.versions, 0xff00],
    ciphersuites: [0xf00d, 1, 3],
    extensions: [...base.extensions, 0xf1ff],
    proposals: [...base.proposals, 0xf2ff],
    credentials: [...base.credentials, 0xf3ff],
  }
}

test('creator capability override advertises only X-Wing and preserves other lists', async () => {
  const capabilities = capabilityOverride()
  const original = structuredClone(capabilities)
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'creator-override',
    capabilities,
  })
  const node = engineState(group).ratchetTree[0]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Expected creator leaf')
  expect(node.leaf.capabilities).toEqual({ ...original, ciphersuites: [0xf00d] })
  expect(capabilities).toEqual(original)
})

test.each([
  { name: 'ordinary', create: createKeyPackageBundle },
  { name: 'last-resort', create: createLastResortKeyPackageBundle },
])(
  '$name KeyPackage capability override advertises only X-Wing and preserves other lists',
  async ({ create }) => {
    const capabilities = capabilityOverride()
    const original = structuredClone(capabilities)
    const bundle = await create({ now: Date.now, identity: await randomIdentity(), capabilities })
    expect(engineKeyPackage(bundle.publicPackage).leafNode.capabilities).toEqual({
      ...original,
      ciphersuites: [0xf00d],
    })
    expect(capabilities).toEqual(original)
  },
)

test('external-join capability override advertises only X-Wing and preserves other lists', async () => {
  const { identity, group } = await solo()
  const { groupInfo } = await exportGroupInfo({ group })
  const capabilities = capabilityOverride()
  const original = structuredClone(capabilities)
  const joined = await joinEngineExternal({
    now: Date.now,
    identity,
    groupInfo,
    credential: group.credential,
    resync: true,
    options: { capabilities },
  })
  const state = nativeState(joined.state)
  const node = state.ratchetTree[state.privatePath.leafIndex * 2]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Expected external-join leaf')
  expect(node.leaf.capabilities).toEqual({ ...original, ciphersuites: [0xf00d] })
  expect(capabilities).toEqual(original)
})

test('external join refuses a genuine stock suite 1 GroupInfo before anchor validation', async () => {
  const { groupInfo } = await oldFixture()
  const identity = await randomIdentity()
  const attempt = joinEngineExternal({
    now: Date.now,
    identity,
    groupInfo,
    credential: { id: identity.id, groupID: 'old-suite' },
    resync: true,
  })
  await expect(attempt).rejects.toBeInstanceOf(UnsupportedCiphersuiteError)
  await expect(attempt).rejects.toMatchObject(refusal(1))
})

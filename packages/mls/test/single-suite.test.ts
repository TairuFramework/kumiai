import { randomIdentity } from '@kokuin/token'
import {
  createCommit,
  defaultCredentialTypes,
  defaultProposalTypes,
  generateKeyPackage,
  getCiphersuiteImpl,
  nodeTypes,
  createGroup as stockCreateGroup,
  unsafeTestingAuthenticationService,
} from 'ts-mls'
import { expect, test } from 'vitest'

import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import { GroupStateMismatchError, UnsupportedCiphersuiteError } from '../src/errors.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  processWelcome,
  processWelcomeOnce,
} from '../src/group.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { readKeyPackageInfo } from '../src/index.js'
import {
  bundleBytes,
  encodeEngine,
  engineKeyPackage,
  engineState,
  welcomeBytes,
} from './fixtures/engine.js'

const oldName = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519'
const refusal = (ciphersuite: number | string) => ({
  name: 'UnsupportedCiphersuiteError',
  code: 'UNSUPPORTED_CIPHERSUITE',
  ciphersuite,
  message: `Unsupported ciphersuite ${ciphersuite}; only MLS_256_XWING_AES256GCM_SHA512_Ed25519 (0xf00d) is supported`,
})

async function solo() {
  const identity = randomIdentity()
  const { group } = await createGroup({ now: Date.now, identity, groupID: 'single-suite' })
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
  return { state, bob, welcome: welcomeBytes(added.welcome.welcome) }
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
      now: Date.now,
      identity: randomIdentity(),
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
  await expect(restoreGroupState({ serialized })).rejects.toBeInstanceOf(GroupStateMismatchError)
  await expect(restoreGroupState({ serialized })).rejects.toMatchObject({
    name: 'GroupStateMismatchError',
    field: 'ciphersuite',
  })
})

test('oldSuiteKeyPackageRefused', async () => {
  const { bob } = await oldFixture()
  const { group, identity } = await solo()
  const recipient = randomIdentity()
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
    commitInvite({ now: Date.now, group, invite, keyPackage: bundle.publicPackage }),
  ).rejects.toMatchObject(refusal(1))
  expect(group.epoch).toBe(epoch)
})

test('oldSuiteWelcomeRefused', async () => {
  const { bob, welcome } = await oldFixture()
  const identity = randomIdentity()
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

import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import {
  createCommit,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  mlsMessageEncoder,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { LEDGER_HEAD_EXTENSION_TYPE } from '../src/anchor.js'
import { asControllerLog } from '../src/controller-log.js'
import type { MLSCredentialIdentity } from '../src/credential.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { toEngineExtensions } from '../src/engine/extensions.js'
import type {
  NativeContext as EngineContext,
  NativeState as EngineState,
} from '../src/engine/native-state.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import { CommitRejectedError } from '../src/group.js'
import { deviceDenyHolderFor } from '../src/group-context.js'
import { addDevice, registerDevice, revokeDevice } from '../src/group-device.js'
import { revokeWithProof } from '../src/group-lifecycle.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from '../src/head.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { controllerOf, DEVICE_ENTRY_TYPE } from '../src/registry.js'
import { acceptsCredential } from './fixtures/authentication.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureCarriedTokens, fixtureLookup } from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { createFullIdentity, identityForGroup } from './fixtures/device.js'
import {
  buildBoundKeyPackageBundle,
  joinBoundDevice,
  publishTokens,
  twoDeviceProfileGroup,
} from './fixtures/device-harness.js'
import { reconstructGroup as deriveGroup, engineContext, engineState } from './fixtures/engine.js'
import {
  agent,
  bindingFor,
  controllerID,
  controllerSeed,
  inception,
  lifecycleGroup,
  trustedGrant,
} from './fixtures/lifecycle-ledger.js'
import { lowLevelWelcome } from './fixtures/lifecycle-pipeline.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

test('discarding a trusted-issuer revoke leaves live authentication and subscribers untouched', async () => {
  const { group: initial, tokens } = await lifecycleGroup()
  const peer = await agent(71)
  const fixture = await lowLevelWelcome({
    group: initial,
    identity: peer,
    binding: await bindingFor({ identity: peer }),
  })
  const group = fixture.author
  group.confirmAdopted()
  const issuer = await agent(51)
  const child = await agent(61)
  const parent = await trustedGrant(issuer)
  const binding = await bindingFor({
    identity: child,
    prefix: [inception],
    issuer: { identity: issuer, parent },
  })
  const credential = makeMLSCredential({ identity: child, controller: binding })
  expect(
    await acceptsCredential(engineContext(group).authService, {
      credential,
      signaturePublicKey: child.writeKey.publicKey,
    }),
  ).toBe(true)
  const seen: Array<unknown> = []
  group.events.on('deviceRevoked', (batch) => {
    seen.push(batch)
  })
  const log = [
    inception,
    await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject: issuer.id,
    }),
  ]
  const discarded = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    deny: [issuer.id],
    log: asControllerLog(log),
  })
  if (discarded.status !== 'built') throw new Error('Missing revoke candidate')
  expect(
    await acceptsCredential(engineContext(group).authService, {
      credential,
      signaturePublicKey: child.writeKey.publicKey,
    }),
  ).toBe(true)
  expect(seen).toHaveLength(0)
  expect(engineContext(discarded.result.newGroup)).not.toBe(engineContext(group))
  expect(engineContext(discarded.result.newGroup).cipherSuite).toBe(
    engineContext(group).cipherSuite,
  )
  expect(engineContext(discarded.result.newGroup).authService).not.toBe(
    engineContext(group).authService,
  )
  expect(deviceDenyHolderFor(engineContext(discarded.result.newGroup) as EngineContext)).not.toBe(
    deviceDenyHolderFor(engineContext(group) as EngineContext),
  )
  expect(
    await acceptsCredential(engineContext(discarded.result.newGroup).authService, {
      credential,
      signaturePublicKey: child.writeKey.publicKey,
    }),
  ).toBe(false)
  const winner = await revokeWithProof({
    identity: identityForGroup(fixture.joined),
    group: fixture.joined,
    deny: [issuer.id],
    log: asControllerLog(log),
  })
  if (winner.status !== 'built') throw new Error('Missing winning revoke')
  publishTokens(tokens, winner.result.newGroup)
  await group.processMessage({
    resolveCarriedTokens: async () => winner.result.carriedTokens,
    message: winner.result.commitMessage,
    persist: async () => {},
  })
  expect(
    await acceptsCredential(engineContext(group).authService, {
      credential,
      signaturePublicKey: child.writeKey.publicKey,
    }),
  ).toBe(false)
  expect(seen).toHaveLength(1)
})

test.each(['leafLifetime', 'trustedGrantLifetime'] as const)(
  'derived authentication owns its %s provider',
  async (limit) => {
    const { group } = await lifecycleGroup()
    const candidate = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: structuredClone(engineState(group)) as EngineState,
    })
    const issuer = await agent(51)
    const child = await agent(61)
    const parent = await trustedGrant(issuer)
    const binding = await bindingFor({
      identity: child,
      prefix: [inception],
      issuer: { identity: issuer, parent },
    })
    const credential = makeMLSCredential({ identity: child, controller: binding })
    const holder = deviceDenyHolderFor(engineContext(candidate) as EngineContext)
    if (holder == null) throw new Error('Missing candidate auth holder')
    expect(
      await acceptsCredential(engineContext(candidate).authService, {
        credential,
        signaturePublicKey: child.writeKey.publicKey,
      }),
    ).toBe(true)
    holder.limits = { ...holder.limits, [limit]: 1 }
    expect(
      await acceptsCredential(engineContext(candidate).authService, {
        credential,
        signaturePublicKey: child.writeKey.publicKey,
      }),
    ).toBe(false)
    expect(
      await acceptsCredential(engineContext(group).authService, {
        credential,
        signaturePublicKey: child.writeKey.publicKey,
      }),
    ).toBe(true)
  },
)

describe('addDevice / revokeDevice', () => {
  test('addDevice brings a bound co-device into the group without an admin', async () => {
    const { managerGroup, targetDeviceID, controllerID } = await twoDeviceProfileGroup()
    expect(managerGroup.findMemberLeafIndex(targetDeviceID)).toBeTypeOf('number')
    expect(controllerOf({ registry: managerGroup.registry, deviceDID: targetDeviceID })).toBe(
      normalizeDID(controllerID),
    )
  })

  test('revokeDevice removes the target leaf AND adds it to the deny set', async () => {
    const { managerGroup, managerIdentity, targetDeviceID, capability } =
      await twoDeviceProfileGroup()
    const before = managerGroup.findMemberLeafIndex(targetDeviceID)
    expect(before).toBeTypeOf('number')
    const { newGroup } = await revokeDevice({
      group: managerGroup,
      identity: managerIdentity,
      device: targetDeviceID,
      capability,
    })
    expect(newGroup.findMemberLeafIndex(targetDeviceID)).toBeUndefined()
    expect(newGroup.currentDenySet().has(normalizeDID(targetDeviceID))).toBe(true)
  })

  test('revokeDevice of a floating (leafless) device adds it to the deny set with no Remove', async () => {
    const { managerGroup, managerIdentity, controllerID, capability } =
      await twoDeviceProfileGroup()
    const floatDID = 'did:key:zFloatingDevice'
    const registered = await registerDevice({
      group: managerGroup,
      identity: managerIdentity,
      device: floatDID,
      controller: controllerID,
      capability,
    })
    const { newGroup } = await revokeDevice({
      group: registered.newGroup,
      identity: managerIdentity,
      device: floatDID,
      capability,
    })
    expect(newGroup.currentDenySet().has(normalizeDID(floatDID))).toBe(true)
  })
})

describe('registerDevice / labelDevice', () => {
  test("registerDevice (self) records the caller's own binding without admin", async () => {
    const { deviceGroup, deviceIdentity, deviceID, controllerID } = await joinBoundDevice()
    const { newGroup } = await registerDevice({
      group: deviceGroup,
      identity: deviceIdentity,
      device: deviceID,
      controller: controllerID,
    })
    expect(controllerOf({ registry: newGroup.registry, deviceDID: deviceID })).toBe(
      normalizeDID(controllerID),
    )
  })
})

describe('deny seam', () => {
  test('revoke denies the target only from the NEXT epoch, while the revoke commit itself lands', async () => {
    const g = await twoDeviceProfileGroup()

    expect(g.managerGroup.findMemberLeafIndex(g.targetDeviceID)).toBeTypeOf('number')
    expect(g.managerGroup.currentDenySet().has(normalizeDID(g.targetDeviceID))).toBe(false)

    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })

    expect(res.newGroup.findMemberLeafIndex(g.targetDeviceID)).toBeUndefined()
    expect(res.newGroup.currentDenySet().has(normalizeDID(g.targetDeviceID))).toBe(true)

    publishTokens(g.tokens, res.newGroup)
    await g.creatorGroup.processMessage({
      resolveCarriedTokens: async () => res.carriedTokens,
      message: res.commitMessage,
    })
    expect(g.creatorGroup.findMemberLeafIndex(g.targetDeviceID)).toBeUndefined()
    expect(g.creatorGroup.currentDenySet().has(normalizeDID(g.targetDeviceID))).toBe(true)
  })

  test('a revoked device cannot re-authenticate with a bound or floating credential', async () => {
    const { deviceGroup, deviceIdentity, controllerID, creatorGroup, tokens } =
      await joinBoundDevice()
    const { capability } = await buildManagementCapability({
      managerDID: deviceIdentity.id,
      managerKey: deviceIdentity.writeKey.publicKey,
    })

    const targetSeed = new Uint8Array(32).fill(53)
    const targetLeaf = await buildBoundLeaf({ deviceSeed: targetSeed })
    const targetBundle = await buildBoundKeyPackageBundle(targetLeaf, targetSeed)

    const { newGroup: added, commitMessage: addCommit } = await addDevice({
      now: Date.now,
      group: deviceGroup,
      identity: deviceIdentity,
      keyPackage: targetBundle.publicPackage,
      device: targetLeaf.deviceID,
      controller: controllerID,
      capability,
    })
    publishTokens(tokens, added)
    await creatorGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(addCommit),
      message: addCommit,
    })

    const { newGroup: revoked } = await revokeDevice({
      group: added,
      identity: deviceIdentity,
      device: targetLeaf.deviceID,
      capability,
    })

    const authService = engineContext(revoked).authService
    const boundCredential = {
      credentialType: defaultCredentialTypes.basic,
      identity: targetLeaf.identity,
    }
    const floatingIdentity: MLSCredentialIdentity = { id: targetLeaf.deviceID }
    const floatingCredential = {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(JSON.stringify(floatingIdentity)),
    }

    expect(
      await acceptsCredential(authService, {
        credential: boundCredential,
        signaturePublicKey: targetLeaf.deviceKey,
      }),
    ).toBe(false)
    expect(
      await acceptsCredential(authService, {
        credential: floatingCredential,
        signaturePublicKey: targetLeaf.deviceKey,
      }),
    ).toBe(false)
  })
})

describe('receive-path acceptance (the symmetric device carve-out)', () => {
  test("registerDevice's commit is accepted by a second existing member", async () => {
    const { deviceGroup, deviceIdentity, deviceID, controllerID, creatorGroup, tokens } =
      await joinBoundDevice()
    const { commitMessage, newGroup } = await registerDevice({
      group: deviceGroup,
      identity: deviceIdentity,
      device: deviceID,
      controller: controllerID,
    })

    publishTokens(tokens, newGroup)
    await creatorGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })

    expect(controllerOf({ registry: creatorGroup.registry, deviceDID: deviceID })).toBe(
      normalizeDID(controllerID),
    )
  })

  test("addDevice's commit is accepted by a second existing member", async () => {
    const { deviceGroup, deviceIdentity, deviceID, controllerID, creatorGroup, tokens } =
      await joinBoundDevice()
    const { capability } = await buildManagementCapability({
      managerDID: deviceID,
      managerKey: deviceIdentity.writeKey.publicKey,
    })

    const targetSeed = new Uint8Array(32).fill(43)
    const targetIdentity: MultiKeyIdentity = {
      ...(await createFullIdentity({ privateKey: targetSeed })),
    }
    const targetLeaf = await buildBoundLeaf({ deviceSeed: targetSeed })
    const targetKeyPackageBundle = await buildBoundKeyPackageBundle(targetLeaf, targetSeed)

    const { commitMessage, newGroup } = await addDevice({
      now: Date.now,
      group: deviceGroup,
      identity: deviceIdentity,
      keyPackage: targetKeyPackageBundle.publicPackage,
      device: targetIdentity.id,
      controller: controllerID,
      capability,
    })

    publishTokens(tokens, newGroup)
    await creatorGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })

    expect(creatorGroup.findMemberLeafIndex(targetIdentity.id)).toBeTypeOf('number')
    expect(controllerOf({ registry: creatorGroup.registry, deviceDID: targetIdentity.id })).toBe(
      normalizeDID(controllerID),
    )
  })

  test("revokeDevice's commit is accepted by a second existing member", async () => {
    const { managerGroup, managerIdentity, targetDeviceID, capability, creatorGroup, tokens } =
      await twoDeviceProfileGroup()

    const { commitMessage, newGroup } = await revokeDevice({
      group: managerGroup,
      identity: managerIdentity,
      device: targetDeviceID,
      capability,
    })

    publishTokens(tokens, newGroup)
    await creatorGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })

    expect(creatorGroup.findMemberLeafIndex(targetDeviceID)).toBeUndefined()
    expect(creatorGroup.currentDenySet().has(normalizeDID(targetDeviceID))).toBe(true)
  })

  test('a commit carrying a device entry whose proof FAILS is rejected by an honest receiver', async () => {
    const g = await twoDeviceProfileGroup()

    const foreignController = 'did:kokuin:profileQ'
    const forgedSubject = 'did:key:zForgedForeignDevice'
    const token = await signLedgerEntry({
      identity: g.managerIdentity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: g.managerGroup.groupID,
        subject: forgedSubject,
        value: { op: 'register', controller: foreignController, capability: g.capability },
      },
    })
    const entryID = ledgerEntryDigest(token)

    const currentHead = readLedgerHead(g.managerGroup)
    if (currentHead == null) throw new Error('test setup: manager group has no ledger head')
    const nextHead = buildLedgerHeadExtension(
      extendHead({ head: currentHead.head, entryIDs: [entryID] }),
    )
    const extensions = toEngineExtensions(
      g.managerGroup
        .extensions()
        .map((ext) => (ext.type === LEDGER_HEAD_EXTENSION_TYPE ? nextHead : ext)),
    )

    const crafted = await createCommit({
      context: engineContext(g.managerGroup),
      state: engineState(g.managerGroup),
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: { extensions },
        },
      ],
      authenticatedData: encodeControlEnvelope({ v: 1, entries: [entryID] }),
    })
    const craftedCommit = encode(mlsMessageEncoder, crafted.commit)

    g.tokens.set(entryID, token)
    const epochBefore = g.creatorGroup.epoch
    await expect(
      g.creatorGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(craftedCommit),
        message: craftedCommit,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(g.creatorGroup.epoch).toBe(epochBefore)
    expect(
      controllerOf({ registry: g.creatorGroup.registry, deviceDID: forgedSubject }),
    ).toBeUndefined()
  })

  test('a non-device, non-admin commit is still rejected on receive', async () => {
    const { managerGroup, targetDeviceID, creatorGroup } = await twoDeviceProfileGroup()
    const targetLeaf = managerGroup.findMemberLeafIndex(targetDeviceID)
    expect(targetLeaf).toBeTypeOf('number')

    const result = await createCommit({
      context: engineContext(managerGroup),
      state: engineState(managerGroup),
      extraProposals: [
        { proposalType: defaultProposalTypes.remove, remove: { removed: targetLeaf as number } },
      ],
    })
    const bareRemoveCommit = encode(mlsMessageEncoder, result.commit)

    const epochBefore = creatorGroup.epoch
    await expect(
      creatorGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bareRemoveCommit),
        message: bareRemoveCommit,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(creatorGroup.epoch).toBe(epochBefore)
    expect(creatorGroup.findMemberLeafIndex(targetDeviceID)).toBeTypeOf('number')
  })
})

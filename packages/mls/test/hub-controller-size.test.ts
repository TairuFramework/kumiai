import {
  deriveChainID,
  hubKeyPairFromSeed,
  type SignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { toB64 } from '@sozai/codec'
import { expect, test } from 'vitest'

import {
  type ControllerBinding,
  commitHubHandover,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeHubControllerChain,
  type GroupHandle,
  HUB_CONTROLLER_EXTENSION_TYPE,
  mintLeafCapability,
  processWelcome,
  readHubControllerKey,
  renewLeaf,
} from '../src/index.js'
import { rememberToken } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { agent, trustedGrant } from './fixtures/lifecycle-ledger.js'

test('largestGroupCommitAndWelcomeFitOnePublish', async () => {
  const filled = (seed: number) => new Uint8Array(32).fill(seed)
  const genesisKey = hubKeyPairFromSeed(filled(10)).publicKey
  const initial = hubKeyPairFromSeed(filled(11))
  const entries: Array<SignedHubStatement> = []
  let current = initial
  for (let i = 0; i < 63; i++) {
    const next = hubKeyPairFromSeed(filled(20 + i))
    entries.push(
      signHubStatement({
        secretKey: current.secretKey,
        statement: {
          kind: 'controllerHandover',
          chainID: deriveChainID(genesisKey),
          epoch: i,
          index: i + 1,
          controllerKey: next.publicKey,
        },
      }),
    )
    current = next
  }
  const creator = agent(41)
  const epoch = await buildEpoch({ members: 0 })
  const parent = await trustedGrant(creator, epoch.log.chain)
  const root: ControllerBinding = {
    id: epoch.did,
    prefix: epoch.log.chain,
    capabilityDigest: rememberToken(parent),
  }
  const delegatedDevice = async (seed: number) => {
    const identity = agent(seed)
    const holder = await trustedGrant(identity, epoch.log.chain)
    const capability = await mintLeafCapability({
      now: Date.now,
      signer: creator,
      controllerID: epoch.did,
      audience: identity.id,
      leafKey: identity.publicKey,
      exp: Math.floor(Date.now() / 1000) + 1000,
      parent,
    })
    return {
      now: Date.now,
      identity,
      controller: {
        id: epoch.did,
        prefix: epoch.log.chain,
        capabilityDigest: rememberToken(capability),
        holderGrantDigest: rememberToken(holder),
      },
      capabilityTokens: [capability, holder, parent],
    }
  }
  let group = (
    await createGroup({
      now: Date.now,
      identity: creator,
      groupID: 'xwing-size-limits',
      hub: { genesisKey, initialControllerKey: initial.publicKey },
      extensions: [
        { type: HUB_CONTROLLER_EXTENSION_TYPE, data: encodeHubControllerChain(entries) },
      ],
      controller: root,
      capabilityTokens: [parent],
      controllerLog: epoch.log,
    })
  ).group

  let peer: GroupHandle | undefined
  for (let index = 1; index < 64; index++) {
    const device = await delegatedDevice(60 + index)
    const bundle = await createKeyPackageBundle(device)
    const { invite } = await createInvite({
      group,
      identity: creator,
      recipientDID: device.identity.id,
    })
    const added = await commitInvite({
      now: Date.now,
      group,
      invite,
      keyPackage: bundle.publicPackage,
    })
    group = added.newGroup
    if (index === 63) {
      peer = (
        await processWelcome({
          identity: device.identity,
          invite,
          welcome: added.welcomeMessage,
          keyPackageBundle: bundle,
        })
      ).group
    }
  }
  expect(group.memberCount).toBe(64)
  const next = hubKeyPairFromSeed(filled(83))
  const handover = signHubStatement({
    secretKey: current.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID: deriveChainID(genesisKey),
      epoch: Number(group.epoch),
      index: 64,
      controllerKey: next.publicKey,
    },
  })
  entries.push(handover)
  const controllerData = encodeHubControllerChain(entries)
  expect(controllerData.byteLength).toBe(10_945)
  const moved = await commitHubHandover({ group, handover })
  const limit = 1_048_576
  expect(toB64(moved.commitMessage).length).toBeLessThanOrEqual(limit)
  group = moved.newGroup
  if (peer == null) throw new Error('Missing receiving member')
  await peer.processMessage({ message: moved.commitMessage })
  expect(readHubControllerKey(peer)).toEqual(next.publicKey)
  current = next
  expect(
    group.extensions().find((ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE)?.data,
  ).toEqual(controllerData)
  const renewed = await renewLeaf({
    now: Date.now,
    group,
    binding: root,
    controllerLog: epoch.log,
    capabilityTokens: [parent],
  })
  const commit = toB64(renewed.commitMessage)
  expect(commit.length).toBeLessThanOrEqual(limit)
  group = renewed.newGroup

  const newcomer = await delegatedDevice(124)
  const bundle = await createKeyPackageBundle(newcomer)
  const { invite } = await createInvite({
    group,
    identity: creator,
    recipientDID: newcomer.identity.id,
  })
  const added = await commitInvite({
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  expect(toB64(added.commitMessage).length).toBeLessThanOrEqual(limit)
  expect(readHubControllerKey(added.newGroup)).toEqual(current.publicKey)
  const welcome = toB64(added.welcomeMessage)
  expect(welcome.length).toBeLessThanOrEqual(limit)
  console.info({
    extensionBytes: controllerData.byteLength,
    handoverBase64: toB64(moved.commitMessage).length,
    renewalBase64: commit.length,
    addBase64: toB64(added.commitMessage).length,
    welcomeBase64: welcome.length,
  })
  const joined = await processWelcome({
    identity: newcomer.identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  })
  expect(joined.group.memberCount).toBe(65)
  expect(readHubControllerKey(joined.group)).toEqual(current.publicKey)
}, 120_000)

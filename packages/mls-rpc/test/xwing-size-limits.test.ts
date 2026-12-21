import { hubProtocol } from '@kumiai/hub-protocol'
import type { ControllerBinding } from '@kumiai/mls'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  mintLeafCapability,
  processWelcome,
  renewLeaf,
} from '@kumiai/mls'
import { fromB64, toB64 } from '@sozai/codec'
import { expect, test } from 'vitest'

import { fixtureOptions, rememberToken } from './fixtures/capability-tokens.js'
import { agent, buildEpoch, trustedGrant } from './fixtures/controller.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

async function deviceFixture(members = 1) {
  const iat = Math.floor(Date.now() / 1000)
  const epoch = await buildEpoch({ members, renewEvery: iat + 10_000 })
  return epoch.members.map((member) => {
    const controller: ControllerBinding = {
      id: epoch.did,
      head: fixtureHead(epoch.log.chain),
      member: { add: member.add, g: 0 },
      iat,
    }
    return fixtureOptions({
      now: Date.now,
      identity: member.identity,
      controller,
      controllerLog: epoch.log,
    })
  })
}

test('controllerBoundKeyPackageFitsUploadLimit', async () => {
  const [device] = await deviceFixture()
  if (device == null) throw new Error('Missing device')
  const bundle = await createKeyPackageBundle(device)
  const keyPackage = toB64(bundle.publicPackage)

  expect(keyPackage.length * 1.25).toBeLessThanOrEqual(
    hubProtocol['hub/v1/keypackage/upload'].param.properties.keyPackages.items.maxLength,
  )
})

test('fullKeyPackageUploadAccepted', async () => {
  const [device] = await deviceFixture()
  if (device == null) throw new Error('Missing device')
  const keyPackages: Array<string> = []
  for (let index = 0; index < 50; index++) {
    keyPackages.push(toB64((await createKeyPackageBundle(device)).publicPackage))
  }
  const upload = { keyPackages }
  const schema = hubProtocol['hub/v1/keypackage/upload'].param
  const packages = schema.properties.keyPackages

  expect(Object.keys(upload)).toEqual(schema.required)
  expect(Array.isArray(upload.keyPackages)).toBe(true)
  expect(upload.keyPackages).toHaveLength(packages.maxItems)
  expect(upload.keyPackages.length).toBeGreaterThanOrEqual(packages.minItems)
  expect(new Set(upload.keyPackages).size).toBe(upload.keyPackages.length)
  for (const keyPackage of upload.keyPackages) {
    expect(typeof keyPackage).toBe(packages.items.type)
    expect(keyPackage.length).toBeLessThanOrEqual(packages.items.maxLength)
    expect(toB64(fromB64(keyPackage))).toBe(keyPackage)
  }
})

test('largestGroupCommitAndWelcomeFitOnePublish', async () => {
  const creator = await agent(41)
  const epoch = await buildEpoch({ members: 0 })
  const parent = await trustedGrant(creator, epoch.log.chain)
  const root: ControllerBinding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    capabilityDigest: rememberToken(parent),
  }
  const delegatedDevice = async (seed: number) => {
    const identity = await agent(seed)
    const holder = await trustedGrant(identity, epoch.log.chain)
    const capability = await mintLeafCapability({
      now: Date.now,
      signer: creator,
      controllerID: epoch.did,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: Math.floor(Date.now() / 1000) + 1000,
      parent,
    })
    return {
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      controller: {
        id: epoch.did,
        head: fixtureHead(epoch.log.chain),
        capabilityDigest: rememberToken(capability),
        holderGrantDigest: rememberToken(holder),
      },
      capabilityTokens: [capability, holder, parent],
    }
  }
  let group = (
    await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: creator,
      groupID: 'xwing-size-limits',
      controller: root,
      capabilityTokens: [parent],
      controllerLog: epoch.log,
    })
  ).group

  for (let index = 1; index < 64; index++) {
    const device = await delegatedDevice(60 + index)
    const bundle = await createKeyPackageBundle(device)
    const { invite } = await createInvite({
      group,
      identity: creator,
      recipientDID: device.identity.id,
    })
    const added = await commitInvite({
      identity: creator,
      now: Date.now,
      group,
      invite,
      keyPackage: bundle.publicPackage,
    })
    group = added.newGroup
  }
  expect(group.memberCount).toBe(64)
  const renewed = await renewLeaf({
    identity: creator,
    now: Date.now,
    group,
    binding: root,
    controllerLog: epoch.log,
    capabilityTokens: [parent],
  })
  const commit = toB64(renewed.commitMessage)
  const limit = hubProtocol['hub/v1/publish'].param.properties.payload.maxLength
  expect(commit.length * 1.25).toBeLessThanOrEqual(limit)
  group = renewed.newGroup

  const newcomer = await delegatedDevice(124)
  const bundle = await createKeyPackageBundle(newcomer)
  const { invite } = await createInvite({
    group,
    identity: creator,
    recipientDID: newcomer.identity.id,
  })
  const added = await commitInvite({
    identity: creator,
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const welcome = toB64(added.welcomeMessage)
  expect(welcome.length * 1.25).toBeLessThanOrEqual(limit)
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: newcomer.identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  })
  expect(joined.group.memberCount).toBe(65)
  console.info(
    JSON.stringify({
      members: 64,
      renewalCommitBytes: renewed.commitMessage.length,
      renewalCommitBase64Characters: commit.length,
      welcomeBytes: added.welcomeMessage.length,
      welcomeBase64Characters: welcome.length,
    }),
  )
}, 120_000)

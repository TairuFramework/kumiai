import { expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  MLSErrors,
  processWelcome,
  restoreGroupState,
  serializeGroupState,
} from '../src/index.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { randomIdentity } from './fixtures/device.js'

const plaintext = new Uint8Array([1])
const permit = Symbol('owner')

async function invite() {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: alice, groupID: 'restrict' }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
  return {
    group,
    commit: () =>
      commitInvite({
        identity: alice,
        now: Date.now,
        group,
        keyPackage: bundle.publicPackage,
        invite,
      }),
    join: async (welcome: Uint8Array) => {
      const joined = await processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: bob,
        invite,
        welcome,
        keyPackageBundle: bundle,
      })
      return joined.group
    },
  }
}

test('a restricted handle encrypts only with its permit', async () => {
  const { group } = await invite()
  group.restrictEncryption(permit)
  for (const attempt of [{ plaintext }, { plaintext, permit: Symbol('owner') }]) {
    const error = await group.encrypt(attempt).catch((reason: unknown) => reason)
    expect(MLSErrors.isDirect(error, 'ENCRYPTION_RESTRICTED')).toBe(true)
  }
  expect(group.senderGeneration()).toBe(0)
  await group.encrypt({ plaintext, permit })
  expect(group.senderGeneration()).toBe(1)
})

test('a restriction cannot be replaced', async () => {
  const { group } = await invite()
  group.restrictEncryption(permit)
  group.restrictEncryption(permit)
  expect(() => group.restrictEncryption(Symbol('owner'))).toThrow()
  await expect(group.encrypt({ plaintext })).rejects.toThrow()
  await expect(group.encrypt({ plaintext, permit })).resolves.toBeInstanceOf(Uint8Array)
})

test('clones and groups built by a commit keep the restriction', async () => {
  const s = await invite()
  s.group.restrictEncryption(permit)
  const { newGroup, welcomeMessage } = await s.commit()
  const bob = await s.join(welcomeMessage)
  for (const handle of [s.group.clone(), newGroup, newGroup.clone()]) {
    const error = await handle.encrypt({ plaintext }).catch((reason: unknown) => reason)
    expect(MLSErrors.isDirect(error, 'ENCRYPTION_RESTRICTED')).toBe(true)
  }
  const message = await newGroup.encrypt({ plaintext, permit })
  expect((await bob.decrypt({ message })).payload).toEqual(plaintext)
})

test('a restored handle has no restriction', async () => {
  const { group } = await invite()
  group.restrictEncryption(permit)
  const restored = await restoreGroupState({
    serialized: serializeGroupState(group),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  await expect(restored.encrypt({ plaintext })).resolves.toBeInstanceOf(Uint8Array)
})

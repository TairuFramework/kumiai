import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { keyPackageRef } from '../src/engine/key-package-codec.js'
import { welcomeKeyPackageRefs } from '../src/engine/welcome-refs.js'
import { commitInvite, createGroup, createInvite, createKeyPackageBundle } from '../src/group.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { welcomeBytes } from './fixtures/engine.js'

describe('welcomeKeyPackageRefs', () => {
  test('names the ref of the package the Welcome was built for', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'group:welcome-refs',
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const added = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const expected = [await keyPackageRef({ keyPackage: bundle.publicPackage })]

    expect(welcomeKeyPackageRefs(added.welcomeMessage)).toEqual(expected)

    const framed = decode(mlsMessageDecoder, added.welcomeMessage)
    if (framed == null || framed.wireformat !== wireformats.mls_welcome) {
      throw new Error('test setup: expected a framed MLSMessage(Welcome)')
    }
    expect(welcomeKeyPackageRefs(welcomeBytes(framed.welcome))).toEqual(expected)
  })

  test('rejects bytes that are not a framed Welcome', () => {
    expect(() => welcomeKeyPackageRefs(new Uint8Array([1, 2, 3]))).toThrow(
      /expected a framed MLSMessage\(Welcome\)/,
    )
  })
})

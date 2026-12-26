import { capabilityDigest } from '@kokuin/capability'
import { createControllerIdentity, createInception, digestOf, keyTarget } from '@kokuin/controller'
import { encodePublicKey } from '@kokuin/token'
import { fromUTF } from '@sozai/codec'
import { expect, test } from 'vitest'

import { mintLeafCapability } from '../src/capability.js'
import { validateMemberCredential } from '../src/credential.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity } from './fixtures/device.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'

test('a key denial for another device preserves a valid bound member credential', async () => {
  const seed = new Uint8Array(32).fill(81)
  const inception = await createInception({ seed, profile: 0 })
  const controller = await createControllerIdentity({
    seed,
    profile: 0,
    log: { chain: [inception], events: [] },
  })
  const device = await createFixtureIdentity()
  const other = await createFixtureIdentity()
  if (other.authorityKey == null) throw new Error('Missing authority key')
  const deniedKey = keyTarget(encodePublicKey(other.authorityKey))
  const now = Math.floor(Date.now() / 1000)
  const capability = await mintLeafCapability({
    now: () => now * 1000,
    signer: controller,
    controllerID: controller.id,
    audience: device.id,
    leafKey: device.writeKey.publicKey,
    exp: now + 3600,
  })
  const params = {
    directGrantsOnly: () => false,
    signaturePublicKey: device.writeKey.publicKey,
    tokens: [capability],
    resolveControllerChain: async () => [inception],
    identity: fromUTF(
      JSON.stringify({
        v: 1,
        id: device.id,
        longForm: device.longForm,
        controller: {
          id: controller.id,
          head: { sequence: inception.event.s, digest: digestOf(inception.event) },
          capabilityDigest: capabilityDigest(capability),
        },
      }),
    ),
  }
  expect(await validateMemberCredential(params)).toBe(true)
  expect(
    await validateMemberCredential({
      ...params,
      deviceDenySet: () => new Set([deniedKey]),
    }),
  ).toBe(true)
  for (const key of [device.writeKey, device.authorityKey]) {
    if (key == null) throw new Error('Missing device key')
    expect(
      await validateMemberCredential({
        ...params,
        deviceDenySet: () => new Set([keyTarget(encodePublicKey(key))]),
      }),
    ).toBe(false)
  }
  for (const longForm of [undefined, other.longForm, `${device.longForm}x`]) {
    const parsed = JSON.parse(new TextDecoder().decode(params.identity))
    expect(
      await validateMemberCredential({
        ...params,
        identity: fromUTF(JSON.stringify({ ...parsed, longForm })),
        deviceDenySet: () => new Set([deniedKey]),
      }),
    ).toBe(false)
  }
})

test('delegated credentials check the holder and issuer documents against key targets', async () => {
  const fixture = await leafCapabilityFixture()
  const other = await createFixtureIdentity()
  const credential = fixture.credential()
  if (!('identity' in credential)) throw new Error('Expected basic credential')
  const lookup = fixtureLookup()
  const params = {
    directGrantsOnly: () => false,
    identity: credential.identity,
    signaturePublicKey: fixture.device.writeKey.publicKey,
    tokens: [...lookup.held.values()],
    resolveControllerChain: fixtureResolveControllerChain,
  }
  expect(await validateMemberCredential(params)).toBe(true)
  for (const device of [fixture.device, fixture.trusted, other]) {
    for (const key of [device.writeKey, device.authorityKey]) {
      if (key == null) throw new Error('Missing device key')
      expect(
        await validateMemberCredential({
          ...params,
          deviceDenySet: () => new Set([keyTarget(encodePublicKey(key))]),
        }),
      ).toBe(device === other)
    }
  }
})

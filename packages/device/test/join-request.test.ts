import { blake3B64U } from '@kokuin/crypto'
import { createMultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDevice, DeviceErrors, readJoinRequest } from '../src/index.js'

test('reads the recipient, leaf key and expiry of a prepared join request', async () => {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const storage = await createMemoryDeviceWorld().open()
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  try {
    const { request } = await device.prepareJoin()
    const { joins } = await storage.device(storage.base)
    const stored = await joins.find(await blake3B64U({ input: request }))
    if (stored?.status !== 'pending') throw new Error('Missing stored join request')
    expect(readJoinRequest(request)).toEqual({
      recipient: normalizeDID(identity.id),
      leafKey: identity.writeKey.publicKey,
      expiresAt: stored.join.expiresAt,
    })
    const malformed = [new Uint8Array(), new Uint8Array([2]), request.slice(0, -1)]
    for (const bytes of malformed) {
      let failure: unknown
      try {
        readJoinRequest(bytes)
      } catch (error) {
        failure = error
      }
      expect(DeviceErrors.is(failure, 'ENVELOPE_MALFORMED')).toBe(true)
    }
  } finally {
    await device.dispose()
  }
}, 30_000)

import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDevice } from '../src/device.js'
import { signInvite } from '../src/envelope.js'

for (const hubURL of ['HTTPS://HUB.EXAMPLE:443', 'http://hub.example/']) {
  test(`readInvite validates and canonicalises ${hubURL}`, async () => {
    const identity = await createMultiKeyIdentity({
      writeSeed: crypto.getRandomValues(new Uint8Array(32)),
      authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
      agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
    })
    const device = await createDevice({
      identity,
      storage: await createMemoryDeviceWorld().open(),
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
    })
    try {
      const invite = await signInvite({
        identity,
        recipient: identity.id,
        requestDigest: 'digest',
        body: {
          groupID: 'group',
          anchored: false,
          hubURL,
          hubServerDID: identity.id,
          hubStoreID: 'store',
          inviter: identity.id,
          welcome: new Uint8Array(),
          invite: {
            groupID: 'group',
            inviterID: identity.id,
            recipientDID: identity.id,
            ledgerEntries: [],
          },
        },
      })
      if (hubURL.startsWith('http:')) {
        await expect(device.readInvite(invite)).rejects.toThrow('Hub URL requires HTTPS')
        await expect(device.join(invite)).rejects.toThrow('Hub URL requires HTTPS')
      } else expect((await device.readInvite(invite)).hubURL).toBe('https://hub.example/')
    } finally {
      await device.dispose()
    }
  }, 30_000)
}

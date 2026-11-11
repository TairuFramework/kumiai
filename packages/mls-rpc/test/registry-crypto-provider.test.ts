import { randomIdentity } from '@kokuin/token'
import { createGroup, createNobleCryptoProvider } from '@kumiai/mls'
import { createGroupHandleRegistry } from '@kumiai/mls-rpc'
import { createMemoryDevicePersistence, createMemoryTransaction } from '@kumiai/mls-rpc/testing'
import { expect, test } from 'vitest'

test.each(['default', 'explicit'] as const)(
  '%s crypto provider seeds and reserves without a released owner attempt',
  async (mode) => {
    const identity = randomIdentity()
    const options = {
      ...(mode === 'explicit' ? { cryptoProvider: createNobleCryptoProvider() } : {}),
      keyRetention: { retainKeysForGenerations: 1000, maximumForwardRatchetSteps: 1000 },
    }
    const providerID = `crypto-provider-${mode}`
    const persistence = createMemoryDevicePersistence({
      db: createMemoryTransaction({ rows: {} }),
      // Copy-only codec isolates source crypto from host at-rest encryption.
      atRest: { seal: async (bytes) => bytes.slice(), open: async (bytes) => bytes.slice() },
      providerID,
      ownerDID: identity.id,
    })
    const registry = createGroupHandleRegistry({
      persistence,
      providerID,
      recovery: { identity, options },
      packages: {
        providerID,
        ownerDID: identity.id,
        sources: [],
        stores: [],
        async rotateAvailability() {},
        async cleanup() {
          return 'unsupported'
        },
      },
    })
    try {
      const groupID = `crypto-provider-${mode}`
      const { group } = await createGroup({ identity, groupID, ...options })
      await expect(registry.seed(group, { packageUse: null })).resolves.toEqual({
        groupID,
        incarnation: 1,
      })
      const access = await registry.access(groupID)
      const plaintext = new Uint8Array([1, 2, 3])
      const sendOptions = { aad: new Uint8Array(), intent: 'ephemeral' as const }
      for (const generation of [0, 1]) {
        await expect(access.seal(plaintext, sendOptions)).resolves.toMatchObject({
          epoch: 0,
          generation,
          ciphertext: expect.any(Uint8Array),
        })
      }
    } finally {
      await registry.dispose()
    }
  },
)

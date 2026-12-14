import { randomIdentity } from '@kokuin/token'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { createGroup } from '@kumiai/mls'
import { createGroupCrypto, simpleHandleAccess } from '@kumiai/mls-rpc'
import { createGroupPeer, HubActivationError } from '@kumiai/rpc'
import { afterEach, expect, test } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test('anchored crypto without an MLS lane fails before topic use', async () => {
  const identity = randomIdentity()
  const { group } = await createGroup({
    identity,
    groupID: 'crypto-only-anchor',
    now: Date.now,
    hub: {
      genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(31)).publicKey,
      initialControllerKey: null,
    },
  })
  const connection = wireFixture(cleanup).connect(identity)
  const topicCalls: Array<string> = []
  const peer = createGroupPeer({
    hub: {
      ...connection.adapter,
      subscribe: async (params) => {
        topicCalls.push(params.topicID)
        return connection.adapter.subscribe(params)
      },
    },
    logSource: 'loopback:crypto-only-anchor',
    crypto: createGroupCrypto({
      access: simpleHandleAccess({ handle: () => group, adopt: async () => {} }),
    }),
    localDID: identity.id,
    protocols: {},
    handlers: {},
  })
  cleanup.push(async () => {
    await peer.dispose()
    await peer.drained()
  })
  await expect(peer.resync()).rejects.toBeInstanceOf(HubActivationError)
  expect(topicCalls).toEqual([])
})

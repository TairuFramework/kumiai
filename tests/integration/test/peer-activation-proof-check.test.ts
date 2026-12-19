import { expect, test } from 'vitest'

import { cleanup } from './fixtures/activation-crash.js'
import type { Delivery } from './fixtures/activation-delivery.js'
import { deliveredLabels, recordDeliveries } from './fixtures/activation-delivery.js'
import { activationScenario } from './fixtures/activation-peer.js'

const settling = { timeout: 20_000 }

test.each(['ordinary', 'registry'] as const)(
  'a connected peer keeps receiving logged frames after one failed saved-proof lookup (%s)',
  async (variant) => {
    const deliveries: Array<Delivery> = []
    const lookups = { failing: false, failed: 0 }
    const f = await activationScenario({ variant, cleanup, durablePending: true })
    await f.creator.peer.resync()
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (adapter) => {
          const chain = adapter.chain
          if (chain == null) throw new Error('Missing chain capability')
          return {
            ...adapter,
            get connectionGate() {
              return adapter.connectionGate
            },
            get events() {
              return adapter.events
            },
            chain: {
              ...chain,
              info: async (request) => {
                if (lookups.failing && request.nodes != null) {
                  lookups.failed++
                  throw new Error('Lookup unavailable')
                }
                return await chain.info(request)
              },
            },
          }
        },
        params: (params) => ({
          ...params,
          handlers: {
            chat: {
              ...params.handlers.chat,
              'chat/posted': recordDeliveries({
                deliveries,
                invoke: (operation) => operation(),
              }),
            },
          },
        }),
      },
    })
    await bob.peer.resync()
    const post = async (label: string) => {
      await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label } })
      await expect.poll(async () => (await f.creator.outbox.list()).length, settling).toBe(0)
    }
    await post('before')
    await expect.poll(() => deliveredLabels(deliveries), settling).toEqual(['before'])
    await expect.poll(() => bob.pending.list(), settling).toEqual([])

    lookups.failing = true
    await bob.peer.retryAppDelivery()
    await expect.poll(() => lookups.failed, settling).toBeGreaterThan(0)
    lookups.failing = false

    await post('after')
    await expect.poll(() => deliveredLabels(deliveries), settling).toEqual(['before', 'after'])
  },
)

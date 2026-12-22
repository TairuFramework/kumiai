import type { AuthorizeHook } from '@kumiai/hub-server'
import { describe, expect, test } from 'vitest'

import { cleanup } from './fixtures/activation-crash.js'
import type { Delivery } from './fixtures/activation-delivery.js'
import {
  countDeliveries,
  deliveredLabels,
  recordDeliveries,
} from './fixtures/activation-delivery.js'
import type { ActivationVariant } from './fixtures/activation-peer.js'
import { activationScenario } from './fixtures/activation-peer.js'

const settling = { timeout: 20_000 }

type StartupParams = {
  variant: ActivationVariant
  unanchored?: boolean
  authorize?: AuthorizeHook
}

async function startupScenario({ variant, unanchored = false, authorize }: StartupParams) {
  const deliveries: Array<Delivery> = []
  const startup = { refusing: true, proofsFail: false, failedProofs: 0, onConstruct: () => {} }
  const f = await activationScenario({
    variant,
    unanchored,
    authorize,
    cleanup,
    durablePending: true,
  })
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
            prove: async (request) => {
              if (startup.proofsFail) {
                startup.failedProofs++
                throw new Error('Proof unavailable')
              }
              return chain.prove(request)
            },
          },
        }
      },
      params: (params) => {
        startup.onConstruct()
        return {
          ...params,
          handlers: {
            chat: {
              ...params.handlers.chat,
              'chat/posted': recordDeliveries({
                deliveries,
                invoke: async (operation) => {
                  if (startup.refusing) throw new Error('Handler unavailable')
                  await operation()
                },
              }),
            },
          },
        }
      },
    },
  })
  await bob.peer.resync()
  const post = async (label: string) => {
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label } })
    await expect.poll(async () => (await f.creator.outbox.list()).length, settling).toBe(0)
  }
  return {
    ...f,
    bob,
    deliveries,
    startup,
    post,
    stopWithRestoredRecord: async () => {
      await post('restored')
      await expect.poll(async () => (await bob.pending.list()).length, settling).toBe(1)
      await bob.close()
      expect(deliveries).toEqual([])
      startup.refusing = false
    },
  }
}

describe('startup delivery without a host trigger', () => {
  test.each([
    { variant: 'ordinary', unanchored: true, authorize: () => true },
    { variant: 'registry', unanchored: true, authorize: () => true },
    { variant: 'ordinary', unanchored: false },
    { variant: 'registry', unanchored: false },
  ] as const)('restored records drain (%o)', async (params) => {
    const f = await startupScenario(params)
    await f.stopWithRestoredRecord()
    await f.bob.restart({ resync: false })
    await expect.poll(() => deliveredLabels(f.deliveries), settling).toEqual(['restored'])
    await expect.poll(() => f.bob.pending.list(), settling).toEqual([])
    expect(f.deliveries).toHaveLength(1)
  })

  test.each([
    { variant: 'ordinary', unanchored: true, authorize: () => true },
    { variant: 'registry', unanchored: true, authorize: () => true },
    { variant: 'ordinary', unanchored: false },
    { variant: 'registry', unanchored: false },
  ] as const)('frames published while the peer was closed arrive (%o)', async (params) => {
    const f = await startupScenario(params)
    f.startup.refusing = false
    await f.bob.close()
    await f.post('while-closed')
    await f.bob.restart({ resync: false })
    await expect.poll(() => deliveredLabels(f.deliveries), settling).toEqual(['while-closed'])
  })

  test.each(['ordinary', 'registry'] as const)(
    'delivery waits for a later check when the startup check fails (%s)',
    async (variant) => {
      const f = await startupScenario({ variant })
      await f.stopWithRestoredRecord()
      await f.post('while-closed')
      f.startup.proofsFail = true
      await f.bob.restart({ resync: false })
      await expect.poll(() => f.startup.failedProofs, settling).toBeGreaterThanOrEqual(2)
      expect(f.deliveries).toEqual([])
      f.startup.proofsFail = false
      await expect
        .poll(() => deliveredLabels(f.deliveries), settling)
        .toEqual(['restored', 'while-closed'])
    },
  )

  test.each(['ordinary', 'registry'] as const)(
    'delivery follows the first connection of a peer that starts offline (%s)',
    async (variant) => {
      const f = await startupScenario({ variant })
      await f.stopWithRestoredRecord()
      let disconnecting: Promise<void> | undefined
      f.startup.onConstruct = () => {
        disconnecting = f.bob.connection.goOffline()
      }
      await f.bob.restart({ resync: false })
      await disconnecting
      expect(f.deliveries).toEqual([])
      await f.bob.connection.goOnline()
      await expect.poll(() => deliveredLabels(f.deliveries), settling).toEqual(['restored'])
    },
  )
})

test.each(['ordinary', 'registry'] as const)(
  'a started peer receives a frame published while it was offline once it reconnects (%s)',
  async (variant) => {
    const f = await startupScenario({ variant })
    f.startup.refusing = false
    await f.post('online')
    await expect.poll(() => deliveredLabels(f.deliveries), settling).toEqual(['online'])
    await expect.poll(() => f.bob.pending.list(), settling).toEqual([])
    await f.bob.connection.goOffline()
    await f.post('while-offline')
    expect(deliveredLabels(f.deliveries)).toEqual(['online'])
    await f.bob.connection.goOnline()
    await expect
      .poll(() => deliveredLabels(f.deliveries), settling)
      .toEqual(['online', 'while-offline'])
    await expect.poll(() => f.bob.pending.list(), settling).toEqual([])
    await f.post('after')
    await expect
      .poll(() => deliveredLabels(f.deliveries), settling)
      .toEqual(['online', 'while-offline', 'after'])
    await expect.poll(() => f.bob.pending.list(), settling).toEqual([])
    expect(countDeliveries({ deliveries: f.deliveries, label: 'while-offline' })).toEqual({
      calls: 1,
      frames: 1,
    })
  },
)

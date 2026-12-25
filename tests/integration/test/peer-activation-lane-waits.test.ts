import { HubActivationError } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { cleanup } from './fixtures/activation-crash.js'
import { activationScenario } from './fixtures/activation-peer.js'

test.each(['ordinary', 'registry'] as const)(
  'a handler that sends during a reconciliation is refused at once and frees the lane (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    let reply: (() => Promise<void>) | undefined
    const outcomes: Array<unknown> = []
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => ({
          ...hub,
          chain: hub.chain,
          connectionGate: hub.connectionGate,
          events: hub.events,
          receive: (request) => {
            const subscription = hub.receive(request)
            return {
              ...subscription,
              [Symbol.asyncIterator]: () => {
                const iterator = subscription[Symbol.asyncIterator]()
                return {
                  next: async () => {
                    while (true) {
                      const result = await iterator.next()
                      if (result.done) return result
                    }
                  },
                  return: iterator.return?.bind(iterator),
                }
              },
            }
          },
        }),
        params: (params) => ({
          ...params,
          handlers: {
            chat: {
              'chat/changed': () => {},
              'chat/posted': async () => {
                await reply?.().then(
                  () => outcomes.push('sent'),
                  (error: unknown) => outcomes.push(error),
                )
              },
              'chat/double': () => ({}),
            },
          },
        }),
      },
    })
    await bob.peer.resync()
    const epoch = bob.crypto.epoch()
    reply = () => bob.peer.protocol('chat').dispatch('chat/changed', { data: { reply: true } })
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { sent: true } })
    await vi.waitFor(async () => expect(await f.creator.outbox.list()).toEqual([]), 20_000)
    await f.prepareAdmission({ member: f.creator })
    const reconciled = bob.peer.reconcileAdoptions()
    await expect(
      Promise.race([
        reconciled.then(() => 'reconciled'),
        new Promise((resolve) => setTimeout(() => resolve('held'), 5000)),
      ]),
    ).resolves.toBe('reconciled')
    expect(bob.crypto.epoch()).toBe(epoch + 1)
    expect(outcomes).toEqual([expect.any(HubActivationError)])
  },
)

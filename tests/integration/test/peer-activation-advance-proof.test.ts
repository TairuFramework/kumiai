import { expect, test } from 'vitest'

import { advance, cleanup } from './fixtures/activation-crash.js'
import { activationScenario } from './fixtures/activation-peer.js'

const settling = { timeout: 20_000 }

const cases = (['ordinary', 'registry'] as const).flatMap((variant) =>
  (['incoming', 'own'] as const).flatMap((commit) =>
    (['prove', 'lookup'] as const).flatMap((request) =>
      (['durable', 'transient'] as const).map((pending) => ({ variant, commit, request, pending })),
    ),
  ),
)

test.each(cases)(
  'a connected peer proves its new epoch again after the $request of its $commit commit fails once ($variant, $pending)',
  async ({ variant, commit, request: faulty, pending }) => {
    const delivered = new Set<string>()
    const fault = { armedAt: -1, failed: 0 }
    let disconnects = 0
    let epoch = () => -1
    const failOnce = (request: 'prove' | 'lookup') => {
      if (request !== faulty || fault.armedAt < 0 || fault.failed > 0) return
      if (epoch() <= fault.armedAt) return
      fault.failed++
      throw new Error('Request unavailable')
    }
    const f = await activationScenario({ variant, cleanup, durablePending: pending === 'durable' })
    await f.creator.peer.resync()
    const bob = await f.invite({
      member: f.creator,
      permission: 'admin',
      hooks: {
        hub: (adapter) => {
          const chain = adapter.chain
          if (chain == null) throw new Error('Missing chain capability')
          adapter.events?.on('status', (event) => {
            if (event.type === 'disconnected') disconnects++
          })
          return {
            ...adapter,
            chain: {
              get audience() {
                return chain.audience
              },
              register: chain.register,
              bind: chain.bind,
              control: chain.control,
              info: async (request) => {
                if (request.nodes != null) failOnce('lookup')
                return await chain.info(request)
              },
              prove: async (request) => {
                failOnce('prove')
                return await chain.prove(request)
              },
            },
          }
        },
        params: (params) => ({
          ...params,
          handlers: {
            chat: {
              ...params.handlers.chat,
              'chat/posted': ({ data }) => {
                if (typeof data.label !== 'string') throw new Error('Missing label')
                delivered.add(data.label)
              },
            },
          },
        }),
      },
    })
    epoch = () => bob.crypto.epoch()
    await bob.peer.resync()
    const post = async (label: string) => {
      await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label } })
      await expect.poll(async () => (await f.creator.outbox.list()).length, settling).toBe(0)
    }
    await post('before')
    await expect.poll(() => [...delivered], settling).toEqual(['before'])
    await expect.poll(() => bob.pending.list(), settling).toEqual([])

    fault.armedAt = bob.crypto.epoch()
    if (commit === 'own') await expect(advance(bob)).rejects.toThrow('Request unavailable')
    else await advance(f.creator)
    await expect.poll(() => fault.failed, settling).toBe(1)
    const installed = fault.armedAt + 1
    const proved = async () => (await bob.stores.stores.anchorStore.load())?.proved?.epoch
    await expect.poll(proved, settling).toBe(installed)
    await expect.poll(() => f.creator.crypto.epoch(), settling).toBe(installed)
    await post('after')
    await expect.poll(() => [...delivered], settling).toEqual(['before', 'after'])
    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'reply' } })
    await expect.poll(async () => (await bob.outbox.list()).length, settling).toBe(0)
    await expect.poll(() => bob.journal.get(), settling).toBeNull()
    expect(disconnects).toBe(0)
    expect(fault.failed).toBe(1)
  },
)

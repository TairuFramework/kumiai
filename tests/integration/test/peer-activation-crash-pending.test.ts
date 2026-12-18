import { describe, expect, test } from 'vitest'

import { cleanup, expectRecovered, ProcessCrash } from './fixtures/activation-crash.js'
import type { Delivery } from './fixtures/activation-delivery.js'
import {
  countDeliveries,
  deliveredLabels,
  recordDeliveries,
} from './fixtures/activation-delivery.js'
import { activationScenario } from './fixtures/activation-peer.js'

type DrainBoundary = 'handler' | 'pending.complete' | 'cursor.save'

const replayedAfter = new Set(['handler landed', 'pending.complete before'])

for (const boundary of ['handler', 'pending.complete', 'cursor.save'] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`restored pending ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'restored records drain once in order across a second crash (%s)',
        async (variant) => {
          const crash = new ProcessCrash<DrainBoundary>({ boundary, timing })
          const deliveries: Array<Delivery> = []
          let refusing = true
          const f = await activationScenario({ variant, cleanup, durablePending: true })
          await f.creator.peer.resync()
          const bob = await f.invite({
            member: f.creator,
            hooks: {
              crypto: (crypto) => {
                const pending = crypto.pending
                if (pending == null) throw new Error('Missing durable pending port')
                return {
                  ...crypto,
                  pending: {
                    ...pending,
                    complete: (id) => crash.invoke('pending.complete', () => pending.complete(id)),
                  },
                }
              },
              params: (params) => {
                const store = params.appCursorStore
                if (store == null) throw new Error('Missing cursor store')
                return {
                  ...params,
                  appCursorStore: {
                    ...store,
                    save: (request) => crash.invoke('cursor.save', () => store.save(request)),
                  },
                  handlers: {
                    chat: {
                      ...params.handlers.chat,
                      'chat/posted': recordDeliveries({
                        deliveries,
                        invoke: async (operation) => {
                          if (refusing) throw new Error('Handler unavailable')
                          await crash.invoke('handler', operation)
                        },
                      }),
                    },
                  },
                }
              },
            },
          })
          await bob.peer.resync()
          const proved = (await bob.stores.stores.anchorStore.load())?.proved
          if (proved == null) throw new Error('Missing member proof')
          const post = (label: string) =>
            f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label } })
          const labels = ['first', 'second', 'third']
          for (const label of labels) await post(label)
          await expect
            .poll(async () => (await bob.pending.list()).length, { timeout: 20_000 })
            .toBe(labels.length)
          await bob.close()
          expect(deliveries).toEqual([])
          refusing = false
          crash.arm()
          await bob.restart({ resync: false })
          await crash.crashed
          await bob.close()
          const remaining = (await bob.pending.list()).length
          if (boundary === 'cursor.save') expect(remaining).toBeLessThan(labels.length)
          else
            expect(remaining).toBe(
              labels.length - Number(boundary === 'pending.complete' && timing === 'landed'),
            )
          crash.revive()
          await bob.restart()
          await post('after')
          await expect
            .poll(() => deliveredLabels(deliveries), { timeout: 20_000 })
            .toEqual([...labels, 'after'])
          await expect.poll(() => bob.pending.list(), { timeout: 20_000 }).toEqual([])
          const replayed = replayedAfter.has(`${boundary} ${timing}`) ? 'first' : undefined
          for (const label of deliveredLabels(deliveries))
            expect(countDeliveries({ deliveries, label })).toEqual({
              calls: label === replayed ? 2 : 1,
              frames: 1,
            })
          await expectRecovered({ member: bob, ...proved })
          const settled = deliveries.length
          await bob.restart()
          await post('final')
          await expect
            .poll(() => deliveredLabels(deliveries), { timeout: 20_000 })
            .toEqual([...labels, 'after', 'final'])
          expect(deliveries).toHaveLength(settled + 1)
        },
      )
    })
  }
}

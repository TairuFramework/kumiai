import { buildRemoveCommit } from '@kumiai/mls-rpc'
import { describe, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { cleanup, expectRecovered, ProcessCrash } from './fixtures/activation-crash.js'
import type { Delivery } from './fixtures/activation-delivery.js'
import {
  countDeliveries,
  deliveredLabels,
  recordDeliveries,
} from './fixtures/activation-delivery.js'
import { activationScenario } from './fixtures/activation-peer.js'

type SenderBoundary = 'outbox.accept' | 'outbox.attempt' | 'app.publish' | 'outbox.remove'

for (const phase of ['live', 'restored'] as const) {
  for (const boundary of [
    ...(phase === 'live' ? (['outbox.accept'] as const) : []),
    'outbox.attempt',
    'app.publish',
    'outbox.remove',
  ] as const) {
    for (const timing of ['before', 'landed'] as const) {
      describe(`${phase} sender ${boundary} ${timing}`, () => {
        test.each(['ordinary', 'registry'] as const)(
          'an accepted app entry survives a sender crash and drains in order (%s)',
          async (variant) => {
            const crash = new ProcessCrash<SenderBoundary>({ boundary, timing })
            const deliveries: Array<Delivery> = []
            let offline = false
            const f = await activationScenario({
              variant,
              cleanup,
              durablePending: true,
              creatorHooks: {
                hub: (hub) => ({
                  ...hub,
                  chain: hub.chain,
                  events: hub.events,
                  info: hub.info?.bind(hub),
                  connectionGate: hub.connectionGate,
                  publish: async (request) => {
                    if (request.transition != null || request.retain !== 'log')
                      return hub.publish(request)
                    if (offline) throw new Error('Hub unreachable')
                    return crash.invoke('app.publish', async () => hub.publish(request))
                  },
                }),
                params: (params) => {
                  const outbox = params.appOutbox
                  return {
                    ...params,
                    appOutbox: {
                      ...outbox,
                      put: (entry) =>
                        crash.invoke(
                          entry.lastAttempt == null ? 'outbox.accept' : 'outbox.attempt',
                          () => outbox.put(entry),
                        ),
                      remove: (seq) => crash.invoke('outbox.remove', () => outbox.remove(seq)),
                    },
                  }
                },
              },
            })
            await f.creator.peer.resync()
            const bob = await f.invite({
              member: f.creator,
              hooks: {
                params: (params) => ({
                  ...params,
                  handlers: {
                    chat: {
                      ...params.handlers.chat,
                      'chat/posted': recordDeliveries({ deliveries }),
                    },
                  },
                }),
              },
            })
            await bob.peer.resync()
            const proved = (await f.creator.stores.stores.anchorStore.load())?.proved
            if (proved == null) throw new Error('Missing sender proof')
            const post = (label: string) =>
              f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label } })
            const labels = phase === 'live' ? ['first'] : ['first', 'second', 'third']
            offline = phase === 'restored'
            if (phase === 'live') crash.arm()
            for (const label of labels) {
              const dispatched = post(label)
              if (boundary === 'outbox.accept') await expect(dispatched).rejects.toThrow()
              else await dispatched
            }
            if (phase === 'restored') {
              await f.creator.close()
              expect(await f.creator.outbox.list()).toHaveLength(labels.length)
              offline = false
              crash.arm()
              await f.creator.restart({ resync: false })
            }
            await crash.crashed
            await f.creator.close()
            const accepted = boundary !== 'outbox.accept' || timing === 'landed'
            const removed = boundary === 'outbox.remove' && timing === 'landed'
            const queued = await f.creator.outbox.list()
            expect(queued).toHaveLength(accepted ? labels.length - Number(removed) : 0)
            if (boundary === 'outbox.attempt')
              expect(queued[0]?.lastAttempt != null).toBe(timing === 'landed')
            crash.revive()
            await f.creator.restart()
            await post('after')
            await expect
              .poll(() => deliveredLabels(deliveries), { timeout: 20_000 })
              .toEqual([...(accepted ? labels : []), 'after'])
            await expect.poll(() => f.creator.outbox.list(), { timeout: 20_000 }).toEqual([])
            await expect.poll(() => bob.pending.list(), { timeout: 20_000 }).toEqual([])
            const resealed = new Set(
              boundary === 'outbox.remove'
                ? labels.slice(Number(removed))
                : boundary === 'app.publish' && timing === 'landed'
                  ? labels.slice(0, 1)
                  : [],
            )
            for (const label of deliveredLabels(deliveries)) {
              const { calls, frames } = countDeliveries({ deliveries, label })
              expect(calls).toBe(frames)
              expect(frames).toBeLessThanOrEqual(resealed.has(label) ? 2 : 1)
            }
            await expectRecovered({ member: f.creator, ...proved })
            await expectRecovered({ member: bob, ...proved })
          },
        )
      })
    }
  }
}

for (const boundary of ['topic.bind', 'topic.subscribe'] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`rotated segment ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'a crash while preparing the next app topic loses no queued entry (%s)',
        async (variant) => {
          const crash = new ProcessCrash<typeof boundary>({ boundary, timing })
          const deliveries: Array<Delivery> = []
          const subscribed = new Set<string>()
          let rotating = false
          let queued: Promise<void> | undefined
          let post = async (_label: string): Promise<void> => {}
          const reach = async <TResult>(
            at: typeof boundary,
            operation: () => Promise<TResult>,
          ): Promise<TResult> => {
            if (rotating && at === boundary) {
              queued ??= post('held')
              await queued
            }
            return crash.invoke(at, operation)
          }
          const f = await activationScenario({
            variant,
            cleanup,
            approveController: true,
            durablePending: true,
            creatorHooks: {
              hub: (hub) => {
                const chain = hub.chain
                if (chain == null) throw new Error('Missing chain')
                return {
                  ...hub,
                  chain: {
                    ...chain,
                    bind: (request) => reach('topic.bind', () => chain.bind(request)),
                  },
                  subscribe: async (request) => {
                    if (!rotating) subscribed.add(request.topicID)
                    return subscribed.has(request.topicID)
                      ? hub.subscribe(request)
                      : reach('topic.subscribe', async () => hub.subscribe(request))
                  },
                }
              },
            },
          })
          post = (label) =>
            f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label } })
          await f.creator.peer.resync()
          const bob = await f.invite({
            member: f.creator,
            hooks: {
              params: (params) => ({
                ...params,
                handlers: {
                  chat: {
                    ...params.handlers.chat,
                    'chat/posted': recordDeliveries({ deliveries }),
                  },
                },
              }),
            },
          })
          await bob.peer.resync()
          const carol = await f.invite({ member: f.creator })
          await carol.peer.resync()
          await carol.close()
          await bob.close()
          const parent = (await f.creator.stores.stores.anchorStore.load())?.proved
          if (parent == null) throw new Error('Missing parent proof')
          const anchorEpoch = f.creator.peer.anchorEpoch()
          rotating = true
          crash.arm()
          await f.creator.peer
            .commit({
              build: buildRemoveCommit({
                identity: f.creator.identity,
                access: f.creator.access,
                memberDID: carol.identity.id,
                prepare: async () => ({
                  ledgerEntries: [],
                  options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
                }),
              }),
            })
            .catch(() => {})
          await crash.crashed
          await f.creator.close()
          expect(await f.creator.outbox.list()).toHaveLength(1)
          crash.revive()
          await f.creator.restart()
          expect(f.creator.peer.anchorEpoch()).toBeGreaterThan(anchorEpoch)
          await bob.restart()
          await post('after')
          await expect
            .poll(() => deliveries.map(({ label }) => label), { timeout: 20_000 })
            .toEqual(['held', 'after'])
          await expect.poll(() => f.creator.outbox.list(), { timeout: 20_000 }).toEqual([])
          await expect.poll(() => bob.pending.list(), { timeout: 20_000 }).toEqual([])
          const proved = (await f.creator.stores.stores.anchorStore.load())?.proved
          if (proved == null) throw new Error('Missing child proof')
          expect(proved.epoch).toBe(parent.epoch + 1)
          await expectRecovered({ member: f.creator, ...proved })
          await expectRecovered({ member: bob, ...proved })
        },
      )
    })
  }
}

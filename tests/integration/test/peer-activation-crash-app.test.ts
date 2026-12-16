import { buildRemoveCommit } from '@kumiai/mls-rpc'
import { AppFrameStorageError } from '@kumiai/rpc'
import { describe, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { advance, CommitBoundaryFault, CommitFault, cleanup } from './fixtures/activation-crash.js'
import { activationScenario } from './fixtures/activation-peer.js'

for (const boundary of ['app.open', 'cursor.save', 'pending.complete'] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'app and cursor write faults preserve proof and delivery recovery (%s)',
        async (variant) => {
          const fault = new CommitFault({ boundary, timing })
          const guarded = new Set<string>()
          let pendingCompletedBeforeGuard = 0
          let published = Promise.withResolvers<void>()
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
                  const result = await hub.publish(request)
                  if (request.transition == null && request.retain === 'log') published.resolve()
                  return result
                },
              }),
            },
          })
          await f.creator.peer.resync()
          const bob = await f.invite({
            member: f.creator,
            hooks: {
              hub: (hub) => ({
                ...hub,
                chain: hub.chain,
                events: hub.events,
                info: hub.info?.bind(hub),
                connectionGate: hub.connectionGate,
                subscribe: async (request) => {
                  await hub.subscribe(request)
                  if (request.requireBound != null) guarded.add(request.topicID)
                },
              }),
              crypto: (crypto) => {
                const pending = crypto.pending
                if (pending == null) throw new Error('Missing durable pending port')
                return {
                  ...crypto,
                  unwrap: async (request) => {
                    try {
                      return await fault.invoke('app.open', async () => crypto.unwrap(request))
                    } catch (cause) {
                      if (cause instanceof CommitBoundaryFault)
                        throw new AppFrameStorageError('App open persistence failed', { cause })
                      throw cause
                    }
                  },
                  pending: {
                    ...pending,
                    complete: async (id) => {
                      const record = (await pending.list()).find((record) => record.frame.id === id)
                      if (record != null && !guarded.has(record.frame.topicID))
                        pendingCompletedBeforeGuard++
                      await fault.invoke('pending.complete', () => pending.complete(id))
                    },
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
                    save: (request) => fault.invoke('cursor.save', () => store.save(request)),
                  },
                }
              },
            },
          })
          await bob.peer.resync()
          const savedProof = (await bob.stores.stores.anchorStore.load())?.proved
          if (savedProof == null) throw new Error('Missing member proof')
          await f.creator.peer.resync()
          fault.arm()
          await f.creator.peer
            .protocol('chat')
            .dispatch('chat/posted', { data: { label: 'crash-delivery' } })
          await published.promise
          await expect.poll(() => fault.hits).toBeGreaterThan(0)
          await bob.close()
          const slot = await bob.stores.stores.anchorStore.load()
          if (slot == null) throw new Error('Missing durable slot')
          expect(slot.proved).toEqual(savedProof)
          fault.disarm()
          guarded.clear()
          await bob.restart()
          await bob.peer.retryAppDelivery()
          await expect
            .poll(
              () =>
                bob.plaintexts.filter(
                  (value) =>
                    value != null &&
                    typeof value === 'object' &&
                    'label' in value &&
                    value.label === 'crash-delivery',
                ).length,
            )
            .toBeGreaterThanOrEqual(1)
          await expect.poll(() => bob.pending.list()).toEqual([])
          expect(pendingCompletedBeforeGuard).toBe(0)
          await bob.close()
          await advance(f.creator)
          published = Promise.withResolvers<void>()
          await f.creator.peer
            .protocol('chat')
            .dispatch('chat/posted', { data: { label: 'child-delivery' } })
          await published.promise
          const uncoveredDeliveredFrames = bob.plaintexts.filter(
            (value) =>
              value != null &&
              typeof value === 'object' &&
              'label' in value &&
              value.label === 'child-delivery',
          )
          expect(uncoveredDeliveredFrames).toEqual([])
          await bob.restart()
          await bob.peer.retryAppDelivery()
          await expect
            .poll(() =>
              bob.plaintexts.filter(
                (value) =>
                  value != null &&
                  typeof value === 'object' &&
                  'label' in value &&
                  value.label === 'child-delivery',
              ),
            )
            .toHaveLength(1)
          expect((await bob.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
            (await f.creator.stores.stores.anchorStore.load())?.proved?.nodeID,
          )
        },
      )
    })
  }
}

for (const boundary of ['slot.pending', 'slot.capture', 'slot.keep'] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'app and cursor write faults preserve proof and delivery recovery (%s)',
        async (variant) => {
          const fault = new CommitFault({ boundary, timing })
          let parentAnchorEpoch = -1
          const f = await activationScenario({
            variant,
            cleanup,
            creatorHooks: {
              params: (params) => {
                const store = params.anchorStore
                if (store == null) throw new Error('Missing anchor store')
                return {
                  ...params,
                  anchorStore: {
                    ...store,
                    save: (slot) => {
                      const selected =
                        slot.pending != null
                          ? 'slot.pending'
                          : slot.anchor.epoch > parentAnchorEpoch
                            ? 'slot.capture'
                            : 'slot.keep'
                      return fault.invoke(selected, () => store.save(slot))
                    },
                  },
                }
              },
            },
          })
          await f.creator.peer.resync()
          const bob = await f.invite({ member: f.creator })
          await bob.peer.resync()
          await bob.close()
          const parent = await f.creator.stores.stores.anchorStore.load()
          if (parent?.proved == null) throw new Error('Missing saved proof')
          const savedProof = parent.proved
          parentAnchorEpoch = parent.anchor.epoch
          fault.arm()
          const operation =
            boundary === 'slot.capture'
              ? f.creator.peer.commit({
                  build: buildRemoveCommit({
                    access: f.creator.access,
                    memberDID: bob.identity.id,
                    prepare: async () => ({
                      ledgerEntries: [],
                      options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
                    }),
                  }),
                })
              : advance(f.creator)
          await expect(operation).rejects.toBeInstanceOf(CommitBoundaryFault)
          expect(fault.hits).toBeGreaterThan(0)
          await f.creator.close()
          const slot = await f.creator.stores.stores.anchorStore.load()
          if (slot == null) throw new Error('Missing durable slot')
          expect(slot.proved).toEqual(savedProof)
          fault.disarm()
          await f.creator.restart()
          expect(await f.creator.journal.get()).toBeNull()
          expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
            savedProof.epoch + 1,
          )
        },
      )
    })
  }
}

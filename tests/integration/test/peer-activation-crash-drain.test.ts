import { setImmediate } from 'node:timers/promises'
import { buildRemoveCommit } from '@kumiai/mls-rpc'
import { describe, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { cleanup } from './fixtures/activation-crash.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

for (const held of [
  'signer',
  'store',
  'hub',
  'proof',
  'replay',
  'info',
  'status',
  'callback',
] as const) {
  describe(`drain held ${held}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'started work remains drainable after disposal and late replies (%s)',
      async (variant) => {
        const entered = Promise.withResolvers<void>()
        const released = Promise.withResolvers<void>()
        let active = false
        let disposed = false
        let prematureJournalClear = false
        const lateSends: Array<string> = []
        const hold = async <TResult>(
          kind: typeof held,
          operation: () => Promise<TResult>,
        ): Promise<TResult> => {
          const result = await operation()
          if (active && kind === held) {
            entered.resolve()
            await released.promise
          }
          return result
        }
        cleanup.push(async () => {
          released.resolve()
        })
        const f = await activationScenario({
          variant,
          cleanup,
          approveController: true,
          creatorHooks: {
            hub: (adapter) => {
              const hub = withholdLiveCommitTraffic(adapter)
              const chain = hub.chain
              if (chain == null) throw new Error('Missing held chain')
              return {
                ...hub,
                chain: {
                  ...chain,
                  info: (request) => {
                    if (active && held === 'callback')
                      throw new Error('Trigger tracked error callback')
                    return hold(request.nodes == null ? 'info' : 'status', () =>
                      chain.info(request),
                    )
                  },
                  prove: (request) => hold('proof', () => chain.prove(request)),
                  control: async (request) => {
                    if (disposed) lateSends.push('control')
                    return chain.control(request)
                  },
                },
                publish: (request) => {
                  if (disposed) lateSends.push('publish')
                  return hold('hub', () => hub.publish(request))
                },
              }
            },
            params: (params) => {
              const journal = params.journal
              const signer = params.controllerSigner
              if (journal == null || signer == null) throw new Error('Missing drain stores')
              return {
                ...params,
                controllerSigner: {
                  ...signer,
                  signController: (request) => hold('signer', () => signer.signController(request)),
                },
                onError: async (event) => {
                  params.onError?.(event)
                  await hold('callback', async () => {})
                },
                journal: {
                  ...journal,
                  put: (entry) => hold('store', () => journal.put(entry)),
                  markAccepted: (request) => hold('replay', () => journal.markAccepted(request)),
                  clear: async (publishID) => {
                    if (disposed) prematureJournalClear = true
                    await journal.clear(publishID)
                  },
                },
              }
            },
          },
        })
        cleanup.push(async () => {
          released.resolve()
        })
        await f.creator.peer.resync()
        const bob = await f.invite({ member: f.creator })
        await bob.peer.resync()
        await bob.close()
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            return (await f.creator.obligations.list()).length
          })
          .toBe(0)
        const parent = (await f.creator.stores.stores.anchorStore.load())?.proved
        if (parent == null) throw new Error('Missing parent')
        active = true
        const operation =
          held === 'callback'
            ? Promise.resolve(f.creator.peer.reauthorize())
            : f.creator.peer
                .commit({
                  build: async () => {
                    return buildRemoveCommit({
                      identity: f.creator.identity,
                      access: f.creator.access,
                      memberDID: bob.identity.id,
                      prepare: async () => ({
                        ledgerEntries: [],
                        options: {
                          serializeJournal: ({ result }) => encodeJournal(result.newGroup),
                        },
                      }),
                    })()
                  },
                })
                .catch(() => {})
        await entered.promise
        disposed = true
        await f.creator.peer.dispose()
        let drainedSettledWhileHeld = false
        const draining = f.creator.peer.drained().then(() => {
          drainedSettledWhileHeld = true
        })
        await setImmediate()
        expect(drainedSettledWhileHeld).toBe(false)
        released.resolve()
        await operation
        await draining
        expect(lateSends).toEqual([])
        expect(prematureJournalClear).toBe(false)
        active = false
        disposed = false
        await f.creator.restart()
        expect(await f.creator.journal.get()).toBeNull()
      },
    )
  })
}

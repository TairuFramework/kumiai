import { decodeHubStatement, decodeSignedHubStatement } from '@kumiai/hub-chain'
import type { SerializedGroupState } from '@kumiai/mls'
import { RollbackSuspectedError } from '@kumiai/rpc'
import { describe, expect, test } from 'vitest'

import { advance, cleanup } from './fixtures/activation-crash.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

for (const trigger of ['startup', 'reconnect', 'backup'] as const) {
  describe(`rollback ${trigger}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'rollback checks precede reproof without controller duties (%s)',
      async (variant) => {
        let rolledBack = false
        let proveCalls = 0
        const proofCalls: Array<unknown> = []
        let missingNode: string | undefined
        const f = await activationScenario({
          variant,
          cleanup,
          approveController: true,
          creatorHooks: {
            hub: (adapter) => {
              const hub = withholdLiveCommitTraffic(adapter)
              const chain = hub.chain
              if (chain == null) throw new Error('Missing rollback chain')
              return {
                ...hub,
                chain: {
                  ...chain,
                  prove: async (request) => {
                    if (rolledBack) {
                      proveCalls++
                      proofCalls.push(
                        decodeHubStatement(decodeSignedHubStatement(request.proof).statement),
                      )
                    }
                    return chain.prove(request)
                  },
                  info: async (request) => {
                    const result = await chain.info(request)
                    if (!rolledBack) return result
                    return {
                      ...result,
                      ...(result.nodes == null
                        ? {}
                        : {
                            nodes: result.nodes.map((node) =>
                              node.nodeID === missingNode
                                ? { ...node, state: null, adoptedChild: null, head: null }
                                : node,
                            ),
                          }),
                    }
                  },
                },
              }
            },
          },
        })
        await f.creator.peer.resync()
        let older: SerializedGroupState | undefined
        while (f.creator.crypto.epoch() < 8) {
          await advance(f.creator)
          await expect
            .poll(async () => {
              await f.creator.peer.reconcileAdoptions()
              return (await f.creator.obligations.list()).length
            })
            .toBe(0)
          if (f.creator.crypto.epoch() === 3) older = await f.creator.snapshot()
        }
        if (older == null) throw new Error('Missing epoch three backup')
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            return (await f.creator.obligations.list()).length
          })
          .toBe(0)
        const saved = await f.creator.stores.stores.anchorStore.load()
        if (saved?.proved == null) throw new Error('Missing saved epoch eight')
        expect(saved.proved.epoch).toBe(8)
        missingNode = saved.proved.nodeID
        await f.creator.close()
        rolledBack = true
        await f.creator.restart({ snapshot: older, resync: false })
        if (trigger === 'reconnect') {
          await f.creator.connection.goOffline()
          await f.creator.connection.goOnline()
        }
        const error = await f.creator.peer.resync().then(
          () => null,
          (error: unknown) => error,
        )
        expect(error).toBeInstanceOf(RollbackSuspectedError)
        expect(proveCalls).toBe(0)
        expect(proofCalls).toEqual([])
        const loaded = await f.creator.stores.stores.anchorStore.load()
        if (loaded?.proved == null) throw new Error('Missing retained proof')
        expect(loaded.proved.epoch).toBe(8)
        expect(loaded.proved).toEqual(saved.proved)
        expect(await f.creator.obligations.list()).toEqual([])
        expect(await f.creator.journal.get()).toBeNull()
        await f.creator.close()
        await f.creator.restart({ snapshot: older, resync: false })
        await expect(f.creator.peer.resync()).rejects.toBeInstanceOf(RollbackSuspectedError)
        expect(proveCalls).toBe(0)
        expect(proofCalls).toEqual([])
        expect((await f.creator.stores.stores.anchorStore.load())?.proved).toEqual(saved.proved)
      },
    )
  })
}

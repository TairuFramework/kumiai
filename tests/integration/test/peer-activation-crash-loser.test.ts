import {
  decodeHubStatement,
  decodeSignedHubStatement,
  encodeSignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { buildRemoveCommit } from '@kumiai/mls-rpc'
import { fromB64U, toB64U } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import {
  advance,
  CommitBoundaryFault,
  cleanup,
  expectRecovered,
  ProcessCrash,
} from './fixtures/activation-crash.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

type LoserBoundary =
  | 'journal.clear'
  | 'duty.clear'
  | 'winner.prove'
  | 'winner.save'
  | 'winner.cursor'

for (const caller of ['normal', 'replay', 'refused replay'] as const) {
  for (const boundary of [
    'journal.clear',
    'duty.clear',
    'winner.prove',
    'winner.save',
    'winner.cursor',
  ] as const) {
    for (const timing of ['before', 'landed'] as const) {
      describe(`losing ${caller} ${boundary} ${timing}`, () => {
        test.each(['ordinary', 'registry'] as const)(
          'a crash while rolling back a losing commit converges on the winner (%s)',
          async (variant) => {
            const crash = new ProcessCrash<LoserBoundary>({ boundary, timing })
            let publishing: 'open' | 'race' | 'refuse' = 'open'
            let winnerNodeID: string | undefined
            let win = async (): Promise<void> => {}
            const f = await activationScenario({
              variant,
              cleanup,
              approveController: true,
              creatorHooks: {
                hub: (adapter) => {
                  const hub = withholdLiveCommitTraffic(adapter)
                  const chain = hub.chain
                  if (chain == null) throw new Error('Missing chain')
                  return {
                    ...hub,
                    chain: {
                      ...chain,
                      prove: (request) => {
                        const proof = decodeHubStatement(
                          decodeSignedHubStatement(request.proof).statement,
                        )
                        return proof.kind === 'proof' && toB64U(proof.node) === winnerNodeID
                          ? crash.invoke('winner.prove', () => chain.prove(request))
                          : chain.prove(request)
                      },
                    },
                    publish: async (request) => {
                      if (request.transition != null && publishing === 'refuse')
                        throw new CommitBoundaryFault('Crash before publish')
                      if (request.transition != null && publishing === 'race') {
                        publishing = 'open'
                        await win()
                        crash.arm()
                      }
                      return hub.publish(request)
                    },
                  }
                },
                params: (params) => {
                  const journal = params.journal
                  const duties = params.adoptionObligations
                  const store = params.anchorStore
                  const outbox = params.appOutbox
                  if (journal == null || duties == null || store == null)
                    throw new Error('Missing durable stores')
                  return {
                    ...params,
                    anchorStore: {
                      ...store,
                      save: (slot) =>
                        slot.proved?.nodeID === winnerNodeID
                          ? crash.invoke('winner.save', () => store.save(slot))
                          : store.save(slot),
                    },
                    appOutbox: {
                      ...outbox,
                      putCommitCursor: (cursor) =>
                        crash.invoke('winner.cursor', () => outbox.putCommitCursor(cursor)),
                    },
                    journal: {
                      ...journal,
                      clear: (publishID) =>
                        crash.invoke('journal.clear', () => journal.clear(publishID)),
                    },
                    adoptionObligations: {
                      ...duties,
                      clear: (publishID) =>
                        crash.invoke('duty.clear', () => duties.clear(publishID)),
                    },
                  }
                },
              },
            })
            await f.creator.peer.resync()
            const bob = await f.invite({ member: f.creator, permission: 'admin' })
            await bob.peer.resync()
            await expect
              .poll(
                async () => {
                  await f.creator.peer.reconcileAdoptions()
                  return (await f.creator.obligations.list()).length
                },
                { timeout: 20_000 },
              )
              .toBe(0)
            const parent = (await f.creator.stores.stores.anchorStore.load())?.proved
            if (parent == null) throw new Error('Missing parent proof')
            win = async () => {
              await advance(bob)
              const winner = (await bob.stores.stores.anchorStore.load())?.proved
              if (winner == null) throw new Error('Missing winning proof')
              expect(winner.epoch).toBe(parent.epoch + 1)
              winnerNodeID = winner.nodeID
              if (caller !== 'refused replay') return
              const chain = bob.connection.adapter.chain
              if (chain == null) throw new Error('Missing chain')
              const info = await chain.info({ chainID: parent.chainID })
              await chain.control({
                statement: encodeSignedHubStatement(
                  signHubStatement({
                    secretKey: f.controller.secretKey,
                    statement: {
                      kind: 'controllerAdoption',
                      chainID: fromB64U(parent.chainID),
                      parent: fromB64U(parent.nodeID),
                      child: fromB64U(winner.nodeID),
                      seq: info.controllerSeq + 1,
                    },
                  }),
                ),
              })
            }
            const build = buildRemoveCommit({
              identity: f.creator.identity,
              access: f.creator.access,
              memberDID: bob.identity.id,
              prepare: async () => ({
                ledgerEntries: [],
                options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
              }),
            })
            let builds = 0
            publishing = caller === 'normal' ? 'race' : 'refuse'
            await expect(
              f.creator.peer.commit({
                build: async () => {
                  if (builds++ > 0) throw new CommitBoundaryFault('Stop after losing')
                  return build()
                },
              }),
            ).rejects.toThrow()
            const duties = await f.creator.obligations.list()
            const lost = duties[0]?.publishID
            if (caller !== 'normal') {
              expect((await f.creator.journal.get())?.publishID).toBe(lost)
              await f.creator.close()
              await win()
              publishing = 'open'
              crash.arm()
              await f.creator.restart({ resync: false })
            }
            let crashed = false
            void crash.crashed.then(() => {
              crashed = true
            })
            await expect
              .poll(
                async () => {
                  await f.creator.peer.reconcileAdoptions().catch(() => {})
                  if (boundary.startsWith('winner')) await f.creator.peer.replay().catch(() => {})
                  return crashed
                },
                { timeout: 20_000 },
              )
              .toBe(true)
            await f.creator.close()
            expect((await f.creator.journal.get()) != null).toBe(
              boundary === 'journal.clear' && timing === 'before',
            )
            if (boundary.endsWith('clear'))
              expect(await f.creator.obligations.list()).toHaveLength(
                boundary === 'duty.clear' && timing === 'landed' ? 0 : 1,
              )
            crash.revive()
            await f.creator.restart()
            const winner = (await bob.stores.stores.anchorStore.load())?.proved
            if (winner == null) throw new Error('Missing winning proof')
            await expectRecovered({ member: f.creator, ...winner })
            expect(winner.epoch).toBe(parent.epoch + 1)
            await expect
              .poll(
                async () => {
                  await f.creator.peer.reconcileAdoptions()
                  return f.creator.obligations.list()
                },
                { timeout: 20_000 },
              )
              .toEqual([])
            await advance(f.creator)
            await bob.peer.resync()
            const next = (await f.creator.stores.stores.anchorStore.load())?.proved
            if (next == null) throw new Error('Missing next proof')
            expect(next.epoch).toBe(parent.epoch + 2)
            await expectRecovered({ member: bob, ...next })
          },
        )
      })
    }
  }
}

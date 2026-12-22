import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveNodeID,
  encodeSignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { HeadMismatchError, StaleEpochError, SupersededError } from '@kumiai/hub-protocol'
import type { HubPublishParams, HubPublishTransition } from '@kumiai/hub-tunnel'
import { signLedgerEntry } from '@kumiai/mls'
import { buildRemoveCommit, createHubAnchoredGroup } from '@kumiai/mls-rpc'
import type { ProvedPosition } from '@kumiai/rpc'
import { commitTopic, decodeOwedIntent, encodeOwedIntent } from '@kumiai/rpc'
import { fromB64U, toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { advance, CommitBoundaryFault, CommitFault, cleanup } from './fixtures/activation-crash.js'
import { createActivationHost } from './fixtures/activation-host.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'
import { wireFixture } from './fixtures/delegated-recovery.js'

type Publication = { transition: HubPublishTransition; sequenceID: string }
type ReplayPublication = {
  request: Pick<HubPublishParams, 'transition' | 'expectedHead' | 'publishID' | 'payload'>
  sequenceID: string
}

for (const boundary of [
  'obligation.put',
  'journal.put',
  'publish',
  'markAccepted',
  'adopt',
  'prove',
  'slot.save',
  'journal.clear',
] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'normal commit crash boundaries retain duties and signed replay (%s)',
        async (variant) => {
          const fault = new CommitFault({ boundary, timing })
          const publications: Array<Publication> = []
          let parent: ProvedPosition | undefined
          let clearBeforeProof = false
          let dutyLostAcrossClear = false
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
                      const statement = decodeHubStatement(
                        decodeSignedHubStatement(request.proof).statement,
                      )
                      return parent != null &&
                        statement.kind === 'proof' &&
                        toB64U(statement.node) !== parent.nodeID
                        ? fault.invoke('prove', () => chain.prove(request))
                        : chain.prove(request)
                    },
                  },
                  publish: (request) =>
                    fault.invoke('publish', async () => {
                      const result = await hub.publish(request)
                      if (request.transition != null)
                        publications.push({
                          transition: structuredClone(request.transition),
                          sequenceID: result.sequenceID,
                        })
                      return result
                    }),
                }
              },
              params: (params) => {
                const journal = params.journal
                const obligations = params.adoptionObligations
                const store = params.anchorStore
                if (journal == null || obligations == null || store == null)
                  throw new Error('Missing durable commit stores')
                const signer = params.controllerSigner
                if (signer == null) throw new Error('Missing controller signer')
                return {
                  ...params,
                  controllerSigner: {
                    ...signer,
                    signController: (request) =>
                      fault.active ? Promise.resolve(null) : signer.signController(request),
                  },
                  journal: {
                    ...journal,
                    put: (entry) => fault.invoke('journal.put', () => journal.put(entry)),
                    markAccepted: (request) =>
                      fault.invoke('markAccepted', () => journal.markAccepted(request)),
                    clear: (publishID) =>
                      fault.invoke('journal.clear', async () => {
                        if (parent != null) {
                          const slot = await store.load()
                          clearBeforeProof ||= slot?.proved?.epoch !== parent.epoch + 1
                          dutyLostAcrossClear ||= !(await obligations.list()).some(
                            (record) => record.publishID === publishID.publishID,
                          )
                        }
                        await journal.clear(publishID)
                      }),
                  },
                  adoptionObligations: {
                    ...obligations,
                    put: (record) => fault.invoke('obligation.put', () => obligations.put(record)),
                  },
                  anchorStore: {
                    load: () => store.load(),
                    save: (slot) =>
                      parent != null && slot.proved?.epoch === parent.epoch + 1
                        ? fault.invoke('slot.save', () => store.save(slot))
                        : store.save(slot),
                  },
                  adoptJournalled: (bytes) =>
                    fault.invoke('adopt', () => params.adoptJournalled(bytes)),
                }
              },
            },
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
          parent = (await f.creator.stores.stores.anchorStore.load())?.proved ?? undefined
          if (parent == null) throw new Error('Missing parent proof')
          publications.length = 0
          fault.arm()
          const build = buildRemoveCommit({
            identity: f.creator.identity,
            access: f.creator.access,
            memberDID: bob.identity.id,
            prepare: async () => ({
              ledgerEntries: [],
              options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
            }),
          })
          await expect(
            f.creator.peer.commit({
              build: async () => {
                const pending = await build()
                return {
                  ...pending,
                  onAccepted: () => fault.invoke('adopt', pending.onAccepted),
                }
              },
            }),
          ).rejects.toBeInstanceOf(CommitBoundaryFault)
          expect(fault.hits).toBeGreaterThan(0)
          const saved = await f.creator.journal.get()
          const duties = await f.creator.obligations.list()
          const acceptedBeforeCrash = publications.at(-1)
          await f.creator.close()
          if (
            saved != null &&
            ['adopt', 'prove', 'slot.save', 'journal.clear'].includes(boundary)
          ) {
            const priorHits = fault.hits
            await f.creator.restart().catch(() => {})
            expect(fault.hits).toBeGreaterThan(priorHits)
            expect(await f.creator.journal.get()).not.toBeNull()
            expect((await f.creator.obligations.list()).length).toBeGreaterThan(0)
            await f.creator.close()
          }
          fault.disarm()
          await f.creator.restart()
          await f.creator.peer.replay()
          const replayed = publications.at(-1)
          if (acceptedBeforeCrash != null && replayed != null) {
            const original = acceptedBeforeCrash
            expect(replayed.transition).toEqual(original.transition)
            expect(replayed.sequenceID).toBe(original.sequenceID)
          }
          if (saved != null) {
            expect(replayed?.transition).toEqual(saved.transition)
            expect(f.creator.crypto.epoch()).toBe(parent.epoch + 1)
            expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
              parent.epoch + 1,
            )
          }
          expect(await f.creator.journal.get()).toBeNull()
          expect(clearBeforeProof).toBe(false)
          expect(dutyLostAcrossClear).toBe(false)
          if (boundary !== 'obligation.put' || timing === 'landed')
            expect(duties.length).toBeGreaterThan(0)
        },
      )
    })
  }
}

for (const refusals of [-1, 0, 2, 4]) {
  describe(
    refusals < 0
      ? 'replay with terminal superseded refusal'
      : `replay with ${refusals} stale epoch refusals`,
    () => {
      test.each(['ordinary', 'registry'] as const)(
        'normal commit crash boundaries retain duties and signed replay (%s)',
        async (variant) => {
          const fault = new CommitFault({ boundary: 'publish', timing: 'before' })
          const replayAttempts: Array<HubPublishTransition> = []
          let replaying = false
          let restarting = false
          let refreshedProofs = 0
          let acceptedSequenceID: string | undefined
          let pendingAcceptance: HubPublishParams | undefined
          const refreshesBeforeReplay: Array<number> = []
          const startupFailed = Promise.withResolvers<void>()
          const f = await activationScenario({
            variant,
            cleanup,
            creatorHooks: {
              hub: (adapter) => {
                const hub = withholdLiveCommitTraffic(adapter)
                const chain = hub.chain
                if (chain == null) throw new Error('Missing replay chain')
                return {
                  ...hub,
                  chain: {
                    ...chain,
                    prove: async (request) => {
                      if (replayAttempts.length > 0) refreshedProofs++
                      return chain.prove(request)
                    },
                  },
                  publish: (request) =>
                    fault.invoke('publish', async () => {
                      if (replaying && request.transition != null) {
                        replayAttempts.push(structuredClone(request.transition))
                        refreshesBeforeReplay.push(refreshedProofs)
                        if (refusals < 0) throw new SupersededError('Terminal replay refusal')
                        if (refusals === 0) {
                          if (replayAttempts.length === 1) {
                            pendingAcceptance = request
                            throw new StaleEpochError('Delayed dispatch replaced by stale refusal')
                          }
                          if (pendingAcceptance == null) throw new Error('Missing delayed dispatch')
                          expect(request.payload).toEqual(pendingAcceptance.payload)
                          expect(request.publishID).toBe(pendingAcceptance.publishID)
                          acceptedSequenceID = (await hub.publish(pendingAcceptance)).sequenceID
                          const accepted = await hub.publish(request)
                          expect(accepted.sequenceID).toBe(acceptedSequenceID)
                          return accepted
                        }
                        if (replayAttempts.length <= refusals)
                          throw new StaleEpochError('Authenticated stale replay refusal')
                      }
                      return hub.publish(request)
                    }),
                }
              },
              params: (params) => ({
                ...params,
                onError: (event) => {
                  params.onError?.(event)
                  if (restarting && event.trigger === 'startup') startupFailed.resolve()
                },
              }),
            },
          })
          await f.creator.peer.resync()
          const bob = await f.invite({ member: f.creator })
          await bob.peer.resync()
          await bob.close()
          fault.arm()
          await expect(
            f.creator.peer.commit({
              build: buildRemoveCommit({
                identity: f.creator.identity,
                access: f.creator.access,
                memberDID: bob.identity.id,
                prepare: async () => ({
                  ledgerEntries: [],
                  options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
                }),
              }),
            }),
          ).rejects.toBeInstanceOf(CommitBoundaryFault)
          const original = await f.creator.journal.get()
          if (original?.transition == null) throw new Error('Missing signed crash journal')
          const originalDuties = await f.creator.obligations.list()
          await f.creator.close()
          restarting = true
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
          try {
            await f.creator.restart({ resync: false })
            await startupFailed.promise
            fault.disarm()
            replaying = true
            const error = await f.creator.peer.replay().then(
              () => null,
              (error: unknown) => error,
            )
            expect(replayAttempts, String(error)).toHaveLength(
              refusals < 0 ? 1 : refusals === 0 ? 2 : Math.min(refusals + 1, 4),
            )
            expect(refreshesBeforeReplay).toEqual(
              refusals < 0
                ? [0]
                : refusals === 0
                  ? [0, 1]
                  : refusals < 4
                    ? [0, 1, 2]
                    : [0, 1, 2, 3],
            )
            if (refusals === 0) {
              expect(acceptedSequenceID).toBeDefined()
              const stored = f.wire.publicationAttempts.filter(
                (request) => request.publishID === original.publishID,
              )
              expect(stored).toHaveLength(1)
              expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
                original.epoch + 1,
              )
            }
            for (const replayed of replayAttempts) expect(replayed).toEqual(original.transition)
            if (refusals < 0) {
              expect(error).toBeNull()
              expect(await f.creator.journal.get()).toBeNull()
              expect(await f.creator.obligations.list()).toEqual(originalDuties)
              expect(refreshedProofs).toBe(0)
            } else if (refusals < 4) {
              expect(error).toBeNull()
              expect(await f.creator.journal.get()).toBeNull()
            } else {
              expect(error).toBeInstanceOf(StaleEpochError)
              expect(await f.creator.journal.get()).toEqual(original)
              expect(await f.creator.obligations.list()).toEqual(originalDuties)
            }
          } finally {
            await f.creator.close()
            vi.useRealTimers()
          }
        },
      )
    },
  )
}

for (const caller of ['normal', 'accepted replay'] as const) {
  describe(`${caller} publication caller order`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'normal commit crash boundaries retain duties and signed replay (%s)',
      async (variant) => {
        const order: Array<string> = []
        let measuring = false
        let parent: ProvedPosition | undefined
        let clearBeforeProof = false
        let dutyLostAcrossClear = false
        let childNodeID: string | undefined
        let commitTopicID: string | undefined
        const reconciliations: Array<Array<string>> = []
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
                  info: async (request) => {
                    if (measuring && request.chainID === parent?.chainID)
                      reconciliations.push(request.nodes ?? [])
                    return chain.info(request)
                  },
                  prove: async (request) => {
                    const proof = decodeHubStatement(
                      decodeSignedHubStatement(request.proof).statement,
                    )
                    if (
                      measuring &&
                      proof.kind === 'proof' &&
                      toB64U(proof.chainID) === parent?.chainID &&
                      toB64U(proof.node) !== parent?.nodeID
                    )
                      order.push('prove')
                    return chain.prove(request)
                  },
                },
                publish: async (request) => {
                  if (measuring && request.transition != null) order.push('publish')
                  return hub.publish(request)
                },
                subscribe: async (request) => {
                  if (measuring && request.topicID === commitTopicID && request.retention == null)
                    order.push('prepare')
                  return hub.subscribe(request)
                },
              }
            },
            params: (params) => {
              const journal = params.journal
              const store = params.anchorStore
              const duties = params.adoptionObligations
              const signer = params.controllerSigner
              if (journal == null || store == null || duties == null || signer == null)
                throw new Error('Missing durable stores')
              return {
                ...params,
                controllerSigner: {
                  ...signer,
                  signController: (request) => {
                    if (measuring) {
                      const statement = decodeHubStatement(request.statement)
                      expect(statement.kind).toBe('controllerAdoption')
                      if (statement.kind !== 'controllerAdoption')
                        throw new Error('Unexpected signing request')
                      expect(toB64U(statement.parent)).toBe(parent?.nodeID)
                      expect(toB64U(statement.child)).toBe(childNodeID)
                      order.push('adoptedRotation')
                      return Promise.resolve(null)
                    }
                    return parent == null ? signer.signController(request) : Promise.resolve(null)
                  },
                },
                adoptJournalled: async (bytes) => {
                  if (measuring) order.push('adopt')
                  await params.adoptJournalled(bytes)
                },
                journal: {
                  ...journal,
                  put: async (entry) => {
                    if (measuring) order.push('journal.put')
                    await journal.put(entry)
                  },
                  markAccepted: async (request) => {
                    if (measuring) order.push('markAccepted')
                    await journal.markAccepted(request)
                  },
                  clear: async (publishID) => {
                    if (measuring) {
                      order.push('journal.clear')
                      clearBeforeProof ||=
                        (await store.load())?.proved?.epoch !== (parent?.epoch ?? -1) + 1
                      dutyLostAcrossClear ||= !(await duties.list()).some(
                        (duty) => duty.publishID === publishID.publishID,
                      )
                    }
                    await journal.clear(publishID)
                  },
                },
                adoptionObligations: {
                  ...duties,
                  put: async (record) => {
                    if (measuring) order.push('obligation.put')
                    await duties.put(record)
                  },
                },
                anchorStore: {
                  ...store,
                  save: async (slot) => {
                    if (measuring && slot.proved?.nodeID === childNodeID) order.push('slot.save')
                    await store.save(slot)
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
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            return (await f.creator.obligations.list()).length
          })
          .toBe(0)
        parent = (await f.creator.stores.stores.anchorStore.load())?.proved ?? undefined
        if (parent == null) throw new Error('Missing parent')
        commitTopicID = deriveBoundTopicID({
          chainID: fromB64U(parent.chainID),
          tag: commitTopic(await f.creator.access.read((handle) => handle.deriveRecoverySecret())),
        })
        const build = buildRemoveCommit({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
          prepare: async () => ({
            ledgerEntries: [],
            options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
          }),
        })
        const commit = f.creator.peer.commit({
          build: async () => {
            const pending = await build()
            const signRotation = pending.signRotation
            if (signRotation == null) throw new Error('Missing signer')
            measuring = caller === 'normal'
            return {
              ...pending,
              signRotation: async (request) => {
                if (measuring) order.push('signRotation')
                commitTopicID = request.commitTopic
                const signed = await signRotation(request)
                childNodeID = toB64U(signed.child)
                return signed
              },
              onAccepted: async () => {
                if (caller === 'accepted replay')
                  throw new CommitBoundaryFault('Retain accepted journal')
                order.push('adopt')
                await pending.onAccepted()
              },
            }
          },
        })
        if (caller === 'normal') await commit
        else {
          await expect(commit).rejects.toBeInstanceOf(CommitBoundaryFault)
          expect((await f.creator.journal.get())?.acceptedAs).toBeDefined()
          await f.creator.close()
          measuring = true
          await f.creator.restart({ resync: false })
          await f.creator.peer.replay()
        }
        await expect
          .poll(() => order.filter((event) => event === 'adoptedRotation').length)
          .toBeGreaterThan(0)
        expect(reconciliations).toContainEqual([parent.nodeID, childNodeID])
        expect(order).toEqual(
          caller === 'normal'
            ? [
                'signRotation',
                'obligation.put',
                'journal.put',
                'publish',
                'markAccepted',
                'adopt',
                'prove',
                'slot.save',
                'prepare',
                'journal.clear',
                'prove',
                'slot.save',
                'prepare',
                'prepare',
                'adoptedRotation',
              ]
            : [
                'adopt',
                'prove',
                'slot.save',
                'prepare',
                'journal.clear',
                'prepare',
                'prepare',
                'adoptedRotation',
              ],
        )
        expect(clearBeforeProof).toBe(false)
        expect(dutyLostAcrossClear).toBe(false)
        await f.creator.restart()
        expect(await f.creator.journal.get()).toBeNull()
        expect((await f.creator.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
          parent.epoch + 1,
        )
      },
    )
  })
}

for (const boundary of ['control', 'duty.clear'] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`controller ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'normal commit crash boundaries retain duties and signed replay (%s)',
        async (variant) => {
          let active = false
          let hits = 0
          const invoke = async <TResult>(
            kind: typeof boundary,
            operation: () => Promise<TResult>,
          ): Promise<TResult> => {
            if (!active || kind !== boundary) return operation()
            hits++
            if (timing === 'landed') await operation()
            throw new CommitBoundaryFault(`${kind} ${timing}`)
          }
          const f = await activationScenario({
            variant,
            cleanup,
            approveController: true,
            creatorHooks: {
              hub: (adapter) => {
                const hub = withholdLiveCommitTraffic(adapter)
                const chain = hub.chain
                if (chain == null) throw new Error('Missing controller chain')
                return {
                  ...hub,
                  chain: {
                    ...chain,
                    control: (request) => invoke('control', () => chain.control(request)),
                  },
                }
              },
              params: (params) => {
                const duties = params.adoptionObligations
                if (duties == null) throw new Error('Missing duties')
                return {
                  ...params,
                  adoptionObligations: {
                    ...duties,
                    clear: (publishID) => invoke('duty.clear', () => duties.clear(publishID)),
                  },
                }
              },
            },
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
          await f.creator.peer.commit({
            build: buildRemoveCommit({
              identity: f.creator.identity,
              access: f.creator.access,
              memberDID: bob.identity.id,
              prepare: async () => ({
                ledgerEntries: [],
                options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
              }),
            }),
          })
          await expect.poll(() => hits).toBeGreaterThan(0)
          await f.creator.close()
          active = false
          await f.creator.restart()
          await expect
            .poll(async () => {
              await f.creator.peer.reconcileAdoptions()
              return (await f.creator.obligations.list()).length
            })
            .toBe(0)
          const info = await f.creator.connection.adapter.chain?.info({
            chainID: parent.chainID,
            nodes: [parent.nodeID],
          })
          expect(info?.nodes?.[0]?.state).toBe('superseded')
          expect(await f.creator.journal.get()).toBeNull()
        },
      )
    })
  }
}

for (const caller of ['normal', 'replay'] as const) {
  describe(`head mismatch ${caller}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'normal commit crash boundaries retain duties and signed replay (%s)',
      async (variant) => {
        const order: Array<string> = []
        let active = false
        let refusing = false
        const startupFailed = Promise.withResolvers<void>()
        const f = await activationScenario({
          variant,
          cleanup,
          approveController: true,
          creatorHooks: {
            hub: (adapter) => {
              const hub = withholdLiveCommitTraffic(adapter)
              return {
                ...hub,
                publish: (request) => {
                  if (active && request.transition != null) {
                    if (refusing) throw new HeadMismatchError('Definite unaccepted operation')
                    throw new CommitBoundaryFault('Crash before publish')
                  }
                  return hub.publish(request)
                },
              }
            },
            params: (params) => {
              const journal = params.journal
              const duties = params.adoptionObligations
              if (journal == null || duties == null) throw new Error('Missing stores')
              return {
                ...params,
                onError: (event) => {
                  params.onError?.(event)
                  if (active && event.trigger === 'startup') startupFailed.resolve()
                },
                journal: {
                  ...journal,
                  clear: async (publishID) => {
                    if (active) order.push('journal.clear')
                    await journal.clear(publishID)
                  },
                },
                adoptionObligations: {
                  ...duties,
                  clear: async (publishID) => {
                    if (active) {
                      order.push('duty.clear')
                      expect(await journal.get()).toBeNull()
                    }
                    await duties.clear(publishID)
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
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            return (await f.creator.obligations.list()).length
          })
          .toBe(0)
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
        active = true
        refusing = caller === 'normal'
        await expect(
          f.creator.peer.commit({
            build: async () => {
              if (builds++ > 0) throw new CommitBoundaryFault('Stop after definite mismatch')
              const pending = await build()
              return {
                ...pending,
                onDiscarded: () => {
                  order.push('discard')
                  pending.onDiscarded()
                },
              }
            },
          }),
        ).rejects.toBeInstanceOf(CommitBoundaryFault)
        if (caller === 'replay') {
          await f.creator.close()
          order.length = 0
          await f.creator.restart({ resync: false })
          await startupFailed.promise
          refusing = true
          await f.creator.peer.replay()
          await f.creator.peer.resync()
        }
        await f.creator.peer.reconcileAdoptions()
        expect(order.indexOf('journal.clear')).toBeGreaterThanOrEqual(0)
        expect(order.indexOf('duty.clear')).toBeGreaterThan(order.indexOf('journal.clear'))
        if (caller === 'normal') {
          expect(order.indexOf('discard')).toBeGreaterThan(order.indexOf('journal.clear'))
          expect(order.indexOf('duty.clear')).toBeGreaterThan(order.indexOf('discard'))
        } else expect(order).not.toContain('discard')
        active = false
        await f.creator.restart()
        expect(await f.creator.journal.get()).toBeNull()
      },
    )
  })
}

for (const boundary of [
  'settlement',
  'drain',
  'recovery.cleanup',
  'handoff.write',
  'complete.write',
] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`source ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'normal commit crash boundaries retain duties and signed replay (%s)',
        async (variant) => {
          const records = new Map<string, Uint8Array>()
          let active = false
          let clearRefused = true
          let hits = 0
          const f = await activationScenario({
            variant,
            cleanup,
            unanchored: true,
            authorize: () => true,
            metadata: {
              read: async (key) => records.get(key)?.slice() ?? null,
              write: async ({ key, value }) => {
                const record = JSON.parse(new TextDecoder().decode(value)) as {
                  handoff?: { complete: boolean }
                }
                const matching = record.handoff?.complete ? 'complete.write' : 'handoff.write'
                if (active && boundary === matching) {
                  hits++
                  if (timing === 'landed') records.set(key, value.slice())
                  throw new CommitBoundaryFault('Uncertain source write')
                }
                records.set(key, value.slice())
              },
            },
            creatorHooks: {
              params: (params) => {
                const journal = params.journal
                if (journal == null) throw new Error('Missing journal')
                return {
                  ...params,
                  journal: {
                    ...journal,
                    clear: async (publishID) => {
                      if (clearRefused)
                        throw new CommitBoundaryFault('Journal clearance not durable')
                      await journal.clear(publishID)
                    },
                  },
                }
              },
            },
          })
          await f.creator.peer.resync()
          await expect(advance(f.creator)).rejects.toBeInstanceOf(CommitBoundaryFault)
          const original = await f.creator.journal.get()
          expect(original?.acceptedAs).toBeDefined()
          await f.creator.close()
          const next = { logSource: 'loopback:replacement' }
          await expect(
            f.host.source({ groupID: 'activation-scenario', anchored: false, requested: next }),
          ).rejects.toThrow('Saved source ownership differs')
          let completed = false
          const step = async (kind: typeof boundary, operation: () => Promise<void>) => {
            if (!active || kind !== boundary) return operation()
            hits++
            if (timing === 'landed') await operation()
            throw new CommitBoundaryFault(kind)
          }
          active = true
          await expect(
            f.host.switchSource({
              groupID: 'activation-scenario',
              next,
              settleOriginal: () =>
                step('settlement', async () => {
                  clearRefused = false
                  await f.creator.restart()
                  expect(await f.creator.journal.get()).toBeNull()
                }),
              disposeAndDrain: () => step('drain', () => f.creator.close()),
              cleanupRecovery: () =>
                step('recovery.cleanup', async () => {
                  expect(await f.creator.recoveryJournal.get()).toBeNull()
                  expect(await f.creator.recoveryJournal.getIntent()).toBeNull()
                  completed = true
                }),
            }),
          ).rejects.toBeInstanceOf(CommitBoundaryFault)
          expect(hits).toBeGreaterThan(0)
          if (boundary !== 'complete.write' || timing === 'before')
            await expect(
              f.host.source({ groupID: 'activation-scenario', anchored: false, requested: next }),
            ).rejects.toThrow(
              boundary === 'handoff.write' && timing === 'before'
                ? 'Saved source ownership differs'
                : 'Source handoff incomplete',
            )
          const saved = [...records.values()][0]
          if (saved == null) throw new Error('Lost source ownership')
          const ownership = JSON.parse(new TextDecoder().decode(saved)) as {
            owner: { logSource: string }
          }
          expect(ownership.owner).toEqual(f.source)
          if (boundary === 'settlement' && timing === 'before')
            expect(await f.creator.journal.get()).toEqual(original)
          active = false
          clearRefused = false
          await f.host.switchSource({
            groupID: 'activation-scenario',
            next,
            settleOriginal: async () => {
              if ((await f.creator.journal.get()) != null) {
                await f.creator.restart()
                expect(await f.creator.journal.get()).toBeNull()
              }
            },
            disposeAndDrain: () => f.creator.close(),
            cleanupRecovery: async () => {
              completed = true
            },
          })
          expect(completed).toBe(true)
          expect(
            await f.host.source({
              groupID: 'activation-scenario',
              anchored: false,
              requested: next,
            }),
          ).toEqual(next)
          await expect(
            f.host.source({ groupID: 'activation-scenario', anchored: false, requested: f.source }),
          ).rejects.toThrow('Saved source ownership differs')
        },
      )
    })
  }
}

for (const timing of ['before', 'landed'] as const) {
  describe(`source association ${timing}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'normal commit crash boundaries retain duties and signed replay (%s)',
      async (variant) => {
        const values = new Map<string, Uint8Array>()
        let active = true
        let creationStarted = false
        let associationResolved = false
        const f = await activationScenario({
          variant,
          cleanup,
          metadata: {
            read: async (key) => values.get(key)?.slice() ?? null,
            write: async ({ key, value }) => {
              if (!active || timing === 'landed') values.set(key, value.slice())
              if (active) throw new CommitBoundaryFault('Association write uncertain')
            },
          },
          associateSource: async (associate) => {
            await expect(associate()).rejects.toBeInstanceOf(CommitBoundaryFault)
            expect(creationStarted).toBe(false)
            active = false
            const source = await associate()
            associationResolved = true
            return source
          },
          create: async (params) => {
            expect(associationResolved).toBe(true)
            creationStarted = true
            await createHubAnchoredGroup(params)
          },
          creatorHooks: {
            params: (params) => {
              const journal = params.journal
              if (journal == null) throw new Error('Missing journal')
              return {
                ...params,
                journal: {
                  ...journal,
                  put: async (entry) => {
                    expect(associationResolved).toBe(true)
                    expect(values.size).toBe(1)
                    await journal.put(entry)
                  },
                },
              }
            },
          },
        })
        await f.creator.peer.resync()
        await f.creator.restart()
        await advance(f.creator)
        expect(creationStarted).toBe(true)
      },
    )
  })
}

describe('rotation signer throws', () => {
  test.each(['ordinary', 'registry'] as const)(
    'normal commit crash boundaries retain duties and signed replay (%s)',
    async (variant) => {
      const f = await activationScenario({ variant, cleanup, approveController: true })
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
      const parent = await f.creator.snapshot()
      const publications = f.wire.publicationAttempts.length
      let discarded = 0
      let signed = 0
      const build = buildRemoveCommit({
        identity: f.creator.identity,
        access: f.creator.access,
        memberDID: bob.identity.id,
        prepare: async () => ({
          ledgerEntries: [],
          options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
        }),
      })
      await expect(
        f.creator.peer.commit({
          build: async () => {
            const pending = await build()
            return {
              ...pending,
              signRotation: async () => {
                signed++
                throw new CommitBoundaryFault('Rotation signer failed')
              },
              onDiscarded: () => {
                discarded++
                pending.onDiscarded()
              },
            }
          },
        }),
      ).rejects.toBeInstanceOf(CommitBoundaryFault)
      expect(signed).toBe(1)
      expect(discarded).toBe(1)
      expect(f.wire.publicationAttempts).toHaveLength(publications)
      expect(await f.creator.journal.get()).toBeNull()
      expect(await f.creator.obligations.list()).toEqual([])
      await f.creator.restart()
      expect((await f.creator.snapshot()).epoch).toBe(parent.epoch)
      await advance(f.creator)
      expect(f.creator.crypto.epoch()).toBe(Number(parent.epoch) + 1)
    },
  )
})

for (const acceptedMark of [false, true]) {
  describe(`accepted replay after witness adoption with durable mark ${acceptedMark}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'normal commit crash boundaries retain duties and signed replay (%s)',
      async (variant) => {
        let active = false
        const publications: Array<ReplayPublication> = []
        const f = await activationScenario({
          variant,
          cleanup,
          creatorHooks: {
            hub: (adapter) => {
              const hub = withholdLiveCommitTraffic(adapter)
              return {
                ...hub,
                publish: async (request) => {
                  const result = await hub.publish(request)
                  if (request.transition != null)
                    publications.push({
                      request: structuredClone({
                        transition: request.transition,
                        expectedHead: request.expectedHead,
                        publishID: request.publishID,
                        payload: request.payload,
                      }),
                      sequenceID: result.sequenceID,
                    })
                  return result
                },
              }
            },
            params: (params) => {
              const journal = params.journal
              if (journal == null) throw new Error('Missing journal')
              return {
                ...params,
                journal: {
                  ...journal,
                  markAccepted: async (request) => {
                    if (!active || acceptedMark) await journal.markAccepted(request)
                    if (active) throw new CommitBoundaryFault('Accepted publication interrupted')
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
        publications.length = 0
        active = true
        await expect(advance(f.creator)).rejects.toBeInstanceOf(CommitBoundaryFault)
        const original = await f.creator.journal.get()
        const accepted = publications[0]
        if (original?.transition == null || accepted == null)
          throw new Error('Missing accepted rotation')
        const rotation = decodeHubStatement(
          decodeSignedHubStatement(original.transition.rotation).statement,
        )
        if (rotation.kind !== 'rotation') throw new Error('Missing rotation')
        const child = toB64U(
          deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }),
        )
        const chain = f.creator.connection.adapter.chain
        if (chain == null) throw new Error('Missing chain')
        const info = await chain.info({ chainID: toB64U(rotation.chainID) })
        await chain.control({
          statement: encodeSignedHubStatement(
            signHubStatement({
              secretKey: f.controller.secretKey,
              statement: {
                kind: 'controllerAdoption',
                chainID: rotation.chainID,
                parent: rotation.parent,
                child: fromB64U(child),
                seq: info.controllerSeq + 1,
              },
            }),
          ),
        })
        const adopted = await chain.info({
          chainID: toB64U(rotation.chainID),
          nodes: [toB64U(rotation.parent), child],
        })
        expect(adopted.nodes?.[0]?.state).toBe('superseded')
        await f.creator.close()
        active = false
        await f.creator.restart()
        expect(await f.creator.journal.get()).toBeNull()
        expect(f.creator.crypto.epoch()).toBe(original.epoch + 1)
        expect((await f.creator.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(child)
        const attempts = f.wire.publicationAttempts.filter(
          (request) => request.publishID === original.publishID,
        )
        expect(attempts).toHaveLength(1)
        expect(accepted.request.transition).toEqual(original.transition)
        expect(accepted.request.expectedHead).toBe(original.expectedHead)
        expect(publications).toHaveLength(acceptedMark ? 1 : 2)
        for (const publication of publications) {
          expect(publication.request.transition).toEqual(accepted.request.transition)
          expect(publication.request.publishID).toBe(accepted.request.publishID)
          expect(publication.request.expectedHead).toBe(accepted.request.expectedHead)
          expect(publication.sequenceID).toBe(accepted.sequenceID)
        }
      },
    )
  })
}

for (const accepted of [false, true]) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`durable source reopen accepted ${accepted} cleanup ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'normal commit crash boundaries retain duties and signed replay (%s)',
        async (variant) => {
          const records = new Map<string, Uint8Array>()
          const metadata = {
            read: async (key: string) => records.get(key)?.slice() ?? null,
            write: async ({ key, value }: { key: string; value: Uint8Array }) => {
              records.set(key, value.slice())
            },
          }
          let blocked = true
          const f = await activationScenario({
            variant,
            cleanup,
            unanchored: true,
            authorize: () => true,
            metadata,
            creatorHooks: {
              hub: (hub) => ({
                ...hub,
                publish: (request) => {
                  if (blocked && !accepted) throw new CommitBoundaryFault('Unaccepted original')
                  return hub.publish(request)
                },
              }),
              params: (params) => {
                const journal = params.journal
                const outbox = params.appOutbox
                if (journal == null || outbox == null) throw new Error('Missing journal')
                return {
                  ...params,
                  appOutbox: {
                    ...outbox,
                    putCommitCursor: async (cursor) => {
                      if (blocked) throw new CommitBoundaryFault('No durable cursor')
                      await outbox.putCommitCursor(cursor)
                    },
                  },
                  journal: {
                    ...journal,
                    clear: async (publishID) => {
                      if (blocked) throw new CommitBoundaryFault('Original clear not durable')
                      await journal.clear(publishID)
                    },
                  },
                }
              },
            },
          })
          await f.creator.peer.resync()
          await expect(advance(f.creator)).rejects.toBeInstanceOf(CommitBoundaryFault)
          const original = await f.creator.journal.get()
          expect(original).not.toBeNull()
          expect(original?.acceptedAs != null).toBe(accepted)
          expect(await f.creator.outbox.getCommitCursor?.()).toBeNull()
          let snapshot = await f.creator.snapshot()
          await f.creator.close()
          const replacement = wireFixture(cleanup, { authorize: () => true })
          await replacement.replaceServer()
          const next = { logSource: `hub:${await replacement.store.storeID()}` }
          let constructed = 0
          const construct = async () => {
            const source = await createActivationHost(metadata).source({
              groupID: 'activation-scenario',
              requested: next,
              anchored: false,
            })
            constructed++
            return f.open({
              identity: f.creator.identity,
              snapshot,
              wire: replacement,
              source,
              stores: f.creator.stores,
            })
          }
          await expect(construct()).rejects.toThrow('Saved source ownership differs')
          const handoff = {
            groupID: 'activation-scenario',
            next,
            settleOriginal: async () => {
              await f.creator.restart()
              await f.creator.peer.replay()
              expect(
                await f.creator.journal.get(),
                JSON.stringify(
                  f.creator.errors.map((error) =>
                    error instanceof Error
                      ? { name: error.name, message: error.message, cause: error.cause }
                      : error,
                  ),
                ),
              ).toBeNull()
            },
            disposeAndDrain: async () => {
              snapshot = await f.creator.snapshot()
              await f.creator.close()
            },
            cleanupRecovery: async () => {},
          }
          await expect(createActivationHost(metadata).switchSource(handoff)).rejects.toBeInstanceOf(
            CommitBoundaryFault,
          )
          await expect(construct()).rejects.toThrow('Source handoff incomplete')
          expect(constructed).toBe(0)
          expect(replacement.publicationAttempts).toEqual([])
          expect(await f.creator.journal.get()).toEqual(original)
          await f.creator.close()
          blocked = false
          await f.creator.restart()
          await f.creator.peer.replay()
          expect(await f.creator.journal.get()).toBeNull()
          let cleanupFault = true
          const cleanupHandoff = {
            ...handoff,
            cleanupRecovery: async () => {
              if (cleanupFault && timing === 'before')
                throw new CommitBoundaryFault('Cleanup before')
              expect(await f.creator.journal.get()).toBeNull()
              if (cleanupFault) throw new CommitBoundaryFault('Cleanup landed')
            },
          }
          await expect(
            createActivationHost(metadata).switchSource(cleanupHandoff),
          ).rejects.toBeInstanceOf(CommitBoundaryFault)
          await expect(construct()).rejects.toThrow('Source handoff incomplete')
          expect(replacement.publicationAttempts).toEqual([])
          cleanupFault = false
          await createActivationHost(metadata).switchSource(cleanupHandoff)
          const peer = await construct()
          await peer.peer.resync()
          expect(await peer.outbox.getCommitCursor()).toBeNull()
          expect(await peer.journal.get()).toBeNull()
          await advance(peer)
          expect(replacement.publicationAttempts).toHaveLength(1)
          expect(replacement.publicationAttempts[0]?.publishID).not.toBe(original?.publishID)
          expect(replacement.publicationAttempts[0]?.expectedHead).toBeNull()
          expect(
            f.wire.publicationAttempts.filter(
              (request) => request.publishID === original?.publishID,
            ),
          ).toHaveLength(1)
        },
      )
    })
  }
}

for (const boundary of ['adopt', 'prove', 'slot.save', 'prepare', 'journal.clear'] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`accepted-only replay ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'normal commit crash boundaries retain duties and signed replay (%s)',
        async (variant) => {
          let seeding = false
          let replaying = false
          let childNodeID: string | undefined
          let commitTopicID: string | undefined
          let hits = 0
          let signatures = 0
          let publications = 0
          const invoke = async <TResult>(
            kind: typeof boundary,
            operation: () => Promise<TResult>,
          ): Promise<TResult> => {
            if (!replaying || boundary !== kind) return operation()
            hits++
            if (timing === 'landed') await operation()
            throw new CommitBoundaryFault(`Accepted replay ${kind}`)
          }
          const f = await activationScenario({
            variant,
            cleanup,
            creatorHooks: {
              hub: (adapter) => {
                const hub = withholdLiveCommitTraffic(adapter)
                const chain = hub.chain
                if (chain == null) throw new Error('Missing chain')
                return {
                  ...hub,
                  publish: (request) => {
                    if (replaying && request.transition != null) publications++
                    return hub.publish(request)
                  },
                  subscribe: (request) =>
                    request.topicID === commitTopicID && request.retention == null
                      ? invoke('prepare', async () => hub.subscribe(request))
                      : hub.subscribe(request),
                  chain: {
                    ...chain,
                    prove: (request) => {
                      const proof = decodeHubStatement(
                        decodeSignedHubStatement(request.proof).statement,
                      )
                      return proof.kind === 'proof' && toB64U(proof.node) === childNodeID
                        ? invoke('prove', () => chain.prove(request))
                        : chain.prove(request)
                    },
                  },
                }
              },
              params: (params) => {
                const journal = params.journal
                const store = params.anchorStore
                if (journal == null || store == null) throw new Error('Missing stores')
                return {
                  ...params,
                  journal: {
                    ...journal,
                    clear: (publishID) => invoke('journal.clear', () => journal.clear(publishID)),
                  },
                  anchorStore: {
                    ...store,
                    save: (slot) =>
                      slot.proved?.nodeID === childNodeID
                        ? invoke('slot.save', () => store.save(slot))
                        : store.save(slot),
                  },
                  adoptJournalled: (bytes) => invoke('adopt', () => params.adoptJournalled(bytes)),
                }
              },
            },
          })
          await f.creator.peer.resync()
          const bob = await f.invite({ member: f.creator })
          await bob.peer.resync()
          await bob.close()
          const build = buildRemoveCommit({
            identity: f.creator.identity,
            access: f.creator.access,
            memberDID: bob.identity.id,
            prepare: async () => ({
              ledgerEntries: [],
              options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
            }),
          })
          seeding = true
          await expect(
            f.creator.peer.commit({
              build: async () => {
                const pending = await build()
                const signRotation = pending.signRotation
                if (signRotation == null) throw new Error('Missing signer')
                return {
                  ...pending,
                  signRotation: async (request) => {
                    signatures++
                    commitTopicID = request.commitTopic
                    const signed = await signRotation(request)
                    childNodeID = toB64U(signed.child)
                    return signed
                  },
                  onAccepted: async () => {
                    if (seeding) throw new CommitBoundaryFault('Seed accepted journal')
                    await pending.onAccepted()
                  },
                }
              },
            }),
          ).rejects.toBeInstanceOf(CommitBoundaryFault)
          const original = await f.creator.journal.get()
          expect(original?.acceptedAs).toBeDefined()
          await f.creator.close()
          seeding = false
          replaying = true
          await f.creator.restart({ resync: false })
          const error = await f.creator.peer.replay().then(
            () => null,
            (error: unknown) => error,
          )
          if (!(boundary === 'journal.clear' && timing === 'landed'))
            expect(error).toBeInstanceOf(Error)
          else expect(error).toBeNull()
          expect(hits).toBeGreaterThan(0)
          expect(signatures).toBe(1)
          expect(publications).toBe(0)
          const retained = await f.creator.journal.get()
          expect(retained).toEqual(
            boundary === 'journal.clear' && timing === 'landed' ? null : original,
          )
          await f.creator.close()
          replaying = false
          await f.creator.restart()
          await f.creator.peer.replay()
          expect(await f.creator.journal.get()).toBeNull()
          expect((await f.creator.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
            childNodeID,
          )
        },
      )
    })
  }
}

for (const timing of ['before', 'landed'] as const) {
  describe(`outstanding source recovery cleanup ${timing}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'normal commit crash boundaries retain duties and signed replay (%s)',
      async (variant) => {
        const records = new Map<string, Uint8Array>()
        const metadata = {
          read: async (key: string) => records.get(key)?.slice() ?? null,
          write: async ({ key, value }: { key: string; value: Uint8Array }) => {
            records.set(key, value.slice())
          },
        }
        const f = await activationScenario({
          variant,
          cleanup,
          unanchored: true,
          authorize: () => true,
          metadata,
        })
        await f.creator.peer.resync()
        let interrupt = false
        const bob = await f.invite({
          member: f.creator,
          permission: 'admin',
          hooks: {
            params: (params) => {
              const journal = params.recoveryJournal
              if (journal == null) throw new Error('Missing recovery store')
              return {
                ...params,
                recoveryJournal: {
                  ...journal,
                  put: async (record) => {
                    await journal.put(record)
                    if (interrupt) throw new CommitBoundaryFault('Recovery persisted before crash')
                  },
                },
              }
            },
          },
        })
        await bob.peer.resync()
        const topicID = commitTopic(
          await bob.access.read((handle) => handle.deriveRecoverySecret()),
        )
        await bob.close()
        await advance(f.creator)
        const cursor = await f.creator.outbox.getCommitCursor()
        if (cursor == null) throw new Error('Missing original head')
        await f.wire.store.trim({ topicID, before: `${cursor.position}~` })
        const token = await signLedgerEntry({
          identity: bob.identity,
          entry: {
            type: 'activation.owed',
            groupID: 'activation-scenario',
            subject: bob.identity.id,
            value: 'source-cleanup',
          },
        })
        const intent = encodeOwedIntent({ owed: [token], awaitingBootstrap: null })
        await bob.recoveryJournal.putIntent(intent)
        interrupt = true
        await bob.restart({ resync: false })
        await bob.peer.recover().catch(() => {})
        const outstanding = await bob.recoveryJournal.get()
        expect(outstanding).not.toBeNull()
        if (outstanding == null) throw new Error('Recovery did not create a durable record')
        const owed = await bob.recoveryJournal.getIntent()
        expect(owed).not.toBeNull()
        if (owed == null) throw new Error('Lost owed intent')
        expect(decodeOwedIntent(owed).owed).toContain(token)
        const snapshot = await bob.snapshot()
        await bob.close()
        await f.creator.close()
        const replacement = wireFixture(cleanup, { authorize: () => true })
        const next = { logSource: `hub:${await replacement.store.storeID()}` }
        let cleanupFault = true
        const handoff = {
          groupID: 'activation-scenario',
          next,
          settleOriginal: async () => {
            expect(await bob.journal.get()).toBeNull()
          },
          disposeAndDrain: () => bob.close(),
          cleanupRecovery: async () => {
            if (cleanupFault && timing === 'before')
              throw new CommitBoundaryFault('Cleanup before record clear')
            await bob.recoveryJournal.clear(outstanding.publishID)
            if (cleanupFault) throw new CommitBoundaryFault('Cleanup clear landed')
          },
        }
        await expect(createActivationHost(metadata).switchSource(handoff)).rejects.toBeInstanceOf(
          CommitBoundaryFault,
        )
        let constructions = 0
        const construct = async () => {
          const source = await createActivationHost(metadata).source({
            groupID: 'activation-scenario',
            requested: next,
            anchored: false,
          })
          constructions++
          return f.open({ identity: bob.identity, snapshot, source, wire: replacement })
        }
        await expect(construct()).rejects.toThrow('Source handoff incomplete')
        expect(constructions).toBe(0)
        expect(await bob.recoveryJournal.get()).toEqual(timing === 'before' ? outstanding : null)
        expect(await bob.recoveryJournal.getIntent()).toEqual(owed)
        expect(replacement.publicationAttempts).toEqual([])
        cleanupFault = false
        await createActivationHost(metadata).switchSource(handoff)
        expect(await bob.recoveryJournal.get()).toBeNull()
        expect(await bob.recoveryJournal.getIntent()).toEqual(owed)
        const peer = await construct()
        await peer.peer.resync()
        expect(await peer.outbox.getCommitCursor()).toBeNull()
        await advance(peer)
        expect(replacement.publicationAttempts).toHaveLength(1)
        expect(replacement.publicationAttempts[0]?.expectedHead).toBeNull()
      },
    )
  })
}

for (const accepted of [false, true]) {
  describe(`hub replaced while stopped with accepted journal ${accepted}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'normal commit crash boundaries retain duties and signed replay (%s)',
      async (variant) => {
        let active = false
        const f = await activationScenario({
          variant,
          cleanup,
          unanchored: true,
          authorize: () => true,
          pinHubIdentity: true,
          creatorHooks: {
            hub: (hub) => ({
              ...hub,
              publish: (request) => {
                if (active && !accepted) throw new CommitBoundaryFault('Unaccepted publication')
                return hub.publish(request)
              },
            }),
            params: (params) => {
              const journal = params.journal
              const outbox = params.appOutbox
              if (journal == null || outbox == null) throw new Error('Missing durable stores')
              return {
                ...params,
                appOutbox: {
                  ...outbox,
                  putCommitCursor: async (cursor) => {
                    if (active) throw new CommitBoundaryFault('Cursor unavailable')
                    await outbox.putCommitCursor(cursor)
                  },
                },
                journal: {
                  ...journal,
                  clear: async (publishID) => {
                    if (active) throw new CommitBoundaryFault('Original journal retained')
                    await journal.clear(publishID)
                  },
                },
              }
            },
          },
        })
        await f.creator.peer.resync()
        active = true
        await expect(advance(f.creator)).rejects.toBeInstanceOf(CommitBoundaryFault)
        const original = await f.creator.journal.get()
        expect(original).not.toBeNull()
        expect(original?.acceptedAs != null).toBe(accepted)
        expect(await f.creator.outbox.getCommitCursor()).toBeNull()
        await f.creator.close()
        await f.wire.replaceServer()
        const next = { logSource: `hub:${await f.wire.store.storeID()}` }
        expect(next).not.toEqual(f.source)
        const attempts = f.wire.publicationAttempts.length
        let constructions = 0
        await expect(
          f.host
            .source({ groupID: 'activation-scenario', requested: next, anchored: false })
            .then(async () => {
              constructions++
              await f.creator.restart()
            }),
        ).rejects.toThrow('Saved source ownership differs')
        expect(constructions).toBe(0)
        await expect(f.creator.restart()).rejects.toThrow()
        expect(await f.creator.journal.get()).toEqual(original)
        expect(f.wire.publicationAttempts).toHaveLength(attempts)
        expect(
          await f.host.source({
            groupID: 'activation-scenario',
            requested: f.source,
            anchored: false,
          }),
        ).toEqual(f.source)
      },
    )
  })
}

import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveNodeID,
} from '@kumiai/hub-chain'
import { AuthorizationDeniedError, HeadMismatchError } from '@kumiai/hub-protocol'
import type { HubPublishParams, HubPublishTransition } from '@kumiai/hub-tunnel'
import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import type { GroupCrypto, ProvedPosition } from '@kumiai/rpc'
import { commitTopic, decodeOwedIntent, encodeOwedIntent } from '@kumiai/rpc'
import { fromB64U, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test } from 'vitest'

import { chat } from './app-lane-e2e.js'
import { CommitBoundaryFault, cleanup } from './fixtures/activation-crash.js'
import type { ActivationHooks, ActivationVariant } from './fixtures/activation-peer.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

type RecoveryPublication = Pick<
  HubPublishParams,
  'publishID' | 'topicID' | 'expectedHead' | 'transition'
>

function recoveryPublication(request: HubPublishParams): RecoveryPublication {
  return {
    publishID: request.publishID,
    topicID: request.topicID,
    expectedHead: request.expectedHead,
    transition: structuredClone(request.transition),
  }
}

type RecoveryBoundary =
  | 'request'
  | 'put'
  | 'publish'
  | 'markPublished'
  | 'confirm'
  | 'intent'
  | 'adopt'
  | 'prove'
  | 'save'
  | 'rearm'
  | 'clear'

for (const boundary of [
  'request',
  'put',
  'publish',
  'markPublished',
  'confirm',
  'intent',
  'adopt',
  'prove',
  'save',
  'rearm',
  'clear',
] as const) {
  for (const timing of ['before', 'landed'] as const) {
    describe(`recovery ${boundary} ${timing}`, () => {
      test.each(['ordinary', 'registry'] as const)(
        'recovery crash boundaries never prove a speculative candidate (%s)',
        async (variant) => {
          let active = false
          let hits = 0
          let parent: ProvedPosition | undefined
          let currentCrypto: GroupCrypto | undefined
          let speculativeProofCalls = 0
          let recoveryClearBeforeProof = false
          let originalIntent: Uint8Array | null = null
          let commitID = ''
          const attempts: Array<HubPublishTransition> = []
          let recoverySucceeded = false
          const invoke = async <TResult>(
            kind: RecoveryBoundary,
            operation: () => Promise<TResult>,
          ): Promise<TResult> => {
            if (!active || kind !== boundary) return operation()
            hits++
            if (timing === 'landed') await operation()
            throw new CommitBoundaryFault(`${kind} ${timing}`)
          }
          const f = await activationScenario({ variant, cleanup })
          await f.creator.peer.resync()
          const bob = await f.invite({
            member: f.creator,
            hooks: {
              crypto: (crypto) => {
                currentCrypto = crypto
                return crypto
              },
              hub: (adapter) => {
                const hub = withholdLiveCommitTraffic(adapter)
                const chain = hub.chain
                if (chain == null) throw new Error('Missing recovery chain')
                return {
                  ...hub,
                  chain: {
                    ...chain,
                    prove: async (request) => {
                      const statement = decodeHubStatement(
                        decodeSignedHubStatement(request.proof).statement,
                      )
                      if (statement.kind !== 'proof' || currentCrypto == null)
                        throw new Error('Missing proof context')
                      const key = await currentCrypto.hubEpochKey()
                      const installed = toB64U(
                        deriveNodeID({ chainID: statement.chainID, publicKey: key.publicKey }),
                      )
                      if (toB64U(statement.node) !== installed) speculativeProofCalls++
                      if (parent != null && currentCrypto.epoch() > parent.epoch)
                        return invoke('prove', async () => {
                          return chain.prove(request)
                        })
                      return chain.prove(request)
                    },
                  },
                  publish: async (request) => {
                    if (request.transition?.delegation == null) return hub.publish(request)
                    attempts.push(structuredClone(request.transition))
                    return invoke('publish', () => hub.publish(request))
                  },
                  subscribe: (request) =>
                    parent != null &&
                    (currentCrypto?.epoch() ?? 0) > parent.epoch &&
                    request.topicID === commitID &&
                    request.retention != null
                      ? invoke('rearm', async () => {
                          return hub.subscribe(request)
                        })
                      : hub.subscribe(request),
                }
              },
              mls: (mls) => ({
                ...mls,
                createRecoveryRequest: (request) =>
                  invoke('request', () => mls.createRecoveryRequest(request)),
                applyRecovery: async (request) => {
                  const candidate = await mls.applyRecovery(request)
                  if (candidate == null || 'renewalRequired' in candidate) return candidate
                  return {
                    ...candidate,
                    judgeVerdict: async (opened) => {
                      const installedBeforeConfirmation = currentCrypto?.epoch()
                      const result = await invoke('confirm', () => candidate.judgeVerdict(opened))
                      if (result === 'authoritative' && opened.verdict.verdict === 'confirmed')
                        expect(currentCrypto?.epoch()).toBe(installedBeforeConfirmation)
                      return result
                    },
                    onAccepted: () =>
                      invoke('adopt', async () => {
                        await candidate.onAccepted()
                      }),
                  }
                },
              }),
              params: (params) => {
                const journal = params.recoveryJournal
                const store = params.anchorStore
                if (store == null) throw new Error('Missing recovery slot')
                return {
                  ...params,
                  onRecovery: async (event) => {
                    if (event.phase === 'succeeded') recoverySucceeded = true
                    await params.onRecovery?.(event)
                  },
                  recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
                  anchorStore: {
                    ...store,
                    save: (slot) =>
                      parent != null && (slot.proved?.epoch ?? 0) > parent.epoch
                        ? invoke('save', async () => {
                            await store.save(slot)
                          })
                        : store.save(slot),
                  },
                  recoveryJournal: {
                    ...journal,
                    put: (record) => invoke('put', () => journal.put(record)),
                    markPublished: (request) =>
                      invoke('markPublished', () => journal.markPublished(request)),
                    putIntent: (intent) =>
                      invoke('intent', async () => {
                        await journal.putIntent(intent)
                        originalIntent = intent.slice()
                      }),
                    clear: async (publishID) => {
                      if (parent != null && (currentCrypto?.epoch() ?? 0) > parent.epoch)
                        recoveryClearBeforeProof ||=
                          (await store.load())?.proved?.epoch !== currentCrypto?.epoch()
                      return invoke('clear', async () => {
                        const saved = await store.load()
                        if (parent != null && (currentCrypto?.epoch() ?? 0) > parent.epoch)
                          expect(saved?.proved?.epoch).toBe(currentCrypto?.epoch())
                        await journal.clear(publishID)
                      })
                    },
                  },
                }
              },
            },
          })
          await bob.peer.resync()
          parent = (await bob.stores.stores.anchorStore.load())?.proved ?? undefined
          if (parent == null) throw new Error('Missing recovery parent')
          const token = await signLedgerEntry({
            identity: f.creator.identity,
            entry: {
              type: 'activation.owed',
              groupID: 'activation-scenario',
              subject: bob.identity.id,
              value: 'retained',
            },
          })
          await bob.close()
          originalIntent = encodeOwedIntent({
            inFlight: [token],
            owed: [],
            awaitingBootstrap: null,
          })
          await bob.recoveryJournal.putIntent(originalIntent)
          const carol = await f.invite({ member: f.creator })
          await carol.peer.resync()
          const info = await f.creator.connection.adapter.chain?.info({
            chainID: parent.chainID,
            nodes: [parent.nodeID],
          })
          const head = info?.nodes?.[0]?.head
          if (head == null) throw new Error('Missing outgoing commit')
          const secret = await bob.access.read((handle) => handle.deriveRecoverySecret())
          commitID = deriveBoundTopicID({
            chainID: fromB64U(parent.chainID),
            tag: commitTopic(secret),
          })
          await f.wire.store.trim({ topicID: commitID, before: `${head}~` })
          await bob.restart({ resync: false })
          active = true
          await bob.peer.recover().catch(() => {})
          await expect.poll(() => hits).toBeGreaterThan(0)
          await bob.close()
          const intentAfterCrash = await bob.recoveryJournal.getIntent()
          expect(intentAfterCrash).toEqual(originalIntent)
          expect(intentAfterCrash).not.toBeNull()
          if (intentAfterCrash == null) throw new Error('Lost owed intent')
          const owed = decodeOwedIntent(intentAfterCrash)
          expect([
            ...owed.owed,
            ...(owed.inFlight ?? []),
            ...(owed.awaitingBootstrap?.entries ?? []),
          ]).toContain(token)
          expect(speculativeProofCalls).toBe(0)
          expect(recoveryClearBeforeProof).toBe(false)
          const original = attempts[0]
          active = false
          f.wire.advance()
          f.wire.advance()
          recoverySucceeded = false
          await bob.restart({ resync: false })
          await bob.peer.replay()
          if (original != null && attempts.length > 1) {
            const replayed = attempts[1]
            if (replayed == null) throw new Error('Missing replay')
            expect(replayed.delegation).toEqual(original.delegation)
            expect(replayed.rotation).toEqual(original.rotation)
          }
          const recovered = await bob.peer.recover()
          if (!recovered.advanced)
            await expect.poll(() => recoverySucceeded, { timeout: 5000 }).toBe(true)
          await bob.peer.resync()
          expect(speculativeProofCalls).toBe(0)
          expect((await bob.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
            bob.crypto.epoch(),
          )
          expect(await bob.recoveryJournal.get()).toBeNull()
          await bob.restart()
          expect(await bob.recoveryJournal.get()).toBeNull()
        },
      )
    })
  }
}

async function strandedRecovery(params: {
  variant: ActivationVariant
  hooks: ActivationHooks
  creatorHooks?: ActivationHooks
  rendezvousOnly?: boolean
  commitTopicReady?: (topicID: string) => void
}) {
  const f = await activationScenario({
    variant: params.variant,
    cleanup,
    creatorHooks: params.creatorHooks,
  })
  await f.creator.peer.resync()
  if (params.commitTopicReady != null) {
    const root = (await f.creator.stores.stores.anchorStore.load())?.proved
    if (root == null) throw new Error('Missing root')
    const secret = await f.creator.access.read((handle) => handle.deriveRecoverySecret())
    params.commitTopicReady(
      deriveBoundTopicID({ chainID: fromB64U(root.chainID), tag: commitTopic(secret) }),
    )
  }
  const bob = await f.invite({ member: f.creator, hooks: params.hooks })
  if (params.rendezvousOnly)
    await expect(bob.peer.resync()).rejects.toMatchObject({
      code: 'KM04',
      data: { reason: 'AUTHORIZATION_DENIED' },
    })
  else await bob.peer.resync()
  const parent = (await bob.stores.stores.anchorStore.load())?.proved
  if (parent == null) throw new Error('Missing installed parent')
  const token = await signLedgerEntry({
    identity: f.creator.identity,
    entry: {
      type: 'activation.owed',
      groupID: 'activation-scenario',
      subject: bob.identity.id,
      value: 'retained',
    },
  })
  if (params.rendezvousOnly) {
    const offlineToken = await signLedgerEntry({
      identity: f.creator.identity,
      entry: {
        type: 'activation.offline',
        groupID: 'activation-scenario',
        subject: bob.identity.id,
        value: 'installed',
      },
    })
    const offline = await f.creator.access.read((group) =>
      commitLedgerEntries({
        identity: f.creator.identity,
        group,
        tokens: [offlineToken],
        yield: false,
      }),
    )
    await bob.installUnpublishedCommit({
      commit: offline.commitMessage,
      ledgerEntries: [offlineToken],
      carriedTokens: offline.carriedTokens,
    })
  }
  await bob.close()
  const intent = encodeOwedIntent({ inFlight: [token], owed: [], awaitingBootstrap: null })
  await bob.recoveryJournal.putIntent(intent)
  const carol = await f.invite({ member: f.creator, hooks: params.creatorHooks })
  await carol.peer.resync()
  const info = await f.creator.connection.adapter.chain?.info({
    chainID: parent.chainID,
    nodes: [parent.nodeID],
  })
  const head = info?.nodes?.[0]?.head
  if (head == null) throw new Error('Missing outgoing commit')
  const secret = await bob.access.read((handle) => handle.deriveRecoverySecret())
  const commitID = deriveBoundTopicID({
    chainID: fromB64U(parent.chainID),
    tag: commitTopic(secret),
  })
  await f.wire.store.trim({ topicID: commitID, before: `${head}~` })
  return { ...f, bob, parent, intent, token, commitID }
}

test.each(['ordinary', 'registry'] as const)(
  'confirmed recovery completes the public tail in order (%s)',
  async (variant) => {
    const order: Array<string> = []
    let armed = false
    let installed: GroupCrypto | undefined
    let parentEpoch = 0
    const held = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const f = await strandedRecovery({
      variant,
      hooks: {
        crypto: (crypto) => {
          installed = crypto
          return crypto
        },
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          const chain = hub.chain
          if (chain == null) throw new Error('Missing chain')
          return {
            ...hub,
            chain: {
              ...chain,
              prove: async (request) => {
                const result = await chain.prove(request)
                if (armed && installed != null && installed.epoch() > parentEpoch) {
                  const statement = decodeHubStatement(
                    decodeSignedHubStatement(request.proof).statement,
                  )
                  const key = await installed.hubEpochKey()
                  if (
                    statement.kind === 'proof' &&
                    toB64U(statement.node) ===
                      toB64U(deriveNodeID({ chainID: statement.chainID, publicKey: key.publicKey }))
                  )
                    order.push('prove')
                }
                return result
              },
            },
            subscribe: async (request) => {
              const result = await hub.subscribe(request)
              if (
                armed &&
                request.topicID === f.commitID &&
                request.retention != null &&
                (installed?.epoch() ?? 0) > parentEpoch
              )
                order.push('rearm')
              return result
            },
          }
        },
        mls: (mls) => ({
          ...mls,
          applyRecovery: async (request) => {
            const candidate = await mls.applyRecovery(request)
            if (candidate == null || 'renewalRequired' in candidate) return candidate
            return {
              ...candidate,
              judgeVerdict: async (opened) => {
                expect(installed?.epoch()).toBe(parentEpoch)
                order.push('confirmation-held')
                entered.resolve()
                await held.promise
                expect(installed?.epoch()).toBe(parentEpoch)
                const result = await candidate.judgeVerdict(opened)
                if (result === 'authoritative' && opened.verdict.verdict === 'confirmed')
                  order.push('confirm')
                return result
              },
              onAccepted: async () => {
                await candidate.onAccepted()
                order.push('adopt')
              },
            }
          },
        }),
        params: (params) => {
          const store = params.anchorStore
          if (store == null) throw new Error('Missing slot')
          return {
            ...params,
            recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
            protocols: {
              get chat() {
                if (armed && (installed?.epoch() ?? 0) > parentEpoch) order.push('build')
                return chat
              },
            },
            anchorStore: {
              ...store,
              save: async (slot) => {
                await store.save(slot)
                if (armed && (slot.proved?.epoch ?? 0) > parentEpoch) order.push('save')
              },
            },
            recoveryJournal: {
              ...params.recoveryJournal,
              clear: async (publishID) => {
                order.push('clear')
                const expected = ['confirm', 'adopt', 'prove', 'save', 'rearm', 'build', 'clear']
                expect(expected.map((step) => order.indexOf(step))).toEqual(
                  [...expected.map((step) => order.indexOf(step))].sort((a, b) => a - b),
                )
                for (const step of expected) expect(order).toContain(step)
                await params.recoveryJournal.clear(publishID)
              },
            },
          }
        },
      },
    })
    parentEpoch = f.parent.epoch
    const beforeConfirmation = await f.bob.snapshot()
    armed = true
    await f.bob.restart({ resync: false })
    const recovery = f.bob.peer.recover()
    cleanup.push(async () => held.resolve())
    await expect
      .poll(() => order.length > 0 || f.bob.crypto.epoch() > parentEpoch, { timeout: 5000 })
      .toBe(true)
    await entered.promise
    expect(f.bob.crypto.epoch()).toBe(parentEpoch)
    expect(await f.bob.snapshot()).toEqual(beforeConfirmation)
    expect((await f.bob.stores.stores.anchorStore.load())?.proved).toEqual(f.parent)
    held.resolve()
    expect((await recovery).advanced).toBe(true)
    expect(await f.bob.recoveryJournal.get()).toBeNull()
  },
)

test.each(['ordinary', 'registry'] as const)(
  'a disconnect during the commit topic subscription ends recovery and keeps its journal (%s)',
  async (variant) => {
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    let armed = false
    let builds = 0
    let commitID = ''
    let parentEpoch = 0
    let installed: GroupCrypto | undefined
    const f = await strandedRecovery({
      variant,
      hooks: {
        crypto: (crypto) => {
          installed = crypto
          return crypto
        },
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          return {
            ...hub,
            subscribe: async (request) => {
              if (
                armed &&
                request.topicID === commitID &&
                request.retention != null &&
                (installed?.epoch() ?? 0) > parentEpoch
              ) {
                entered.resolve()
                await released.promise
              }
              return hub.subscribe(request)
            },
          }
        },
        params: (params) => ({
          ...params,
          recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
          protocols: {
            get chat() {
              if (armed && (installed?.epoch() ?? 0) > parentEpoch) builds++
              return chat
            },
          },
        }),
      },
    })
    cleanup.push(async () => released.resolve())
    commitID = f.commitID
    parentEpoch = f.parent.epoch
    armed = true
    await f.bob.restart({ resync: false })
    let isSettled = false
    const recovery = f.bob.peer.recover().then(
      () => {
        isSettled = true
      },
      () => {
        isSettled = true
      },
    )
    await entered.promise
    const buildsBefore = builds
    await f.bob.connection.goOffline()
    await expect.poll(() => isSettled, { timeout: 10_000 }).toBe(true)
    await recovery
    expect(builds).toBe(buildsBefore)
    expect(await f.bob.recoveryJournal.get()).not.toBeNull()
    released.resolve()
    await f.bob.connection.goOnline()
    await f.bob.peer.resync()
    await expect.poll(async () => await f.bob.recoveryJournal.get(), { timeout: 20_000 }).toBeNull()
    expect(f.bob.crypto.epoch()).toBeGreaterThan(parentEpoch)
    await expect.poll(() => f.bob.peer.isActivated(), { timeout: 20_000 }).toBe(true)
    expect(builds).toBeGreaterThan(buildsBefore)
  },
)

for (const replayCondition of ['spent nonce', 'expired delegation'] as const) {
  test.each(['ordinary', 'registry'] as const)(
    `accepted recovery replays exact publication after ${replayCondition} (%s)`,
    async (variant) => {
      let interrupt = true
      const accepted: Array<{ request: RecoveryPublication; position: string }> = []
      const f = await strandedRecovery({
        variant,
        hooks: {
          hub: (adapter) => {
            const hub = withholdLiveCommitTraffic(adapter)
            return {
              ...hub,
              publish: async (request) => {
                const result = await hub.publish(request)
                if (request.transition?.delegation != null) {
                  accepted.push({
                    request: recoveryPublication(request),
                    position: result.sequenceID,
                  })
                  if (interrupt) throw new CommitBoundaryFault('accepted reply lost')
                }
                return result
              },
            }
          },
          params: (params) => ({
            ...params,
            recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
          }),
        },
      })
      await f.bob.restart({ resync: false })
      await f.bob.peer.recover().catch(() => {})
      await expect.poll(() => accepted.length, { timeout: 5000 }).toBeGreaterThan(0)
      expect(accepted).toHaveLength(1)
      await f.bob.close()
      if (replayCondition === 'expired delegation') {
        f.wire.advance()
        f.wire.advance()
      }
      interrupt = false
      await f.bob.restart({ resync: false })
      await f.bob.peer.replay()
      expect(accepted.length).toBeGreaterThanOrEqual(2)
      expect(accepted[1]).toEqual(accepted[0])
      expect(await f.bob.recoveryJournal.getIntent()).toEqual(f.intent)
    },
  )
}

for (const timing of ['before', 'landed'] as const) {
  test.each(['ordinary', 'registry'] as const)(
    `lost candidate retains intent across ${timing} abandonment failure (%s)`,
    async (variant) => {
      let abandon = false
      let hits = 0
      let discard = 0
      const f = await strandedRecovery({
        variant,
        hooks: {
          hub: withholdLiveCommitTraffic,
          mls: (mls) => ({
            ...mls,
            discardRecoveryRequest: (requestID) => {
              discard++
              mls.discardRecoveryRequest(requestID)
            },
            applyRecovery: async (request) => {
              const pending = await mls.applyRecovery(request)
              if (pending == null || 'renewalRequired' in pending) return pending
              return {
                ...pending,
                judgeVerdict: async () => {
                  throw new CommitBoundaryFault('confirmation lost')
                },
              }
            },
          }),
          params: (params) => ({
            ...params,
            recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
            recoveryJournal: {
              ...params.recoveryJournal,
              markAbandoned: async (record) => {
                if (!abandon) return params.recoveryJournal.markAbandoned(record)
                hits++
                if (timing === 'landed') await params.recoveryJournal.markAbandoned(record)
                throw new CommitBoundaryFault('abandonment uncertain')
              },
            },
          }),
        },
      })
      await f.bob.restart({ resync: false })
      await f.bob.peer.recover().catch(() => {})
      await expect
        .poll(async () => (await f.bob.recoveryJournal.get())?.position, { timeout: 5000 })
        .toBeTypeOf('string')
      const accepted = await f.bob.recoveryJournal.get()
      expect(accepted?.position).toBeTypeOf('string')
      await f.bob.close()
      abandon = true
      await f.bob.restart({ resync: false })
      await f.bob.peer.replay().catch(() => {})
      expect(hits).toBeGreaterThan(0)
      expect(await f.bob.recoveryJournal.getIntent()).toEqual(f.intent)
      expect((await f.bob.stores.stores.anchorStore.load())?.proved).toEqual(f.parent)
      expect(f.bob.crypto.epoch()).toBe(f.parent.epoch)
      const retained = await f.bob.recoveryJournal.get()
      expect(retained?.publishID).toBe(accepted?.publishID)
      expect(retained?.abandoned ?? false).toBe(timing === 'landed')
      expect(discard).toBeGreaterThan(0)
    },
  )
}

for (const classification of [
  'expired absent child',
  'failed absent child lookup',
  'head mismatch',
] as const) {
  test.each(['ordinary', 'registry'] as const)(
    `unaccepted recovery classifies ${classification} and preserves intent (%s)`,
    async (variant) => {
      let block = true
      let lookups = 0
      let abandoned = 0
      const requests: Array<Uint8Array> = []
      const fresh = Promise.withResolvers<void>()
      const attempts: Array<RecoveryPublication> = []
      const f = await strandedRecovery({
        variant,
        hooks: {
          hub: (adapter) => {
            const hub = withholdLiveCommitTraffic(adapter)
            const chain = hub.chain
            if (chain == null) throw new Error('Missing chain')
            return {
              ...hub,
              chain: {
                ...chain,
                info: async (request) => {
                  if (request.nodes?.length === 2) {
                    lookups++
                    if (classification === 'failed absent child lookup')
                      throw new CommitBoundaryFault('child lookup unavailable')
                  }
                  return chain.info(request)
                },
              },
              publish: async (request) => {
                if (request.transition?.delegation != null) {
                  attempts.push(recoveryPublication(request))
                  if (block) throw new CommitBoundaryFault('before publication')
                  if (classification === 'head mismatch') throw new HeadMismatchError()
                }
                return hub.publish(request)
              },
            }
          },
          mls: (mls) => ({
            ...mls,
            createRecoveryRequest: async (request) => {
              if (attempts.length > 0) await fresh.promise
              const bytes = await mls.createRecoveryRequest(request)
              requests.push(bytes.slice())
              return bytes
            },
          }),
          params: (params) => ({
            ...params,
            recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
            recoveryJournal: {
              ...params.recoveryJournal,
              markAbandoned: async (record) => {
                abandoned++
                await params.recoveryJournal.markAbandoned(record)
              },
            },
          }),
        },
      })
      await f.bob.restart({ resync: false })
      await f.bob.peer.recover().catch(() => {})
      await expect.poll(() => attempts.length, { timeout: 5000 }).toBeGreaterThan(0)
      const original = await f.bob.recoveryJournal.get()
      cleanup.push(async () => fresh.resolve())
      const initialRequests = requests.length
      expect(original).not.toBeNull()
      expect(original?.position).toBeNull()
      await f.bob.close()
      block = false
      if (classification !== 'head mismatch') {
        f.wire.advance()
        f.wire.advance()
      }
      await f.bob.restart({ resync: false })
      await f.bob.peer.replay().catch(() => {})
      expect(attempts.length).toBeGreaterThanOrEqual(2)
      expect(abandoned).toBe(0)
      expect(await f.bob.recoveryJournal.getIntent()).toEqual(f.intent)
      expect((await f.bob.stores.stores.anchorStore.load())?.proved).toEqual(f.parent)
      if (classification === 'failed absent child lookup') {
        expect(lookups).toBeGreaterThan(0)
        expect(await f.bob.recoveryJournal.get()).toEqual(original)
      } else {
        expect(await f.bob.recoveryJournal.get()).toBeNull()
        block = true
        fresh.resolve()
        await f.bob.peer.recover().catch(() => {})
        expect(requests.length).toBeGreaterThan(initialRequests)
        expect(requests[initialRequests]).not.toEqual(requests[initialRequests - 1])
        expect(attempts.at(-1)?.transition?.delegation).not.toEqual(
          attempts[0]?.transition?.delegation,
        )
      }
    },
  )
}

for (const refusal of ['policy', 'unconfirmed', 'renewal'] as const) {
  test.each(['ordinary', 'registry'] as const)(
    `recovery ${refusal} holds retain installed authority and intent (%s)`,
    async (variant) => {
      let held = false
      let creatorCrypto: GroupCrypto | undefined
      let requests = 0
      let discarded = 0
      const f = await strandedRecovery({
        variant,
        creatorHooks: {
          crypto: (crypto) => {
            creatorCrypto = crypto
            return crypto
          },
          mls: (mls) => ({
            ...mls,
            processCommit: async (request) =>
              held && refusal === 'policy'
                ? {
                    advanced: false,
                    epochBefore: creatorCrypto?.epoch() ?? 0,
                    epochAfter: creatorCrypto?.epoch() ?? 0,
                    refusal: 'policy',
                  }
                : mls.processCommit(request),
          }),
        },
        hooks: {
          hub: withholdLiveCommitTraffic,
          mls: (mls) => ({
            ...mls,
            createRecoveryRequest: async (request) => {
              requests++
              return mls.createRecoveryRequest(request)
            },
            applyRecovery: async (request) => {
              if (held && refusal === 'renewal') return { renewalRequired: true }
              const candidate = await mls.applyRecovery(request)
              if (candidate == null || 'renewalRequired' in candidate) return candidate
              return {
                ...candidate,
                judgeVerdict: (opened) =>
                  held && refusal === 'unconfirmed'
                    ? Promise.resolve('advisory')
                    : candidate.judgeVerdict(opened),
                onDiscarded: () => {
                  discarded++
                  candidate.onDiscarded()
                },
              }
            },
          }),
          params: (params) => ({
            ...params,
            recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
          }),
        },
      })
      await f.bob.restart({ resync: false })
      held = true
      expect((await f.bob.peer.recover()).advanced).toBe(false)
      expect(f.bob.crypto.epoch()).toBe(f.parent.epoch)
      expect((await f.bob.stores.stores.anchorStore.load())?.proved).toEqual(f.parent)
      expect(await f.bob.recoveryJournal.getIntent()).toEqual(f.intent)
      const before = requests
      await f.bob.peer.resync()
      expect(requests).toBe(before)
      if (refusal === 'policy') {
        expect((await f.bob.recoveryJournal.get())?.abandoned).toBe(true)
        expect(discarded).toBeGreaterThan(0)
      }
      held = false
    },
  )
}

test.each(['ordinary', 'registry'] as const)(
  'R-only recovery publishes through refused commit retention and rearms installed child (%s)',
  async (variant) => {
    let measuring = false
    let installed: GroupCrypto | undefined
    let retained = 0
    let refused = 0
    let commitID = ''
    let delegated = 0
    let installedEpoch = 0
    const f = await strandedRecovery({
      variant,
      rendezvousOnly: true,
      commitTopicReady: (topicID) => {
        commitID = topicID
      },
      hooks: {
        crypto: (crypto) => {
          installed = crypto
          return crypto
        },
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          return {
            ...hub,
            subscribe: async (request) => {
              if (request.topicID === commitID && request.retention != null) {
                retained++
                if (!measuring || (installed?.epoch() ?? 0) <= installedEpoch) {
                  refused++
                  throw new AuthorizationDeniedError()
                }
              }
              return hub.subscribe(request)
            },
            publish: async (request) => {
              if (request.transition?.delegation != null) delegated++
              return hub.publish(request)
            },
          }
        },
        params: (params) => ({
          ...params,
          recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
        }),
      },
    })
    installedEpoch = f.bob.crypto.epoch()
    measuring = true
    await f.bob.restart({ resync: false })
    expect((await f.bob.peer.recover()).advanced).toBe(true)
    expect(delegated).toBeGreaterThan(0)
    expect(refused).toBeGreaterThan(0)
    expect(retained).toBeGreaterThan(refused)
    expect((await f.bob.stores.stores.anchorStore.load())?.proved?.epoch).toBe(f.bob.crypto.epoch())
    expect(await f.bob.recoveryJournal.get()).toBeNull()
    expect(await f.bob.recoveryJournal.getIntent()).not.toBeNull()
  },
)

test.each(['ordinary', 'registry'] as const)(
  'unconfirmed candidate keeps its request until key expiry then abandons before replacement (%s)',
  async (variant) => {
    let offset = 0
    const requestIDs: Array<string> = []
    const abandoned: Array<string> = []
    const discarded: Array<string> = []
    const f = await strandedRecovery({
      variant,
      hooks: {
        hub: withholdLiveCommitTraffic,
        mls: (mls) => ({
          ...mls,
          createRecoveryRequest: async (request) => {
            requestIDs.push(request.requestID)
            return mls.createRecoveryRequest(request)
          },
          discardRecoveryRequest: (requestID) => {
            discarded.push(requestID)
            mls.discardRecoveryRequest(requestID)
          },
          applyRecovery: async (request) => {
            const candidate = await mls.applyRecovery(request)
            if (candidate == null || 'renewalRequired' in candidate) return candidate
            return { ...candidate, judgeVerdict: async () => 'advisory' }
          },
        }),
        params: (params) => ({
          ...params,
          runtime: createRuntime({
            ...params.runtime,
            monotonicNow: () => performance.now() + offset,
          }),
          recovery: { timeoutMs: 500, deadlineMs: 5000, getDelayMs: () => 0 },
          recoveryJournal: {
            ...params.recoveryJournal,
            markAbandoned: async (record) => {
              await params.recoveryJournal.markAbandoned(record)
              abandoned.push(record.publishID)
            },
          },
        }),
      },
    })
    await f.bob.restart({ resync: false })
    expect((await f.bob.peer.recover()).advanced).toBe(false)
    const accepted = await f.bob.recoveryJournal.get()
    expect(accepted?.position).toBeTypeOf('string')
    expect(requestIDs).toHaveLength(1)
    expect(abandoned).toHaveLength(0)
    expect(requestIDs).toHaveLength(1)
    offset += 121000
    expect((await f.bob.peer.recover()).advanced).toBe(false)
    expect(abandoned).toContain(accepted?.publishID)
    expect(discarded).toContain(requestIDs[0])
    expect(f.bob.crypto.epoch()).toBe(f.parent.epoch)
    expect((await f.bob.stores.stores.anchorStore.load())?.proved).toEqual(f.parent)
    expect(await f.bob.recoveryJournal.getIntent()).toEqual(f.intent)
  },
)

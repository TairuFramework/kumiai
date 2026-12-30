import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromB64U, fromUTF, toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, vi } from 'vitest'

import { requestedNodes, validateInfo } from '../../src/adoption-validation.js'
import type { AnchorSlot } from '../../src/anchor.js'
import { createAnchorSlotQueue } from '../../src/anchor-slot.js'
import { createAnchoredRecoveryFlow } from '../../src/anchored-recovery-flow.js'
import { createAnchoredCommitWalker } from '../../src/anchored-walk.js'
import { decodeCommitFrame, encodeCommitFrame } from '../../src/commit-frame.js'
import type { PendingRecovery } from '../../src/crypto.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../../src/handshake.js'
import { createHostBoundary } from '../../src/host-boundary.js'
import { createRegistrationCoordinator, readHubIdentity } from '../../src/hub-activation.js'
import { createHubMux } from '../../src/hub-mux.js'
import { createHubProofManager } from '../../src/hub-proof.js'
import type { InstalledNodeWatcher } from '../../src/node-status.js'
import { createEpochRuntime } from '../../src/peer-epoch.js'
import { createOwedIntent } from '../../src/peer-owed-intent.js'
import { createPeerState } from '../../src/peer-state.js'
import {
  decodeRecoveryVerdict,
  encodeRecoveryConfirmRequest,
  encodeRecoveryVerdict,
} from '../../src/recovery.js'
import {
  type ConfirmationOutcome,
  type ConfirmationWaiter,
  confirmationTag,
  waitForRecoveryConfirmation,
} from '../../src/recovery-confirmation.js'
import { mergeOwedIntent } from '../../src/recovery-journal.js'
import {
  encodeOwedIntent,
  encodeRecoveryAttempt,
  type OpenRecoveryRecord,
  openRecoveryRecord,
  recoveryIdentity,
} from '../../src/recovery-record.js'
import { inboxTopic } from '../../src/topic.js'
import { createTopicBindings } from '../../src/topic-bindings.js'
import { createTopicResolver } from '../../src/topic-resolver.js'
import { createFakeCrypto, fakeEpochSecret } from './fake-crypto.js'
import { createMemoryGroupMLS, type MemoryGroupMLS, memoryNextLineage } from './memory-group-mls.js'
import { createMemoryAppOutbox } from './outbox.js'

const installedGeneration = {}

export async function recoveryFlowFixture(
  options: { localEpoch?: number; parentEpoch?: number; distinctBranches?: boolean } = {},
) {
  const localEpoch = options.localEpoch ?? 0
  const parentEpoch = options.parentEpoch ?? 0
  const serverIdentity = randomIdentity()
  const device = randomIdentity()
  const responder = randomIdentity()
  const wire = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const store = createMemoryStore()
  let now = Date.now()
  const server = createHub({
    identity: serverIdentity,
    store,
    transport: wire.server,
    purge: false,
    signReply: true,
    now: () => Math.floor(now / 1000),
  })
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: device.id,
    authenticatedHub: {
      identity: device,
      getHubDID: () => serverIdentity.id,
      createTransport: () => wire.client,
    },
  })
  const responderWire = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  server.server.handle(responderWire.server)
  const responderAdapter = createHubLike({
    runtime: createRuntime(),
    localDID: responder.id,
    authenticatedHub: {
      identity: responder,
      getHubDID: () => serverIdentity.id,
      createTransport: () => responderWire.client,
    },
  })
  onTestFinished(async () => {
    await responderAdapter.dispose()
    await responderWire.dispose()
    await adapter.dispose()
    await server.dispose()
    await wire.dispose()
  })
  const chain = adapter.chain
  if (chain == null) throw new Error('Missing chain')
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const anchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const secret = new Uint8Array(32).fill(11)
  const hubEpochSeed = ({ epoch, lineage }: { epoch: number; lineage: string }) =>
    fakeEpochSecret({
      epoch,
      label: 'kumiai/hub-epoch-key/v1',
      ...(options.distinctBranches ? { base: sha256(fromUTF(lineage)) } : {}),
    })
  const branches = new Map<number, string>([
    [parentEpoch, toB64U(sha256(fromUTF(JSON.stringify(['memory-group', parentEpoch]))))],
  ])
  const key = (epoch: number, lineage = branches.get(epoch) ?? bob.snapshot().lineage) =>
    hubKeyPairFromSeed(hubEpochSeed({ epoch, lineage }))
  const chainID = deriveChainID(genesis.publicKey)
  const node = (epoch: number) => toB64U(deriveNodeID({ chainID, publicKey: key(epoch).publicKey }))
  const members = [device.id, responder.id]
  const bob = createMemoryGroupMLS({
    epoch: parentEpoch,
    hubEpochSeed,
    localDID: responder.id,
    members,
    hubAnchor: anchor,
    recoverySecret: secret,
  })
  let durableMLS = createMemoryGroupMLS({
    epoch: localEpoch,
    hubEpochSeed,
    localDID: device.id,
    members,
    hubAnchor: anchor,
    recoverySecret: secret,
  }).snapshot()
  bob.exportRecoverySecret = () => secret.slice()
  const identity = await readHubIdentity({ mls: bob })
  if (identity == null) throw new Error('Missing identity')
  await chain.register({
    genesisKey: genesis.publicKey,
    genesis: encodeSignedHubStatement(
      signHubStatement({
        secretKey: genesis.secretKey,
        statement: {
          kind: 'genesis',
          chainID,
          rootEpoch: parentEpoch,
          rootKey: key(parentEpoch).publicKey,
          rendezvousKey: deriveRendezvousKeyPair(secret).publicKey,
          initialControllerKey: null,
          commitTag: identity.commitTag,
          rendezvousTag: identity.rendezvousTag,
        },
      }),
    ),
  })
  const journal = createMemoryRecoveryJournal()
  const order: Array<string> = []
  const put = journal.put.bind(journal)
  const mark = journal.markPublished.bind(journal)
  const abandon = journal.markAbandoned.bind(journal)
  vi.spyOn(journal, 'markAbandoned').mockImplementation(async (value) => {
    order.push('markAbandoned')
    await abandon(value)
  })
  const clear = journal.clear.bind(journal)
  vi.spyOn(journal, 'put').mockImplementation(async (value) => {
    order.push('journal.put')
    await put(value)
  })
  vi.spyOn(journal, 'markPublished').mockImplementation(async (value) => {
    order.push('markPublished')
    await mark(value)
  })
  vi.spyOn(journal, 'clear').mockImplementation(async (value) => {
    order.push('recovery.clear')
    await clear(value)
  })
  let slot: AnchorSlot = { anchor: { epoch: localEpoch, secret: secret.slice() }, proved: null }
  const savedIntent = encodeOwedIntent({ owed: ['already-owed'], awaitingBootstrap: null })
  await journal.putIntent(savedIntent)
  const hooks = {
    confirm: async () => {},
    intent: async () => {},
    adopt: async () => {},
    prepare: async () => {},
    lifecycle: async () => {},
    build: async () => {},
    apply: async () => {},
  }
  let verdict:
    | 'confirmed'
    | 'superseded'
    | 'policy'
    | 'floor'
    | 'binding'
    | 'lapse'
    | 'advisory'
    | 'unconfirmed' = 'confirmed'
  let publishReplyLost = false
  const published: Array<OpenRecoveryRecord> = []
  const adopted = vi.fn<() => void>()
  const freshRequests: Array<string> = []
  const freshCandidates: Array<OpenRecoveryRecord> = []
  const publicByteCandidateBuilds = vi.fn<() => void>()
  const prove = chain.prove.bind(chain)
  vi.spyOn(chain, 'prove').mockImplementation(async (params) => {
    order.push('prove')
    return prove(params)
  })
  const waiters = new Map<string, ConfirmationWaiter>()
  const mux = createHubMux({ hub: adapter, localDID: device.id, subscribeRetryDelaysMs: [] })
  mux.start()
  onTestFinished(() => mux.dispose())
  const rearm = mux.rearmTopic
  vi.spyOn(mux, 'rearmTopic').mockImplementation((topicID) => {
    order.push('rearmCommit')
    rearm(topicID)
  })
  const controller = new AbortController()
  const outbox = createMemoryAppOutbox()
  const cursorWrite = outbox.putCommitCursor.bind(outbox)
  vi.spyOn(outbox, 'putCommitCursor').mockImplementation(async (value) => {
    order.push('childCursor')
    await cursorWrite(value)
  })
  const reopen = () => {
    journal.revive()
    const crypto = createFakeCrypto({
      epoch: durableMLS.epoch,
      hubAnchor: anchor,
      hubEpochSeed: (epoch) => hubEpochSeed({ epoch, lineage: mls.snapshot().lineage }),
    })
    const mls: MemoryGroupMLS = createMemoryGroupMLS({
      restore: durableMLS,
      hubEpochSeed,
      onAdvance: (epoch) => crypto.setEpoch(epoch),
    })
    mls.exportRecoverySecret = () => secret.slice()
    vi.spyOn(mls, 'applyRecovery').mockImplementationOnce(async () => {
      publicByteCandidateBuilds()
      throw new Error('No reconstructed candidate')
    })
    const save = vi.fn(async (next: AnchorSlot) => {
      order.push('slot.save')
      slot = structuredClone(next)
    })
    const peerState = createPeerState({ epoch: durableMLS.epoch })
    const owed = createOwedIntent({
      state: peerState,
      host: { mls, recoveryJournal: journal },
      reportedBlocks: new Map(),
      assertLive: () => controller.signal.throwIfAborted(),
      blockRecovery: (error) => {
        throw error
      },
    })
    const slots = createAnchorSlotQueue({
      store: { load: async () => structuredClone(slot), save },
    })
    const proofs = createHubProofManager({
      identity,
      crypto,
      hub: adapter,
      slots,
      localDID: device.id,
      now: () => now,
      signal: controller.signal,
      exportRecoverySecret: async () => secret.slice(),
    })
    const bindings = createTopicBindings({
      source: 'hub:recovery',
      identity,
      hub: adapter,
      proofs,
      localDID: device.id,
      installedStatus: async () => {
        const status = (await chain.info({ chainID: identity.chainID, nodes: [node(mls.epoch())] }))
          .nodes?.[0]
        if (status == null) throw new Error('Missing installed node')
        return status
      },
      loadTrustedCursor: async () => null,
      signal: controller.signal,
    })
    const rollbacks: Array<unknown> = []
    bindings.events.on('rollbackSuspected', (position) => {
      rollbacks.push(position)
    })
    onTestFinished(() => expect(rollbacks).toEqual([]))
    const watcher: InstalledNodeWatcher = {
      replace: () => {},
      trigger: () => {},
      check: async () => {
        throw new Error('Unexpected watcher check')
      },
      dispose: () => {},
      drained: async () => {},
    }
    const applied: Array<string> = []
    const walker = createAnchoredCommitWalker({
      source: 'hub:recovery',
      localDID: device.id,
      identity,
      mux,
      mls,
      outbox,
      proofs,
      bindings,
      watcher,
      drain: async () => {},
      findUndecodable: () => undefined,
      onWalked: () => {},
      onStranded: () => {},
      afterAdvance: async () => {},
      onError: (error) => {
        throw error
      },
      signal: controller.signal,
      apply: async (message) => {
        if (message.senderDID === responder.id) await hooks.apply()
        const commit = decodeCommitFrame(decodeHandshakeFrame(message.payload).payload).commit
        const result = await mls.processCommit({
          commit,
          context: { senderDID: message.senderDID },
          ...(message.transition == null
            ? {}
            : { transition: { ...message.transition, topicID: message.topicID } }),
        })
        if (result.advanced) {
          durableMLS = mls.snapshot()
          applied.push(message.sequenceID)
        }
        return result
      },
    })
    const resolver = createTopicResolver({ chainID: fromB64U(identity.chainID) })
    const preparationTag = inboxTopic({
      secret: slot.anchor.secret,
      epoch: slot.anchor.epoch,
      memberDID: device.id,
    })
    const effects: { prepared: boolean; lifecycleNode: string | null } = {
      prepared: false,
      lifecycleNode: null,
    }
    const runtime = createEpochRuntime({
      boundary: createHostBoundary(),
      mux,
      crypto,
      localDID: device.id,
      protocols: {},
      handlers: {},
      suppress: undefined,
      runtime: undefined,
      appLogRetentionSeconds: 60,
      installed: () => ({ anchor: slot.anchor, epoch: 0, generation: installedGeneration }),
      sealBarrier: () => undefined,
      sealError: () => undefined,
      isDisposed: () => controller.signal.aborted,
      note: () => {},
      requestAppPull: async () => {},
      member: {
        resolve: resolver.resolve,
        prepare: async (tag) => {
          await bindings.prepare({ tag, historical: false })
        },
        checkRefusal: async ({ error }) => {
          throw error
        },
        sealingState: async () => ({ ...(await proofs.position()), handle: crypto }),
        assertPublishing: () => {
          if (effects.lifecycleNode !== node(mls.epoch()))
            throw new Error('Lifecycle has not authorised installed runtime')
        },
      },
    })
    onTestFinished(() => runtime.teardownEpoch())
    const registration = createRegistrationCoordinator({
      identity,
      mls,
      crypto,
      chain: () => chain,
      signal: controller.signal,
    })
    const params = {
      isAnchorRecoveryNeeded: () => slot.pending?.recovery === true,
      requireAnchorRecovery: async (record: OpenRecoveryRecord) => {
        await slots.mutate({
          kind: 'anchor',
          update: (held) => ({
            anchor: held?.anchor ?? slot.anchor,
            pending: {
              epochBefore: record.attempt.epoch,
              epochAfter: record.attempt.epoch,
              forced: true,
              recovery: true,
              advance: toB64U(record.identity),
              rosterBefore: [],
            },
          }),
        })
      },
      mls,
      journal,
      proofs,
      mux,
      walker,
      commitTopicID: identity.commitTopicID,
      signal: controller.signal,
      publish: async (record: OpenRecoveryRecord) => {
        order.push('publish')
        published.push(structuredClone(record))
        const delegated = record.attempt.delegated
        if (delegated == null) throw new Error('Missing delegation')
        const result = await mux.publish({
          topicID: identity.commitTopicID,
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({
              commit: record.attempt.commit,
              sealedEntries: new Uint8Array(),
            }),
          }),
          retain: 'log',
          expectedHead: record.attempt.expectedHead,
          publishID: record.publishID,
          transition: {
            rotation: delegated.rotation,
            delegation: delegated.delegation,
            handover: null,
          },
        })
        if (publishReplyLost) {
          publishReplyLost = false
          throw new Error('Lost publish reply')
        }
        return { position: result.sequenceID }
      },
      confirm: async ({
        record,
        pending,
        key: confirmationKey,
      }: {
        record: OpenRecoveryRecord
        pending: PendingRecovery
        key: Uint8Array
      }): Promise<ConfirmationOutcome> => {
        order.push('confirm')
        await hooks.confirm()
        const position = record.position
        if (position == null) throw new Error('Missing position')
        const commitDigest = toB64U(record.identity)
        const outcome = await waitForRecoveryConfirmation({
          port: mls,
          pending,
          groupID: 'memory-group',
          requestID: record.attempt.requestID,
          position,
          commitDigest,
          key: confirmationKey,
          monotonicNow: () => performance.now(),
          deadline: performance.now() + 1000,
          timeoutMs: 500,
          waiters,
          send: async () => {
            await mux.publish({
              topicID: identity.rendezvousTopicID,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryConfirmRequest,
                payload: encodeRecoveryConfirmRequest({
                  requestID: record.attempt.requestID,
                  request: record.attempt.request,
                  position,
                  commitDigest,
                }),
              }),
            })
            if (verdict === 'unconfirmed') return
            if (verdict === 'confirmed' && bob.epoch() === pending.epoch - 1) {
              const delegated = record.attempt.delegated
              if (delegated == null) throw new Error('Missing delegation')
              const result = await bob.processCommit({
                commit: record.attempt.commit,
                context: { senderDID: device.id },
                transition: {
                  topicID: identity.commitTopicID,
                  rotation: delegated.rotation,
                  delegation: delegated.delegation,
                  handover: null,
                },
              })
              expect(result.advanced).toBe(true)
            }
            const binding = {
              groupID: 'memory-group',
              requestID: record.attempt.requestID,
              position,
              commitDigest,
            }
            const derived = await bob.confirmationKey({ position, commitDigest })
            const sealed = await bob.sealRecoveryVerdict({
              request: record.attempt.request,
              verdict:
                verdict === 'confirmed' || verdict === 'advisory'
                  ? {
                      ...binding,
                      verdict: 'confirmed',
                      epoch: pending.epoch,
                      tag: confirmationTag(
                        verdict === 'advisory' ? new Uint8Array(32) : derived.key,
                        record.attempt.requestID,
                      ),
                    }
                  : verdict === 'superseded'
                    ? { ...binding, verdict: 'superseded' }
                    : {
                        ...binding,
                        verdict: 'refused',
                        reason: verdict,
                      },
            })
            derived.key.fill(0)
            await responderAdapter.publish({
              senderDID: responder.id,
              topicID: identity.rendezvousTopicID,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryVerdict,
                payload: encodeRecoveryVerdict({ requestID: record.attempt.requestID, sealed }),
              }),
            })
          },
        })
        return outcome
      },
      reconcileIntent: async (record: OpenRecoveryRecord) => {
        order.push('intent')
        await hooks.intent()
        await owed.loadIntent()
        await owed.updateIntent(journal, (current) =>
          mergeOwedIntent({
            current,
            awaiting: {
              publishID: record.publishID,
              attemptID: 'attempt',
              trigger: 'consumer',
              entries: ['role:carol=admin'],
            },
          }),
        )
      },
      retainUnadoptedIntent: async (record: OpenRecoveryRecord) => {
        await owed.loadIntent()
        await owed.retainUnadoptedIntent(record, journal)
      },
      releaseAnchor: async () => {
        order.push('releaseAnchor')
      },
      retryLater: () => {
        order.push('retryLater')
      },
      adopt: async ({ pending }: { pending: PendingRecovery }) => {
        order.push('durableAdopt')
        await hooks.adopt()
        adopted()
        await pending.onAccepted()
        durableMLS = mls.snapshot()
      },
      prepare: async () => {
        order.push('prepare')
        await hooks.prepare()
        await bindings.prepare({ tag: preparationTag, historical: false })
        effects.prepared = true
      },
      checkLifecycle: async () => {
        order.push('lifecycleCheck')
        await hooks.lifecycle()
        await registration.verify()
        await proofs.checkSaved()
        const position = await proofs.position()
        const info = await chain.info({ chainID: identity.chainID, nodes: [position.nodeID] })
        validateInfo(info, identity.anchor.genesisKey)
        if (requestedNodes(info, [position.nodeID]).get(position.nodeID)?.state !== 'live')
          throw new Error('Installed runtime node is not live')
        effects.lifecycleNode = position.nodeID
      },
      buildRuntime: async () => {
        order.push('build')
        await hooks.build()
        await runtime.rebuildEpoch()
      },
      requestKeyExpired: (record: OpenRecoveryRecord) =>
        Date.now() >= (requestKeyExpiry.get(record.attempt.requestID) ?? 0),
      requestFresh: async () => {
        order.push('requestFresh')
        const fresh = await makeCandidate(mls)
        freshRequests.push(fresh.record.attempt.requestID)
        freshCandidates.push(fresh.record)
      },
    }
    return {
      flow: createAnchoredRecoveryFlow(params),
      params,
      peerState,
      mls,
      crypto,
      proofs,
      slots,
      save,
      walker,
      outbox,
      applied,
      bindings,
      effects,
      runtime,
      preparationTopicID: resolver.resolve(preparationTag),
    }
  }
  const requestKeyExpiry = new Map<string, number>()
  let candidateIndex = 0
  const makeCandidate = async (mls: ReturnType<typeof createMemoryGroupMLS>) => {
    const requestID = `request-${candidateIndex++}`
    requestKeyExpiry.set(requestID, Date.now() + 120_000)
    const request = await mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
    const sealed = await bob.sealGroupInfo(request)
    const pending = await createMemoryGroupMLSApply(mls, { requestID, sealed })
    const delegation = pending.delegated
    if (delegation == null) throw new Error('Missing delegation')
    const publishID = `publication-${candidateIndex}`
    const status = (
      await chain.info({ chainID: identity.chainID, nodes: [toB64U(delegation.parent)] })
    ).nodes?.[0]
    if (status == null) throw new Error('Missing delegated parent')
    const rotation = await pending.signRotation({
      chainID,
      committerDID: device.id,
      commitTopic: identity.commitTopicID,
      expectedHead: status.head,
      publishID,
    })
    const attempt = {
      expectedHead: status.head,
      epoch: pending.epoch,
      commit: pending.commit,
      request,
      requestID,
      freshIn: null,
      delegated: {
        chainID: identity.chainID,
        parent: toB64U(delegation.parent),
        child: toB64U(delegation.child),
        rotation: encodeSignedHubStatement(rotation.signed),
        delegation: delegation.delegation,
        notAfter: delegation.notAfter,
      },
    }
    const record = openRecoveryRecord({
      publishID,
      identity: recoveryIdentity(attempt.commit),
      content: encodeRecoveryAttempt(attempt),
      position: null,
      fingerprint: null,
      abandoned: false,
    })
    return { record, pending }
  }
  const createMemoryGroupMLSApply = async (
    mls: ReturnType<typeof createMemoryGroupMLS>,
    params: { requestID: string; sealed: Uint8Array },
  ) => {
    vi.mocked(mls.applyRecovery).mockRestore()
    const pending = await mls.applyRecovery(params)
    if (pending == null || 'renewalRequired' in pending)
      throw new Error('Missing recovery candidate')
    vi.spyOn(mls, 'applyRecovery').mockImplementation(async () => {
      publicByteCandidateBuilds()
      throw new Error('No reconstructed candidate')
    })
    return pending
  }
  const current = reopen()
  await adapter.subscribe({
    subscriberDID: device.id,
    topicID: identity.rendezvousTopicID,
    proof: current.proofs.rendezvousProof,
  })
  await responderAdapter.subscribe({
    subscriberDID: responder.id,
    topicID: identity.rendezvousTopicID,
    proof: async () =>
      toB64(
        encodeSignedHubStatement(
          signHubStatement({
            secretKey: deriveRendezvousKeyPair(secret).secretKey,
            statement: {
              kind: 'rendezvousProof',
              audience: serverIdentity.id,
              requesterDID: responder.id,
              chainID,
              issuedAt: Math.floor(now / 1000),
            },
          }),
        ),
      ),
  })
  const incoming = adapter.receive({
    subscriberDID: device.id,
    topicID: identity.rendezvousTopicID,
  })
  const receiving = (async () => {
    for await (const message of incoming) {
      const frame = decodeHandshakeFrame(message.payload)
      if (frame.kind === HANDSHAKE_KIND.recoveryVerdict) {
        const value = decodeRecoveryVerdict(frame.payload)
        waiters.get(value.requestID)?.receive(value.sealed)
      }
    }
  })()
  onTestFinished(async () => {
    incoming.return?.()
    await receiving
  })
  const candidate = await makeCandidate(current.mls)
  const publishMemberCommit = async (member = bob) => {
    const at = member.epoch()
    const writerChain = responderAdapter.chain
    if (writerChain == null) throw new Error('Missing member chain')
    await writerChain.prove({
      proof: encodeSignedHubStatement(
        signHubStatement({
          secretKey: key(at, member.snapshot().lineage).secretKey,
          statement: {
            kind: 'proof',
            chainID,
            node: deriveNodeID({
              chainID,
              publicKey: key(at, member.snapshot().lineage).publicKey,
            }),
            audience: serverIdentity.id,
            requesterDID: responder.id,
            issuedAt: Math.floor(now / 1000),
          },
        }),
      ),
    })
    const parent = (
      await writerChain.info({
        chainID: identity.chainID,
        nodes: [
          toB64U(
            deriveNodeID({ chainID, publicKey: key(at, member.snapshot().lineage).publicKey }),
          ),
        ],
      })
    ).nodes?.[0]
    if (parent == null) throw new Error('Missing member parent')
    const commit = member.buildCommit()
    const publishID = `member-${at}`
    const rotation = encodeSignedHubStatement(
      signHubStatement({
        secretKey: key(at, member.snapshot().lineage).secretKey,
        statement: {
          kind: 'rotation',
          chainID,
          parent: deriveNodeID({
            chainID,
            publicKey: key(at, member.snapshot().lineage).publicKey,
          }),
          epoch: at + 1,
          childKey: key(at + 1, memoryNextLineage(member.snapshot().lineage, commit)).publicKey,
          handover: null,
          committerDID: responder.id,
          commitTopic: identity.commitTopicID,
          publishID,
          expectedHead: parent.head,
        },
      }),
    )
    const result = await responderAdapter.publish({
      senderDID: responder.id,
      topicID: identity.commitTopicID,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
      }),
      retain: 'log',
      expectedHead: parent.head,
      publishID,
      transition: { rotation, handover: null, delegation: null },
    })
    member.adopt(commit)
    branches.set(member.epoch(), member.snapshot().lineage)
    return result.sequenceID
  }
  const witness = randomIdentity()
  const witnessWire = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  server.server.handle(witnessWire.server)
  const witnessAdapter = createHubLike({
    runtime: createRuntime(),
    localDID: witness.id,
    authenticatedHub: {
      identity: witness,
      getHubDID: () => serverIdentity.id,
      createTransport: () => witnessWire.client,
    },
  })
  onTestFinished(async () => {
    await witnessAdapter.dispose()
    await witnessWire.dispose()
  })
  const witnessProve = async (epoch: number, lineage: string) => {
    const witnessChain = witnessAdapter.chain
    if (witnessChain == null) throw new Error('Missing witness chain')
    await witnessChain.prove({
      proof: encodeSignedHubStatement(
        signHubStatement({
          secretKey: key(epoch, lineage).secretKey,
          statement: {
            kind: 'proof',
            chainID,
            node: deriveNodeID({ chainID, publicKey: key(epoch, lineage).publicKey }),
            audience: serverIdentity.id,
            requesterDID: witness.id,
            issuedAt: Math.floor(now / 1000),
          },
        }),
      ),
    })
  }
  const adoptMemberCommit = async (member = bob) => {
    const at = member.epoch()
    const parentLineage = member.snapshot().lineage
    const sequenceID = await publishMemberCommit(member)
    await witnessProve(at, parentLineage)
    await witnessProve(member.epoch(), member.snapshot().lineage)
    return sequenceID
  }
  return {
    ...current,
    adoptMemberCommit,
    witnessProve,
    publishMemberCommit,
    candidate,
    makeCandidate,
    reopen,
    journal,
    order,
    hooks,
    published,
    adopted,
    chain,
    store,
    adapter,
    identity,
    node,
    bob,
    device,
    key,
    savedIntent,
    freshRequests,
    freshCandidates,
    publicByteCandidateBuilds,
    controller,
    savedProof: () => slot.proved,
    savedSlot: () => structuredClone(slot),
    savedMLS: () => structuredClone(durableMLS),
    losePublishReply: () => {
      publishReplyLost = true
    },
    expire: () => {
      const notAfter = candidate.record.attempt.delegated?.notAfter
      if (notAfter == null) throw new Error('Missing candidate deadline')
      now = Math.max(now + 601_000, (notAfter + 1) * 1000)
    },
    setVerdict: (value: typeof verdict) => {
      verdict = value
    },
    acceptSlot: (value: AnchorSlot) => {
      slot = structuredClone(value)
    },
  }
}

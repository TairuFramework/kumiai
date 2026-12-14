import { setTimeout as nativeDelay } from 'node:timers/promises'
import {
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  hubKeyPairFromSeed,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { hubErrorFromCode, type StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubBaseReceiveParams,
  HubChainCapability,
  HubChainInfo,
  HubChainInfoParams,
  HubFetchTopicParams,
  HubPublishParams,
  HubReceiveSubscription,
} from '@kumiai/hub-tunnel'
import {
  controlRecoveryClock,
  createMemoryRecoveryJournal,
  drainUntil,
  FakeHub,
} from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, vi } from 'vitest'

import { decodeCommitFrame } from '../../src/commit-frame.js'
import type { PendingRecovery } from '../../src/crypto.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../../src/handshake.js'
import type { RecoveryEvent } from '../../src/peer.js'
import {
  decodeRecoveryConfirmRequest,
  decodeRecoveryRequest,
  encodeRecoveryReply,
  encodeRecoveryVerdict,
} from '../../src/recovery.js'
import { confirmationTag } from '../../src/recovery-confirmation.js'
import type { RecoveryRecord } from '../../src/recovery-journal.js'
import { encodeOwedIntent, openRecoveryRecord } from '../../src/recovery-record.js'
import { commitTopic } from '../../src/topic.js'
import { createFakeCrypto, fakeEpochSecret } from './fake-crypto.js'
import {
  createMemoryGroupMLS,
  decodeMemoryCommit,
  sealMemoryRecoveryVerdict,
} from './memory-group-mls.js'
import { createMemoryAppOutbox } from './outbox.js'
import { makeMLSPeer } from './peer.js'

class IncomingCommitHub extends FakeHub {
  #transitions = new WeakMap<Uint8Array, NonNullable<HubPublishParams['transition']>>()
  async publish(params: HubPublishParams): Promise<{ sequenceID: string }> {
    const { transition, ...plain } = params
    if (transition != null) {
      if (transition.delegation != null || transition.handover != null)
        throw new Error('Incoming fixture requires an ordinary rotation')
      const commit = decodeMemoryCommit(
        decodeCommitFrame(decodeHandshakeFrame(params.payload).payload).commit,
      )
      if (commit == null) throw new Error('Missing incoming commit')
      const parent = hubKeyPairFromSeed(
        fakeEpochSecret({ epoch: commit.epoch, label: 'kumiai/hub-epoch-key/v1' }),
      )
      try {
        const rotation = verifyHubStatement({
          signed: decodeSignedHubStatement(transition.rotation),
          publicKey: parent.publicKey,
          kind: 'rotation',
        })
        expect(rotation).toMatchObject({
          committerDID: params.senderDID,
          commitTopic: params.topicID,
          epoch: commit.epoch + 1,
        })
      } finally {
        parent.secretKey.fill(0)
      }
      this.#transitions.set(params.payload, structuredClone(transition))
    }
    return super.publish(plain)
  }
  #message(message: StoredMessage): StoredMessage {
    const transition = this.#transitions.get(message.payload)
    return transition == null ? message : { ...message, transition: structuredClone(transition) }
  }
  async fetchTopic(params: HubFetchTopicParams) {
    const result = await super.fetchTopic(params)
    return { ...result, messages: result.messages.map((message) => this.#message(message)) }
  }
  receive(params: HubBaseReceiveParams): HubReceiveSubscription {
    const source = super.receive(params)
    const message = (value: StoredMessage) => this.#message(value)
    return {
      ...source,
      async *[Symbol.asyncIterator]() {
        for await (const value of source) yield message(value)
      },
    }
  }
}

export function scriptedChain() {
  const calls: Array<unknown> = []
  const publications: Array<string | Error> = []
  const lookups: Array<HubChainInfo | Error | ((params: HubChainInfoParams) => HubChainInfo)> = []
  const unexpected = async (): Promise<never> => {
    throw new Error('Unscripted chain call')
  }
  const chain: HubChainCapability = {
    audience: 'scripted-hub',
    register: unexpected,
    bind: unexpected,
    prove: unexpected,
    control: unexpected,
    info: async (params: HubChainInfoParams) => {
      calls.push({ info: params })
      const result = lookups.shift()
      if (result == null) throw new Error('Unscripted info')
      if (result instanceof Error) throw result
      return typeof result === 'function' ? result(params) : result
    },
  }
  const publish = async () => {
    calls.push('publish')
    const result = publications.shift()
    if (result == null) throw new Error('Unscripted publish')
    if (result instanceof Error) throw result
    return { sequenceID: result }
  }
  return { chain, calls, publications, lookups, publish }
}

export const chainInfo = (nodes: NonNullable<HubChainInfo['nodes']>): HubChainInfo => ({
  genesis: new Uint8Array(32),
  controllerKey: null,
  controllerSeq: 0,
  controllerIndex: 0,
  handovers: [],
  nodes,
})

type DelegatedPeersOptions = {
  withChain?: boolean
  anchored?: boolean
  queuedApp?: boolean
  owed?: Array<string>
  refusalReason?: 'floor' | 'policy'
}

export async function delegatedPeers(
  options: boolean | DelegatedPeersOptions = {},
  withAnchor = true,
) {
  const {
    withChain = true,
    anchored = true,
    queuedApp = false,
    owed = [],
    refusalReason = 'floor',
  } = typeof options === 'boolean' ? { withChain: options, anchored: withAnchor } : options
  controlRecoveryClock(5)
  const script = scriptedChain()
  const hub = Object.assign(new IncomingCommitHub(), withChain ? { chain: script.chain } : {})
  const recoverySecret = new Uint8Array(32).fill(0x93)
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const hubAnchor = anchored ? { genesisKey: genesis.publicKey, initialControllerKey: null } : null
  const chainID = deriveChainID(genesis.publicKey)
  const topic = deriveBoundTopicID({ chainID, tag: commitTopic(recoverySecret) })
  const delegateKeys: Array<Uint8Array> = []
  const candidateDiscards: Array<{ requestID: string; discard: () => void }> = []
  const requestDiscards: Array<string> = []
  const requests: Array<string> = []
  const events: Array<RecoveryEvent> = []
  let candidate: PendingRecovery | null = null
  const make = (localDID: string) => {
    const crypto = createFakeCrypto({ epoch: 1, localDID, hubAnchor })
    const mls = createMemoryGroupMLS({
      epoch: 1,
      localDID,
      recoverySecret,
      hubAnchor,
      recoveryDelegateKey: () => {
        const key = hubKeyPairFromSeed(new Uint8Array(32).fill(31 + delegateKeys.length))
        delegateKeys.push(key.secretKey)
        return key
      },
      members: ['alice', 'bob'],
      bodies: [`role:${localDID}=admin`],
      onAdvance: (epoch) => crypto.setEpoch(epoch),
    })
    if (localDID === 'alice') {
      const create = mls.createRecoveryRequest.bind(mls)
      mls.createRecoveryRequest = async (params) => {
        requests.push(params.requestID)
        return create(params)
      }
      const discard = mls.discardRecoveryRequest.bind(mls)
      mls.discardRecoveryRequest = (requestID) => {
        requestDiscards.push(requestID)
        discard(requestID)
      }
      const apply = mls.applyRecovery.bind(mls)
      mls.applyRecovery = async (params) => {
        const pending = await apply(params)
        if (pending != null && !('renewalRequired' in pending)) {
          candidate = pending
          const discard = vi.fn(pending.onDiscarded)
          pending.onDiscarded = discard
          candidateDiscards.push({ requestID: params.requestID, discard })
        }
        return pending
      }
    }
    const appOutbox = createMemoryAppOutbox()
    if (queuedApp && localDID === 'alice') {
      void appOutbox.put({
        seq: 0,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([1]),
        lastAttempt: null,
      })
    }
    const peer = makeMLSPeer({
      hub,
      localDID,
      recoverySecret,
      options: {
        appOutbox,
        onRecovery: (event) => {
          events.push(event)
        },
        recoveryJournal: createMemoryRecoveryJournal({
          intent: encodeOwedIntent({ owed, awaitingBootstrap: null }),
        }),
        runtime: createRuntime({ monotonicNow: () => Date.now() }),
        crypto,
        mls,
        recovery: { timeoutMs: 120, deadlineMs: 600, getDelayMs: () => 5 },
      },
    })
    onTestFinished(() => peer.peer.dispose())
    return peer
  }
  const bob = make('bob')
  await bob.peer.resync()
  await bob.peer.dispose()
  let alice = make('alice')
  const publish = hub.publish.bind(hub)
  const published: Array<HubPublishParams> = []
  const verdicts: Array<'superseded' | 'confirmed' | 'refused'> = []
  const judged = new Set<string>()
  let reply = true
  let beforePublish: (() => void) | undefined
  const refusedReads: Array<string> = []
  let refuseReads = false
  const fetch = hub.fetchTopic.bind(hub)
  vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
    if (refuseReads && [topic, commitTopic(recoverySecret)].includes(params.topicID)) {
      refusedReads.push(params.topicID)
      script.calls.push({ refusedRead: params.topicID })
      throw hubErrorFromCode({ code: 'HUB_PROOF_REQUIRED', message: 'Chain proof required' })
    }
    return fetch(params)
  })
  const accepted = new Map<string, string>()
  let restartRecord: RecoveryRecord | null = null
  const replayBytes = new Map<string, HubPublishParams>()
  const validatePublication = (params: HubPublishParams) => {
    expect(params.topicID).toBe(topic)
    expect(params.retain).toBe('log')
    expect(params.transition?.handover).toBeNull()
    const transition = params.transition
    if (transition?.delegation == null) throw new Error('Missing delegation')
    const parentKey = hubKeyPairFromSeed(
      fakeEpochSecret({ epoch: 1, label: 'kumiai/hub-epoch-key/v1' }),
    ).publicKey
    const delegation = verifyHubStatement({
      signed: decodeSignedHubStatement(transition.delegation),
      publicKey: parentKey,
      kind: 'delegation',
    })
    expect(delegation.chainID).toEqual(chainID)
    expect(delegation.parent).toEqual(deriveNodeID({ chainID, publicKey: parentKey }))
    expect(delegation.requesterDID).toBe(params.senderDID)
    if (!replayBytes.has(params.publishID ?? '')) {
      if (restartRecord != null && restartRecord.publishID === params.publishID) {
        const record = openRecoveryRecord(restartRecord)
        expect(params.expectedHead).toBe(record.attempt.expectedHead)
        expect(transition.rotation).toEqual(record.attempt.delegated?.rotation)
        expect(transition.delegation).toEqual(record.attempt.delegated?.delegation)
        expect(decodeCommitFrame(decodeHandshakeFrame(params.payload).payload).commit).toEqual(
          record.attempt.commit,
        )
      } else expect(delegation.notAfter).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000))
    }
    const rotation = verifyHubStatement({
      signed: decodeSignedHubStatement(transition.rotation),
      publicKey: delegation.delegateKey,
      kind: 'rotation',
    })
    expect(rotation).toMatchObject({
      chainID,
      parent: delegation.parent,
      commitTopic: topic,
      expectedHead: params.expectedHead,
      publishID: params.publishID,
      committerDID: params.senderDID,
    })
    if (candidate?.delegated == null) throw new Error('Missing candidate delegation')
    expect(rotation.childKey).toEqual(candidate.delegated.childKey)
    const known = replayBytes.get(rotation.publishID)
    if (known != null) expect(params).toEqual(known)
    else replayBytes.set(rotation.publishID, structuredClone(params))
  }
  vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    if (
      params.topicID === topic ||
      (anchored &&
        params.senderDID === 'alice' &&
        decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.commit)
    ) {
      validatePublication(params)
      beforePublish?.()
      published.push(params)
      script.calls.push({ publication: params })
      const result = await script.publish()
      if (params.publishID == null) throw new Error('Missing publication ID')
      const position = accepted.get(params.publishID)
      if (position != null) expect(result.sequenceID).toBe(position)
      accepted.set(params.publishID, result.sequenceID)
      return result
    }
    const result = await publish(params)
    const frame = decodeHandshakeFrame(params.payload)
    if (reply && frame.kind === HANDSHAKE_KIND.recoveryRequest) {
      const request = decodeRecoveryRequest(frame.payload)
      const groupInfo = await bob.mls.sealGroupInfo(request.request)
      await publish({
        senderDID: 'bob',
        topicID: params.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryReply,
          payload: encodeRecoveryReply({ requestID: request.requestID, groupInfo }),
        }),
      })
    }
    if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest && verdicts.length > 0) {
      const request = decodeRecoveryConfirmRequest(frame.payload)
      if (judged.has(request.position)) return result
      judged.add(request.position)
      const verdict = verdicts.shift()
      if (verdict == null) throw new Error('Missing scripted verdict')
      const binding = {
        groupID: 'memory-group',
        requestID: request.requestID,
        position: request.position,
        commitDigest: request.commitDigest,
      }
      if (candidate == null) throw new Error('Missing candidate')
      const sealed = await sealMemoryRecoveryVerdict({
        request: request.request,
        signer: 'bob',
        verdict:
          verdict === 'refused'
            ? { ...binding, verdict, reason: refusalReason }
            : verdict === 'superseded'
              ? { ...binding, verdict }
              : {
                  ...binding,
                  verdict,
                  epoch: candidate.epoch,
                  tag: confirmationTag(await candidate.confirmationKey(request), request.requestID),
                },
      })
      await publish({
        senderDID: 'bob',
        topicID: params.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryVerdict,
          payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
        }),
      })
    }
    return result
  })
  const finish = async () => {
    let done = false
    const work = alice.peer.recover().then(
      (value) => {
        done = true
        return { value }
      },
      (error: unknown) => {
        done = true
        return { error }
      },
    )
    await drainUntil({
      done: async () => {
        await nativeDelay(10)
        await vi.advanceTimersByTimeAsync(100)
        return done
      },
      description: 'delegated recovery settles',
    })
    const result = await work
    if ('error' in result) throw result.error
    return result.value
  }
  return {
    ...script,
    events,
    hubAnchor,
    accepted,
    get candidate() {
      return candidate
    },
    refusedReads,
    allowCommitReads: () => {
      refuseReads = false
    },
    refuseCommitReads: () => {
      refuseReads = true
    },
    requests,
    requestDiscards,
    candidateDiscards,
    validatePublication,
    hub,
    get alice() {
      return alice
    },
    restart: async () => {
      await alice.peer.dispose()
      alice.recoveryJournal.revive()
      restartRecord = alice.recoveryJournal.record()
      alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret,
        options: {
          restartOf: alice,
          runtime: createRuntime({ monotonicNow: () => Date.now() }),
          recovery: { timeoutMs: 120, deadlineMs: 600, getDelayMs: () => 5 },
        },
      })
      onTestFinished(() => alice.peer.dispose())
      return alice
    },
    bob,
    topic,
    finish,
    published,
    delegateKeys,
    verdicts,
    setReply: (enabled: boolean) => {
      reply = enabled
    },
    beforePublish: (callback: () => void) => {
      beforePublish = callback
    },
  }
}

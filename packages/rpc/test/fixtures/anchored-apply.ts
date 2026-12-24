import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type {
  HubBaseSubscribeParams,
  HubFetchTopicParams,
  LogHub,
  MailboxHubEvent,
} from '@kumiai/hub-tunnel'
import { createMemoryPeerStores } from '@kumiai/rpc-testing'
import { toB64, toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { expect } from 'vitest'

import type { SecurityNotice } from '../../src/adoption-types.js'
import { digestAppliedCommit } from '../../src/classify.js'
import { encodeCommitFrame } from '../../src/commit-frame.js'
import type { PendingAppFrame } from '../../src/crypto.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../../src/handshake.js'
import { encodeLedgerEntries } from '../../src/ledger-entries.js'
import type { RecoveryEvent } from '../../src/peer.js'
import { commitTopic, rendezvousTopic } from '../../src/topic.js'
import { createAdoptionStore } from './adoption-store.js'
import { ScriptedRecoveryHub } from './anchored-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fake-crypto.js'
import { createMemoryGroupMLS, encodeMemoryCommit, memoryNextLineage } from './memory-group-mls.js'
import { makeMLSPeer } from './peer.js'

const recoverySecret = new Uint8Array(32).fill(0x93)
const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
const hubAnchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
const chainID = deriveChainID(genesis.publicKey)
const topicID = deriveBoundTopicID({ chainID, tag: commitTopic(recoverySecret) })

const cleanup: Array<() => Promise<unknown>> = []
export async function disposeAnchoredApply(): Promise<void> {
  for (const close of cleanup.splice(0).reverse()) await close()
}

const hubEpochSeed = ({ epoch, lineage }: { epoch: number; lineage: string }) =>
  fakeEpochSecret({ epoch, label: `fork/${lineage}` })

type ProofParams = { did: string; key: ReturnType<typeof hubKeyPairFromSeed> }
const proof = ({ did, key }: ProofParams) =>
  encodeSignedHubStatement(
    signHubStatement({
      secretKey: key.secretKey,
      statement: {
        kind: 'proof',
        audience: 'scripted-hub',
        requesterDID: did,
        chainID,
        node: deriveNodeID({ chainID, publicKey: key.publicKey }),
        issuedAt: Math.floor(Date.now() / 1000),
      },
    }),
  )

type BuildParams = {
  nonce: string
  epoch?: number
  external?: boolean
  removes?: Array<string>
  after?: Uint8Array
  payload?: Uint8Array
}

function pendingFrames() {
  const records = new Map<string, PendingAppFrame>()
  return {
    persistOpened: async (_state: Uint8Array, record: PendingAppFrame) => {
      records.set(record.frame.id, record)
    },
    list: async () => [...records.values()],
    complete: async (id: string) => {
      records.delete(id)
    },
  }
}

export type AnchoredApplyOptions = {
  durable?: boolean
  acceptsCommitter?: (committerDID: string) => boolean
  handlers?: Record<string, unknown>
}

export async function createAnchoredApplyFixture({
  durable = false,
  acceptsCommitter,
  handlers = {},
}: AnchoredApplyOptions = {}) {
  const hub = new ScriptedRecoveryHub(genesis.publicKey)
  const mls = createMemoryGroupMLS({
    epoch: 1,
    localDID: 'bob',
    recoverySecret,
    hubAnchor,
    hubEpochSeed,
    members: ['alice', 'bob', 'carol'],
    ...(acceptsCommitter == null ? {} : { acceptsCommitter }),
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    hubAnchor,
    hubEpochSeed: (epoch) => hubEpochSeed({ epoch, lineage: installed.snapshot().lineage }),
    ...(durable ? { pending: pendingFrames() } : {}),
  })
  let installed = mls
  const rootLineage = mls.snapshot().lineage
  const root = hubKeyPairFromSeed(hubEpochSeed({ epoch: 1, lineage: rootLineage }))
  const stores = createMemoryPeerStores()
  const signedGenesis = encodeSignedHubStatement(
    signHubStatement({
      secretKey: genesis.secretKey,
      statement: {
        kind: 'genesis',
        chainID,
        rootEpoch: 1,
        rootKey: root.publicKey,
        rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
        initialControllerKey: null,
        commitTag: commitTopic(recoverySecret),
        rendezvousTag: rendezvousTopic(recoverySecret),
      },
    }),
  )
  await stores.registrationStore.put(signedGenesis)
  const failing = new Map<string, Error>()
  const attempts: Array<string> = []
  let afterFailure: () => void = () => {}
  const processCommit = mls.processCommit.bind(mls)
  mls.processCommit = async (params) => {
    const digest = digestAppliedCommit(params.commit)
    attempts.push(digest)
    const failure = failing.get(digest)
    if (failure != null) {
      afterFailure()
      throw failure
    }
    return await processCommit(params)
  }
  const events: Array<RecoveryEvent> = []
  const errors: Array<unknown> = []
  const notices: Array<SecurityNotice> = []
  const observed = {
    handlers,
    recovery: { timeoutMs: 200, deadlineMs: 4000, getDelayMs: () => 1 },
    onRecovery: (event: RecoveryEvent) => {
      events.push(event)
    },
    onError: ({ error }: { error: unknown }) => {
      errors.push(error)
    },
    onSecurityNotice: (notice: SecurityNotice) => {
      notices.push(notice)
    },
  }
  const hubEvents = new EventEmitter<{ status: MailboxHubEvent }>()
  const appFetches: Array<string> = []
  let refusingProofs = false
  let refusingAppFetches = false
  let beforeAppFetch: () => void = () => {}
  let beforeLookup: (nodes: Array<string>) => void = () => {}
  let beforeSubscribe: (topicID: string, params: HubBaseSubscribeParams) => Promise<void> =
    async () => {}
  const connect = (): LogHub => {
    const connection = hub.connection('bob')
    const fetchTopic = connection.fetchTopic.bind(connection)
    const subscribe = connection.subscribe.bind(connection)
    const chain = connection.chain
    if (chain == null) throw new Error('Missing chain capability')
    return {
      ...connection,
      chain: {
        ...chain,
        prove: async (request: Parameters<typeof chain.prove>[0]) => {
          if (refusingProofs) throw new Error('Proof unavailable')
          return await chain.prove(request)
        },
        info: async (request: Parameters<typeof chain.info>[0]) => {
          if (request.nodes != null) beforeLookup(request.nodes)
          return await chain.info(request)
        },
      },
      fetchTopic: async (params: HubFetchTopicParams) => {
        if (params.topicID !== topicID) {
          appFetches.push(params.topicID)
          beforeAppFetch()
          if (refusingAppFetches) throw new Error('App log unavailable')
        }
        return fetchTopic(params)
      },
      subscribe: async (params: HubBaseSubscribeParams) => {
        await beforeSubscribe(params.topicID, params)
        await subscribe(params)
      },
    }
  }
  const member = makeMLSPeer({
    hub: Object.assign(connect(), { events: hubEvents }),
    localDID: 'bob',
    recoverySecret,
    options: {
      adoptionObligations: createAdoptionStore().port,
      registrationStore: stores.registrationStore,
      crypto,
      mls,
      ...observed,
    },
  })
  cleanup.push(() => member.peer.dispose())
  await member.peer.resync()
  if (durable) {
    await expect.poll(() => appFetches).not.toHaveLength(0)
    await member.peer.replay()
  }

  const openMember = async ({ localDID, commit }: { localDID: string; commit?: Uint8Array }) => {
    const memberMLS = createMemoryGroupMLS({
      epoch: 1,
      localDID,
      recoverySecret,
      hubAnchor,
      hubEpochSeed,
      members: ['alice', 'bob', 'carol'],
      onAdvance: (at) => memberCrypto.setEpoch(at),
    })
    const memberCrypto = createFakeCrypto({
      epoch: 1,
      localDID,
      hubAnchor,
      hubEpochSeed: (at) => hubEpochSeed({ epoch: at, lineage: memberMLS.snapshot().lineage }),
    })
    if (commit != null) memberMLS.adopt(commit)
    const memberStores = createMemoryPeerStores()
    await memberStores.registrationStore.put(signedGenesis)
    const opened = makeMLSPeer({
      hub: hub.connection(localDID),
      localDID,
      recoverySecret,
      options: {
        adoptionObligations: createAdoptionStore().port,
        registrationStore: memberStores.registrationStore,
        crypto: memberCrypto,
        mls: memberMLS,
        recovery: observed.recovery,
      },
    })
    cleanup.push(() => opened.peer.dispose())
    await opened.peer.resync()
    return opened
  }

  let expectedHead: string | null = null
  const build = async ({
    nonce,
    epoch = 1,
    external = false,
    removes = [],
    after,
    payload,
  }: BuildParams) => {
    const parentLineage = after == null ? rootLineage : memoryNextLineage(rootLineage, after)
    const parentEpoch = after == null ? 1 : 2
    const parent = hubKeyPairFromSeed(hubEpochSeed({ epoch: parentEpoch, lineage: parentLineage }))
    const commit = encodeMemoryCommit({
      epoch,
      committerDID: 'alice',
      options: { nonce, external, removes },
    })
    const child = hubKeyPairFromSeed(
      hubEpochSeed({
        epoch: parentEpoch + 1,
        lineage: memoryNextLineage(parentLineage, commit),
      }),
    )
    const { sealed } = await createFakeCrypto({ epoch: parentEpoch }).sealEntries(
      encodeLedgerEntries({ entries: [], tokens: [] }),
    )
    const digest = digestAppliedCommit(commit)
    return {
      commit,
      digest,
      topicID,
      fail: (error: Error) => failing.set(digest, error),
      heal: () => failing.delete(digest),
      send: async () => {
        const published = await hub.publish({
          senderDID: 'alice',
          topicID,
          retain: 'log',
          publishID: nonce,
          expectedHead,
          proof: async () => toB64(proof({ did: 'alice', key: parent })),
          payload:
            payload ??
            encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
            }),
          transition: {
            rotation: encodeSignedHubStatement(
              signHubStatement({
                secretKey: parent.secretKey,
                statement: {
                  kind: 'rotation',
                  chainID,
                  parent: deriveNodeID({ chainID, publicKey: parent.publicKey }),
                  epoch: parentEpoch + 1,
                  childKey: child.publicKey,
                  committerDID: 'alice',
                  commitTopic: topicID,
                  expectedHead,
                  publishID: nonce,
                  handover: null,
                },
              }),
            ),
            handover: null,
            delegation: null,
          },
        })
        expectedHead = published.sequenceID
      },
      adopt: async () => {
        for (const key of [parent, child])
          await hub.chain.prove({ proof: proof({ did: 'carol', key }) })
        const node = toB64U(deriveNodeID({ chainID, publicKey: child.publicKey }))
        const { nodes } = await hub.chain.info({ chainID: toB64U(chainID), nodes: [node] })
        expect(nodes?.[0]?.state).toBe('live')
      },
      respond: async () => {
        const responder = await openMember({ localDID: 'carol', commit })
        expect(responder.mls.epoch()).toBe(2)
        return responder
      },
    }
  }
  return {
    hub,
    member,
    mls,
    attempts,
    appFetches,
    events,
    errors,
    notices,
    hubEvents,
    build,
    openMember,
    cursor: () => member.appOutbox.getCommitCursor(),
    restart: () => {
      const restarted = makeMLSPeer({
        hub: Object.assign(connect(), { events: hubEvents }),
        localDID: 'bob',
        recoverySecret,
        options: { restartOf: member, ...observed },
      })
      installed = restarted.mls
      cleanup.push(() => restarted.peer.dispose())
      return restarted
    },
    onSubscribe: (callback: typeof beforeSubscribe) => {
      beforeSubscribe = callback
    },
    refuseProofs: (refusing: boolean) => {
      refusingProofs = refusing
    },
    onLookup: (callback: (nodes: Array<string>) => void) => {
      beforeLookup = callback
    },
    onAppFetch: (callback: () => void) => {
      beforeAppFetch = callback
    },
    refuseAppFetches: (refusing: boolean) => {
      refusingAppFetches = refusing
    },
    onFailure: (callback: () => void) => {
      afterFailure = callback
    },
    seal: () => member.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
    pending: async () => (await member.anchorStore.load())?.pending,
  }
}

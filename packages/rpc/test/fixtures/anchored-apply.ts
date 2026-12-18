import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { LogHub, MailboxHubEvent } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores } from '@kumiai/rpc-testing'
import { toB64, toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { expect } from 'vitest'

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
}

export async function createAnchoredApplyFixture({
  durable = false,
  acceptsCommitter,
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
    hubEpochSeed: (epoch) => hubEpochSeed({ epoch, lineage: mls.snapshot().lineage }),
    ...(durable ? { pending: pendingFrames() } : {}),
  })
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
  const observed = {
    recovery: { timeoutMs: 200, deadlineMs: 4000, getDelayMs: () => 1 },
    onRecovery: (event: RecoveryEvent) => {
      events.push(event)
    },
    onError: ({ error }: { error: unknown }) => {
      errors.push(error)
    },
  }
  const hubEvents = new EventEmitter<{ status: MailboxHubEvent }>()
  const connection: LogHub = Object.assign(hub.connection('bob'), { events: hubEvents })
  const member = makeMLSPeer({
    hub: connection,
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
        const responderMLS = createMemoryGroupMLS({
          epoch: 1,
          localDID: 'carol',
          recoverySecret,
          hubAnchor,
          hubEpochSeed,
          members: ['alice', 'bob', 'carol'],
          onAdvance: (at) => responderCrypto.setEpoch(at),
        })
        const responderCrypto = createFakeCrypto({
          epoch: 1,
          localDID: 'carol',
          hubAnchor,
          hubEpochSeed: (at) =>
            hubEpochSeed({ epoch: at, lineage: responderMLS.snapshot().lineage }),
        })
        responderMLS.adopt(commit)
        const responderStores = createMemoryPeerStores()
        await responderStores.registrationStore.put(signedGenesis)
        const responder = makeMLSPeer({
          hub: hub.connection('carol'),
          localDID: 'carol',
          recoverySecret,
          options: {
            adoptionObligations: createAdoptionStore().port,
            registrationStore: responderStores.registrationStore,
            crypto: responderCrypto,
            mls: responderMLS,
            recovery: observed.recovery,
          },
        })
        cleanup.push(() => responder.peer.dispose())
        await responder.peer.resync()
        expect(responderMLS.epoch()).toBe(2)
        return responder
      },
    }
  }
  return {
    hub,
    member,
    mls,
    attempts,
    events,
    errors,
    hubEvents,
    build,
    cursor: () => member.appOutbox.getCommitCursor(),
    restart: () => {
      const restarted = makeMLSPeer({
        hub: hub.connection('bob'),
        localDID: 'bob',
        recoverySecret,
        options: { restartOf: member, ...observed },
      })
      cleanup.push(() => restarted.peer.dispose())
      return restarted
    },
    onFailure: (callback: () => void) => {
      afterFailure = callback
    },
    seal: () => member.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
    pending: async () => (await member.anchorStore.load())?.pending,
  }
}

import {
  deriveChainID,
  deriveNodeID,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import { HeadMismatchError, HubErrors } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainInfo, LogHub } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { vi } from 'vitest'

import type { AnchorSlot } from '../../src/anchor.js'
import { createAnchorSlotQueue } from '../../src/anchor-slot.js'
import { createAnchoredCommitLane } from '../../src/anchored-commit.js'
import type { PendingCommit } from '../../src/commit.js'
import { createHubProofManager } from '../../src/hub-proof.js'
import {
  type AdoptionRecord,
  createAdoptionCoordinator,
  type JournalEntry,
} from '../../src/index.js'
import { adoptionGenesis } from './adoption-genesis.js'
import { createAdoptionStore } from './adoption-store.js'
import { createFakeCrypto } from './fake-crypto.js'
import { createMemoryCommitJournal } from './journal.js'
import { createMemoryGroupMLS } from './memory-group-mls.js'
import { deferred } from './single-connection-host.js'

type PublishParams = {
  crash?:
    | 'beforeObligation'
    | 'beforeJournal'
    | 'beforePublish'
    | 'afterPublish'
    | 'beforeAdopt'
    | 'afterJournalClear'
    | 'afterControl'
  headMismatch?: boolean
}

export function createWriteAheadHarness() {
  const storage = createAdoptionStore()
  const journal = createMemoryCommitJournal()
  const trace: Array<string> = []
  const published: Array<JournalEntry['transition']> = []
  const signRequests: Array<string> = []
  const observations: Array<{ obligations: number; journal: boolean }> = []
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey
  const id = (n: number) =>
    toB64U(
      deriveNodeID({
        chainID: deriveChainID(genesis),
        publicKey: hubKeyPairFromSeed(new Uint8Array(32).fill(n)).publicKey,
      }),
    )
  const record: AdoptionRecord = {
    publishID: 'publication',
    audience: 'did:key:z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP',
    parentNodeID: id(3),
    childNodeID: id(4),
    parentEpoch: 0,
    signerKey: { alg: 'Ed25519', bytes: controller },
    signerIndex: 0,
    handover: null,
  }
  const transition = {
    rotation: new Uint8Array([1, 128, 255]),
    handover: new Uint8Array([0, 255, 128]),
    delegation: new Uint8Array([255, 0, 128]),
  }
  const entry: JournalEntry = {
    publishID: record.publishID,
    expectedHead: 'head',
    epoch: 1,
    transition,
    kind: 'ledger',
    tokens: [],
    bodies: [],
    commit: new Uint8Array([4]),
    journal: new Uint8Array([5]),
  }
  let failJournal = false
  let accepted = false
  let adopted = false
  let pause: { entered: () => void; release: Promise<void> } | undefined
  let tail = Promise.resolve()
  function runInLane<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work)
    tail = next.then(
      () => {},
      () => {},
    )
    return next
  }
  async function replayInLane() {
    const saved = await journal.get()
    if (saved == null) return
    if (saved.acceptedAs == null) {
      published.push(structuredClone(saved.transition))
      await journal.markAccepted({ publishID: saved.publishID, sequenceID: 'sequence' })
      accepted = true
    }
    trace.push('adopt')
    await journal.clear({ publishID: saved.publishID, outcome: 'installed' })
    trace.push('journal.clear')
  }
  const chain: HubChainCapability = {
    audience: 'did:key:z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP',
    register: async () => {
      throw new Error('unsupported')
    },
    bind: async () => {
      throw new Error('unsupported')
    },
    prove: async () => {
      throw new Error('unsupported')
    },
    control: async () => {
      throw new Error('unsupported')
    },
    info: async ({ nodes }) => ({
      genesis: adoptionGenesis(),
      controllerKey: controller,
      controllerSeq: 0,
      controllerIndex: 0,
      handovers: [],
      ...(nodes == null
        ? {}
        : {
            nodes: nodes.map((nodeID) => ({
              nodeID,
              state:
                nodeID === record.parentNodeID
                  ? adopted
                    ? ('superseded' as const)
                    : ('live' as const)
                  : accepted
                    ? ('live' as const)
                    : null,
              adoptedChild: nodeID === record.parentNodeID && adopted ? record.childNodeID : null,
              head: null,
            })),
          }),
    }),
  }
  const coordinator = createAdoptionCoordinator({
    groupID: 'group',
    genesisKey: { alg: 'Ed25519', bytes: genesis },
    obligations: storage.port,
    journal,
    mls: { hubController: async () => ({ key: controller, index: 0, history: [controller] }) },
    chain: () => chain,
    runInLane,
    replayJournal: replayInLane,
    catchUp: async () => 'complete',
    readProved: async () => null,
    signer: {
      controllerKey: async () => {
        throw new Error('unexpected key creation')
      },
      signController: async (request) => {
        signRequests.push(request.publishID)
        return null
      },
    },
  })
  return {
    trace,
    published,
    observations,
    signRequests,
    record,
    journal,
    transition,
    restartStore: storage.restart,
    refuseObligation: storage.refusePut,
    refuseJournal: () => {
      failJournal = true
    },
    pauseJournal() {
      const entered = deferred<void>()
      const release = deferred<void>()
      pause = { entered: () => entered.resolve(), release: release.promise }
      return { entered: entered.promise, release: () => release.resolve() }
    },
    publish(params: PublishParams = {}) {
      const crash = (stage: PublishParams['crash']) => {
        if (params.crash === stage) throw new Error('crash')
      }
      return runInLane(async () => {
        crash('beforeObligation')
        await storage.port.put(record)
        trace.push('obligation')
        crash('beforeJournal')
        if (pause != null) {
          pause.entered()
          await pause.release
        }
        if (failJournal) throw new Error('journal failed')
        await journal.put(entry)
        trace.push('journal')
        crash('beforePublish')
        try {
          if (params.headMismatch) throw new HeadMismatchError('different head')
          published.push(structuredClone(entry.transition))
          accepted = true
          trace.push('publish')
          crash('afterPublish')
        } catch (error) {
          if (!HubErrors.isDirect(error, 'HEAD_MISMATCH')) throw error
          await journal.clear({ publishID: record.publishID, outcome: 'lost' })
          trace.push('journal.clear')
          crash('afterJournalClear')
          await storage.port.clear(record.publishID)
          trace.push('obligation.clear', 'discard')
          return
        }
        await journal.markAccepted({ publishID: record.publishID, sequenceID: 'sequence' })
        trace.push('accepted')
        crash('beforeAdopt')
        trace.push('adopt')
        await journal.clear({ publishID: record.publishID, outcome: 'installed' })
        trace.push('journal.clear')
        crash('afterJournalClear')
        adopted = true
        trace.push('control')
        crash('afterControl')
      })
    },
    replay: () => runInLane(replayInLane),
    observe: () =>
      runInLane(async () => {
        await coordinator.checkInLane({ trigger: 'startup' })
        observations.push({
          obligations: (await storage.port.list()).length,
          journal: (await journal.get()) !== null,
        })
      }),
  }
}

export function createAnchoredCommitHarness() {
  const key = (n: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(n))
  const genesis = key(1)
  const parentKey = key(2)
  const childKey = key(4)
  const controller = key(5)
  const chainID = deriveChainID(genesis.publicKey)
  const parent = deriveNodeID({ chainID, publicKey: parentKey.publicKey })
  const child = deriveNodeID({ chainID, publicKey: childKey.publicKey })
  const localDID = 'did:key:z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP'
  const identity = {
    anchor: { genesisKey: genesis.publicKey, initialControllerKey: controller.publicKey },
    chainID: toB64U(chainID),
    commitTag: 'commit-tag',
    commitTopicID: toB64U(new Uint8Array(32).fill(6)),
    rendezvousTag: 'r-tag',
    rendezvousTopicID: 'r-topic',
  }
  const order: Array<string> = []
  const parentInfo: ChainNodeStatus = {
    nodeID: toB64U(parent),
    state: 'live',
    adoptedChild: null,
    head: 'parent-head',
  }
  const cachedInfo: ChainNodeStatus = { ...parentInfo, head: 'cached-head' }
  const childInfo: ChainNodeStatus = {
    nodeID: toB64U(child),
    state: 'live',
    adoptedChild: null,
    head: 'child-head',
  }
  const info: HubChainInfo = {
    genesis: adoptionGenesis(),
    controllerKey: controller.publicKey,
    controllerIndex: 0,
    controllerSeq: 0,
    handovers: [],
    nodes: [parentInfo],
  }
  const journal = createMemoryCommitJournal()
  const storage = createAdoptionStore()
  const obligations = {
    put: vi.fn(async (record: AdoptionRecord) => {
      order.push('obligation.put')
      await storage.port.put(record)
    }),
    list: () => storage.port.list(),
    clear: vi.fn((publishID: string) => storage.port.clear(publishID)),
  }
  const mls = createMemoryGroupMLS()
  mls.hubController = async () => ({
    key: controller.publicKey,
    index: 0,
    history: [controller.publicKey],
  })
  let installedEpoch = 0
  mls.readEpoch = async () => installedEpoch
  mls.rosterEntries = async () => [{ did: localDID, leafIndex: 0, longForm: localDID }]
  const hub: LogHub = {
    publish: vi.fn(),
    fetchTopic: vi.fn(async () => ({
      messages: [],
      head: 'live-head',
      oldest: null,
      gap: false,
    })),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    receive: vi.fn(),
    chain: {
      audience: localDID,
      register: vi.fn(),
      bind: vi.fn(),
      control: vi.fn(),
      prove: vi.fn(),
      info: vi.fn(async () => {
        order.push('parentInfo')
        return info
      }),
    },
  }
  let durable: AnchorSlot = { anchor: { secret: new Uint8Array([8]), epoch: 0 }, proved: null }
  const slotStore = {
    load: async () => structuredClone(durable),
    save: vi.fn(async (slot: AnchorSlot) => {
      order.push('slot.save')
      durable = structuredClone(slot)
    }),
  }
  const crypto = createFakeCrypto({ hubAnchor: identity.anchor })
  crypto.epoch = () => installedEpoch
  crypto.hubEpochKey = vi.fn(async () => ({
    epoch: installedEpoch,
    publicKey: installedEpoch === 0 ? parentKey.publicKey : childKey.publicKey,
  }))
  crypto.signHubProof = async (request) => {
    const signing = installedEpoch === 0 ? parentKey : childKey
    const node = deriveNodeID({ chainID, publicKey: signing.publicKey })
    return {
      epoch: installedEpoch,
      node,
      signed: signHubStatement({
        secretKey: signing.secretKey,
        statement: { ...request, kind: 'proof', node },
      }),
    }
  }
  if (hub.chain == null) throw new Error('Missing fixture chain')
  const prove = vi.fn(async () => {
    order.push('prove')
    return { node: toB64U(installedEpoch === 0 ? parent : child), live: true, adoptedChild: null }
  })
  hub.chain.prove = prove
  const proofs = createHubProofManager({
    identity,
    crypto,
    hub,
    slots: createAnchorSlotQueue({ store: slotStore }),
    localDID,
    now: () => 100000,
    signal: new AbortController().signal,
    exportRecoverySecret: async () => new Uint8Array(32),
  })
  const installedStatus = vi.fn(async () => {
    order.push('installedStatus')
    return installedEpoch === 0 ? cachedInfo : childInfo
  })
  const prepareAfterAdvance = vi.fn(async () => {
    order.push('prepare')
  })
  const checkInLane = vi.fn(async () => {
    order.push('checkInLane')
    return { state: 'ready' as const, pending: 0 }
  })
  const pending: PendingCommit = {
    commit: new Uint8Array([1]),
    journal: new Uint8Array([2]),
    bodies: [],
    tokens: [],
    kind: 'remove',
    hubWitness: { needsController: true },
    onDiscarded: vi.fn(),
    onAccepted: vi.fn(),
    signRotation: vi.fn(async (transcript) => {
      order.push('signRotation')
      return {
        parent,
        child,
        childKey: childKey.publicKey,
        epoch: 1,
        handover: null,
        signed: signHubStatement({
          secretKey: parentKey.secretKey,
          statement: {
            ...transcript,
            kind: 'rotation',
            parent,
            epoch: 1,
            childKey: childKey.publicKey,
            handover: null,
          },
        }),
      }
    }),
  }
  const lane = createAnchoredCommitLane({
    identity,
    localDID,
    hub,
    mls,
    journal,
    obligations,
    proofs,
    installedStatus,
    checkInLane,
    prepareAfterAdvance,
    signal: new AbortController().signal,
  })
  const entry: JournalEntry = {
    commit: pending.commit,
    journal: pending.journal,
    bodies: [],
    tokens: [],
    kind: pending.kind,
    epoch: 0,
    publishID: 'publish',
    expectedHead: 'parent-head',
    transition: { rotation: new Uint8Array([3]), handover: null, delegation: null },
  }
  return {
    lane,
    pending,
    order,
    parentInfo,
    obligations,
    journal,
    storage,
    cachedInfo,
    childInfo,
    entry,
    proofs,
    prove,
    slotStore,
    crypto,
    installChild: () => {
      installedEpoch = 1
    },
    mls,
    installedStatus,
    prepareAfterAdvance,
    checkInLane,
    info,
    hub,
    identity,
    child,
    controller,
    parentKey,
  }
}

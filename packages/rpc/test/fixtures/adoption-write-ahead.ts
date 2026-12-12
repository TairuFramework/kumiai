import { deriveChainID, deriveNodeID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'

import {
  type AdoptionRecord,
  createAdoptionCoordinator,
  type JournalEntry,
} from '../../src/index.js'
import { adoptionGenesis } from './adoption-genesis.js'
import { createAdoptionStore } from './adoption-store.js'
import { createMemoryCommitJournal } from './journal.js'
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
    await journal.clear(saved.publishID)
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
          if (!(error instanceof HeadMismatchError)) throw error
          await journal.clear(record.publishID)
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
        await journal.clear(record.publishID)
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

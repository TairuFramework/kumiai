import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  hubKeyPairFromSeed,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { ControllerStaleError, InvalidStatementError, NodeUnknownError } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainInfo } from '@kumiai/hub-tunnel'
import { ed25519 } from '@noble/curves/ed25519.js'
import { toB64U } from '@sozai/codec'
import { afterEach } from 'vitest'

import {
  type AdoptionCoordinator,
  type AdoptionRecord,
  type ControllerSignature,
  type ControllerSignRequest,
  type CreateAdoptionCoordinatorParams,
  createAdoptionCoordinator,
  type SecurityNotice,
} from '../../src/index.js'
import { adoptionGenesis } from './adoption-genesis.js'
import { createAdoptionStore } from './adoption-store.js'
import { createMemoryCommitJournal } from './journal.js'

export const adoptionKey = (n: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(n))
export const adoptionAudience = 'did:key:z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP'
const coordinators: Array<AdoptionCoordinator> = []
afterEach(async () => {
  for (const coordinator of coordinators.splice(0)) {
    coordinator.dispose()
    await coordinator.drained()
  }
})

export async function adoptionFixture() {
  const genesis = adoptionKey(1)
  const chainID = deriveChainID(genesis.publicKey)
  const node = (n: number) => toB64U(deriveNodeID({ chainID, publicKey: adoptionKey(n).publicKey }))
  const record: AdoptionRecord = {
    audience: adoptionAudience,
    publishID: 'publication',
    parentNodeID: node(2),
    childNodeID: node(3),
    parentEpoch: 0,
    signerKey: { alg: 'Ed25519', bytes: adoptionKey(5).publicKey },
    signerIndex: 0,
    handover: null,
  }
  const storage = createAdoptionStore()
  await storage.port.put(record)
  const journal = createMemoryCommitJournal()
  const notices: Array<SecurityNotice> = []
  const errors: Array<unknown> = []
  const requests: Array<ControllerSignRequest> = []
  const controls: Array<Uint8Array> = []
  const controlAttempts: Array<Uint8Array> = []
  let tail = Promise.resolve()
  let inLane = false
  function runInLane<T>(fn: () => Promise<T>): Promise<T> {
    const task = tail.then(async () => {
      inLane = true
      try {
        return await fn()
      } finally {
        inLane = false
      }
    })
    tail = task.then(
      () => {},
      () => {},
    )
    return task
  }
  let adopted = false
  let unknownParent = false
  let missingChild = false
  let sequence = 0
  let controllerSeed = 5
  let sign: (request: ControllerSignRequest) => Promise<ControllerSignature | null> = async (
    request,
  ) => ({
    alg: 'Ed25519',
    bytes: ed25519.sign(request.statement, adoptionKey(controllerSeed).secretKey),
  })
  const chain: HubChainCapability = {
    audience: adoptionAudience,
    register: async () => {
      throw new Error('unsupported')
    },
    bind: async () => {
      throw new Error('unsupported')
    },
    prove: async () => {
      throw new Error('unsupported')
    },
    info: async ({ nodes }): Promise<HubChainInfo> => ({
      genesis: adoptionGenesis(),
      controllerKey: adoptionKey(controllerSeed).publicKey,
      controllerIndex: controllerSeed === 5 ? 0 : 1,
      controllerSeq: sequence,
      handovers: [],
      ...(nodes == null
        ? {}
        : {
            nodes: nodes.map((nodeID) => ({
              nodeID,
              state:
                nodeID === record.parentNodeID
                  ? unknownParent
                    ? null
                    : adopted
                      ? 'superseded'
                      : 'live'
                  : missingChild
                    ? null
                    : 'live',
              adoptedChild: nodeID === record.parentNodeID && adopted ? record.childNodeID : null,
              head: null,
            })),
          }),
    }),
    control: async ({ statement }) => {
      controlAttempts.push(statement.slice())
      const value = verifyHubStatement({
        signed: decodeSignedHubStatement(statement),
        publicKey: adoptionKey(controllerSeed).publicKey,
        kind: 'controllerAdoption',
      })
      if (
        toB64U(value.chainID) !== toB64U(chainID) ||
        toB64U(value.parent) !== record.parentNodeID ||
        toB64U(value.child) !== record.childNodeID
      )
        throw new InvalidStatementError('Unknown adoption edge')
      if (unknownParent || missingChild) throw new NodeUnknownError('Unknown adoption node')
      if (value.seq !== sequence + 1) throw new ControllerStaleError('Stale sequence')
      controls.push(statement.slice())
      sequence++
      adopted = true
      return { adopted: true }
    },
  }
  const params: CreateAdoptionCoordinatorParams = {
    groupID: 'group',
    genesisKey: { alg: 'Ed25519', bytes: genesis.publicKey },
    obligations: storage.port,
    journal,
    mls: {
      hubController: async () => ({
        key: adoptionKey(controllerSeed).publicKey,
        index: controllerSeed === 5 ? 0 : 1,
        history:
          controllerSeed === 5
            ? [adoptionKey(5).publicKey]
            : [adoptionKey(5).publicKey, adoptionKey(controllerSeed).publicKey],
      }),
    },
    chain: () => chain,
    runInLane,
    replayJournal: async () => {},
    catchUp: async () => 'complete',
    readProved: async () => null,
    signer: {
      controllerKey: async () => {
        throw new Error('must never create a controller during reconciliation')
      },
      signController: async (request) => {
        requests.push(request)
        return sign(request)
      },
    },
    onSecurityNotice: (notice) => {
      notices.push(notice)
    },
    onError: ({ error }) => {
      errors.push(error)
    },
  }
  return {
    record,
    storage,
    journal,
    notices,
    requests,
    controls,
    controlAttempts,
    errors,
    params,
    chain,
    runInLane,
    inLane: () => inLane,
    node,
    chainID: toB64U(chainID),
    sign: (fn: typeof sign) => {
      sign = fn
    },
    unknownParent: () => {
      unknownParent = true
    },
    missingChild: () => {
      missingChild = true
    },
    externalAdopt: () => {
      adopted = true
      sequence++
    },
    advanceSequence: () => {
      sequence++
    },
    handover: (seed = 6) => {
      controllerSeed = seed
    },
    create() {
      const coordinator = createAdoptionCoordinator(params)
      coordinators.push(coordinator)
      return coordinator
    },
  }
}

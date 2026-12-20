import { isDeepStrictEqual } from 'node:util'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
  deriveBoundTopicID,
  deriveChainID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createHubLike, HubClient } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { commitHubHandover, removeMember } from '@kumiai/mls'
import {
  createGroupMLS,
  createLedgerEntrySlot,
  createRegistryHandleAccess,
  createRotationSigner,
  GroupHandleRegistry,
  readHubEpochKey,
  signHubProofForHandle,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld, createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import type {
  AdoptionObligations,
  AdoptionRecord,
  ControllerSignature,
  ControllerSignRequest,
} from '@kumiai/rpc'
import { createAdoptionCoordinator } from '@kumiai/rpc'
import { ed25519 } from '@noble/curves/ed25519.js'
import { toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'

import { createMemoryCommitJournal } from '../app-lane-e2e.js'
import { controllerDuties } from './controller-duties.js'

export async function mlsControllerHistory({
  registryPath,
  removal,
  pacer,
  descendant = false,
  duties = 1,
}: {
  registryPath: boolean
  removal: boolean
  descendant?: boolean
  duties?: number
  pacer?: { acquire: () => Promise<void> }
}) {
  const key = (seed: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const genesis = key(1)
  const old = key(2)
  const successor = key(3)
  const chainID = deriveChainID(genesis.publicKey)
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey: genesis.publicKey, initialControllerKey: old.publicKey },
    yield: false,
  })(1, 'controller-adoption')
  const alice = real.committer
  const bob = real.members[0]
  if (bob == null) throw new Error('Missing receiving member')
  const identity = randomIdentity()
  const transport = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  let controlInvocations = 0
  let rejectedControls = 0
  let clock = 0
  let freeze = false
  const wireStatements: Array<unknown> = []
  const hub = createHub({
    identity,
    transport: transport.server,
    store: createMemoryStore(),
    purge: false,
    signReply: true,
    monotonicNow: () => {
      if (!freeze) clock += 1_000
      return clock
    },
    rateLimits: { perDID: { rate: 1, burst: 1 } },
    onInvocation: ({ message }) => {
      if (message.payload.prc === 'hub/v1/chain/control') {
        controlInvocations++
        wireStatements.push('prm' in message.payload ? message.payload.prm : undefined)
        freeze = rejectedControls-- > 0
      } else {
        freeze = false
      }
    },
  })
  const client = new Client<HubProtocol>({
    identity: alice.identity,
    serverID: identity.id,
    transport: transport.client,
  })
  const raw = new HubClient({ client })
  const adapterTransport = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  hub.server.handle(adapterTransport.server)
  const adapter = createHubLike({
    localDID: alice.identity.id,
    runtime: createRuntime(),
    authenticatedHub: {
      identity: alice.identity,
      getHubDID: () => identity.id,
      createTransport: () => adapterTransport.client,
    },
    pacer: pacer ?? { acquire: async () => {} },
  })
  const root = await readHubEpochKey(alice.handle)
  const commitTag = toB64U(key(8).publicKey)
  const topicID = deriveBoundTopicID({ chainID, tag: commitTag })
  const signedGenesis = signHubStatement({
    secretKey: genesis.secretKey,
    statement: {
      kind: 'genesis',
      chainID,
      rootEpoch: root.epoch,
      rootKey: root.publicKey,
      rendezvousKey: key(9).publicKey,
      initialControllerKey: old.publicKey,
      commitTag,
      rendezvousTag: toB64U(key(10).publicKey),
    },
  })
  await raw.registerChain({
    genesisKey: toB64(genesis.publicKey),
    genesis: toB64(encodeSignedHubStatement(signedGenesis)),
  })
  const proof = await signHubProofForHandle({
    handle: alice.handle,
    audience: identity.id,
    requesterDID: alice.identity.id,
    chainID,
    issuedAt: Math.floor(Date.now() / 1000),
  })
  await raw.proveChain({ proof: toB64(encodeSignedHubStatement(proof.signed)) })
  const parent = alice.handle
  const handover = signHubStatement({
    secretKey: old.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID,
      epoch: root.epoch,
      index: 1,
      controllerKey: successor.publicKey,
    },
  })
  const moved = removal
    ? await removeMember({
        identity: alice.identity,
        group: parent,
        leafIndex: bob.handle.ownLeafIndex,
        ...(descendant ? {} : { hubHandover: handover }),
        yield: false,
      })
    : await commitHubHandover({ identity: alice.identity, group: parent, handover, yield: false })
  const rotation = await createRotationSigner({ parent, child: moved.newGroup }).signRotation({
    chainID,
    committerDID: alice.identity.id,
    commitTopic: topicID,
    expectedHead: null,
    publishID: 'publication',
  })
  const accepted = await raw.publish({
    topicID,
    publishID: 'publication',
    payload: moved.commitMessage,
    expectedHead: null,
    rotation: toB64(encodeSignedHubStatement(rotation.signed)),
    ...(descendant ? {} : { handover: toB64(encodeSignedHubStatement(handover)) }),
  })
  alice.handle = moved.newGroup
  if (descendant) {
    const childProof = await signHubProofForHandle({
      handle: alice.handle,
      audience: identity.id,
      requesterDID: alice.identity.id,
      chainID,
      issuedAt: Math.floor(Date.now() / 1000),
    })
    await raw.proveChain({ proof: toB64(encodeSignedHubStatement(childProof.signed)) })
    const nextHandover = signHubStatement({
      secretKey: old.secretKey,
      statement: {
        kind: 'controllerHandover',
        chainID,
        epoch: Number(alice.handle.epoch),
        index: 1,
        controllerKey: successor.publicKey,
      },
    })
    const child = await commitHubHandover({
      identity: alice.identity,
      group: alice.handle,
      handover: nextHandover,
      yield: false,
    })
    const nextRotation = await createRotationSigner({
      parent: alice.handle,
      child: child.newGroup,
    }).signRotation({
      chainID,
      committerDID: alice.identity.id,
      commitTopic: topicID,
      expectedHead: accepted.sequenceID,
      publishID: 'descendant',
    })
    await raw.publish({
      topicID,
      publishID: 'descendant',
      payload: child.commitMessage,
      expectedHead: accepted.sequenceID,
      rotation: toB64(encodeSignedHubStatement(nextRotation.signed)),
      handover: toB64(encodeSignedHubStatement(nextHandover)),
    })
    await raw.controlChain({
      statement: toB64(
        encodeSignedHubStatement(
          signHubStatement({
            secretKey: old.secretKey,
            statement: {
              kind: 'controllerAdoption',
              chainID,
              parent: nextRotation.parent,
              child: nextRotation.child,
              seq: 1,
            },
          }),
        ),
      ),
    })
    alice.handle = child.newGroup
  }
  const extra = await controllerDuties({
    alice,
    raw,
    audience: identity.id,
    chainID,
    topicID,
    expectedHead: accepted.sequenceID,
    successor,
    count: duties,
  })
  const world = createMemoryGroupStateWorld()
  const registry = new GroupHandleRegistry({ scopes: world.scopes, runtime: createRuntime() })
  if (registryPath)
    await registry.seed({
      groupID: alice.handle.groupID,
      handle: alice.handle,
      scope: world.scopes.base,
    })
  const access = registryPath
    ? createRegistryHandleAccess({
        registry,
        entrySlot: alice.slot,
        groupID: alice.handle.groupID,
        scope: world.scopes.base,
        initialEpoch: Number(alice.handle.epoch),
      })
    : simpleHandleAccess({
        handle: () => alice.handle,
        adopt: (next) => {
          alice.handle = next
        },
      })
  const mls = createGroupMLS({
    access,
    identity: alice.identity,
    entrySlot: alice.slot,
    yield: false,
  })
  const initial: AdoptionRecord = {
    audience: identity.id,
    publishID: 'publication',
    parentNodeID: toB64U(rotation.parent),
    childNodeID: toB64U(rotation.child),
    parentEpoch: root.epoch,
    signerKey: { alg: 'Ed25519', bytes: old.publicKey },
    signerIndex: 0,
    handover: descendant
      ? null
      : { index: 1, successorKey: { alg: 'Ed25519', bytes: successor.publicKey } },
  }
  const obligations = controllerHistoryStore().store
  await obligations.put(initial)
  for (const record of extra) await obligations.put(record)
  let tail = Promise.resolve()
  const runInLane = <T>(fn: () => Promise<T>): Promise<T> => {
    const operation = tail.then(fn)
    tail = operation.then(
      () => {},
      () => {},
    )
    return operation
  }
  const requests: Array<ControllerSignRequest> = []
  const errors: Array<unknown> = []
  let sign = async (request: ControllerSignRequest): Promise<ControllerSignature | null> => ({
    alg: 'Ed25519',
    bytes: ed25519.sign(request.statement, old.secretKey),
  })
  const coordinator = createAdoptionCoordinator({
    groupID: alice.handle.groupID,
    genesisKey: { alg: 'Ed25519', bytes: genesis.publicKey },
    obligations,
    journal: createMemoryCommitJournal(),
    mls,
    chain: () => adapter.chain,
    runInLane,
    replayJournal: async () => {},
    catchUp: async () => 'complete',
    readProved: async () => null,
    signer: {
      controllerKey: async () => {
        throw new Error('unexpected key creation')
      },
      signController: async (request) => {
        requests.push(request)
        return sign(request)
      },
    },
    onError: ({ error }) => {
      errors.push(error)
    },
  })
  return {
    coordinator,
    requests,
    errors,
    controlInvocations: () => controlInvocations,
    wireStatements,
    rejectControls: (count: number) => {
      rejectedControls = count
    },
    mls,
    obligations,
    old,
    successor,
    raw,
    adapter,
    chainID: toB64U(chainID),
    rotation,
    sign: (fn: typeof sign) => {
      sign = fn
    },
    async close() {
      coordinator.dispose()
      await coordinator.drained()
      await registry.dispose()
      await adapter.dispose()
      await raw.dispose()
      await hub.server.dispose()
      await transport.dispose()
      await adapterTransport.dispose()
    },
  }
}

export function controllerHistoryStore() {
  let records: Array<AdoptionRecord> = []
  const open = (): AdoptionObligations => ({
    put: async (record) => {
      const prior = records.find((row) => row.publishID === record.publishID)
      if (prior != null && !isDeepStrictEqual(prior, record))
        throw new Error('Conflicting obligation')
      if (prior == null) records.push(structuredClone(record))
    },
    list: async () => structuredClone(records),
    clear: async (id) => {
      records = records.filter((row) => row.publishID !== id)
    },
  })
  return { store: open(), restart: open }
}

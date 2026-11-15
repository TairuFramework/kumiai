import { describe, expect, test, vi } from 'vitest'

import { runControlSafetyContract } from '../../rpc-conformance/src/control-safety.js'
import type {
  ConformanceControlHost,
  ConformanceControlSlot,
  ConformanceOperation,
  ConformanceSaveControlBuild,
} from '../../rpc-conformance/src/control-store.js'
import {
  decodeControlFixtureState,
  encodeControlFixtureState,
  testOwnAdmissionConformance,
} from '../../rpc-conformance/src/control-store.js'
import { testControlStoreConformance } from '../../rpc-conformance/src/index.js'
import {
  createMemoryControlStore,
  type MemoryControlStore,
} from '../../rpc-conformance/src/memory-control-store.js'
import { testReportedHoldStorageConformance } from '../../rpc-conformance/src/safety.js'
import type { AdmissionContext } from '../src/admission.js'
import { forkEventID, recoveryUnavailableEventID } from '../src/control/safety.js'
import type { AdoptionWrite, ControlSlot, Operation } from '../src/control/types.js'
import { asLogPosition } from '../src/cursor.js'
import { createMemoryHostDatabase, type MemoryHostDatabase } from './fixtures/host-db.js'
import { createMemoryGroupMLS, encodeMemoryControlJournal } from './fixtures/memory-group-mls.js'
import { memoryOperationHost } from './fixtures/peer.js'

describe('memory control store', () => {
  let store: MemoryControlStore
  const host = () => ({
    control: store,
    saveBuilt: store.saveBuilt,
    loadVersion: store.loadVersion,
    anchor: store.anchor,
    saveState: store.saveState,
    loadState: store.loadState,
  })
  testControlStoreConformance({
    open: async () => {
      store = createMemoryControlStore({ groupID: 'group-A', incarnation: 1 })
      return host()
    },
    reopen: async () => host(),
    injectFailure: (point) => store.failNext(point),
    commitThenReject: () => store.commitThenRejectNext('apply'),
  })
})

describe('memory host database', () => {
  let db: MemoryHostDatabase
  const saveBuilt: ConformanceSaveControlBuild = (intent, built, expected, mutationID) => {
    return db.saveBuilt(
      'group-A',
      { groupID: 'group-A', incarnation: 1 },
      intent,
      {
        ...built,
        acceptedAs: built.acceptedAs === undefined ? undefined : asLogPosition(built.acceptedAs),
        head: built.head === null ? null : asLogPosition(built.head),
        expectedHead: built.expectedHead === null ? null : asLogPosition(built.expectedHead),
      },
      expected,
      mutationID,
    )
  }
  const host = () => ({
    control: db.control('group-A', { groupID: 'group-A', incarnation: 1 }),
    saveBuilt,
    loadVersion: () => db.loadVersion('group-A'),
    anchor: db.anchorStore('group-A'),
    saveState: (state: Uint8Array, write?: AdoptionWrite) => db.saveState('group-A', state, write),
    loadState: () => db.loadState('group-A'),
  })
  testControlStoreConformance({
    open: async () => {
      db = createMemoryHostDatabase({
        readIdentity: (state) => {
          const identity = decodeControlFixtureState(state)
          return identity?.deleted ? null : identity
        },
        isTerminal: (state) => decodeControlFixtureState(state)?.terminal === true,
      })
      return host()
    },
    reopen: async () => host(),
    injectFailure: (point) => db.failNext(point),
    commitThenReject: () => db.commitThenRejectNext('apply'),
  })
})

function storageSafety(open: () => ConformanceControlHost) {
  let host: ConformanceControlHost
  let slot: ConformanceControlSlot
  let intent: ConformanceOperation & { stage: 'intent' }
  const key = { groupID: 'group-A', incarnation: 1 }
  const identity = { ...key, epoch: 1, authenticator: new Uint8Array([7]) }
  const saveBuilt = async () =>
    (await host.saveBuilt(
      intent,
      slot,
      { key, identity, stateVersion: await host.loadVersion() },
      crypto.randomUUID(),
    )) === 'saved'
      ? ('changed' as const)
      : ('refused' as const)
  return {
    prepareValid: async () => {
      host = open()
      await host.saveState(encodeControlFixtureState(identity))
      intent = {
        id: 'intent',
        kind: 'rotation',
        revokes: false,
        seq: 1,
        body: new Uint8Array(),
        enqueuedAt: 0,
        deadline: Number.MAX_SAFE_INTEGER,
        stage: 'intent',
      }
      await host.control.apply({ putOperations: [intent] }, 'intent')
      slot = {
        opID: intent.id,
        kind: intent.kind,
        revokes: intent.revokes,
        enqueuedAt: intent.enqueuedAt,
        deadline: intent.deadline,
        incarnation: 1,
        epoch: 1,
        authenticatorBefore: identity.authenticator,
        head: null,
        expectedHead: null,
        publishID: 'prepared',
        payload: new Uint8Array([1]),
        payloadDigest: 'payload',
        digest: 'commit',
        journal: new Uint8Array([2]),
        bodies: [],
        welcome: null,
      }
    },
    hold: async (reason: 'fork-halted' | 'spent-set-corrupt' | 'recovery-unavailable') => {
      if (reason === 'spent-set-corrupt')
        throw new Error('Spent condition requires checkpoint storage')
      await host.control.apply(
        reason === 'fork-halted'
          ? {
              forkHalt: {
                eventID: forkEventID(key),
                detectedAt: 1,
                evidence: {
                  kind: 'unexplained-own-commit',
                  epoch: 1,
                  position: '1',
                  digest: 'foreign',
                },
              },
            }
          : {
              recoveryUnavailable: {
                ...key,
                id: recoveryUnavailableEventID(key),
                kind: 'group:recovery-unavailable',
                reason: 'trust-unreadable',
              },
            },
        'hold',
      )
    },
    // These storage adapters expose their preparation boundary as saveBuilt.
    prepareBuild: saveBuilt,
    saveBuilt,
    adopt: async () => {
      try {
        await host.saveState(encodeControlFixtureState({ ...identity, epoch: 2 }), {
          mutationID: 'adopt',
          changes: {},
        })
        return 'changed' as const
      } catch (error) {
        if (error instanceof Error && error.name === 'ControlAdoptionMovedError')
          return 'refused' as const
        throw error
      }
    },
    snapshot: async () => ({
      control: await host.control.load(),
      state: await host.loadState(),
      version: await host.loadVersion(),
    }),
    cryptoCalls: () => 0,
  }
}

describe('independent memory control safety', () => {
  runControlSafetyContract(
    storageSafety(() => {
      const store = createMemoryControlStore({ groupID: 'group-A', incarnation: 1 })
      return {
        control: store,
        saveBuilt: store.saveBuilt,
        loadVersion: store.loadVersion,
        anchor: store.anchor,
        saveState: store.saveState,
        loadState: store.loadState,
      }
    }),
  )
})
describe('host database control safety', () => {
  runControlSafetyContract(
    storageSafety(() => {
      const db = createMemoryHostDatabase({
        readIdentity: (state) => decodeControlFixtureState(state),
      })
      const key = { groupID: 'group-A', incarnation: 1 }
      return {
        control: db.control('group-A', key),
        saveBuilt: (op, built, expected, id) =>
          db.saveBuilt(
            'group-A',
            key,
            op as Operation & { stage: 'intent' },
            {
              ...built,
              acceptedAs:
                built.acceptedAs === undefined ? undefined : asLogPosition(built.acceptedAs),
              head: built.head === null ? null : asLogPosition(built.head),
              expectedHead: built.expectedHead === null ? null : asLogPosition(built.expectedHead),
            },
            expected,
            id,
          ),
        loadVersion: () => db.loadVersion('group-A'),
        anchor: db.anchorStore('group-A'),
        loadState: () => db.loadState('group-A'),
        saveState: (state, write) => db.saveState('group-A', state, write as AdoptionWrite),
      }
    }),
  )
})

async function memorySafetyHost(did: string, progress = false) {
  const mls = createMemoryGroupMLS({
    recoverySecret: new Uint8Array(32).fill(73),
    localDID: did,
    storageID: did,
    ...(progress ? { epoch: 2, retainKeysForEpochs: 1 } : {}),
  })
  if (progress) {
    mls.setReceiveState(new Uint8Array([1]))
    await mls.adopt(mls.buildCommit())
    mls.setReceiveState(new Uint8Array([1]))
  }
  await mls.persistInitialState()
  const host = memoryOperationHost(mls)
  let cryptoCalls = 0
  const build = host.build
  host.build = async (op) => {
    cryptoCalls++
    return build(op)
  }
  const intent: Operation & { stage: 'intent' } = {
    id: 'rotation',
    kind: 'ledger',
    revokes: false,
    body: new TextEncoder().encode(JSON.stringify({ tokens: [] })),
    seq: 1,
    enqueuedAt: 0,
    deadline: Number.MAX_SAFE_INTEGER,
    stage: 'intent',
  }
  await host.control.apply({ putOperations: [intent] }, 'intent')
  const source = await mls.readRecoverySource()
  const before = mls.serializeState()
  const candidate = await host.build(intent)
  const slot: ControlSlot = {
    ...candidate,
    opID: intent.id,
    kind: intent.kind,
    revokes: intent.revokes,
    enqueuedAt: intent.enqueuedAt,
    deadline: intent.deadline,
    payload: candidate.commit,
    payloadDigest: 'prepared-payload',
    expectedHead: null,
    head: null,
    publishID: 'prepared',
    journal: encodeMemoryControlJournal({
      source,
      sourceState: before,
      candidate: candidate.journal,
    }),
  }
  const prepareAdoption = async () => {
    if (
      (await host.saveBuilt(intent, slot, (await host.readEvidence()).source, 'build')) !== 'saved'
    )
      throw new Error('Invalid build')
    const proof = {
      source: (await host.readEvidence()).source,
      coverage: 'complete' as const,
      position: asLogPosition('1'),
      payloadDigest: slot.payloadDigest,
    }
    return (admission?: AdmissionContext) =>
      host.readEvidence().then((evidence) =>
        host.adopt(
          slot.journal,
          { ...evidence.source, occurrence: proof },
          {
            mutationID: 'adopt',
            changes: {
              commitOnce: null,
              deleteOperations: [intent.id],
              putOutcomes: [
                {
                  id: 'own-final',
                  opID: intent.id,
                  at: 1,
                  kind: 'landed',
                  position: proof.position,
                },
              ],
              putApplied: [
                {
                  epoch: slot.epoch,
                  digest: slot.digest,
                  payloadDigest: slot.payloadDigest,
                  sequenceID: proof.position,
                  opID: intent.id,
                  removed: false,
                },
              ],
              cursor: { position: proof.position, epoch: slot.epoch + 1 },
            },
          },
          admission,
        ),
      )
  }
  return {
    mls,
    host,
    commitDigest: slot.digest,
    prepareAdoption,
    prepareBuild: () =>
      host.prepareBuild(intent, async () => ({
        payload: slot.payload,
        expectedHead: null,
        publishID: 'prepared',
      })),
    saveBuilt: () =>
      host
        .readEvidence()
        .then((evidence) => host.saveBuilt(intent, slot, evidence.source, 'save-built')),
    hold: async (reason: 'fork-halted' | 'spent-set-corrupt' | 'recovery-unavailable') => {
      if (reason === 'spent-set-corrupt')
        throw new Error('Spent condition requires checkpoint storage')
      const key = host.control.key
      await host.control.apply(
        reason === 'fork-halted'
          ? {
              forkHalt: {
                eventID: forkEventID(key),
                detectedAt: 1,
                evidence: {
                  kind: 'unexplained-own-commit',
                  epoch: slot.epoch,
                  position: '1',
                  digest: 'foreign',
                },
              },
            }
          : {
              recoveryUnavailable: {
                ...key,
                id: recoveryUnavailableEventID(key),
                kind: 'group:recovery-unavailable',
                reason: 'trust-unreadable',
              },
            },
        'hold',
      )
    },
    snapshot: () => mls.database().snapshot(did),
    cryptoCalls: () => cryptoCalls,
  }
}

describe('memory MLS and peer builder safety', () => {
  let build: Awaited<ReturnType<typeof memorySafetyHost>>
  let adoption: Awaited<ReturnType<typeof memorySafetyHost>>
  let adopt: Awaited<ReturnType<typeof adoption.prepareAdoption>>
  runControlSafetyContract({
    prepareValid: async () => {
      build = await memorySafetyHost('safety-build')
      adoption = await memorySafetyHost('safety-adopt')
      adopt = await adoption.prepareAdoption()
    },
    hold: async (reason) => {
      await build.hold(reason)
      await adoption.hold(reason)
    },
    prepareBuild: async () =>
      (await build.prepareBuild()).kind === 'saved' ? 'changed' : 'refused',
    saveBuilt: async () => ((await build.saveBuilt()) === 'saved' ? 'changed' : 'refused'),
    adopt: async () => ((await adopt()) === 'installed' ? 'changed' : 'refused'),
    snapshot: async () => {
      const left = await build.snapshot()
      const right = await adoption.snapshot()
      return {
        control: left.control,
        state: new TextEncoder().encode(JSON.stringify([left, right])),
        version: left.version + right.version,
      }
    },
    cryptoCalls: () => build.cryptoCalls() + adoption.cryptoCalls(),
  })
})

const appHoldKey = { groupID: 'reported-hold-double', incarnation: 1 }
testReportedHoldStorageConformance({
  label: 'independent memory double',
  async createFixture() {
    const store = createMemoryControlStore(appHoldKey)
    return {
      key: appHoldKey,
      control: store,
      async report() {
        const halt = {
          eventID: forkEventID(appHoldKey),
          producer: 'app-report' as const,
          detectedAt: Date.now(),
          evidence: {
            kind: 'unexplained-own-commit' as const,
            epoch: 0,
            position: '1',
            digest: crypto.randomUUID(),
          },
        }
        await store.reportAppHold(halt, crypto.randomUUID())
        return halt
      },
      clear: () => store.clearReportedHold(),
      records: () => store.holdRecords(),
      reopen: async () => ({ control: store, records: () => store.holdRecords() }),
      close: async () => {},
    }
  },
})

testOwnAdmissionConformance({
  label: 'memory group MLS',
  createFixture: async () => {
    const f = await memorySafetyHost('memory-own-admission', true)
    let reconciled = false
    const carry = f.mls.carryReceiveProgress
    vi.spyOn(f.mls, 'carryReceiveProgress').mockImplementation((candidate) => {
      carry(candidate)
      reconciled = true
    })
    const adopt = await f.prepareAdoption()
    return {
      adopt,
      candidateEpoch: f.mls.epoch() + 1,
      commitDigest: f.commitDigest,
      reconciled: () => reconciled,
      snapshot: () => f.mls.database().snapshot('memory-own-admission'),
      beforeWrite: (fn) => f.mls.database().seam('before-save', fn),
    }
  },
})

test('own memory adoption carries live receive progress before admission', async () => {
  const f = await memorySafetyHost('memory-reconciled-admission', true)
  const sourceEpoch = f.mls.epoch()
  const adopt = await f.prepareAdoption()
  f.mls.setReceiveState(new Uint8Array([2]))
  const result = await adopt({
    admit: (report) => ({
      ...report,
      basis: 'coverage',
      version: 0,
      observationHealth: 0,
      durable: { writeVersion: 0, retainedIngress: 0 },
    }),
    validate: () => true,
  })
  expect(result).toBe('installed')
  const retained = f.mls.receiveHistory().find(([epoch]) => epoch === sourceEpoch)
  expect(retained?.[1].state).toEqual(new Uint8Array([2]))
})

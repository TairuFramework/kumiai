import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { NodeUnknownError } from '@kumiai/hub-protocol'
import type { HubChainCapability, LogHub } from '@kumiai/hub-tunnel'
import { createMemoryRecoveryJournal, FakeHub } from '@kumiai/rpc-testing'
import { fromB64U, toB64U } from '@sozai/codec'
import { expect, onTestFinished, test, vi } from 'vitest'

import type { AnchorSlot } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'
import { finishAnchoredRecovery } from '../src/anchored-recovery.js'
import { readHubIdentity } from '../src/hub-activation.js'
import { createHubMux } from '../src/hub-mux.js'
import { createHubProofManager } from '../src/hub-proof.js'
import {
  encodeOwedIntent,
  encodeRecoveryAttempt,
  openRecoveryRecord,
  recoveryIdentity,
} from '../src/recovery-record.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

type Stage =
  | 'prove'
  | 'slot.save'
  | 'prepare'
  | 'rearmCommit'
  | 'lifecycleCheck'
  | 'build'
  | 'recovery.clear'

async function fixture() {
  const order: Array<string> = []
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const anchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const secret = new Uint8Array(32).fill(11)
  const installed = createFakeCrypto({ hubAnchor: anchor, epoch: 2 })
  const installedState = installed.saveState()
  const installedKey = await installed.hubEpochKey()
  const chainID = deriveChainID(genesis.publicKey)
  const installedChild = toB64U(deriveNodeID({ chainID, publicKey: installedKey.publicKey }))
  const identity = await readHubIdentity({
    mls: createMemoryGroupMLS({ hubAnchor: anchor, epoch: 2, recoverySecret: secret }),
  })
  if (identity == null) throw new Error('Missing identity')
  const attempt = {
    expectedHead: null,
    commit: new Uint8Array([241, 99]),
    epoch: 2,
    requestID: 'request',
    request: new Uint8Array([42]),
    freshIn: null,
    delegated: null,
  }
  const record = openRecoveryRecord({
    publishID: 'accepted-recovery',
    identity: recoveryIdentity(attempt.commit),
    content: encodeRecoveryAttempt(attempt),
    position: 'accepted-position',
    fingerprint: new Uint8Array(32).fill(7),
    abandoned: false,
  })
  const savedIntent = encodeOwedIntent({ owed: ['entry'], awaitingBootstrap: null })
  const journal = createMemoryRecoveryJournal({ record, intent: savedIntent })
  let durable: AnchorSlot = { anchor: { epoch: 1, secret: new Uint8Array([1]) }, proved: null }
  let fault: { stage: Stage; landed: boolean } | undefined
  const effects = new Set<Stage>()
  let built = false
  let clearCallsBeforeBuild = 0
  const provedNodes: Array<string> = []
  const perform = (stage: Stage, effect: () => void) => {
    order.push(stage)
    const failure = fault?.stage === stage ? fault : undefined
    if (failure != null) fault = undefined
    if (failure == null || failure.landed) {
      effect()
      effects.add(stage)
    }
    if (failure != null) throw new Error(`Lost ${stage} acknowledgement`)
  }
  const unexpected = async (): Promise<never> => {
    throw new Error('Unexpected chain operation')
  }
  const chain: HubChainCapability = {
    audience: 'did:key:hub',
    register: unexpected,
    bind: unexpected,
    control: unexpected,
    prove: async ({ proof }) => {
      const statement = verifyHubStatement({
        signed: decodeSignedHubStatement(proof),
        publicKey: installedKey.publicKey,
        kind: 'proof',
      })
      expect(statement).toEqual({
        kind: 'proof',
        chainID,
        node: fromB64U(installedChild),
        audience: 'did:key:hub',
        requesterDID: 'did:key:alice',
        issuedAt: 100,
      })
      perform('prove', () => {
        provedNodes.push(toB64U(statement.node))
      })
      return { node: installedChild, live: true, adoptedChild: null }
    },
    info: async ({ chainID: requestedChain, nodes }) => {
      if (requestedChain !== identity.chainID) throw new NodeUnknownError()
      return {
        genesis: encodeSignedHubStatement(
          signHubStatement({
            secretKey: genesis.secretKey,
            statement: {
              kind: 'genesis',
              chainID,
              rootEpoch: 2,
              rootKey: installedKey.publicKey,
              rendezvousKey: deriveRendezvousKeyPair(secret).publicKey,
              initialControllerKey: null,
              commitTag: identity.commitTag,
              rendezvousTag: identity.rendezvousTag,
            },
          }),
        ),
        controllerKey: null,
        controllerSeq: 0,
        controllerIndex: 0,
        handovers: [],
        nodes: (nodes ?? []).map((nodeID) => ({
          nodeID,
          state: nodeID === installedChild ? ('live' as const) : null,
          head: null,
          adoptedChild: null,
        })),
      }
    },
  }
  const hub: LogHub = Object.assign(new FakeHub(), { chain })
  const reopen = () => {
    const crypto = createFakeCrypto({ hubAnchor: anchor, state: installedState })
    const slots = createAnchorSlotQueue({
      store: {
        load: async () => structuredClone(durable),
        save: async (slot) => {
          perform('slot.save', () => {
            durable = structuredClone(slot)
          })
        },
      },
    })
    const proofs = createHubProofManager({
      identity,
      crypto,
      hub,
      slots,
      localDID: 'did:key:alice',
      now: () => 100_000,
      exportRecoverySecret: async () => secret.slice(),
      signal: new AbortController().signal,
    })
    const mux = createHubMux({ hub, localDID: 'did:key:alice' })
    mux.start()
    onTestFinished(() => mux.dispose())
    const rearm = mux.rearmTopic
    vi.spyOn(mux, 'rearmTopic').mockImplementation((topicID) => {
      expect(topicID).toBe(identity.commitTopicID)
      perform('rearmCommit', () => rearm(topicID))
    })
    const params = {
      record: structuredClone(record),
      proofs,
      mux,
      commitTopicID: identity.commitTopicID,
      signal: new AbortController().signal,
      prepare: async () => {
        perform('prepare', () => {})
      },
      checkLifecycle: async () => {
        perform('lifecycleCheck', () => {})
      },
      buildRuntime: async () => {
        perform('build', () => {
          built = true
        })
      },
      clearRecord: async () => {
        if (!built) clearCallsBeforeBuild++
        if (fault?.stage === 'recovery.clear') {
          const { landed } = fault
          fault = undefined
          order.push('recovery.clear')
          if (landed) {
            await journal.clear(record.publishID)
            effects.add('recovery.clear')
          }
          throw new Error('Lost recovery.clear acknowledgement')
        }
        order.push('recovery.clear')
        await journal.clear(record.publishID)
      },
    }
    return { params, slots, proofs }
  }
  return {
    order,
    installedChild,
    provedNodes,
    record: journal.record(),
    journal,
    savedIntent,
    effects,
    reopen,
    savedProof: () => durable.proved,
    clearCallsBeforeBuild: () => clearCallsBeforeBuild,
    fail: (stage: Stage, landed: boolean) => {
      fault = { stage, landed }
    },
  }
}

test('installed recovery tail saves proof before preparation rearm build and clear', async () => {
  const f = await fixture()
  await finishAnchoredRecovery(f.reopen().params)
  expect(f.order).toEqual([
    'prove',
    'slot.save',
    'prepare',
    'rearmCommit',
    'lifecycleCheck',
    'build',
    'recovery.clear',
  ])
  expect(f.provedNodes).toEqual([f.installedChild])
  expect(f.savedProof()?.nodeID).toBe(f.installedChild)
  expect(await f.journal.get()).toBeNull()
  expect(await f.journal.getIntent()).toEqual(f.savedIntent)
})

test.each(
  (
    [
      'prove',
      'slot.save',
      'prepare',
      'rearmCommit',
      'lifecycleCheck',
      'build',
      'recovery.clear',
    ] as const
  ).flatMap((stage) => [false, true].map((landed) => ({ stage, landed }))),
)('post adoption recovery faults retain records and owed intent', async ({ stage, landed }) => {
  const f = await fixture()
  const current = f.reopen()
  f.fail(stage, landed)
  await expect(finishAnchoredRecovery(current.params)).rejects.toThrow(
    `Lost ${stage} acknowledgement`,
  )
  expect(f.effects.has(stage)).toBe(landed)
  expect(f.clearCallsBeforeBuild()).toBe(0)
  expect(f.order).toEqual(
    [
      'prove',
      'slot.save',
      'prepare',
      'rearmCommit',
      'lifecycleCheck',
      'build',
      'recovery.clear',
    ].slice(0, f.order.indexOf(stage) + 1),
  )
  expect(await f.journal.get()).toEqual(stage === 'recovery.clear' && landed ? null : f.record)
  expect(await f.journal.getIntent()).toEqual(f.savedIntent)
  if (stage !== 'recovery.clear') expect(f.order).not.toContain('recovery.clear')
  if (stage === 'slot.save')
    expect(f.savedProof()?.nodeID ?? null).toBe(landed ? f.installedChild : null)
  await current.proofs.drained()
  await finishAnchoredRecovery(f.reopen().params)
  expect(f.provedNodes.every((node) => node === f.installedChild)).toBe(true)
  expect(f.savedProof()?.nodeID).toBe(f.installedChild)
  expect(f.clearCallsBeforeBuild()).toBe(0)
  expect(await f.journal.get()).toBeNull()
  expect(await f.journal.getIntent()).toEqual(f.savedIntent)
})

test.each(['prove', 'prepare', 'lifecycleCheck', 'build'] as const)(
  'cancellation during %s stops the installed recovery tail',
  async (stage) => {
    const f = await fixture()
    const { params } = f.reopen()
    const controller = new AbortController()
    const error = new Error('Recovery disposed')
    params.signal = controller.signal
    if (stage === 'prove') {
      const prove = params.proofs.proveInstalled
      vi.spyOn(params.proofs, 'proveInstalled').mockImplementation(async () => {
        const position = await prove()
        controller.abort(error)
        return position
      })
    } else {
      const key =
        stage === 'prepare'
          ? 'prepare'
          : stage === 'lifecycleCheck'
            ? 'checkLifecycle'
            : 'buildRuntime'
      const operation = params[key]
      params[key] = async () => {
        await operation()
        controller.abort(error)
      }
    }
    await expect(finishAnchoredRecovery(params)).rejects.toBe(error)
    expect(f.order).not.toContain('recovery.clear')
    expect(await f.journal.get()).toEqual(f.record)
  },
)

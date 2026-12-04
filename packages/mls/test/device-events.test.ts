import { createReset } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { defaultProposalTypes } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import { asControllerLog } from '../src/controller-log.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { commitWithEntries } from '../src/group-commit.js'
import {
  announceControllerBeacon,
  labelDevice,
  registerDevice,
  revokeDevice,
} from '../src/group-device.js'
import type { GroupHandle } from '../src/group-handle.js'
import { renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import {
  beaconOf as _barrelBeaconOf,
  type ControllerBeacon as _CB,
  type ControllerBinding as _CBind,
  type GroupHandleEvents as _GHE,
  MLS_LEAF_ACT as _LEAF_ACT,
  MLS_LEAF_RES as _LEAF_RES,
  announceControllerBeacon as _pub,
} from '../src/index.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { beaconOf } from '../src/registry.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { publishTokens, twoDeviceProfileGroup } from './fixtures/device-harness.js'
import {
  commitProposals,
  reconstructGroup as deriveGroup,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'
import {
  agent,
  bindingFor,
  controllerID,
  controllerSeed,
  inception,
  lifecycleGroup,
  trustedGrant,
} from './fixtures/lifecycle-ledger.js'
import {
  belowGateWelcome,
  lowLevelWelcome,
  pipelineGroup,
  timedBinding,
  welcomeBoundary,
  withoutHolderEvidence,
} from './fixtures/lifecycle-pipeline.js'

async function speculativeRevoke(operation: 'processMessage' | 'bootstrapLedger') {
  const g = await twoDeviceProfileGroup()
  const live = g.creatorGroup
  live.confirmAdopted()
  const result = await revokeDevice({
    group: g.managerGroup,
    identity: g.managerIdentity,
    device: g.targetDeviceID,
    capability: g.capability,
  })
  publishTokens(g.tokens, result.newGroup)
  let state = structuredClone(engineState(live))
  if (operation === 'bootstrapLedger') {
    const receiver = await restoreFromState({
      state,
      credential: live.credential,
      ledgerEntries: live.ledgerTokens,
      options: { resolveLedgerEntries: live.resolveLedgerEntries },
    })
    await receiver.processMessage({ message: result.commitMessage })
    state = engineState(receiver)
  }
  const candidate = await deriveGroup(live, state as EngineState)
  const receive = async (persist: (handle: GroupHandle) => Promise<void>) => {
    if (operation === 'processMessage') {
      await candidate.processMessage({ message: result.commitMessage, persist })
    } else {
      await candidate.bootstrapLedger({ tokens: result.newGroup.ledgerTokens, persist })
    }
  }
  return { live, candidate, receive, result, target: normalizeDID(g.targetDeviceID) }
}

test.each(['processMessage', 'bootstrapLedger'] as const)(
  '%s on a speculative handle waits for confirmation and queues only persisted new records',
  async (operation) => {
    const { live, candidate, receive, target, result } = await speculativeRevoke(operation)
    const seen: Array<string> = []
    live.events.on('deviceRevoked', (batch) => {
      seen.push(...batch.map(({ device }) => device))
    })
    await expect(
      receive(async () => {
        throw new Error('disk failed')
      }),
    ).rejects.toThrow('disk failed')
    expect(seen).toEqual([])
    await receive(async () => {
      expect(seen).toEqual([])
    })
    expect(candidate.revokedDevices().map(({ device }) => device)).toContain(target)
    expect(live.revokedDevices().map(({ device }) => device)).not.toContain(target)
    expect(seen).toEqual([])
    if (operation === 'bootstrapLedger')
      await candidate.bootstrapLedger({ tokens: result.newGroup.ledgerTokens })
    expect(seen).toEqual([])
    candidate.confirmAdopted()
    candidate.confirmAdopted()
    expect(seen).toEqual([target])
  },
)

test.each(['processMessage', 'bootstrapLedger'] as const)(
  'discarding a speculative %s never notifies live subscribers',
  async (operation) => {
    const { live, receive, target, result } = await speculativeRevoke(operation)
    const seen: Array<string> = []
    live.events.on('deviceRevoked', (batch) => {
      seen.push(...batch.map(({ device }) => device))
    })
    await receive(async () => {})
    live.confirmAdopted()
    expect(seen).toEqual([])
    await live.processMessage({
      message: result.commitMessage,
      persist: async () => {
        expect(seen).toEqual([])
      },
    })
    expect(seen).toEqual([target])
  },
)

test('lifecycle adoption emits the listed revocation and cascade once with their log positions', async () => {
  const { group } = await lifecycleGroup()
  const issuer = agent(51)
  const child = agent(61)
  const first = await lowLevelWelcome(group, issuer, await bindingFor(issuer))
  const parent = await trustedGrant(issuer)
  // Only a child without its holder's evidence cascades.
  const fixture = await belowGateWelcome(
    first.author,
    child,
    withoutHolderEvidence(await bindingFor(child, [inception], { identity: issuer, parent })),
  )
  const seen: Array<unknown> = []
  fixture.author.events.on('deviceRevoked', (batch) => {
    seen.push(batch)
  })
  const log = [
    inception,
    await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject: issuer.id,
    }),
  ]
  const built = await revokeWithProof({
    group: fixture.author,
    deny: [issuer.id],
    log: asControllerLog(log),
  })
  if (built.status !== 'built') throw new Error('Missing revoke candidate')
  expect(seen).toHaveLength(0)
  built.result.newGroup.confirmAdopted()
  built.result.newGroup.confirmAdopted()
  expect(seen).toEqual([
    [
      { device: issuer.id, controller: controllerID, proofRef: { chainIndex: 1 } },
      {
        device: child.id,
        controller: controllerID,
        proofRef: { chainIndex: 1 },
        cascadedFrom: issuer.id,
      },
    ],
  ])
  const restored = await restoreFromState({
    state: engineState(built.result.newGroup),
    credential: built.result.newGroup.credential,
    ledgerEntries: built.result.newGroup.ledgerTokens,
  })
  const replayed = vi.fn()
  restored.events.on('deviceRevoked', replayed)
  restored.confirmAdopted()
  await restored.bootstrapLedger({ tokens: restored.ledgerTokens })
  expect(replayed).not.toHaveBeenCalled()
  const fresh = await restoreFromState({
    state: engineState(built.result.newGroup),
    credential: built.result.newGroup.credential,
  })
  fresh.events.on('deviceRevoked', replayed)
  await fresh.bootstrapLedger({ tokens: built.result.newGroup.ledgerTokens })
  expect(replayed).toHaveBeenCalledOnce()
  await fresh.bootstrapLedger({ tokens: built.result.newGroup.ledgerTokens })
  expect(replayed).toHaveBeenCalledOnce()
  replayed.mockClear()
  const newcomer = agent(81)
  const welcome = await welcomeBoundary(built.result.newGroup, newcomer, await bindingFor(newcomer))
  const joined = (await welcome.process()).group
  joined.events.on('deviceRevoked', replayed)
  joined.confirmAdopted()
  expect(joined.revokedDevices().map(({ device }) => device)).toContain(issuer.id)
  expect(replayed).not.toHaveBeenCalled()
})

test('admission is an epoch snapshot of lapse, independent of the wall clock', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const { group, identity } = await pipelineGroup()
    const peer = agent(51)
    const fixture = await lowLevelWelcome(
      group,
      peer,
      await timedBinding({ identity: peer, iat: 100, exp: 110 }),
    )
    const before = fixture.joined.sendAdmission()
    expect(before).toEqual({ epoch: Number(fixture.joined.epoch), admissible: true })
    clock.mockReturnValue(999_000)
    expect(fixture.joined.sendAdmission()).toEqual(before)
    clock.mockReturnValue(150_000)
    const renewed = await renewLeaf({
      now: Date.now,
      group: fixture.author,
      binding: await timedBinding({ identity, iat: 150, exp: 250 }),
    })
    await expect(
      fixture.joined.processMessage({
        message: renewed.commitMessage,
        persist: async () => {
          throw new Error('disk failed')
        },
      }),
    ).rejects.toThrow('disk failed')
    expect(fixture.joined.sendAdmission()).toEqual(before)
    await fixture.joined.processMessage({ message: renewed.commitMessage })
    expect(fixture.joined.sendAdmission()).toEqual({
      epoch: Number(renewed.epoch),
      admissible: false,
      reason: 'lapsed',
    })
    const own = await renewLeaf({
      now: Date.now,
      group: fixture.joined,
      binding: await timedBinding({ identity: peer, iat: 150, exp: 250 }),
    })
    expect(own.newGroup.sendAdmission()).toEqual({ epoch: Number(own.epoch), admissible: true })
    expect(fixture.joined.sendAdmission().admissible).toBe(false)
  } finally {
    clock.mockRestore()
  }
})

test('an adopted reset reports its reason and proof reference only once', async () => {
  const { group, identity } = await lifecycleGroup()
  const peer = agent(51)
  const fixture = await lowLevelWelcome(group, peer, await bindingFor(peer))
  const log = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const renewed = await renewLeaf({
    now: Date.now,
    group: fixture.author,
    binding: await bindingFor(identity, log),
  })
  const seen: Array<unknown> = []
  renewed.newGroup.events.on('deviceRevoked', (batch) => {
    seen.push(batch)
  })
  const built = await revokeWithProof({
    group: renewed.newGroup,
    reset: true,
    log: asControllerLog(log),
  })
  if (built.status !== 'built') throw new Error('Missing reset candidate')
  expect(seen).toHaveLength(0)
  built.result.newGroup.confirmAdopted()
  built.result.newGroup.confirmAdopted()
  expect(seen).toEqual([
    [{ device: peer.id, controller: controllerID, proofRef: { snapshot: 1 }, reason: 'reset' }],
  ])
})

// Reachability (Step 7): prove the Slice-3 write API and its supporting types resolve from the
// public entry point, not just the internal module.
void (_pub satisfies typeof announceControllerBeacon)
type _ReachabilityCheck = _CB extends { logLength: number; headDigest: string } ? true : false
type _ReachabilityCheck2 = _GHE extends { deviceRevoked: unknown } ? true : false

// Fix 4: prove the previously-omitted names resolve from the public entry point.
void (_barrelBeaconOf satisfies typeof beaconOf)
type _ReachabilityBinding = _CBind extends { id: string; capability: string } ? true : false
void (_LEAF_ACT satisfies string)
void (_LEAF_RES satisfies string)

/**
 * The EventEmitter surface (Task 4): revokedDevices() as a folded-state accessor, and
 * deviceRevoked firing on the receive path (an existing member's processMessage of a revoke
 * commit). The write side's own local fire (deriveGroup + emitControlEvents on the sender's
 * derived handle) is Task 5's — not exercised here.
 */
describe('device events', () => {
  test('revokedDevices() lists a revoked binding with its controller', async () => {
    const g = await twoDeviceProfileGroup()
    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    const revoked = res.newGroup.revokedDevices()
    expect(revoked.map((r) => r.device)).toContain(normalizeDID(g.targetDeviceID))
    expect(revoked.find((r) => r.device === normalizeDID(g.targetDeviceID))?.controller).toBe(
      normalizeDID(g.controllerID),
    )
  })

  test('a receiver fires deviceRevoked exactly once when it processes a revoke commit', async () => {
    const g = await twoDeviceProfileGroup()
    const seen: Array<Array<{ device: string; controller: string }>> = []
    g.creatorGroup.events.on('deviceRevoked', (batch) => {
      seen.push(batch)
    })

    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    publishTokens(g.tokens, res.newGroup)
    await g.creatorGroup.processMessage({ message: res.commitMessage })

    expect(seen.length).toBe(1)
    expect(seen[0]?.map((r) => r.device)).toContain(normalizeDID(g.targetDeviceID))
  })

  test('a failed commit persist emits no revoke; retry emits it once', async () => {
    const g = await twoDeviceProfileGroup()
    const seen: Array<string> = []
    g.creatorGroup.events.on('deviceRevoked', (batch) => {
      seen.push(...batch.map((entry) => entry.device))
    })
    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    publishTokens(g.tokens, res.newGroup)
    const before = g.creatorGroup.epoch
    await expect(
      g.creatorGroup.processMessage({
        message: res.commitMessage,
        persist: async () => {
          throw new Error('disk failed')
        },
      }),
    ).rejects.toThrow('disk failed')
    expect(g.creatorGroup.epoch).toBe(before)
    expect(seen).toEqual([])
    await g.creatorGroup.processMessage({ message: res.commitMessage, persist: async () => {} })
    expect(seen).toEqual([normalizeDID(g.targetDeviceID)])
  })

  test('a throwing ledger callback still delivers a durable revoke event', async () => {
    const g = await twoDeviceProfileGroup()
    const receiver = await restoreFromState({
      state: engineState(g.managerGroup),
      credential: g.managerGroup.credential,
      ledgerEntries: g.managerGroup.ledgerTokens,
      options: {
        resolveLedgerEntries: async (ids) =>
          ids.flatMap((id) => {
            const token = g.tokens.get(id)
            return token == null ? [] : [token]
          }),
        onLedgerEntries: () => {
          throw new Error('host callback failed')
        },
      },
    })
    const seen: Array<string> = []
    receiver.events.on('deviceRevoked', (batch) => {
      seen.push(...batch.map((entry) => entry.device))
    })
    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    const revokeToken = res.newGroup.ledgerTokens.at(-1)
    if (revokeToken == null) throw new Error('missing revoke token')
    const note = await signLedgerEntry({
      identity: g.creatorIdentity,
      entry: {
        type: 'note',
        groupID: receiver.groupID,
        subject: g.targetDeviceID,
        value: 'notify',
      },
    })
    const removed = g.creatorGroup.findMemberLeafIndex(g.targetDeviceID)
    if (removed == null) throw new Error('missing target leaf')
    const combined = await commitWithEntries({
      group: g.creatorGroup,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.remove, remove: { removed } },
      ]),
      enacted: [revokeToken, note],
    })
    g.tokens.set(ledgerEntryDigest(revokeToken), revokeToken)
    g.tokens.set(ledgerEntryDigest(note), note)
    const before = receiver.epoch
    await expect(
      receiver.processMessage({
        message: combined.commit,
        persist: async () => {},
      }),
    ).rejects.toThrow('host callback failed')
    expect(receiver.epoch).toBe(before + 1n)
    expect(seen).toEqual([normalizeDID(g.targetDeviceID)])
  })

  test('a failed bootstrap persist emits no revoke; retry emits it once', async () => {
    const g = await twoDeviceProfileGroup()
    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    const fresh = await restoreFromState({
      state: engineState(res.newGroup),
      credential: res.newGroup.credential,
      ledgerEntries: [],
    })
    const seen: Array<string> = []
    fresh.events.on('deviceRevoked', (batch) => {
      seen.push(...batch.map((entry) => entry.device))
    })
    await expect(
      fresh.bootstrapLedger({
        tokens: res.newGroup.ledgerTokens,
        persist: async () => {
          throw new Error('disk failed')
        },
      }),
    ).rejects.toThrow('disk failed')
    expect(fresh.ledgerTokens).toEqual([])
    expect(seen).toEqual([])
    await fresh.bootstrapLedger({ tokens: res.newGroup.ledgerTokens, persist: async () => {} })
    expect(seen).toEqual([normalizeDID(g.targetDeviceID)])
    await fresh.bootstrapLedger({ tokens: res.newGroup.ledgerTokens, persist: async () => {} })
    fresh.confirmAdopted()
    expect(seen).toEqual([normalizeDID(g.targetDeviceID)])
  })

  test('a receiver processing a register/add-only commit fires no deviceRevoked', async () => {
    const g = await twoDeviceProfileGroup()
    const seen: Array<Array<{ device: string; controller: string }>> = []
    g.creatorGroup.events.on('deviceRevoked', (batch) => {
      seen.push(batch)
    })

    const res = await labelDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      label: 'laptop',
      capability: g.capability,
    })
    publishTokens(g.tokens, res.newGroup)
    await g.creatorGroup.processMessage({ message: res.commitMessage })

    expect(seen.length).toBe(0)
  })

  test('a receiver processing a self-register commit fires no deviceRevoked', async () => {
    // Distinct from the label-op guard above: op-filter mutation coverage for 'register'
    // specifically (emitControlEvents' revoke branch keys on `value.op === 'revoke'` alone).
    const g = await twoDeviceProfileGroup()
    const seen: Array<Array<{ device: string; controller: string }>> = []
    g.creatorGroup.events.on('deviceRevoked', (batch) => {
      seen.push(batch)
    })

    const res = await registerDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.managerIdentity.id,
      controller: g.controllerID,
    })
    publishTokens(g.tokens, res.newGroup)
    await g.creatorGroup.processMessage({ message: res.commitMessage })

    expect(seen.length).toBe(0)
  })

  test('a fresh fold of prior history is silent — no replayed events, but the state is visible', async () => {
    // There is no fresh-join helper in the Slice 2 harness (see device-harness.ts), so this
    // drives the SAME silent path a fresh join actually takes: `processWelcome` folds a
    // joiner's starting ledger via `applyLedgerEntries` (group-welcome.ts), and that method
    // never calls emitControlEvents — only the commit path, bootstrapLedger, and the local
    // write APIs do (see GroupHandle.emitControlEvents's doc comment). So a brand-new handle,
    // seeded from a live member's MLS state but with an EMPTY ledger, that then folds the
    // group's whole ledger (including a revoke and a beacon) via one applyLedgerEntries call is
    // exactly what a joiner's welcome-fold does, and is honest about exercising that path.
    const g = await twoDeviceProfileGroup()
    const r1 = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    const r2 = await announceControllerBeacon({
      group: r1.newGroup,
      identity: g.managerIdentity,
      controller: g.controllerID,
      logLength: 5,
      headDigest: 'zH5',
    })

    // A fresh handle: same MLS state/credential as an existing member, but constructed with
    // no ledger tokens, so its registry starts empty — it has not folded the revoke or beacon.
    const fresh = await restoreFromState({
      state: engineState(g.creatorGroup),
      credential: g.creatorGroup.credential,
    })
    let fired = 0
    fresh.events.on('deviceRevoked', () => {
      fired++
    })
    fresh.events.on('controllerBeaconChanged', () => {
      fired++
    })

    // Fold the WHOLE ledger (genesis through the revoke and beacon above) in one
    // applyLedgerEntries call — the same shape processWelcome's bulk fold takes.
    await fresh.applyLedgerEntries(r2.newGroup.ledgerTokens)

    expect(fired).toBe(0)
    expect(fresh.revokedDevices().map((r) => r.device)).toContain(normalizeDID(g.targetDeviceID))
    expect(beaconOf({ registry: fresh.registry, controllerDID: g.controllerID })).toEqual({
      logLength: 5,
      headDigest: 'zH5',
    })
  })
})

describe('controller beacon', () => {
  test('announceControllerBeacon folds the beacon, surfaces it on the member view, and fires locally', async () => {
    const g = await twoDeviceProfileGroup()
    let beaconEvent: { controller: string; logLength: number; headDigest: string } | undefined
    // The fire lands on the derived handle's SHARED emitter, so a listener registered on the
    // pre-write handle still sees it.
    g.managerGroup.events.on('controllerBeaconChanged', (e) => {
      beaconEvent = e
    })

    const res = await announceControllerBeacon({
      group: g.managerGroup,
      identity: g.managerIdentity,
      controller: g.controllerID,
      logLength: 12,
      headDigest: 'zFullHead',
    })

    expect(beaconOf({ registry: res.newGroup.registry, controllerDID: g.controllerID })).toEqual({
      logLength: 12,
      headDigest: 'zFullHead',
    })
    expect(beaconEvent).toBeUndefined()
    res.newGroup.confirmAdopted()
    expect(beaconEvent).toEqual({
      controller: normalizeDID(g.controllerID),
      logLength: 12,
      headDigest: 'zFullHead',
    })
    const member = res.newGroup
      .listMembers()
      .find((m) => normalizeDID(m.id) === normalizeDID(g.managerIdentity.id))
    expect(member?.controllerBeacon).toEqual({ logLength: 12, headDigest: 'zFullHead' })
  })

  test('a receiver folds and fires controllerBeaconChanged when it processes the beacon commit', async () => {
    const g = await twoDeviceProfileGroup()
    let received: { controller: string; logLength: number; headDigest: string } | undefined
    const res = await announceControllerBeacon({
      group: g.managerGroup,
      identity: g.managerIdentity,
      controller: g.controllerID,
      logLength: 3,
      headDigest: 'zH3',
    })
    publishTokens(g.tokens, res.newGroup)

    g.creatorGroup.events.on('controllerBeaconChanged', (e) => {
      received = e
    })
    await g.creatorGroup.processMessage({ message: res.commitMessage })

    expect(received).toEqual({
      controller: normalizeDID(g.controllerID),
      logLength: 3,
      headDigest: 'zH3',
    })
  })

  test('revokeDevice fires deviceRevoked on the local (author) handle', async () => {
    const g = await twoDeviceProfileGroup()
    const seen: Array<{ device: string; controller: string }> = []
    g.managerGroup.events.on('deviceRevoked', (batch) => {
      seen.push(...batch)
    })

    const res = await revokeDevice({
      group: g.managerGroup,
      identity: g.managerIdentity,
      device: g.targetDeviceID,
      capability: g.capability,
    })
    expect(seen).toHaveLength(0)
    res.newGroup.confirmAdopted()
    res.newGroup.confirmAdopted()
    expect(seen).toHaveLength(1)
    expect(seen.map((r) => r.device)).toContain(normalizeDID(g.targetDeviceID))
  })
})

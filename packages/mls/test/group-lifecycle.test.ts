import {
  type ControllerLog,
  createControllerIdentity,
  createInception,
  createRemove,
  createReset,
  createRevoke,
  createRotate,
  digestOf,
  epochHeads,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import { encodePublicKey } from '@kokuin/token'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { mintLeafCapability, mintTrustedGrant } from '../src/capability.js'
import { asControllerLog, foldChain, foldControllerLog } from '../src/controller-log.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import { commitInvite, createInvite } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import type { GroupHandle } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import {
  attestTreeTime,
  publishControllerLog,
  removeLapsedLeaves,
  renewLeaf,
  revokeWithProof,
} from '../src/group-lifecycle.js'
import { joinGroupExternal, processWelcome } from '../src/group-welcome.js'
import { controllerLogSize, HISTORY_HORIZON, historySize } from '../src/history.js'
import { removeLeavingLeaves, requestLeave } from '../src/leaving.js'
import { isLapsed, leafAt, treeTime } from '../src/lifecycle.js'
import { verifyLifecycleProof } from '../src/lifecycle-proof.js'
import { isManagementDevice } from '../src/manager-authority.js'
import { revocationOf } from '../src/registry.js'
import { isRemovedManager } from '../src/removed-manager.js'
import {
  fixtureCarriedTokens,
  fixtureOptions,
  rememberRawToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { revokeChain, rotateChain, snapshotForChain } from './fixtures/controller-chain.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup } from './fixtures/device.js'
import { bundleBytes, engineState, publicPackageBytes } from './fixtures/engine.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  belowGateWelcome,
  controllerID,
  inception,
  lowLevelWelcome,
  pipelineGroup,
  rawApplication,
  rawBundle,
  timedBinding,
  withoutHolderEvidence,
} from './fixtures/lifecycle-pipeline.js'

async function revoke(log: Array<SignedEvent>, subject: string): Promise<SignedEvent> {
  return await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: log,
    subject,
  })
}

async function rotation(log: Array<SignedEvent>, bytes?: number) {
  const folded = await foldChain({ did: controllerID, chain: log })
  const head = folded.ok ? folded.states.at(-1) : undefined
  const prior = log.at(-1)
  if (head == null || prior == null) throw new Error('Missing head')
  const options = { seal: '' }
  let event = await createRotate({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    prior: prior.event,
    snapshot: await snapshotForChain(controllerID, log),
    seal: options.seal,
  })
  if (bytes != null) {
    options.seal = 's'.repeat(bytes - new TextEncoder().encode(JSON.stringify(event)).length)
    event = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: prior.event,
      snapshot: await snapshotForChain(controllerID, log),
      seal: options.seal,
    })
    expect(new TextEncoder().encode(JSON.stringify(event)).length).toBe(bytes)
  }
  return event
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('leaf renewal', () => {
  test('renews after expiry without mutating the old tree', async () => {
    const setup = await pipelineGroup()
    const identity = setup.identity
    const group = setup.group
    const own = engineState(group).ratchetTree[0]
    const snapshot = structuredClone(engineState(group))
    vi.spyOn(Date, 'now').mockReturnValue(250_000)
    const result = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        binding: await timedBinding({ identity, iat: 250, exp: 350 }),
      }),
    )
    expect(result.epoch).toBe(group.epoch + 1n)
    expect(engineState(group)).toEqual(snapshot)
    expect(engineState(group).ratchetTree[0]).toBe(own)
    expect(result.newGroup.listMembers()).toHaveLength(1)
    expect(result.newGroup.pendingProposals()).toEqual([])
    const historical = engineState(result.newGroup).historicalReceiverData.get(group.epoch)
    expect(historical?.ratchetTree).toEqual(engineState(group).ratchetTree)
    expect(historical?.ratchetTree[0]).toEqual(own)
    expect(historical?.ratchetTree[0]).not.toBe(own)
  })

  test('rejects a decreasing child issuance time and author-time invalid grants', async () => {
    const { group, identity } = await pipelineGroup()
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(group),
          now: Date.now,
          group,
          binding: await timedBinding({ identity, iat: 99, exp: 200 }),
        }),
      ),
    ).rejects.toMatchObject({
      detail: 'renewal-order',
    })
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(group),
          now: Date.now,
          group,
          binding: await timedBinding({ identity, iat: 151, exp: 201 }),
        }),
      ),
    ).rejects.toThrow('authoring time')
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(group),
          now: Date.now,
          group,
          binding: await timedBinding({ identity, iat: 100, exp: 150 }),
        }),
      ),
    ).rejects.toThrow('authoring time')
  })

  test('old epoch messages still decrypt after renewal', async () => {
    const { group, identity } = await pipelineGroup()
    const peer = await agent(51)
    const fixture = await lowLevelWelcome({
      group,
      identity: peer,
      binding: await timedBinding({ identity: peer, iat: 90, exp: 190 }),
    })
    const delayed = await rawApplication(fixture.joined)
    const result = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(fixture.author),
        now: Date.now,
        group: fixture.author,
        binding: await timedBinding({ identity, iat: 150, exp: 250 }),
      }),
    )
    expect(await result.newGroup.decrypt({ message: delayed })).toBeDefined()
  })
})

describe('lapse removal', () => {
  test('returns no result when nothing has lapsed', async () => {
    const { group } = await pipelineGroup()
    expect(await removeLapsedLeaves({ group: group, identity: identityForGroup(group) })).toEqual({
      removed: [],
    })
  })

  test('any active member removes every lapsed leaf in one epoch', async () => {
    const { group, identity } = await pipelineGroup()
    const peer = await agent(51)
    const fixture = await lowLevelWelcome({
      group,
      identity: peer,
      binding: await timedBinding({ identity: peer, iat: 90, exp: 110 }),
    })
    const advanced = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(fixture.author),
        now: Date.now,
        group: fixture.author,
        binding: await timedBinding({ identity, iat: 150, exp: 250 }),
      }),
    )
    const snapshot = structuredClone(engineState(advanced.newGroup))
    const removed = await removeLapsedLeaves({
      group: advanced.newGroup,
      identity: identityForGroup(advanced.newGroup),
    })
    expect(removed.removed).toEqual([peer.id])
    expect(removed.result?.epoch).toBe(advanced.epoch + 1n)
    expect(removed.result?.newGroup.listMembers()).toHaveLength(1)
    expect(engineState(advanced.newGroup)).toEqual(snapshot)
  })
})

describe('proof builders', () => {
  test('evicts a leaf once, records a leafless subject and returns already-revoked for a winning proof', async () => {
    const { group, identity, tokens } = await pipelineGroup()
    const target = await agent(51)
    const fixture = await lowLevelWelcome({
      group,
      identity: target,
      binding: await timedBinding({ identity: target, iat: 90, exp: 190 }),
    })
    const log = [inception, await revoke([inception], target.id)]
    const snapshot = structuredClone(engineState(fixture.author))
    const built = await revokeWithProof({
      identity: identityForGroup(fixture.author),
      group: fixture.author,
      deny: [target.id],
      log: asControllerLog(log),
    })
    expect(built.status).toBe('built')
    if (built.status !== 'built') throw new Error('Missing proof')
    expect(built.result.epoch).toBe(fixture.author.epoch + 1n)
    expect(built.result.newGroup.findMemberLeafIndex(target.id)).toBeUndefined()
    expect(revocationOf({ group: built.result.newGroup, did: target.id })?.proofRef).toEqual({
      chainIndex: 1,
    })
    expect(engineState(fixture.author)).toEqual(snapshot)
    for (const held of built.result.newGroup.ledger) tokens.set(held.entryID, held.token)
    await fixture.joined.processMessage({
      resolveCarriedTokens: async () => built.result.carriedTokens,
      message: built.result.commitMessage,
    })
    expect(engineState(fixture.joined).groupActiveState.kind).toBe('removedFromGroup')
    expect(
      await revokeWithProof({
        identity: identityForGroup(built.result.newGroup),
        group: built.result.newGroup,
        deny: [target.id],
        log: asControllerLog(log),
      }),
    ).toEqual({
      status: 'already-revoked',
    })
    const absent = (await agent(61)).id
    const full = [...log, await revoke(log, absent)]
    const next = await revokeWithProof({
      identity: identityForGroup(built.result.newGroup),
      group: built.result.newGroup,
      deny: [absent],
      log: asControllerLog(full),
    })
    expect(next.status).toBe('built')
    if (next.status !== 'built') throw new Error('Missing proof')
    expect(revocationOf({ group: next.result.newGroup, did: absent })?.proofRef).toEqual({
      chainIndex: 2,
    })
    expect(next.result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
      proof: asControllerLog(JSON.parse(JSON.stringify([full[2]]))),
    })
    expect(identity.id).toBe(group.credential.id)
  })

  test('returns typed no-rev and self-affected outcomes', async () => {
    const { group, identity } = await pipelineGroup()
    expect(
      await revokeWithProof({
        identity: identityForGroup(group),
        group,
        deny: [(await agent(51)).id],
        log: asControllerLog([inception]),
      }),
    ).toEqual({
      status: 'not-provable',
      reason: 'no-rev',
    })
    expect(
      await revokeWithProof({
        identity: identityForGroup(group),
        group,
        deny: [identity.id],
        log: asControllerLog([inception, await revoke([inception], identity.id)]),
      }),
    ).toEqual({ status: 'self-affected', subject: identity.id })
    expect(
      await revokeWithProof({
        identity: identityForGroup(group),
        group,
        reset: true,
        log: asControllerLog([
          inception,
          await createReset({ seed: controllerSeed, profile: 0, gen: 1 }),
        ]),
      }),
    ).toEqual({ status: 'self-affected', subject: identity.id })
  })

  test('reset after renewal raises the floor without evicting a retained member', async () => {
    const { group, identity } = await pipelineGroup()
    const log = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
    const renewal = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        binding: await timedBinding({ identity, iat: 150, exp: 250, prefix: log }),
      }),
    )
    const reset = await revokeWithProof({
      identity: identityForGroup(renewal.newGroup),
      group: renewal.newGroup,
      reset: true,
      log: asControllerLog(log),
    })
    expect(reset.status).toBe('built')
    if (reset.status !== 'built') throw new Error('Missing reset')
    expect(reset.result.newGroup.registry.controllers.get(controllerID)?.genFloor).toBe(1)
    expect(await treeTime({ group: reset.result.newGroup, controllerID })).toBe(150)
  })
})

test('leaf renewal leaves history unchanged and ledger proof growth enforces the exact horizon', async () => {
  const { group, identity } = await pipelineGroup()
  const base = historySize({
    tree: group.members(),
    entries: group.ledger.map(({ verified }) => verified),
  })
  const target = (await agent(51)).id
  const probe = [inception, await rotation([inception])]
  const revokeBytes = controllerLogSize([await revoke(probe, target)])
  const remaining = HISTORY_HORIZON - base
  const chain: Array<SignedEvent> = [
    inception,
    await rotation([inception], remaining - revokeBytes),
  ]
  chain.push(await revoke(chain, target))
  const result = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    deny: [target],
    log: asControllerLog(chain),
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing proof')
  expect(
    historySize({
      tree: result.result.newGroup.members(),
      entries: result.result.newGroup.ledger.map(({ verified }) => verified),
    }),
  ).toBe(HISTORY_HORIZON)
  const over: Array<SignedEvent> = [
    inception,
    await rotation([inception], remaining - revokeBytes + 1),
  ]
  over.push(await revoke(over, target))
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      deny: [target],
      log: asControllerLog(over),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'too-large',
  })
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      binding: await timedBinding({ identity, iat: 150, exp: 250, prefix: chain }),
    }),
  )
  expect(
    historySize({
      tree: renewed.newGroup.members(),
      entries: group.ledger.map(({ verified }) => verified),
    }),
  ).toBe(base)
})

type ParentGrantParams = {
  identity: MultiKeyIdentity
  prefix: Array<SignedEvent>
  iat: number
}

async function parentGrant({ identity, prefix, iat }: ParentGrantParams) {
  vi.spyOn(Date, 'now').mockReturnValue(iat * 1000)
  const grant = rememberRawToken(
    await mintTrustedGrant({
      now: Date.now,
      signer: await createControllerIdentity({
        seed: controllerSeed,
        profile: 0,
        log: asControllerLog(prefix),
      }),
      controllerID,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: 1000,
    }),
  )
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  return grant
}

test('direct-to-chain renewal installs a clock and child renewal cannot lower iat', async () => {
  const { group, identity, tokens } = await pipelineGroup()
  const trusted = await agent(61)
  const fixture = await lowLevelWelcome({
    group,
    identity: trusted,
    binding: await timedBinding({ identity: trusted, iat: 80, exp: 200 }),
  })
  const parent = await parentGrant({ identity: trusted, prefix: [inception], iat: 90 })
  const renewal = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(fixture.author),
      now: Date.now,
      group: fixture.author,
      binding: await timedBinding({ identity, iat: 110, exp: 210, issuer: trusted, parent }),
    }),
  )
  expect(renewal.newGroup.registry.controllers.get(controllerID)?.timeFloor).toBe(100)
  expect(await treeTime({ group: renewal.newGroup, controllerID })).toBe(100)
  for (const held of renewal.newGroup.ledger) tokens.set(held.entryID, held.token)
  await fixture.joined.processMessage({
    resolveCarriedTokens: async () => renewal.carriedTokens,
    message: renewal.commitMessage,
  })
  expect(fixture.joined.registry).toEqual(renewal.newGroup.registry)
  await expect(
    renewLeaf(
      fixtureOptions({
        identity: identityForGroup(renewal.newGroup),
        now: Date.now,
        group: renewal.newGroup,
        binding: await timedBinding({ identity, iat: 109, exp: 220, issuer: trusted, parent }),
      }),
    ),
  ).rejects.toMatchObject({ detail: 'renewal-order' })
})

test('a lapsed member can renew itself and resume sending', async () => {
  const { group } = await pipelineGroup()
  const child = await agent(61)
  const fixture = await lowLevelWelcome({
    group,
    identity: child,
    binding: await timedBinding({ identity: child, iat: 90, exp: 99 }),
  })
  const old = leafAt(engineState(fixture.joined).ratchetTree, fixture.joined.ownLeafIndex)
  if (old == null) throw new Error('Missing own leaf')
  expect(await isLapsed({ group: fixture.joined, leaf: ownedLeaf(old) })).toBe(true)
  const renewal = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(fixture.joined),
      now: Date.now,
      group: fixture.joined,
      binding: await timedBinding({ identity: child, iat: 100, exp: 200 }),
    }),
  )
  const next = leafAt(engineState(renewal.newGroup).ratchetTree, renewal.newGroup.ownLeafIndex)
  if (next == null) throw new Error('Missing own leaf')
  expect(await isLapsed({ group: renewal.newGroup, leaf: ownedLeaf(next) })).toBe(false)
  await fixture.author.processMessage({
    resolveCarriedTokens: async () => renewal.carriedTokens,
    message: renewal.commitMessage,
  })
  expect(fixture.author.epoch).toBe(renewal.epoch)
})

test('reset identifies the author through a cascade from an older trusted issuer', async () => {
  const { group } = await pipelineGroup()
  const reset = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const child = await agent(61)
  const parent = await parentGrant({ identity: await agent(41), prefix: reset, iat: 100 })
  const binding = await timedBinding({
    identity: child,
    iat: 110,
    exp: 210,
    prefix: reset,
    issuer: await agent(41),
    parent,
  })
  const unevidenced = await belowGateWelcome({
    group,
    identity: child,
    binding: withoutHolderEvidence(binding),
  })
  expect(
    await revokeWithProof({
      identity: identityForGroup(unevidenced.joined),
      group: unevidenced.joined,
      reset: true,
      log: asControllerLog(reset),
    }),
  ).toEqual({
    status: 'self-affected',
    subject: child.id,
  })
  const evidenced = await lowLevelWelcome({ group, identity: child, binding })
  const built = await revokeWithProof({
    identity: identityForGroup(evidenced.joined),
    group: evidenced.joined,
    reset: true,
    log: asControllerLog(reset),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing reset')
  expect(built.result.newGroup.listMembers().map(({ id }) => id)).toEqual([child.id])
})

test('strips skipped events, and rejects wrong-controller, detached and higher-generation proofs', async () => {
  const { group } = await pipelineGroup()
  const target = (await agent(61)).id
  const rev = await revoke([inception], target)
  const skipped = {
    ...rev,
    event: {
      v: rev.event.v,
      t: 'future' as never,
      i: rev.event.i,
      g: rev.event.g,
      s: rev.event.s,
      p: rev.event.p,
      crit: false,
    },
  } satisfies SignedEvent
  const padded = [inception, skipped, rev]
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    deny: [target],
    log: asControllerLog(padded),
  })
  expect(built.status).toBe('built')
  expect(padded).toHaveLength(3)
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.registry.controllers.get(controllerID)?.recordedLog).toEqual({
    chain: JSON.parse(JSON.stringify([inception, rev])),
    events: [],
  })
  const foreign = await createInception({ seed: new Uint8Array(32).fill(99), profile: 0 })
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      deny: [target],
      log: asControllerLog([foreign]),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'wrong-controller',
  })
  const other = (await agent(71)).id
  expect(
    await revokeWithProof({
      identity: identityForGroup(built.result.newGroup),
      group: built.result.newGroup,
      deny: [other],
      log: asControllerLog([inception, await revoke([inception], other)]),
    }),
  ).toEqual({ status: 'not-provable', reason: 'detached' })
  const reset = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  expect(
    await revokeWithProof({
      identity: identityForGroup(built.result.newGroup),
      group: built.result.newGroup,
      deny: [other],
      log: asControllerLog([...reset, await revoke(reset, other)]),
    }),
  ).toEqual({ status: 'not-provable', reason: 'needs-reset' })
})

test('Add and external replacement resolve large heads without growing leaf history', async () => {
  const { group, identity } = await pipelineGroup()
  const peer = await agent(51)
  const chain = [inception, await rotation([inception], HISTORY_HORIZON + 1)]
  const added = await lowLevelWelcome({
    group,
    identity: peer,
    binding: await timedBinding({ identity: peer, iat: 100, exp: 200, prefix: chain }),
  })
  expect(historySize({ tree: added.author.members(), entries: [] })).toBe(0)
  const externalBinding = await timedBinding({ identity, iat: 150, exp: 250, prefix: chain })
  const { groupInfo } = await exportGroupInfo({ group: added.author })
  const external = await joinGroupExternal({
    now: Date.now,
    identity,
    groupInfo,
    credential: added.author.credential,
    resync: true,
    controller: externalBinding,
    options: fixtureOptions({ controller: externalBinding }),
    ledgerEntries: added.author.ledgerTokens,
  })
  expect(historySize({ tree: external.group.members(), entries: [] })).toBe(0)
})

test('a proof removing the newest leaf preserves tree time for the removed receiver', async () => {
  const { group, tokens } = await pipelineGroup()
  const target = await agent(61)
  const fixture = await lowLevelWelcome({
    group,
    identity: target,
    binding: await timedBinding({ identity: target, iat: 150, exp: 250 }),
  })
  const built = await revokeWithProof({
    identity: identityForGroup(fixture.author),
    group: fixture.author,
    deny: [target.id],
    log: asControllerLog([inception, await revoke([inception], target.id)]),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.registry.controllers.get(controllerID)?.timeFloor).toBe(150)
  expect(await treeTime({ group: built.result.newGroup, controllerID })).toBe(150)
  for (const held of built.result.newGroup.ledger) tokens.set(held.entryID, held.token)
  await fixture.joined.processMessage({
    resolveCarriedTokens: async () => built.result.carriedTokens,
    message: built.result.commitMessage,
  })
  expect(fixture.joined.registry).toEqual(built.result.newGroup.registry)
})

test('renewal does not count a large resolved controller chain', async () => {
  const { group, identity } = await pipelineGroup()
  const prefix = [inception, await rotation([inception], HISTORY_HORIZON + 2048)]
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      binding: await timedBinding({ identity, iat: 150, exp: 250, prefix }),
    }),
  )
  expect(historySize({ tree: renewed.newGroup.members(), entries: [] })).toBe(0)
  expect(renewed.newGroup.registry).toEqual(group.registry)
})

test('a deny after a recorded reset uses an attached suffix', async () => {
  const { group, identity } = await pipelineGroup()
  const current: Array<SignedEvent> = [
    inception,
    await createReset({ seed: controllerSeed, profile: 0, gen: 1 }),
  ]
  const target = (await agent(61)).id

  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      binding: await timedBinding({ identity, iat: 150, exp: 250, prefix: current }),
    }),
  )
  const reset = await revokeWithProof({
    identity: identityForGroup(renewed.newGroup),
    group: renewed.newGroup,
    reset: true,
    log: asControllerLog(current),
  })
  if (reset.status !== 'built') throw new Error('Missing reset')
  current.push(await revoke(current, target))
  const built = await revokeWithProof({
    identity: identityForGroup(reset.result.newGroup),
    group: reset.result.newGroup,
    deny: [target],
    log: asControllerLog(current),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    proof: asControllerLog(JSON.parse(JSON.stringify(current.slice(2)))),
  })
  expect(revocationOf({ group: built.result.newGroup, did: target })?.proofRef).toEqual({
    chainIndex: 2,
  })
})

test('invalid signatures, missing resets and old generations return proof reasons', async () => {
  const { group, identity } = await pipelineGroup()
  const target = (await agent(61)).id
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      deny: [target],
      log: asControllerLog([]),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'no-rev',
  })
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      reset: true,
      log: asControllerLog([inception]),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'no-rev',
  })
  const invalid = await revoke([inception], target)
  invalid.sigs = []
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      deny: [target],
      log: asControllerLog([inception, invalid]),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'not-authority-signed',
  })
  const log = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      binding: await timedBinding({ identity, iat: 150, exp: 250, prefix: log }),
    }),
  )
  const reset = await revokeWithProof({
    identity: identityForGroup(renewed.newGroup),
    group: renewed.newGroup,
    reset: true,
    log: asControllerLog(log),
  })
  if (reset.status !== 'built') throw new Error('Missing reset')
  expect(
    await revokeWithProof({
      identity: identityForGroup(reset.result.newGroup),
      group: reset.result.newGroup,
      deny: [target],
      log: asControllerLog([inception, await revoke([inception], target)]),
    }),
  ).toEqual({ status: 'not-provable', reason: 'generation-floor' })
})

test('a member without a role builds a cascading proof and observes another member winning', async () => {
  const { group, identity, tokens } = await pipelineGroup()
  const child = await agent(61)
  const parent = await parentGrant({ identity, prefix: [inception], iat: 100 })
  const first = await belowGateWelcome({
    group,
    identity: child,
    binding: withoutHolderEvidence(
      await timedBinding({ identity: child, iat: 110, exp: 210, issuer: identity, parent }),
    ),
  })
  const publisher = await agent(71)
  const second = await belowGateWelcome({
    group: first.author,
    identity: publisher,
    binding: await timedBinding({ identity: publisher, iat: 100, exp: 200 }),
  })
  const competitor = await agent(81)
  const third = await belowGateWelcome({
    group: second.author,
    identity: competitor,
    binding: await timedBinding({ identity: competitor, iat: 100, exp: 200 }),
  })
  await second.joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(third.message),
    message: third.message,
  })
  const log = [inception, await revoke([inception], identity.id)]
  expect(second.joined.roster.roles.has(publisher.id)).toBe(false)
  const before = structuredClone(engineState(second.joined))
  const built = await revokeWithProof({
    identity: identityForGroup(second.joined),
    group: second.joined,
    deny: [identity.id],
    log: asControllerLog(log),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.listMembers().map(({ id }) => id)).toEqual([
    publisher.id,
    competitor.id,
  ])
  expect(revocationOf({ group: built.result.newGroup, did: child.id })?.cascadedFrom).toBe(
    identity.id,
  )
  expect(engineState(second.joined)).toEqual(before)
  for (const held of built.result.newGroup.ledger) tokens.set(held.entryID, held.token)
  const competing = third.joined
  await competing.processMessage({
    resolveCarriedTokens: async () => built.result.carriedTokens,
    message: built.result.commitMessage,
  })
  expect(
    await revokeWithProof({
      identity: identityForGroup(competing),
      group: competing,
      deny: [identity.id],
      log: asControllerLog(log),
    }),
  ).toEqual({
    status: 'already-revoked',
  })
})

test('peer:4 members sign self-verifying proof entries using their leaf long form', async () => {
  const identity = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(121) })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'peer-proof',
      controller: await timedBinding({ identity, iat: 100, exp: 200 }),
      controllerLog: { chain: [inception], events: [] },
    }),
  )
  const target = (await agent(61)).id
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    deny: [target],
    log: asControllerLog([inception, await revoke([inception], target)]),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.ledger.at(-1)?.verified.issuer).toBe(identity.id)
})

test.each(['revoke', 'reset'] as const)(
  'the first %s proof selects the latest reset segment for a repeated subject',
  async (op) => {
    const { group, identity } = await pipelineGroup()
    const target = (await agent(61)).id
    const oldRevoke = await revoke([inception], target)
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const current = [inception, reset]
    const currentRevoke = await revoke(current, target)
    const log = [inception, oldRevoke, reset, currentRevoke]
    const renewed = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        binding: await timedBinding({ identity, iat: 150, exp: 250, prefix: current }),
      }),
    )
    let proofGroup = renewed.newGroup
    if (op === 'revoke') {
      const recordedReset = await revokeWithProof({
        identity: identityForGroup(proofGroup),
        group: proofGroup,
        reset: true,
        log: asControllerLog(current),
      })
      expect(recordedReset.status).toBe('built')
      if (recordedReset.status !== 'built') throw new Error('Missing reset')
      proofGroup = recordedReset.result.newGroup
    }
    const before = structuredClone(engineState(proofGroup))
    const ledgerBefore = [...proofGroup.ledgerTokens]
    expect(proofGroup.ledger[0]?.verified.entry.value).toMatchObject({ op: 'seed' })
    const originalLog = structuredClone(log)
    const built = await revokeWithProof({
      identity: identityForGroup(proofGroup),
      group: proofGroup,
      ...(op === 'reset'
        ? { reset: true, log: asControllerLog(log) }
        : { deny: [target], log: asControllerLog(log) }),
    })
    expect(built.status).toBe('built')
    if (built.status !== 'built') throw new Error('Missing proof')
    const expected = JSON.parse(JSON.stringify([inception, reset, currentRevoke]))
    expect(built.result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
      proof: asControllerLog(op === 'revoke' ? expected.slice(2) : expected),
    })
    expect(built.result.newGroup.ledgerTokens).toEqual([
      ...ledgerBefore,
      built.result.newGroup.ledger.at(-1)?.token,
    ])
    expect(built.result.newGroup.registry.controllers.get(controllerID)?.recordedLog).toEqual({
      chain: expected,
      events: [],
    })
    expect(built.result.newGroup.registry.controllers.get(controllerID)?.genFloor).toBe(1)
    if (op === 'revoke') {
      expect(revocationOf({ group: built.result.newGroup, did: target })?.proofRef).toEqual({
        chainIndex: 2,
      })
      expect(built.result.newGroup.registry.devices.get(target)?.proofRef).toEqual({
        chainIndex: 2,
      })
    }
    expect(engineState(proofGroup)).toEqual(before)
    expect(log).toEqual(originalLog)
  },
)

test('a first proof cannot use a subject revoke before the latest reset', async () => {
  const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
  const { group } = await pipelineGroup({ controllerLog: asControllerLog([inception, reset]) })
  const [seed] = structuredClone(group.ledger)
  expect(seed?.verified.entry.value).toMatchObject({
    op: 'seed',
    proof: asControllerLog([inception, reset]),
  })
  expect(group.ledger).toEqual([seed])
  const target = (await agent(61)).id
  const log = [inception, await revoke([inception], target), reset]
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      deny: [target],
      log: asControllerLog(log),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'no-rev',
  })
  expect(group.ledger).toEqual([seed])
})

test('proof construction carries the retaining rotate after a deny gain', async () => {
  const { group } = await pipelineGroup()
  const subject = (await agent(61)).id
  const chain: Array<SignedEvent> = [inception]
  chain.push(
    await revokeChain({ seed: controllerSeed, profile: 0, did: controllerID, chain, subject }),
  )
  chain.push(await rotateChain({ seed: controllerSeed, profile: 0, did: controllerID, chain }))
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    deny: [subject],
    log: asControllerLog(chain),
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(revocationOf({ group: built.result.newGroup, did: subject })?.proofRef).toEqual({
    chainIndex: 1,
  })
  expect(built.result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    proof: asControllerLog(JSON.parse(JSON.stringify(chain.slice(1)))),
  })
})

test('proof construction refuses a reset snapshot denial as a revoke', async () => {
  const subject = (await agent(61)).id
  const log = [
    inception,
    await createReset({
      seed: controllerSeed,
      profile: 0,
      gen: 1,
      snapshot: { members: [], deny: [subject] },
    }),
  ]
  const { group } = await pipelineGroup({
    controllerLog: asControllerLog([inception]),
  })
  expect(
    await revokeWithProof({
      identity: identityForGroup(group),
      group,
      deny: [subject],
      log: asControllerLog(log),
    }),
  ).toEqual({
    status: 'not-provable',
    reason: 'needs-reset',
  })
})

test('replayed deny is already-revoked', async () => {
  const { group } = await pipelineGroup()
  const target = (await agent(51)).id
  const log = asControllerLog([inception, await revoke([inception], target)])
  const snapshot = structuredClone(log)
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    log,
    deny: [target],
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(log).toEqual(snapshot)
  expect(
    await revokeWithProof({
      identity: identityForGroup(built.result.newGroup),
      group: built.result.newGroup,
      log,
      deny: [target],
    }),
  ).toEqual({
    status: 'already-revoked',
  })
})

test('a recorded deny with an unrelated retaining rotate is already-revoked', async () => {
  const { group } = await pipelineGroup()
  const target = (await agent(51)).id
  const chain = [inception, await revoke([inception], target)]
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    log: asControllerLog(chain),
    deny: [target],
  })
  if (built.status !== 'built') throw new Error('Missing proof')
  const recorded = built.result.newGroup
  const ledger = [...recorded.ledger]
  const state = structuredClone(engineState(recorded))
  const log = asControllerLog([...chain, await rotation(chain)])
  const snapshot = structuredClone(log)
  expect(
    await revokeWithProof({
      identity: identityForGroup(recorded),
      group: recorded,
      log,
      deny: [target],
    }),
  ).toEqual({
    status: 'already-revoked',
  })
  expect(recorded.registry.controllers.get(controllerID)?.recordedLog).toEqual(
    asControllerLog(chain),
  )
  expect(recorded.ledger).toEqual(ledger)
  expect(engineState(recorded)).toEqual(state)
  expect(log).toEqual(snapshot)
  const published = await publishControllerLog({
    identity: identityForGroup(recorded),
    group: recorded,
    log,
  })
  expect(published?.newGroup.registry.controllers.get(controllerID)?.recordedLog).toEqual(log)
})

test('revokeWithProof declares both denials carried by the closure', async () => {
  const f = await buildEpoch({ members: 2 })
  const { group } = await pipelineGroup({ controllerLog: f.log })
  const a = f.members[0]
  const b = f.members[1]
  if (a == null || b == null) throw new Error('Missing members')
  const targets = [(await agent(61)).id, (await agent(71)).id].sort()
  const first = await createRevoke({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: { member: a },
    target: targets[0] as string,
  })
  const log: ControllerLog = { chain: f.log.chain, events: [...f.log.events, first] }
  const folded = await foldControllerLog({ did: f.did, log })
  if (!folded.ok) throw new Error(folded.reason)
  const second = await createRevoke({
    did: f.did,
    head: folded.head,
    parents: await epochHeads({ did: f.did, log: log }),
    signer: { member: b },
    target: targets[1] as string,
  })
  log.events.push(second)
  const copy = structuredClone(log)
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    log,
    deny: [targets[0] as string],
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.ledger.at(-1)?.verified.entry).toMatchObject({
    subject: f.did,
    value: {
      effects: [
        { kind: 'deny', did: targets[0], ref: { event: digestOf(first.event) } },
        { kind: 'deny', did: targets[1], ref: { event: digestOf(second.event) } },
      ],
      revoked: targets.map((did) => ({ did })),
      removed: [],
    },
  })
  expect(built.effects).toEqual([
    { kind: 'deny', did: targets[0], ref: { event: digestOf(first.event) } },
    { kind: 'deny', did: targets[1], ref: { event: digestOf(second.event) } },
  ])
  expect(log).toEqual(copy)
})

test('revokeWithProof deny of a member DID by a member is not provable', async () => {
  const f = await buildEpoch({ members: 2 })
  const { group } = await pipelineGroup({ controllerLog: f.log })
  const a = f.members[0]
  const b = f.members[1]
  if (a == null || b == null) throw new Error('Missing members')
  const rev = await createRevoke({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: { member: a },
    target: b.did,
  })
  const log = { chain: f.log.chain, events: [...f.log.events, rev] }
  expect(
    await revokeWithProof({ identity: identityForGroup(group), group, log, deny: [b.did] }),
  ).toEqual({
    status: 'not-provable',
    reason: 'no-rev',
  })
  const settle = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: { ...snapshotOf({ state: f.head }), deny: [b.did] },
  })
  const built = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    log: asControllerLog([f.inception, settle]),
    deny: [b.did],
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    effects: [{ kind: 'deny', did: b.identity.id, ref: { chainIndex: 1 } }],
  })
})

test('re-revoke after reset accepted at gen 2', async () => {
  const { group, identity } = await pipelineGroup()
  const target = (await agent(61)).id
  const first = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    log: asControllerLog([inception, await revoke([inception], target)]),
    deny: [target],
  })
  if (first.status !== 'built') throw new Error('Missing first denial')
  const prefix = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 2 })]
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(first.result.newGroup),
      now: Date.now,
      group: first.result.newGroup,
      binding: await timedBinding({ identity, iat: 150, exp: 250, prefix }),
    }),
  )
  const reset = await revokeWithProof({
    identity: identityForGroup(renewed.newGroup),
    group: renewed.newGroup,
    reset: true,
    log: asControllerLog(prefix),
  })
  if (reset.status !== 'built') throw new Error('Missing reset')
  const log = asControllerLog([...prefix, await revoke(prefix, target)])
  const built = await revokeWithProof({
    identity: identityForGroup(reset.result.newGroup),
    group: reset.result.newGroup,
    log,
    deny: [target],
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing repeated denial')
  expect(built.result.newGroup.ledger.at(-1)?.verified.entry.value).toMatchObject({
    effects: [{ kind: 'deny', did: target, ref: { chainIndex: 2 } }],
  })
  expect(built.result.newGroup.registry.controllers.get(controllerID)?.genFloor).toBe(2)
})

test('deny of a long-form did:peer:4 matches the short-form leaf', async () => {
  const { group } = await pipelineGroup()
  const peer = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(122) })
  if (peer.longForm == null) throw new Error('Missing peer long form')
  const fixture = await lowLevelWelcome({
    group,
    identity: peer,
    binding: await timedBinding({ identity: peer, iat: 100, exp: 200 }),
  })
  const built = await revokeWithProof({
    identity: identityForGroup(fixture.author),
    group: fixture.author,
    log: asControllerLog([inception, await revoke([inception], peer.longForm)]),
    deny: [peer.longForm],
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing proof')
  expect(built.result.newGroup.findMemberLeafIndex(peer.id)).toBeUndefined()
  expect(revocationOf({ group: built.result.newGroup, did: peer.id })).toEqual({
    controller: controllerID,
    proofRef: { chainIndex: 1 },
  })
})

async function clockGroup(members = 2, onlyFirst = false) {
  const f = await buildEpoch({ members })
  const a = f.members[0]
  if (a == null) throw new Error('Missing member')
  const tokens = new Map<string, string>()
  const log = onlyFirst ? { chain: f.log.chain, events: [a.event] } : f.log
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: a.identity,
      groupID: 'membership-clocks',
      controller: {
        id: f.did,
        head: fixtureHead(f.log.chain),
        member: { add: a.add, g: 0 },
        iat: 100,
      },
      controllerLog: log,
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = tokens.get(id)
          if (token == null) throw new Error('Missing token')
          return token
        }),
    }),
  )
  return { ...f, a, group, tokens }
}

function rememberClocks(group: GroupHandle, tokens: Map<string, string>): void {
  for (const held of group.ledger) tokens.set(held.entryID, held.token)
}

test('membership-only group advances through attest clocks from two members', async () => {
  const f = await clockGroup()
  const b = f.members[1]
  if (b == null) throw new Error('Missing member')
  const peer = await belowGateWelcome({
    group: f.group,
    identity: b.identity,
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: b.add, g: 0 },
      iat: 100,
    },
  })
  expect(
    await attestTreeTime({
      identity: identityForGroup(peer.author),
      group: peer.author,
      now: () => 0,
    }),
  ).toBeNull()
  const first = await attestTreeTime({
    identity: identityForGroup(peer.author),
    group: peer.author,
    now: () => 100000,
  })
  if (first == null) throw new Error('Missing attestation')
  expect(await treeTime({ group: first.newGroup, controllerID: f.did })).toBe(0)
  expect(first.newGroup.registry.controllers.get(f.did)?.timeFloor).toBe(0)
  expect(
    first.newGroup.registry.controllers
      .get(f.did)
      ?.attestations.get(
        encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
      ),
  ).toBe(100)
  rememberClocks(first.newGroup, f.tokens)
  await peer.joined.processMessage({
    resolveCarriedTokens: async () => first.carriedTokens,
    message: first.commitMessage,
  })
  const second = await attestTreeTime({
    identity: identityForGroup(peer.joined),
    group: peer.joined,
    now: () => 120000,
  })
  if (second == null) throw new Error('Missing second attestation')
  expect(await treeTime({ group: second.newGroup, controllerID: f.did })).toBe(100)
  rememberClocks(second.newGroup, f.tokens)
  await first.newGroup.processMessage({
    resolveCarriedTokens: async () => second.carriedTokens,
    message: second.commitMessage,
  })
  expect(first.newGroup.registry).toEqual(second.newGroup.registry)
  expect(
    await attestTreeTime({
      identity: identityForGroup(first.newGroup),
      group: first.newGroup,
      now: () => 100000,
    }),
  ).toBeNull()
  const fractional = await attestTreeTime({
    identity: identityForGroup(first.newGroup),
    group: first.newGroup,
    now: () => 100250,
  })
  expect(
    fractional?.newGroup.registry.controllers
      .get(f.did)
      ?.attestations.get(
        encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
      ),
  ).toBe(100.25)
  vi.spyOn(Date, 'now').mockReturnValue(150_125)
  const newer = await attestTreeTime({
    identity: identityForGroup(first.newGroup),
    group: first.newGroup,
    now: Date.now,
  })
  expect(
    newer?.newGroup.registry.controllers
      .get(f.did)
      ?.attestations.get(
        encodePublicKey({ publicKey: f.a.identity.writeKey.publicKey, alg: 'EdDSA' }),
      ),
  ).toBe(150.125)
})

test('preservation clock cannot exceed attestedTreeTime', async () => {
  const f = await clockGroup()
  await expect(
    verifyLifecycleProof({
      group: f.group,
      verified: {
        issuer: f.a.identity.id,
        entry: {
          type: 'kumiai.device',
          groupID: f.group.groupID,
          subject: f.did,
          value: { op: 'clock', time: 1 },
        },
      },
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('attest clock from a non-member device is refused', async () => {
  const f = await buildEpoch({ members: 2 })
  const { group, identity } = await pipelineGroup({ controllerLog: f.log })
  expect(
    await attestTreeTime({ identity: identityForGroup(group), group, now: () => 100000 }),
  ).toBeNull()
  await expect(
    verifyLifecycleProof({
      group,
      verified: {
        issuer: identity.id,
        entry: {
          type: 'kumiai.device',
          groupID: group.groupID,
          subject: controllerID,
          value: { op: 'clock', time: 100, attest: true },
        },
      },
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test("attest clock past the member's lease is refused", async () => {
  const f = await clockGroup(1)
  const state = engineState(f.group)
  const ledger = f.group.ledgerTokens
  await expect(
    attestTreeTime({ identity: identityForGroup(f.group), group: f.group, now: () => 1001000 }),
  ).resolves.toBeNull()
  expect(engineState(f.group)).toBe(state)
  expect(f.group.ledgerTokens).toEqual(ledger)
  await expect(
    verifyLifecycleProof({
      group: f.group,
      verified: {
        issuer: f.a.identity.id,
        entry: {
          type: 'kumiai.device',
          groupID: f.group.groupID,
          subject: f.did,
          value: { op: 'clock', time: 1001, attest: true },
        },
      },
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('adding a second effective key keeps tree time', async () => {
  const f = await clockGroup(2, true)
  const attested = await attestTreeTime({
    identity: identityForGroup(f.group),
    group: f.group,
    now: () => 100000,
  })
  if (attested == null) throw new Error('Missing attestation')
  const published = await publishControllerLog({
    identity: identityForGroup(attested.newGroup),
    group: attested.newGroup,
    log: f.log,
  })
  if (published == null) throw new Error('Missing log commit')
  expect(
    published.newGroup.ledger.slice(-2).map(({ verified }) => verified.entry.value),
  ).toMatchObject([{ op: 'log' }, { op: 'clock', time: 100 }])
  expect(await treeTime({ group: published.newGroup, controllerID: f.did })).toBe(100)
  expect(published.newGroup.registry.controllers.get(f.did)?.timeFloor).toBe(100)
  expect(published.newGroup.registry.controllers.get(f.did)?.recordedLog).toEqual(f.log)
  expect(attested.newGroup.registry.controllers.get(f.did)?.timeFloor).toBe(0)
})

test("commitInvite bundling a second member's add keeps tree time", async () => {
  const f = await clockGroup(2, true)
  const b = f.members[1]
  if (b == null) throw new Error('Missing member')
  const attested = await attestTreeTime({
    identity: identityForGroup(f.group),
    group: f.group,
    now: () => 100000,
  })
  if (attested == null) throw new Error('Missing attestation')
  const group = attested.newGroup
  const { invite } = await createInvite({
    group,
    identity: f.a.identity,
    recipientDID: b.identity.id,
    controllerLog: f.log,
  })
  const original = [...invite.ledgerEntries]
  const bundle = await rawBundle({
    group,
    identity: b.identity,
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: b.add, g: 0 },
      iat: 100,
    },
  })
  const result = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  expect(invite.ledgerEntries).toHaveLength(original.length + 1)
  expect(result.newGroup.ledger.at(-1)?.verified.entry.value).toEqual({ op: 'clock', time: 100 })
  expect(await treeTime({ group: result.newGroup, controllerID: f.did })).toBe(100)
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: b.identity,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: b.identity.id }),
  })
  expect(await treeTime({ group: joined.group, controllerID: f.did })).toBe(100)
  expect(joined.group.registry).toEqual(result.newGroup.registry)
  expect(group.registry.controllers.get(f.did)?.timeFloor).toBe(0)
})

test('removing an attestor keeps tree time', async () => {
  const f = await clockGroup(3)
  const b = f.members[1]
  if (b == null) throw new Error('Missing member')
  const peer = await belowGateWelcome({
    group: f.group,
    identity: b.identity,
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: b.add, g: 0 },
      iat: 100,
    },
  })
  const first = await attestTreeTime({
    identity: identityForGroup(peer.author),
    group: peer.author,
    now: () => 100000,
  })
  if (first == null) throw new Error('Missing attestation')
  rememberClocks(first.newGroup, f.tokens)
  await peer.joined.processMessage({
    resolveCarriedTokens: async () => first.carriedTokens,
    message: first.commitMessage,
  })
  const second = await attestTreeTime({
    identity: identityForGroup(peer.joined),
    group: peer.joined,
    now: () => 120000,
  })
  if (second == null) throw new Error('Missing attestation')
  rememberClocks(second.newGroup, f.tokens)
  await first.newGroup.processMessage({
    resolveCarriedTokens: async () => second.carriedTokens,
    message: second.commitMessage,
  })
  const removal = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: { member: f.a },
    add: b.add,
  })
  const built = await revokeWithProof({
    identity: identityForGroup(first.newGroup),
    group: first.newGroup,
    log: { chain: f.log.chain, events: [...f.log.events, removal] },
    remove: [{ did: b.did, add: b.add }],
  })
  expect(built.status).toBe('built')
  if (built.status !== 'built') throw new Error('Missing removal')
  expect(built.result.newGroup.ledger.at(-1)?.verified.entry.value).toEqual({
    op: 'clock',
    time: 100,
  })
  expect(await treeTime({ group: built.result.newGroup, controllerID: f.did })).toBe(100)
  rememberClocks(built.result.newGroup, f.tokens)
  await second.newGroup.processMessage({
    resolveCarriedTokens: async () => built.result.carriedTokens,
    message: built.result.commitMessage,
  })
  expect(second.newGroup.registry).toEqual(built.result.newGroup.registry)
})

test('lapse removal closes a wish', async () => {
  const { group, identity, tokens } = await pipelineGroup()
  const bob = await agent(51)
  const peer = await lowLevelWelcome({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp: 110 }),
  })
  const wish = await requestLeave({ group: peer.joined, identity: bob })
  if (wish == null) throw new Error('Missing wish')
  rememberClocks(wish.newGroup, tokens)
  await peer.author.processMessage({ message: wish.commitMessage })
  const renewed = await renewLeaf(
    fixtureOptions({
      now: Date.now,
      identity,
      group: peer.author,
      binding: await timedBinding({ identity, iat: 150, exp: 250 }),
    }),
  )
  const removed = await removeLapsedLeaves({ group: renewed.newGroup, identity })
  expect([...(removed.result?.newGroup.registry.leaves.values() ?? [])]).toEqual([
    { did: bob.id, closed: true },
  ])
})

test.each(['revoke', 'reset'] as const)(
  '%s closes affected wishes with exact proof removals',
  async (op) => {
    const { group, identity, tokens } = await pipelineGroup()
    const bob = await agent(51)
    const peer = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 190 }),
    })
    const wish = await requestLeave({ group: peer.joined, identity: bob })
    if (wish == null) throw new Error('Missing wish')
    rememberClocks(wish.newGroup, tokens)
    await peer.author.processMessage({ message: wish.commitMessage })
    const next =
      op === 'reset'
        ? await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
        : await revoke([inception], bob.id)
    let author = peer.author
    if (op === 'reset') {
      author = (
        await renewLeaf(
          fixtureOptions({
            now: Date.now,
            group: author,
            identity,
            binding: await timedBinding({
              identity,
              iat: 150,
              exp: 250,
              prefix: [inception, next],
            }),
          }),
        )
      ).newGroup
    }
    const built = await revokeWithProof({
      group: author,
      identity,
      ...(op === 'reset'
        ? { reset: true, log: asControllerLog([inception, next]) }
        : { deny: [bob.id], log: asControllerLog([inception, next]) }),
    })
    if (built.status !== 'built') throw new Error(`Missing proof: ${built.status}`)
    expect([...built.result.newGroup.registry.leaves.values()]).toEqual([
      { did: bob.id, closed: true },
    ])
    expect(built.result.newGroup.listMembers().map(({ id }) => id)).toEqual([identity.id])
    expect(
      built.result.newGroup.ledger.some(
        ({ verified }) => (verified.entry.value as { op?: string }).op === 'left',
      ),
    ).toBe(true)
  },
)

test('removing a manager by leave preserves authority, dependants and tree time', async () => {
  const f = await clockGroup(2)
  const child = await agent(83)
  const capability = await mintLeafCapability({
    now: () => 100_000,
    signer: f.a.identity,
    controllerID: f.did,
    audience: child.id,
    leafKey: child.writeKey.publicKey,
    exp: 1000,
    member: { add: f.a.add, g: 0 },
  })
  const peer = await belowGateWelcome({
    group: f.group,
    identity: child,
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      capabilityDigest: rememberToken(capability),
    },
  })
  const wish = await requestLeave({ group: peer.author, identity: f.a.identity })
  if (wish == null) throw new Error('Missing wish')
  rememberClocks(wish.newGroup, f.tokens)
  await peer.joined.processMessage({ message: wish.commitMessage })
  const before = await treeTime({ group: peer.joined, controllerID: f.did })
  const removed = await removeLeavingLeaves({ group: peer.joined, identity: child })
  if (removed.result == null) throw new Error('Missing removal')
  const after = removed.result.newGroup
  expect(after.listMembers().map(({ id }) => id)).toEqual([child.id])
  expect(
    await isManagementDevice({ registry: after.registry, controller: f.did, did: f.a.did }),
  ).toBe(true)
  expect(
    await isRemovedManager({ registry: after.registry, controller: f.did, did: f.a.did }),
  ).toBe(false)
  expect(after.registry.controllers.get(f.did)?.removedMembers.size).toBe(0)
  expect(await treeTime({ group: after, controllerID: f.did })).toBeGreaterThanOrEqual(before)
  await expect(after.encrypt({ plaintext: new Uint8Array([1]) })).resolves.toBeDefined()
})

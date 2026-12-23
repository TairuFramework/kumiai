import {
  type ControllerLog,
  createRemove,
  createReset,
  createRevoke,
  createRotate,
  digestOf,
  epochHeads,
  foldLog,
  keyTarget,
  SNAPSHOT_DROPS_RETIRED_KEY,
  snapshotOf,
} from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import {
  claimsFor,
  controllerLogDelta,
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  foldControl,
  historySize,
  makeMLSCredential,
  memberDropIndices,
  parseMLSCredentialIdentity,
  prefixRelation,
  proofSize,
  registryForLog,
  removalEvidence,
  renewLeaf,
  revokeWithProof,
} from '../src/index.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { controllerID, controllerSeed, inception } from './fixtures/lifecycle-ledger.js'
import { agent, pipelineGroup, timedBinding } from './fixtures/lifecycle-pipeline.js'

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(150_000))
afterEach(() => vi.restoreAllMocks())

async function restoredMember() {
  const f = await buildEpoch({ members: 1 })
  const membership = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: snapshotOf({ state: f.head }),
  })
  const drop = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: membership.event,
    snapshot: { members: [], deny: [] },
  })
  const reset = await createReset({
    seed: f.seed,
    profile: 0,
    gen: 1,
    snapshot: snapshotOf({ state: f.head }),
  })
  const retained: ControllerLog = { chain: [f.inception, membership, drop, reset], events: [] }
  const compact: ControllerLog = { chain: [f.inception, reset], events: [] }
  const folded = await foldLog({ did: f.did, input: compact })
  if (!folded.ok) throw new Error(folded.reason)
  return { ...f, retained, compact, reset, resetHead: folded.head }
}

test('retained and compact seeds have identical registry state and removal attribution', async () => {
  const f = await restoredMember()
  expect(
    await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: f.retained,
    }),
  ).toEqual(
    await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: f.compact,
    }),
  )
  const second = await createReset({ seed: f.seed, profile: 0, gen: 2 })
  expect(
    await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: { chain: [...f.retained.chain, second], events: [] },
    }),
  ).toEqual(
    await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: { chain: [f.inception, second], events: [] },
    }),
  )
})

for (const retain of [false, true]) {
  for (const resetAgain of [false, true]) {
    test(`restored membership permits a later ${resetAgain ? 'reset' : 'revoke'} with retained seed ${retain}`, async () => {
      const f = await restoredMember()
      const { group } = await pipelineGroup({ controllerLog: retain ? f.retained : f.compact })
      const member = f.members[0]
      if (member == null) throw new Error('Missing member')
      const next = resetAgain
        ? await createReset({ seed: f.seed, profile: 0, gen: 2 })
        : await createRotate({
            seed: f.seed,
            profile: 0,
            did: f.did,
            prior: f.reset.event,
            state: f.resetHead,
            snapshot: { members: snapshotOf({ state: f.head }).members, deny: [member.did] },
          })
      const log = { chain: [...f.retained.chain, next], events: [] }
      const authorGroup = resetAgain
        ? (
            await renewLeaf(
              fixtureOptions({
                identity: identityForGroup(group),
                now: Date.now,
                group,
                binding: await timedBinding({
                  identity: await agent(41),
                  iat: 150,
                  exp: 250,
                  prefix: [f.inception, next],
                }),
              }),
            )
          ).newGroup
        : group
      const result = await revokeWithProof({
        identity: identityForGroup(authorGroup),
        group: authorGroup,
        log,
        ...(resetAgain ? { reset: true } : { deny: [member.did] }),
      })
      expect(result.status).toBe('built')
      if (result.status !== 'built') throw new Error('Missing lifecycle proof')
      const token = result.result.newGroup.ledger.at(-1)?.token
      if (token == null) throw new Error('Missing proof token')
      const verifier = await pipelineGroup({ controllerLog: retain ? f.retained : f.compact })
      await verifier.group.applyLedgerEntries([token])
      expect(verifier.group.registry).toEqual(result.result.newGroup.registry)
      expect(verifier.group.registry.controllers.get(f.did)?.recordedLog?.chain).toHaveLength(
        resetAgain ? 2 : 3,
      )
    })
  }
}

test('a reset releases the retired segment from delta and credential byte budgets', async () => {
  const old = await createRotate({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    prior: inception.event,
    snapshot: { members: [], deny: [] },
    seal: 's'.repeat(390_000),
  })
  const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
  const { group, identity } = await pipelineGroup()
  const delta = await controllerLogDelta({
    group,
    log: { chain: [inception, old, reset], events: [] },
  })
  expect(delta).toEqual({ chain: [inception, reset], events: [] })
  expect(proofSize(delta)).toBeLessThan(65_536)
  const seeded = await pipelineGroup({
    controllerLog: { chain: [inception, old, reset], events: [] },
  })
  expect(
    historySize({
      tree: seeded.group.members(),
      entries: seeded.group.ledger.map(({ verified }) => verified),
    }),
  ).toBeLessThan(65_536)
  expect(seeded.group.registry.controllers.get(controllerID)?.recordedLog?.chain).toHaveLength(2)
  const credential = parseMLSCredentialIdentity(
    makeMLSCredential({
      identity,
      controller: {
        id: controllerID,
        head: fixtureHead([inception, old, reset]),
        member: { add: 'member', g: 1 },
        iat: 150,
      },
    }),
  )
  expect(credential.controller?.head).toEqual({
    sequence: reset.event.s,
    digest: digestOf(reset.event),
  })
})

test('prefix relation recognises an ahead current segment with retained history', async () => {
  const f = await restoredMember()
  const next = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.reset.event,
    state: f.resetHead,
    snapshot: snapshotOf({ state: f.head }),
  })
  expect(prefixRelation({ recorded: f.compact, prefix: [...f.retained.chain, next] })).toBe('ahead')
})

test('compact and retained folds preserve current denials, members and epoch verdicts', async () => {
  const f = await restoredMember()
  const initial = await foldLog({ did: f.did, input: f.compact })
  if (!initial.ok) throw new Error(initial.reason)
  const target = (await agent(61)).id
  const revoke = await createRevoke({
    did: f.did,
    head: initial.head,
    parents: await epochHeads({ did: f.did, log: f.compact }),
    signer: f.root,
    target,
  })
  const pending = await createRevoke({
    did: f.did,
    head: initial.head,
    parents: [digestOf('missing-parent')],
    signer: f.root,
    target: (await agent(62)).id,
  })
  const invalid = { ...revoke, event: { ...revoke.event, x: (await agent(63)).id } }
  const events = [revoke, pending, invalid, ...f.log.events]
  const retained = await foldLog({ did: f.did, input: { ...f.retained, events } })
  const compact = await foldLog({ did: f.did, input: { ...f.compact, events } })
  if (!retained.ok || !compact.ok) throw new Error('Unfoldable fixture')
  expect(compact.head.deny).toEqual(retained.head.deny)
  expect(compact.head.deny.has(target)).toBe(true)
  expect(compact.applied).toEqual([digestOf(revoke.event)])
  expect(compact.pending).toBe(1)
  expect(compact.rejected).toBe(1)
  expect(compact.head.members).toEqual(retained.head.members)
  expect(compact.head.gen).toEqual(retained.head.gen)
  expect(compact.applied).toEqual(retained.applied)
  expect(compact.pending).toEqual(retained.pending)
  expect(compact.rejected).toEqual(retained.rejected)
  expect(compact.head.agreementHistory.length).toBeLessThan(retained.head.agreementHistory.length)
  expect(
    await claimsFor({ controller: f.did, recorded: undefined, merged: f.retained, genFloor: 1 }),
  ).toEqual(
    await claimsFor({ controller: f.did, recorded: undefined, merged: f.compact, genFloor: 1 }),
  )
})

for (const resetAgain of [false, true]) {
  test(`a verifier accepts a compact ${resetAgain ? 'reset' : 'revoke'} after a retained seed`, async () => {
    const f = await restoredMember()
    const member = f.members[0]
    if (member == null) throw new Error('Missing member')
    const next = resetAgain
      ? await createReset({ seed: f.seed, profile: 0, gen: 2 })
      : await createRotate({
          seed: f.seed,
          profile: 0,
          did: f.did,
          prior: f.reset.event,
          state: f.resetHead,
          snapshot: { members: snapshotOf({ state: f.head }).members, deny: [member.did] },
        })
    const { group, identity } = await pipelineGroup({ controllerLog: f.compact })
    const author = resetAgain
      ? (
          await renewLeaf(
            fixtureOptions({
              identity: identityForGroup(group),
              now: Date.now,
              group,
              binding: await timedBinding({
                identity,
                iat: 150,
                exp: 250,
                prefix: [f.inception, next],
              }),
            }),
          )
        ).newGroup
      : group
    const result = await revokeWithProof({
      identity: identityForGroup(author),
      group: author,
      log: { chain: resetAgain ? [f.inception, next] : [...f.compact.chain, next], events: [] },
      ...(resetAgain ? { reset: true } : { deny: [member.did] }),
    })
    expect(result.status).toBe('built')
    if (result.status !== 'built') throw new Error('Missing proof')
    const token = result.result.newGroup.ledger.at(-1)?.token
    if (token == null) throw new Error('Missing token')
    for (const log of [f.compact, f.retained]) {
      const verifier = await pipelineGroup({ controllerLog: log })
      await verifier.group.applyLedgerEntries([token])
      expect(verifier.group.registry).toEqual(result.result.newGroup.registry)
    }
  })
}

test('current-generation retired key denials survive both chain representations', async () => {
  const f = await restoredMember()
  const retiredKey = f.reset.event.k[0]
  if (retiredKey == null) throw new Error('Missing root key')
  const retirement = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.reset.event,
    snapshot: { members: [], deny: [keyTarget(retiredKey)] },
  })
  const omission = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: retirement.event,
    snapshot: { members: [], deny: [] },
  })
  for (const log of [f.retained, f.compact]) {
    expect(
      await foldLog({
        did: f.did,
        input: { chain: [...log.chain, retirement, omission], events: [] },
      }),
    ).toMatchObject({ ok: false, reason: SNAPSHOT_DROPS_RETIRED_KEY })
  }
})

test('current removal attribution and proof references ignore retired chain positions', async () => {
  const f = await restoredMember()
  const drop = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.reset.event,
    snapshot: { members: [], deny: [] },
  })
  const retained = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: f.did,
    log: { chain: [...f.retained.chain, drop], events: [] },
  })
  const compact = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: f.did,
    log: { chain: [...f.compact.chain, drop], events: [] },
  })
  expect(retained).toEqual(compact)
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  expect(retained.controllers.get(f.did)?.removedMembers.get(member.add)).toMatchObject({
    gen: 1,
    proofRef: { chainIndex: 2 },
  })
})

test('removal evidence carries the current segment of a retained host log', async () => {
  const f = await restoredMember()
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const folded = await foldLog({ did: f.did, input: f.retained })
  if (!folded.ok) throw new Error(folded.reason)
  const removal = await createRemove({
    did: f.did,
    head: folded.head,
    parents: await epochHeads({ did: f.did, log: f.retained }),
    signer: f.root,
    add: member.add,
  })
  const evidence = await removalEvidence({
    controller: f.did,
    log: { ...f.retained, events: [removal] },
    rmv: digestOf(removal.event),
  })
  expect(evidence?.closure).toEqual({ chain: f.compact.chain, events: [removal] })
})

test('reset ingestion never replaces a removal event reference with a retired chain position', async () => {
  const f = await restoredMember()
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const removal = await createRemove({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: member.add,
  })
  const removedMember = { did: normalizeDID(member.did), add: member.add }
  const removalRef = { event: digestOf(removal.event) }
  const registries = []
  for (const proof of [f.retained, f.compact]) {
    const values: Array<DeviceValue> = [
      { op: 'seed', proof: f.log },
      {
        op: 'revoke',
        proof: { chain: [], events: [removal] },
        effects: [{ kind: 'remove', member: removedMember, ref: removalRef }],
        revoked: [],
        removed: [],
      },
      { op: 'reset', proof, effects: [], revoked: [], removed: [] },
    ]
    const groupID = 'canonical-removal-reference'
    const drops: Array<string> = []
    const { registry } = await foldControl({
      tokens: { held: new Map(), carried: new Map() },
      anchor: { creatorDID: f.did, controller: f.did, version: 1 },
      groupID,
      entries: values.map((value, index) => ({
        entryID: `entry-${index}`,
        verified: {
          issuer: f.did,
          entry: { type: DEVICE_ENTRY_TYPE, groupID, subject: f.did, value },
        },
      })),
      onDrop: ({ reason }) => drops.push(reason),
    })
    expect(drops).toEqual([])
    expect(registry.controllers.get(f.did)?.removedMembers.get(member.add)).toEqual({
      did: removedMember.did,
      gen: 0,
      proofRef: removalRef,
    })
    registries.push(registry)
  }
  expect(registries[0]).toEqual(registries[1])
})

for (const retiredBytes of [32, 390_000]) {
  test(`renewal discards a retained prefix with ${retiredBytes} retired bytes`, async () => {
    const old = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: { members: [], deny: [] },
      seal: 's'.repeat(retiredBytes),
    })
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const compact = [inception, reset]
    const retained = [inception, old, reset]
    const { group, identity } = await pipelineGroup({
      controllerLog: { chain: compact, events: [] },
    })
    const binding = await timedBinding({ identity, iat: 150, exp: 250, prefix: compact })
    const expected = await renewLeaf(
      fixtureOptions({ identity: identityForGroup(group), now: Date.now, group, binding }),
    )
    const renewed = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        binding: { ...binding, head: fixtureHead(retained) },
      }),
    )
    expect(renewed.newGroup.bindingOfDID(identity.id)).toEqual(
      expected.newGroup.bindingOfDID(identity.id),
    )
    expect(renewed.newGroup.bindingOfDID(identity.id)?.head).toEqual(binding.head)
    const size = historySize({
      tree: renewed.newGroup.members(),
      entries: renewed.newGroup.ledger.map(({ verified }) => verified),
    })
    expect(size).toBe(
      historySize({
        tree: expected.newGroup.members(),
        entries: expected.newGroup.ledger.map(({ verified }) => verified),
      }),
    )
    expect(size).toBeLessThan(65_536)
  })
}

test('member drop indices use current segment positions for retained and compact logs', async () => {
  const f = await restoredMember()
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const drop = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.reset.event,
    snapshot: { members: [], deny: [] },
  })
  for (const prefix of [f.retained.chain, f.compact.chain]) {
    expect(
      await memberDropIndices({ did: f.did, chain: [...prefix, drop], add: member.add }),
    ).toEqual([2])
  }
})

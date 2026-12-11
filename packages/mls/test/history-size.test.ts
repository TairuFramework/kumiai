import type { ControllerLog } from '@kokuin/controller'
import { createReset, createRotate } from '@kokuin/controller'
import { nodeTypes } from 'ts-mls'
import { expect, test } from 'vitest'

import { asControllerLog, foldChain } from '../src/controller-log.js'
import type { FoldDrop } from '../src/fold.js'
import { createGroup } from '../src/group-create.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import * as history from '../src/history.js'
import { HISTORY_HORIZON } from '../src/history.js'
import type { VerifiedLedgerEntry } from '../src/ledger.js'
import { signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import { foldControl, recordedLogOf } from '../src/registry.js'
import { fixtureLookup, fixtureOptions } from './fixtures/capability-tokens.js'
import { denyEffects, revokeChain, snapshotForChain } from './fixtures/controller-chain.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { engineKeyPackage, treeSnapshot } from './fixtures/engine.js'
import { buildLog, historyBytes, logMeasurements } from './fixtures/history-probe.js'
import {
  addMember,
  agent,
  bindingFor,
  controllerID,
  controllerSeed,
  enact,
  inception,
  lifecycleGroup,
} from './fixtures/lifecycle-ledger.js'

test('mixed history gains a distinct denial every fourth event', async () => {
  const folded = await foldChain({
    did: controllerID,
    chain: await buildLog({ count: 13, target: agent(71).id, mixed: true }),
  })
  expect(folded.ok).toBe(true)
  if (!folded.ok) throw new Error(folded.reason)
  expect(folded.states.map((state) => state.deny.size)).toEqual([
    0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3,
  ])
})

test('measures signed controller history and repeated copies', async () => {
  const rows = await logMeasurements()
  expect(HISTORY_HORIZON).toBe(1_048_576)
  expect(rows.every((row) => row.historyBytes > 0)).toBe(true)
}, 180_000)

test('historyCountsUtf8AndEveryCopy', async () => {
  const rotation = await createRotate({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    prior: inception.event,
    snapshot: await snapshotForChain(controllerID, [inception]),
    seal: '組合 café 🚀',
  })
  const prefix = [inception, rotation]
  const alice = agent(41)
  const initial = await lifecycleGroup(prefix)
  const added = await addMember({
    group: initial.group,
    identity: agent(51),
    binding: await bindingFor({ identity: agent(51), prefix }),
  })
  const revoke = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception, rotation],
    subject: agent(61).id,
  })
  const oldProof = [...prefix, revoke]
  const resetPrefix = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const entries: Array<VerifiedLedgerEntry> = []
  const tokens: Array<string> = []
  for (const value of [
    {
      effects: denyEffects(oldProof.slice(1), agent(61).id),
      removed: [],
      op: 'revoke',
      proof: asControllerLog(oldProof.slice(1)),
      revoked: [{ did: agent(61).id }],
    },
    { effects: [], removed: [], op: 'reset', proof: asControllerLog(resetPrefix), revoked: [] },
  ]) {
    const token = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.device',
        groupID: initial.group.groupID,
        subject: controllerID,
        value,
      },
    })
    const verified = await verifyLedgerEntry({ token })
    if (verified == null) throw new Error('Invalid test proof token')
    entries.push(verified)
    tokens.push(token)
  }
  const proofUtf8Bytes = historyBytes(oldProof.slice(1)) + historyBytes(resetPrefix)
  expect(historyBytes(prefix)).toBeGreaterThan(
    prefix.reduce((size, event) => size + JSON.stringify(event).length, 0),
  )
  expect(history.historySize({ tree: added.group.members(), entries })).toBe(
    historyBytes(prefix) * 2 + proofUtf8Bytes,
  )
  const resetGroup = await lifecycleGroup(resetPrefix)
  const renewed = await addMember({
    group: resetGroup.group,
    identity: agent(51),
    binding: await bindingFor({ identity: agent(51), prefix: resetPrefix }),
  })
  const revoked = await enact(renewed.group, [tokens[0] as string])
  const recorded = await enact(revoked.group, [tokens[1] as string])
  expect(recorded.group.ledgerTokens).toEqual([...renewed.group.ledgerTokens, ...tokens])
  expect(history.historySize({ tree: recorded.group.members(), entries })).toBe(
    historyBytes(resetPrefix) * 2 + proofUtf8Bytes,
  )
  const consumer: VerifiedLedgerEntry = {
    issuer: alice.id,
    entry: {
      type: 'consumer.data',
      groupID: initial.group.groupID,
      subject: alice.id,
      value: { data: '組'.repeat(65536), proof: oldProof },
    },
  }
  expect(
    history.historySize({
      tree: renewed.group.members(),
      entries: [...entries, consumer],
    }),
  ).toBe(historyBytes(resetPrefix) * 2 + proofUtf8Bytes)
  const floating = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: agent(71),
      groupID: 'floating-history',
    }),
  )
  expect(history.historySize({ tree: floating.group.members(), entries: [consumer] })).toBe(0)
})

test('history shares the UTF-8 log size primitive with proof accounting', async () => {
  const proof = await import('../src/lifecycle-proof.js')
  expect(history.HISTORY_HORIZON).toBe(proof.HISTORY_HORIZON)
  expect(history.controllerLogSize).toBe(proof.controllerLogSize)
  expect(history.controllerLogSize([inception])).toBe(historyBytes([inception]))
})

type LogEntryParams = {
  controller: string
  op: 'seed' | 'log'
  proof: ControllerLog
}

function logEntry({ controller, op, proof }: LogEntryParams): VerifiedLedgerEntry {
  return {
    issuer: controller,
    entry: {
      type: 'kumiai.device',
      groupID: 'history-log',
      subject: controller,
      value: { op, proof },
    },
  }
}

test('history counts every proof copy', async () => {
  const { did, log } = await buildEpoch({ members: 1 })
  const repeated = { chain: [], events: log.events }
  const entries = [
    logEntry({ controller: did, op: 'seed', proof: log }),
    logEntry({ controller: did, op: 'log', proof: repeated }),
  ]
  const each = history.controllerLogSize(log.chain) + history.controllerLogSize(log.events)
  expect(history.proofSize(log)).toBe(each)
  expect(history.historySize({ tree: treeSnapshot([]), entries })).toBe(
    each + history.controllerLogSize(repeated.events),
  )
  expect(history.proofSize(asControllerLog(log.chain))).toBe(history.controllerLogSize(log.chain))
  for (const value of [null, {}, 'proof', { chain: [], events: null }]) {
    expect(history.proofSize(value)).toBe(0)
  }
})

test('history does not shrink after a settlement', async () => {
  const { seed, did, log, head, inception } = await buildEpoch({ members: 1 })
  const seedEntry = logEntry({ controller: did, op: 'seed', proof: log })
  const rotate = await createRotate({
    seed,
    profile: 0,
    did,
    prior: inception.event,
    snapshot: {
      members: [...head.members.values()].map(
        ({ removed: _removed, effective: _effective, ...member }) => member,
      ),
      deny: [...head.deny],
    },
  })
  const entries = [
    seedEntry,
    logEntry({ controller: did, op: 'log', proof: { chain: [rotate], events: [] } }),
  ]
  const state = await foldControl({
    tokens: fixtureLookup(),
    entries: entries.map((verified, index) => ({ verified, entryID: String(index) })),
    anchor: { creatorDID: did, controller: did, version: 1 },
    groupID: 'history-log',
  })
  expect(recordedLogOf({ registry: state.registry, controller: did })?.events).toEqual([])
  expect(recordedLogOf({ registry: state.registry, controller: did })?.chain).toHaveLength(2)
  expect(history.historySize({ tree: treeSnapshot([]), entries })).toBe(
    history.historySize({ tree: treeSnapshot([]), entries: [seedEntry] }) +
      history.controllerLogSize([rotate]),
  )
})

test('P2 workload fits the horizon held once', async () => {
  const day = 86_400
  const { did, genesis, deltas, log } = await buildEpoch({
    members: 3,
    renewEvery: 21 * day,
    until: 168 * day,
    revokes: 4,
  })
  const entries = [
    logEntry({ controller: did, op: 'seed', proof: genesis }),
    ...deltas.map((proof) => logEntry({ controller: did, op: 'log', proof })),
  ]
  const drops: Array<FoldDrop> = []
  const state = await foldControl({
    tokens: fixtureLookup(),
    entries: entries.map((verified, index) => ({ verified, entryID: String(index) })),
    anchor: { creatorDID: did, controller: did, version: 1 },
    groupID: 'history-log',
    onDrop: (drop) => drops.push(drop),
  })
  expect(drops).toEqual([])
  expect(recordedLogOf({ registry: state.registry, controller: did })?.events).toHaveLength(31)
  expect(deltas).toHaveLength(24)
  const tree = []
  for (let index = 0; index < 50; index++) {
    const identity = agent(80 + index)
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity,
        controller: await bindingFor({ identity, prefix: log.chain }),
      }),
    )
    if (index > 0) tree.push(undefined)
    tree.push({ nodeType: nodeTypes.leaf, leaf: engineKeyPackage(bundle.publicPackage).leafNode })
  }
  const bytes = history.historySize({ tree: treeSnapshot(tree), entries })
  expect(bytes).toBe(
    50 * history.controllerLogSize(log.chain) +
      history.controllerLogSize(log.chain) +
      history.controllerLogSize(log.events),
  )
  expect(bytes).toBeLessThan(HISTORY_HORIZON)
})

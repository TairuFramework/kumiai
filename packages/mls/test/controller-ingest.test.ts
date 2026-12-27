import {
  createAdd,
  createInception,
  createRemove,
  createReset,
  createRotate,
  didFromInception,
  digestOf,
  MAX_EPOCH_EVENTS,
  MAX_LOG_EVENTS,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import { encodePublicKey } from '@kokuin/token'
import { expect, test } from 'vitest'

import { effectDelta, ingestControllerLog } from '../src/controller-ingest.js'
import { foldControllerLog } from '../src/controller-log.js'
import { mergeLifecycleProofLogs } from '../src/lifecycle-proof.js'
import { buildEpoch } from './fixtures/controller-epoch.js'

const options = { seed: new Uint8Array(32).fill(17), profile: 0 }
const first = await createInception(options)
const controller = didFromInception(first.event)
const rotate = (deny: Array<string>) =>
  createRotate({ ...options, did: controller, prior: first.event, snapshot: { members: [], deny } })
const next = await rotate([])
const fork = await rotate(['did:key:zOne'])
const reset = await createReset({ ...options, gen: 1 })
const log = (...chain: Array<SignedEvent>) => ({ chain, events: [] })
const recorded = log(first, next)

test.each([
  { problem: 'fork', proof: log(first, fork), recorded, detail: 'detached' },
  { problem: 'not authoritative', proof: log(first), recorded, detail: 'detached' },
  {
    problem: 'sequence gap',
    proof: log(first, { ...next, event: { ...next.event, s: 3 } }),
    detail: 'detached',
  },
  {
    problem: 'previous digest',
    proof: log(first, { ...next, event: { ...next.event, p: 'wrong' } }),
    detail: 'detached',
  },
  {
    problem: 'reset sequence',
    proof: log(first, { ...reset, event: { ...reset.event, s: 2 } }),
    detail: 'detached',
  },
  {
    problem: 'invalid signature',
    proof: log(first, { ...next, event: fork.event }),
    detail: 'not-authority-signed',
  },
])('classifies $problem', async (row) => {
  await expect(
    ingestControllerLog({ controller, recorded: row.recorded, proof: row.proof }),
  ).rejects.toMatchObject({
    name: 'RevokeProofError',
    reason: 'REVOKE_PROOF_INVALID',
    detail: row.detail,
  })
})

test('ingest retains the merge failure when the supplied events exceed the log limit', async () => {
  await expect(
    ingestControllerLog({
      controller,
      recorded,
      proof: { chain: [], events: Array(MAX_LOG_EVENTS + MAX_EPOCH_EVENTS + 2).fill(first) },
    }),
  ).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'not-authority-signed',
    cause: { reason: 'CONTROLLER_LOG_TOO_LARGE' },
  })
})

test('wraps oversized logs with their cause', async () => {
  await expect(
    mergeLifecycleProofLogs({
      controller,
      first: recorded,
      second: { chain: [first], events: Array(MAX_LOG_EVENTS + MAX_EPOCH_EVENTS + 2).fill(first) },
    }),
  ).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'too-large',
    cause: { reason: 'CONTROLLER_LOG_TOO_LARGE' },
  })
})

test('propagates a fork unchanged', async () => {
  await expect(
    mergeLifecycleProofLogs({ controller, first: recorded, second: log(first, fork) }),
  ).rejects.toMatchObject({ reason: 'CONTROLLER_LOG_FORKED' })
})

test('resets drop membership without removal claims and settlements do not repeat removals', async () => {
  const f = await buildEpoch({ members: 2 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const removal = await createRemove({
    did: f.did,
    head: f.head,
    parents: [member.add],
    signer: f.root,
    add: member.add,
  })
  const removedLog = { ...f.log, events: [...f.log.events, removal] }
  const removed = await foldControllerLog({ did: f.did, log: removedLog })
  if (!removed.ok) throw new Error(removed.reason)
  expect(effectDelta({ before: f.head, after: removed.head }).removed).toEqual([
    { did: member.identity.id, add: member.add },
  ])
  const settlement = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: removed.head,
    snapshot: snapshotOf({ state: removed.head }),
  })
  const settledLog = { chain: [f.inception, settlement], events: [] }
  const settled = await foldControllerLog({ did: f.did, log: settledLog })
  if (!settled.ok) throw new Error(settled.reason)
  expect(effectDelta({ before: removed.head, after: settled.head }).removed).toEqual([])
  expect(effectDelta({ before: settled.head, after: settled.head }).removed).toEqual([])
  const reset = await createReset({
    seed: f.seed,
    profile: 0,
    gen: 1,
    snapshot: snapshotOf({ state: removed.head }),
  })
  const resetLog = { chain: [f.inception, reset], events: [] }
  const next = await foldControllerLog({ did: f.did, log: resetLog })
  if (!next.ok) throw new Error(next.reason)
  const unseen = { ...f.head, members: new Map() }
  expect(next.head.tombstones?.has(member.add)).toBe(false)
  expect(effectDelta({ before: unseen, after: next.head })).toMatchObject({
    removed: [],
    generation: true,
  })
  const add = await createAdd({
    ...f.root.root,
    did: f.did,
    head: next.head,
    parents: [next.head.epoch],
    member: {
      did: member.did,
      key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: 2000,
    },
  })
  const addedLog = { ...resetLog, events: [add] }
  const added = await foldControllerLog({ did: f.did, log: addedLog })
  if (!added.ok) throw new Error(added.reason)
  const addID = digestOf(add.event)
  const rmv = await createRemove({
    did: f.did,
    head: added.head,
    parents: [addID],
    signer: f.root,
    add: addID,
  })
  const final = await foldControllerLog({ did: f.did, log: { ...addedLog, events: [add, rmv] } })
  if (!final.ok) throw new Error(final.reason)
  expect(effectDelta({ before: unseen, after: final.head }).removed).toEqual([
    { did: member.identity.id, add: addID },
  ])
  const rotation = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: reset.event,
    state: final.head,
    snapshot: snapshotOf({ state: final.head }),
  })
  const compacted = await foldControllerLog({
    did: f.did,
    log: { chain: [f.inception, reset, rotation], events: [] },
  })
  if (!compacted.ok) throw new Error(compacted.reason)
  expect(effectDelta({ before: unseen, after: compacted.head }).removed).toEqual([
    { did: member.identity.id, add: addID },
  ])
})

test('an effective membership under another DID does not hide the former member removal', async () => {
  const f = await buildEpoch({ members: 2 })
  const [member, other] = f.members
  if (member == null || other == null) throw new Error('Missing members')
  const held = f.head.members.get(member.add)
  if (held == null) throw new Error('Missing member state')
  const after = {
    ...f.head,
    members: new Map(f.head.members).set(member.add, {
      ...held,
      did: other.did,
    }),
  }
  expect(effectDelta({ before: f.head, after }).removed).toEqual([
    { did: member.identity.id, add: member.add },
  ])
})

test('reset effects exclude older chain removals and drops of ineffective prior members', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  const denied = await createRotate({
    ...f.root.root,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: { ...snapshotOf({ state: f.head }), deny: [member.identity.id] },
  })
  const deniedLog = { chain: [f.inception, denied], events: [] }
  const before = await foldControllerLog({ did: f.did, log: deniedLog })
  if (!before.ok) throw new Error(before.reason)
  const rmv = await createRemove({
    did: f.did,
    head: before.head,
    parents: [before.head.epoch],
    signer: f.root,
    add: member.add,
  })
  const removed = await foldControllerLog({ did: f.did, log: { ...deniedLog, events: [rmv] } })
  if (!removed.ok) throw new Error(removed.reason)
  const settled = await createRotate({
    ...f.root.root,
    did: f.did,
    prior: denied.event,
    state: removed.head,
    snapshot: snapshotOf({ state: removed.head }),
  })
  const reset = await createReset({ ...f.root.root, gen: 1 })
  const after = await foldControllerLog({
    did: f.did,
    log: { chain: [f.inception, denied, settled, reset], events: [] },
  })
  if (!after.ok) throw new Error(after.reason)
  for (const head of [{ ...f.head, members: new Map() }, before.head])
    expect(effectDelta({ before: head, after: after.head, states: after.states })).toEqual({
      denied: [],
      removed: [],
      generation: true,
    })
})

import {
  createInception,
  createReset,
  createRotate,
  didFromInception,
  MAX_EPOCH_EVENTS,
  MAX_LOG_EVENTS,
  type SignedEvent,
} from '@kokuin/controller'
import { expect, test } from 'vitest'

import { ingestControllerLog } from '../src/controller-ingest.js'
import { mergeLifecycleProofLogs } from '../src/lifecycle-proof.js'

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

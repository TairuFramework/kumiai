import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test } from 'vitest'

import {
  createMemoryGroupMLS,
  decodeMemoryCommit,
  type MemoryGroupMLS,
} from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

type RecoveryCandidateParams = {
  requester: MemoryGroupMLS
  responder: MemoryGroupMLS
  requestID?: string
}

async function recoveryCandidate({
  requester,
  responder,
  requestID = 'one',
}: RecoveryCandidateParams) {
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const sealed = await responder.sealGroupInfo(request)
  const pending = await requester.applyRecovery({ sealed, requestID })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No pending recovery')
  return { pending, request }
}

test('a restored memory MLS keeps epoch, lineage, ledger and roster', async () => {
  const mls = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob'] })
  mls.adopt(mls.buildCommit(['role:alice=admin'], { adds: ['carol'] }))
  const restored = createMemoryGroupMLS({ restore: mls.snapshot() })
  expect(restored.epoch()).toBe(mls.epoch())
  expect(restored.ledgerIDs()).toEqual(mls.ledgerIDs())
  expect(await restored.rosterEntries()).toEqual(await mls.rosterEntries())
  expect(await restored.confirmationKey({ position: 'p', commitDigest: 'd' })).toEqual(
    await mls.confirmationKey({ position: 'p', commitDigest: 'd' }),
  )
})

test('a restored memory MLS forgets pending recovery candidates', async () => {
  const requester = createMemoryGroupMLS({ localDID: 'bob', members: ['alice', 'bob'] })
  const responder = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob'] })
  const { pending, request } = await recoveryCandidate({ requester, responder })
  const sealed = await responder.sealRecoveryVerdict({
    request,
    verdict: {
      groupID: 'memory-group',
      requestID: 'one',
      position: 'p',
      commitDigest: 'd',
      verdict: 'superseded',
    },
  })
  const restored = createMemoryGroupMLS({ restore: requester.snapshot() })
  await pending.onAccepted()
  expect(requester.epoch()).toBe(1)
  expect(restored.epoch()).toBe(0)
  expect(await restored.openRecoveryVerdict({ sealed, requestID: 'one' })).toBeNull()
})

test('equal epochs on different lineages derive different confirmation keys', async () => {
  const first = createMemoryGroupMLS({ epoch: 2 })
  const second = createMemoryGroupMLS({ epoch: 2, lineage: 'other' })
  const tuple = { position: 'p', commitDigest: 'd' }
  expect((await first.confirmationKey(tuple)).key).not.toEqual(
    (await second.confirmationKey(tuple)).key,
  )
})

test('two recovery candidates from one GroupInfo differ', async () => {
  const requester = createMemoryGroupMLS({ localDID: 'bob', members: ['alice', 'bob'] })
  const responder = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob'] })
  const { pending: first } = await recoveryCandidate({ requester, responder, requestID: 'one' })
  const { pending: second } = await recoveryCandidate({ requester, responder, requestID: 'two' })
  expect(first.commit).not.toEqual(second.commit)
  expect(decodeMemoryCommit(first.commit)?.nonce).toBe('one')
  expect(decodeMemoryCommit(second.commit)?.nonce).toBe('two')
})

test('a restarted test peer rebuilds MLS from its snapshot', async () => {
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x33)
  const original = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
  await original.peer.dispose()
  const restarted = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret,
    options: { restartOf: original },
  })
  try {
    expect(restarted.mls).not.toBe(original.mls)
    expect(restarted.mls.epoch()).toBe(original.mls.epoch())
  } finally {
    await restarted.peer.dispose()
  }
})

test.each([0, 15, 16])(
  'the snapshot keeps receipts after %s further recoveries',
  async (further) => {
    const requester = createMemoryGroupMLS({ localDID: 'bob', members: ['alice', 'bob'] })
    const responder = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob'] })
    const { pending } = await recoveryCandidate({ requester, responder })
    const { digestAppliedCommit } = await import('../src/classify.js')
    const query = {
      commitDigest: digestAppliedCommit(pending.commit),
      epoch: pending.epoch,
      label: 'app-test',
    }
    expect(await requester.recoveryInstallState(query)).toEqual({ kind: 'absent', isCertain: true })
    await pending.onAccepted()
    for (let index = 0; index < further; index++) {
      const { pending: next } = await recoveryCandidate({
        requester,
        responder,
        requestID: `next-${index}`,
      })
      await next.onAccepted()
    }
    const restored = createMemoryGroupMLS({ restore: requester.snapshot() })
    const result = await restored.recoveryInstallState(query)
    if (further === 0) {
      expect(result.kind).toBe('current')
      if (result.kind === 'current') result.exported.secret.fill(0)
    } else if (further === 15) expect(result).toEqual({ kind: 'overtaken' })
    else expect(result).toEqual({ kind: 'absent', isCertain: false })
  },
)

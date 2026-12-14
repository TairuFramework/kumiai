import { encodeSignedHubStatement, signHubStatement } from '@kumiai/hub-chain'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import { fromB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { recoveryFlowFixture } from './fixtures/anchored-recovery-flow.js'
import { deferred } from './fixtures/single-connection-host.js'

test('confirmed recovery proves only the durably installed child', async () => {
  const f = await recoveryFlowFixture()
  const confirmed = deferred<void>()
  const confirming = deferred<void>()
  const intent = deferred<void>()
  const persistingIntent = deferred<void>()
  const adoption = deferred<void>()
  const persistingAdoption = deferred<void>()
  f.hooks.confirm = async () => {
    confirming.resolve()
    await confirmed.promise
  }
  f.hooks.intent = async () => {
    persistingIntent.resolve()
    await intent.promise
  }
  f.hooks.adopt = async () => {
    persistingAdoption.resolve()
    await adoption.promise
  }
  const work = f.flow.attempt(f.candidate)
  await Promise.race([confirming.promise, work])
  expect(f.order).toContain('confirm')
  const proofCallsWhileUnconfirmed = f.order.filter((value) => value === 'prove').length
  const adoptionCallsWhileUnconfirmed = f.adopted.mock.calls.length
  expect(proofCallsWhileUnconfirmed).toBe(0)
  expect(adoptionCallsWhileUnconfirmed).toBe(0)
  confirmed.resolve()
  await persistingIntent.promise
  expect(f.adopted).not.toHaveBeenCalled()
  intent.resolve()
  await persistingAdoption.promise
  expect(f.savedProof()).toBeNull()
  expect(f.order).not.toContain('childCursor')
  adoption.resolve()
  expect(await work).toBe(true)
  expect(f.order).toEqual([
    'journal.put',
    'publish',
    'markPublished',
    'confirm',
    'intent',
    'durableAdopt',
    'prove',
    'slot.save',
    'childCursor',
    'prepare',
    'rearmCommit',
    'lifecycleCheck',
    'build',
    'recovery.clear',
  ])
  expect(f.savedProof()?.nodeID).toBe(f.candidate.record.attempt.delegated?.child)
  expect(await f.journal.get()).toBeNull()
})

test.each(['policy', 'floor', 'superseded', 'unconfirmed', 'advisory', 'lost'] as const)(
  'refused or lost recovery candidates never gain possession: %s',
  async (outcome) => {
    const f = await recoveryFlowFixture()
    const mark = vi.spyOn(f.candidate.pending, 'markBindingUnusable')
    if (outcome === 'lost') {
      f.losePublishReply()
      await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Lost publish reply')
      await f.reopen().flow.resume()
    } else {
      f.setVerdict(outcome)
      expect(await f.flow.attempt(f.candidate)).toBe(false)
    }
    const candidateProofCalls = f.order.filter((value) => value === 'prove').length
    const candidateInstalled = f.mls.epoch() === f.candidate.pending.epoch
    expect(candidateProofCalls).toBe(0)
    expect(candidateInstalled).toBe(false)
    expect(f.adopted).not.toHaveBeenCalled()
    expect(f.savedProof()).toBeNull()
    expect(
      (await f.store.getProof({ chainID: f.identity.chainID, did: f.device.id }))?.epochProven,
    ).toBe(false)
    if (outcome === 'floor') expect(mark).toHaveBeenCalledOnce()
    if (outcome === 'unconfirmed' || outcome === 'advisory') {
      expect(f.journal.record()?.abandoned).toBe(false)
      expect(f.freshRequests).toEqual([])
      f.setVerdict('confirmed')
      expect(await f.flow.resume()).toBe(true)
      expect(f.published).toHaveLength(1)
    } else {
      expect(f.journal.record()?.abandoned).toBe(true)
    }
    if (outcome === 'lost' || outcome === 'superseded') {
      expect(f.freshRequests).toHaveLength(1)
      const abandonIndex = f.order.indexOf('markAbandoned')
      const replacementRequestIndex = f.order.indexOf('requestFresh')
      expect(abandonIndex).toBeLessThan(replacementRequestIndex)
      const freshRequestID = f.freshRequests[0]
      const originalRequestID = f.candidate.record.attempt.requestID
      expect(freshRequestID).not.toBe(originalRequestID)
    }
  },
)

test.each(['absent', 'failed lookup', 'head mismatch'] as const)(
  'an unaccepted recovery preserves intent and requests fresh authority: %s',
  async (outcome) => {
    const f = await recoveryFlowFixture()
    f.journal.crashAt({ method: 'put', applied: true })
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('crashed')
    await f.journal.putIntent(f.savedIntent).catch(() => {})
    if (outcome === 'head mismatch') {
      f.params.publish = async () => {
        throw new HeadMismatchError()
      }
    } else {
      f.expire()
      if (outcome === 'failed lookup')
        vi.spyOn(f.chain, 'info').mockRejectedValue(new Error('Lookup unavailable'))
    }
    const reopened = f.reopen()
    if (outcome === 'head mismatch') reopened.params.publish = f.params.publish
    if (outcome === 'failed lookup') {
      await expect(reopened.flow.resume()).rejects.toThrow('Lookup unavailable')
      expect(f.journal.record()).not.toBeNull()
      expect(f.freshRequests).toEqual([])
    } else {
      expect(await reopened.flow.resume()).toBe(false)
      expect(f.journal.record()).toBeNull()
      expect(f.journal.trace().some((value) => value.startsWith('markAbandoned:'))).toBe(false)
      expect(f.freshRequests).toHaveLength(1)
      const replacement = f.freshCandidates[0]?.attempt
      expect(replacement?.requestID).not.toBe(f.candidate.record.attempt.requestID)
      expect(replacement?.request).not.toEqual(f.candidate.record.attempt.request)
      expect(replacement?.delegated?.delegation).not.toEqual(
        f.candidate.record.attempt.delegated?.delegation,
      )
    }
    expect(f.journal.intent()).toEqual(f.savedIntent)
    expect(f.adopted).not.toHaveBeenCalled()
  },
)

test.each([1, 2])(
  'same or lower epoch recovery waits for durable installation: local=%s',
  async (localEpoch) => {
    const f = await recoveryFlowFixture({ localEpoch })
    await f.chain.prove({
      proof: encodeSignedHubStatement(
        signHubStatement({
          secretKey: f.key(0).secretKey,
          statement: {
            kind: 'proof',
            audience: f.chain.audience ?? '',
            requesterDID: f.device.id,
            chainID: fromB64U(f.identity.chainID),
            node: fromB64U(f.node(0)),
            issuedAt: Math.floor(Date.now() / 1000),
          },
        }),
      ),
    })
    const prior = {
      audience: f.chain.audience ?? '',
      chainID: f.identity.chainID,
      nodeID: f.node(0),
      epoch: 0,
    }
    f.acceptSlot({ anchor: { epoch: 1, secret: new Uint8Array([1]) }, proved: prior })
    const entered = deferred<void>()
    const release = deferred<void>()
    f.hooks.adopt = async () => {
      entered.resolve()
      await release.promise
    }
    const pending = f.flow.attempt(f.candidate)
    await entered.promise
    expect(f.savedProof()).toEqual(prior)
    release.resolve()
    expect(await pending).toBe(true)
    expect(f.savedProof()?.nodeID).toBe(f.candidate.record.attempt.delegated?.child)
    await f.bindings.prepare({ tag: f.identity.commitTag, historical: true })
    await expect(
      f.params.mux.fetchTopic({
        topicID: f.identity.commitTopicID,
        node: prior.nodeID,
        requireBound: f.identity.chainID,
        bound: true,
      }),
    ).resolves.toMatchObject({ messages: [expect.objectContaining({ nodeID: prior.nodeID })] })
  },
)

test('drained waits for cancelled recovery persistence', async () => {
  const f = await recoveryFlowFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  f.hooks.adopt = async () => {
    entered.resolve()
    await release.promise
  }
  const pending = f.flow.attempt(f.candidate)
  const failure = expect(pending).rejects.toThrow('Disposed')
  await entered.promise
  f.controller.abort(new Error('Disposed'))
  let drained = false
  const draining = f.flow.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  release.resolve()
  await failure
  await draining
  expect(f.order).not.toContain('prove')
  expect(f.journal.record()).not.toBeNull()
})

test('refused rejoin leaves authorised catch-up available', async () => {
  const f = await recoveryFlowFixture()
  await f.proofs.proveInstalled()
  const retained = f.savedProof()
  const winningSibling = await f.publishMemberCommit()
  const before = f.order.filter((value) => value === 'prove').length
  f.params.publish = async () => {
    throw new HeadMismatchError()
  }
  expect(await f.flow.attempt(f.candidate)).toBe(false)
  const candidateProofCalls = f.order.filter((value) => value === 'prove').length - before
  expect(candidateProofCalls).toBe(0)
  expect(f.savedProof()).toEqual(retained)
  expect(await f.walker.walk()).toBe(true)
  const appliedWinner = f.applied[0]
  expect(appliedWinner).toBe(winningSibling)
  expect(f.mls.epoch()).toBe(1)
  expect(f.savedProof()?.nodeID).toBe(f.node(1))
  const otherMemberCommitAccepted = (await f.publishMemberCommit()).length > 0
  expect(otherMemberCommitAccepted).toBe(true)
  await expect(
    f.params.mux.fetchTopic({
      topicID: f.identity.commitTopicID,
      node: f.node(0),
      requireBound: f.identity.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ messages: [expect.objectContaining({ sequenceID: winningSibling })] })
})

test.each(
  (['binding', 'lapse', 'floor'] as const).flatMap((reason) =>
    [false, true].map((landed) => ({ reason, landed })),
  ),
)(
  'renewal refusal drops the binding only after durable abandonment: $reason landed=$landed',
  async ({ reason, landed }) => {
    const f = await recoveryFlowFixture()
    f.setVerdict(reason)
    const mark = f.candidate.pending.markBindingUnusable
    const drop = vi.spyOn(f.candidate.pending, 'markBindingUnusable').mockImplementation(() => {
      expect(f.journal.record()?.abandoned).toBe(true)
      mark()
    })
    f.journal.crashAt({ method: 'markAbandoned', applied: landed })
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('crashed')
    expect(drop).not.toHaveBeenCalled()
    expect(f.savedProof()).toBeNull()
    f.journal.revive()
    expect(await f.flow.resume()).toBe(false)
    expect(drop).toHaveBeenCalledOnce()
    expect(f.adopted).not.toHaveBeenCalled()
    expect(f.freshRequests).toEqual([])
  },
)

test('an ephemeral recovery candidate is absent after reopening before journal storage', async () => {
  const f = await recoveryFlowFixture()
  expect(await f.reopen().flow.resume()).toBe(false)
  expect(f.published).toEqual([])
  expect(f.journal.record()).toBeNull()
  expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
  expect(f.adopted).not.toHaveBeenCalled()
})

test.each(['local proof factory', 'hub authority'] as const)(
  'R-only recovery rearms a refused commit subscription after child installation: %s',
  async (refusal) => {
    const f = await recoveryFlowFixture()
    f.params.mux.retainTopic(f.identity.commitTopicID, {
      requireBound: f.identity.chainID,
      proof: refusal === 'local proof factory' ? f.proofs.epochProof : f.proofs.rendezvousProof,
    })
    const read = () =>
      f.params.mux.fetchTopic({
        topicID: f.identity.commitTopicID,
        node: f.node(1),
        requireBound: f.identity.chainID,
        bound: true,
      })
    await expect(read()).rejects.toThrow()
    expect(f.savedProof()).toBeNull()
    expect(await f.flow.attempt(f.candidate)).toBe(true)
    await expect(read()).resolves.toMatchObject({ messages: [], gap: false })
    expect(f.savedProof()?.nodeID).toBe(f.node(1))
    expect(f.order.indexOf('slot.save')).toBeLessThan(f.order.indexOf('rearmCommit'))
  },
)

test('expired request authority cannot confirm or install an unconfirmed candidate', async () => {
  const f = await recoveryFlowFixture()
  f.setVerdict('unconfirmed')
  expect(await f.flow.attempt(f.candidate)).toBe(false)
  expect(f.journal.record()?.abandoned).toBe(false)
  const expired = Date.now() + 121_000
  const now = vi.spyOn(Date, 'now').mockReturnValue(expired)
  try {
    f.setVerdict('confirmed')
    expect(await f.flow.resume()).toBe(false)
    expect(f.adopted).not.toHaveBeenCalled()
    expect(f.savedProof()).toBeNull()
    expect(f.published).toHaveLength(1)
    expect(await f.reopen().flow.resume()).toBe(false)
    expect(f.journal.record()?.abandoned).toBe(true)
    expect(f.order.indexOf('markAbandoned')).toBeLessThan(f.order.indexOf('requestFresh'))
    expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
  } finally {
    now.mockRestore()
  }
})

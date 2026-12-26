import { encodeSignedHubStatement, signHubStatement } from '@kumiai/hub-chain'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import { fromB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { recoveryFlowFixture } from './fixtures/anchored-recovery-flow.js'
import { memoryNextLineage } from './fixtures/memory-group-mls.js'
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
  const f = await recoveryFlowFixture({ distinctBranches: true })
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
    expect(f.journal.record()?.abandoned).toBe(true)
    expect(f.order.indexOf('markAbandoned')).toBeLessThan(f.order.indexOf('requestFresh'))
    expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
    const replacement = await f.makeCandidate(f.mls)
    expect(await f.flow.attempt(replacement)).toBe(true)
    expect(f.journal.record()).toBeNull()
  } finally {
    now.mockRestore()
  }
})

test('an unconfirmed candidate whose sibling won adoption is abandoned for a fresh request', async () => {
  const f = await recoveryFlowFixture({ distinctBranches: true })
  const member = f.bob.restart()
  f.setVerdict('unconfirmed')
  f.hooks.confirm = async () => {
    await f.adoptMemberCommit(member)
  }
  expect(await f.flow.attempt(f.candidate)).toBe(false)
  const child = f.candidate.record.attempt.delegated?.child
  if (child == null) throw new Error('Missing candidate child')
  const status = await f.chain.info({ chainID: f.identity.chainID, nodes: [child] })
  expect(status.nodes?.[0]?.state).toBe('dead')
  expect(f.journal.record()?.abandoned).toBe(true)
  expect(f.freshRequests).toHaveLength(1)
  expect(f.order.indexOf('markAbandoned')).toBeLessThan(f.order.indexOf('requestFresh'))
  expect(f.adopted).not.toHaveBeenCalled()
  expect(f.savedProof()).toBeNull()
})

test.each(['confirmation', 'intent'] as const)(
  'recovery preserves intervening installed progress during held %s',
  async (phase) => {
    const f = await recoveryFlowFixture({ distinctBranches: true })
    const member = f.bob.restart()
    await f.proofs.proveInstalled()
    const entered = deferred<void>()
    const release = deferred<void>()
    const confirmed = f.params.confirm
    f.params.confirm = async (params) => {
      const result = await confirmed(params)
      if (phase === 'confirmation') {
        entered.resolve()
        await release.promise
      }
      return result
    }
    if (phase === 'intent')
      f.hooks.intent = async () => {
        entered.resolve()
        await release.promise
      }
    const work = f.flow.attempt(f.candidate)
    await entered.promise
    const winning = await f.publishMemberCommit(member)
    expect(await f.walker.walk()).toBe(true)
    expect(f.applied).toEqual([winning])
    const advanced = f.mls.snapshot()
    const proof = f.savedProof()
    release.resolve()
    const result = await work.catch((error: unknown) => error)
    expect(f.adopted).not.toHaveBeenCalled()
    expect(result).toBe(false)
    expect(f.mls.snapshot()).toEqual(advanced)
    expect(f.savedProof()).toEqual(proof)
    expect(f.adopted).not.toHaveBeenCalled()
    expect(f.journal.record()?.abandoned).toBe(true)
  },
)

test.each([false, true])(
  'installed recovery replaces retained durable coverage after restart: stranded=%s',
  async (stranded) => {
    const f = await recoveryFlowFixture()
    const parent = {
      source: 'hub:recovery',
      epoch: 0,
      position: '99999999999999999999',
      authority: {
        audience: f.chain.audience ?? '',
        chainID: f.identity.chainID,
        nodeID: f.node(0),
      },
      ...(stranded ? { stranded: true as const } : {}),
    }
    await f.outbox.putCommitCursor(parent)
    const save = f.save.getMockImplementation()
    f.save.mockImplementationOnce(async (value) => {
      await save?.(value)
      throw new Error('Stopped after child proof')
    })
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Stopped after child proof')
    expect(await f.outbox.getCommitCursor()).toEqual(parent)
    await f.flow.drained()
    const reopened = f.reopen()
    expect(reopened.outbox).toBe(f.outbox)
    expect(await reopened.flow.resume()).toBe(true)
    expect(await f.outbox.getCommitCursor()).toEqual({
      source: 'hub:recovery',
      epoch: 1,
      position: null,
      authority: {
        audience: f.chain.audience ?? '',
        chainID: f.identity.chainID,
        nodeID: f.node(1),
      },
    })
    const next = await f.publishMemberCommit()
    expect(await reopened.walker.walk()).toBe(true)
    expect(reopened.applied).toEqual([next])
    expect(reopened.mls.epoch()).toBe(2)
  },
)

test.each([false, true])(
  'expired live recovery resolves uncertain abandonment before replacement: landed=%s',
  async (landed) => {
    const f = await recoveryFlowFixture({ distinctBranches: true })
    f.setVerdict('unconfirmed')
    expect(await f.flow.attempt(f.candidate)).toBe(false)
    await f.journal.putIntent(
      encodeOwedIntent({
        owed: ['already-owed'],
        awaitingBootstrap: {
          publishID: f.candidate.record.publishID,
          attemptID: 'attempt',
          trigger: 'consumer',
          entries: ['retained'],
        },
      }),
    )
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000)
    try {
      f.journal.crashAt({ method: 'markAbandoned', applied: landed })
      await expect(f.flow.resume()).rejects.toThrow('crashed')
      expect(f.freshRequests).toEqual([])
      expect(f.adopted).not.toHaveBeenCalled()
      expect(decodeOwedIntent(f.journal.intent() ?? new Uint8Array())).toMatchObject({
        inFlight: ['retained'],
        awaitingBootstrap: null,
      })
      f.journal.revive()
      expect(await f.flow.resume()).toBe(false)
      expect(f.journal.record()?.abandoned).toBe(true)
      expect(f.freshRequests).toHaveLength(1)
      const replacement = await f.makeCandidate(f.mls)
      f.setVerdict('confirmed')
      expect(await f.flow.attempt(replacement)).toBe(true)
    } finally {
      now.mockRestore()
    }
  },
)

test('abandoning a recovery forgets the ones abandoned before it', async () => {
  const f = await recoveryFlowFixture({ distinctBranches: true })
  f.setVerdict('policy')
  expect(await f.flow.attempt(f.candidate)).toBe(false)
  const first = f.journal.record()?.position
  expect(await f.journal.abandoned()).toMatchObject([{ position: first }])
  f.journal.crashAt({ method: 'forgetAbandonedBefore', applied: false })
  expect(await f.flow.attempt(await f.makeCandidate(f.mls))).toBe(false)
  f.journal.revive()
  expect(await f.journal.abandoned()).toHaveLength(2)
  expect(await f.flow.attempt(await f.makeCandidate(f.mls))).toBe(false)
  const last = f.journal.record()?.position
  expect(last).not.toBe(first)
  expect(await f.journal.abandoned()).toMatchObject([{ position: last }])
})

test('an accepted refused recovery leaves a distinct same-epoch sibling available over the wire', async () => {
  const f = await recoveryFlowFixture({ distinctBranches: true })
  await f.proofs.proveInstalled()
  const retained = f.savedProof()
  const before = f.order.filter((value) => value === 'prove').length
  const judge = vi.spyOn(f.candidate.pending, 'judgeVerdict')
  f.setVerdict('policy')
  expect(await f.flow.attempt(f.candidate)).toBe(false)
  const refused = f.journal.record()
  expect(refused?.position).not.toBeNull()
  expect(refused?.abandoned).toBe(true)
  expect(f.published).toHaveLength(1)
  expect(judge).toHaveBeenCalled()
  for (const result of judge.mock.results) await expect(result.value).resolves.toBe('authoritative')
  expect(f.order.filter((value) => value === 'prove')).toHaveLength(before)
  expect(f.savedProof()).toEqual(retained)
  expect(f.adopted).not.toHaveBeenCalled()
  const winnerPosition = await f.publishMemberCommit()
  const winner = f.node(1)
  const candidate = f.candidate.record.attempt.delegated?.child
  expect(winner).not.toBe(candidate)
  const fetch = vi.spyOn(f.params.mux, 'fetchTopic')
  expect(await f.walker.walk()).toBe(true)
  expect(f.applied).toEqual([winnerPosition])
  expect(f.savedProof()?.nodeID).toBe(winner)
  const status = await f.chain.info({ chainID: f.identity.chainID, nodes: [f.node(0), winner] })
  expect(status.nodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ nodeID: f.node(0), state: 'superseded', adoptedChild: winner }),
      expect.objectContaining({ nodeID: winner, state: 'live' }),
    ]),
  )
  expect(
    (await f.chain.info({ chainID: f.identity.chainID, nodes: [candidate ?? ''] })).nodes,
  ).toEqual([expect.objectContaining({ nodeID: candidate, state: 'dead' })])
  expect(fetch.mock.calls.map(([request]) => request)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ node: f.node(0), requireBound: f.identity.chainID, bound: true }),
      expect.objectContaining({ node: winner, requireBound: f.identity.chainID, bound: true }),
    ]),
  )
  const next = await f.publishMemberCommit()
  expect(await f.walker.walk()).toBe(true)
  expect(f.applied).toEqual([winnerPosition, next])
})

test.each([false, true])(
  'an own recovery that was not installed stops the walk once the group adopted it: %s',
  async (isAdopted) => {
    const f = await recoveryFlowFixture({ distinctBranches: true })
    await f.proofs.proveInstalled()
    const { lineage } = f.mls.snapshot()
    f.setVerdict('policy')
    expect(await f.flow.attempt(f.candidate)).toBe(false)
    const before = await f.outbox.getCommitCursor()
    if (!isAdopted) {
      expect(await f.walker.walk()).toBe(false)
      expect(f.walker.isStranded()).toBe(false)
      expect((await f.outbox.getCommitCursor())?.position ?? null).toBe(before?.position ?? null)
      return
    }
    await f.witnessProve(0, lineage)
    await f.witnessProve(1, memoryNextLineage(lineage, f.candidate.pending.commit))
    await expect(f.walker.walk()).rejects.toThrow('Anchored commit refused: invalid')
    expect(f.walker.isStranded()).toBe(true)
    expect(f.mls.epoch()).toBe(0)
  },
)

test('recovery detects a different installed identity at the same epoch', async () => {
  const f = await recoveryFlowFixture({ localEpoch: 1 })
  const other = await f.makeCandidate(f.mls)
  const entered = deferred<void>()
  const release = deferred<void>()
  f.hooks.intent = async () => {
    entered.resolve()
    await release.promise
  }
  const work = f.flow.attempt(f.candidate)
  await entered.promise
  await other.pending.onAccepted()
  const installed = f.mls.snapshot()
  expect(installed.epoch).toBe(1)
  release.resolve()
  expect(await work).toBe(false)
  expect(f.adopted).not.toHaveBeenCalled()
  expect(f.mls.snapshot()).toEqual(installed)
  expect(f.journal.record()?.abandoned).toBe(true)
})

test('recovery replaces an empty cursor left by another node at the same epoch', async () => {
  const f = await recoveryFlowFixture()
  const authority = { audience: f.chain.audience ?? '', chainID: f.identity.chainID }
  const cursor = { source: 'hub:recovery', epoch: 1, position: null }
  await f.outbox.putCommitCursor({ ...cursor, authority: { ...authority, nodeID: f.node(2) } })
  expect(await f.flow.attempt(f.candidate)).toBe(true)
  expect(await f.outbox.getCommitCursor()).toEqual({
    ...cursor,
    authority: { ...authority, nodeID: f.node(1) },
  })
})

test.each([false, true])(
  'recovery resolves uncertain child cursor persistence before building: landed=%s',
  async (landed) => {
    const f = await recoveryFlowFixture()
    const put = vi.mocked(f.outbox.putCommitCursor).getMockImplementation()
    const write = vi.spyOn(f.outbox, 'putCommitCursor').mockImplementationOnce(async (value) => {
      if (landed) await put?.(value)
      throw new Error('Uncertain child cursor')
    })
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Uncertain child cursor')
    expect(f.order).not.toContain('build')
    expect(f.journal.record()).not.toBeNull()
    vi.spyOn(f.outbox, 'getCommitCursor').mockRejectedValueOnce(new Error('Cursor unavailable'))
    await expect(f.flow.resume()).rejects.toThrow('Cursor unavailable')
    expect(f.order).not.toContain('build')
    expect(f.journal.record()).not.toBeNull()
    expect(await f.flow.resume()).toBe(true)
    expect(write).toHaveBeenCalledTimes(landed ? 1 : 2)
    expect(f.order).toContain('build')
    expect(f.journal.record()).toBeNull()
    const next = await f.publishMemberCommit()
    expect(await f.walker.walk()).toBe(true)
    expect(f.applied).toEqual([next])
  },
)

test('recovery adoption waits for an in-flight walker advance', async () => {
  const f = await recoveryFlowFixture({ distinctBranches: true })
  const member = f.bob.restart()
  await f.proofs.proveInstalled()
  const intentEntered = deferred<void>()
  const intentRelease = deferred<void>()
  f.hooks.intent = async () => {
    intentEntered.resolve()
    await intentRelease.promise
  }
  const work = f.flow.attempt(f.candidate)
  await intentEntered.promise
  const winner = await f.publishMemberCommit(member)
  const applying = deferred<void>()
  const applyRelease = deferred<void>()
  f.hooks.apply = async () => {
    applying.resolve()
    await applyRelease.promise
  }
  const walking = f.walker.walk()
  await applying.promise
  const queued = deferred<void>()
  const adopt = f.walker.adoptRecovery
  vi.spyOn(f.walker, 'adoptRecovery').mockImplementation((operation) => {
    queued.resolve()
    return adopt(operation)
  })
  intentRelease.resolve()
  await queued.promise
  expect(f.adopted).not.toHaveBeenCalled()
  applyRelease.resolve()
  expect(await walking).toBe(true)
  const installed = f.mls.snapshot()
  expect(await work).toBe(false)
  expect(f.adopted).not.toHaveBeenCalled()
  expect(f.applied).toEqual([winner])
  expect(f.mls.snapshot()).toEqual(installed)
})

test.each([false, true])(
  'an install found at a later epoch is closed: restart %s',
  async (restart) => {
    const f = await recoveryFlowFixture()
    f.hooks.prepare = async () => {
      throw new Error('stopped after install')
    }
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('stopped after install')
    f.hooks.prepare = async () => {}
    const current = restart ? f.reopen() : f
    current.params.isAnchorRecoveryNeeded = () => true
    vi.spyOn(current.mls, 'recoveryInstallState').mockResolvedValue({ kind: 'overtaken' })
    const position = await current.proofs.position()
    vi.spyOn(current.proofs, 'position').mockResolvedValue({
      ...position,
      epoch: position.epoch + 1,
    })
    const replaced = vi.spyOn(current.walker, 'replaceAfterRecovery').mockResolvedValue(undefined)
    const before = f.order.length
    expect(await current.flow.resume()).toBe(false)
    expect(replaced).toHaveBeenCalledWith({ ...position, epoch: position.epoch + 1 })
    expect(f.journal.record()).toBeNull()
    expect(await f.journal.abandoned()).toEqual([])
    expect(f.order.slice(before)).not.toContain('prove')
    expect(f.freshRequests).toHaveLength(1)
  },
)

test('an uncertain absence after restart preserves the need for an anchor recovery', async () => {
  const f = await recoveryFlowFixture()
  f.hooks.prepare = async () => {
    throw new Error('Stopped after install')
  }
  await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Stopped after install')
  f.hooks.prepare = async () => {}
  const current = f.reopen()
  vi.spyOn(current.mls, 'recoveryInstallState').mockResolvedValue({
    kind: 'absent',
    isCertain: false,
  })
  const reconcile = vi.spyOn(current.params, 'reconcileIntent')
  expect(await current.flow.resume()).toBe(false)
  expect(reconcile).toHaveBeenCalled()
  expect(f.journal.record()).toBeNull()
  expect(await f.journal.abandoned()).toEqual([])
  expect(f.freshRequests).toHaveLength(1)
  expect(f.savedSlot().pending).toMatchObject({ recovery: true })
  expect(f.reopen().params.isAnchorRecoveryNeeded()).toBe(true)
})

test('an interrupted confirmation abandons its discarded candidate before another request', async () => {
  const f = await recoveryFlowFixture()
  f.params.confirm = async () => ({ kind: 'unconfirmed', advisory: [], interrupted: true })
  const discard = vi.spyOn(f.candidate.pending, 'onDiscarded')
  expect(await f.flow.attempt(f.candidate)).toBe(false)
  expect(f.journal.record()?.abandoned).toBe(true)
  expect(discard).toHaveBeenCalledTimes(1)
  expect(f.freshRequests).toHaveLength(1)
  expect(f.order.indexOf('markAbandoned')).toBeLessThan(f.order.indexOf('requestFresh'))
  expect(f.adopted).not.toHaveBeenCalled()
})

test.each([false, true])(
  'an uncertain install keeps its journal until the anchor requirement is stored: applied %s',
  async (applied) => {
    const f = await recoveryFlowFixture()
    f.hooks.prepare = async () => {
      throw new Error('Stopped after install')
    }
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Stopped after install')
    f.hooks.prepare = async () => {}
    const current = f.reopen()
    vi.spyOn(current.mls, 'recoveryInstallState').mockResolvedValue({
      kind: 'absent',
      isCertain: false,
    })
    const requireAnchor = current.params.requireAnchorRecovery
    current.params.requireAnchorRecovery = async (record) => {
      if (applied) await requireAnchor(record)
      throw new Error('Anchor requirement unavailable')
    }
    await expect(current.flow.resume()).rejects.toThrow('Anchor requirement unavailable')
    expect(f.journal.record()).not.toBeNull()
    expect(f.freshRequests).toHaveLength(0)
    current.params.requireAnchorRecovery = requireAnchor
    expect(await current.flow.resume()).toBe(false)
    expect(f.savedSlot().pending).toMatchObject({ recovery: true })
    expect(f.journal.record()).toBeNull()
  },
)

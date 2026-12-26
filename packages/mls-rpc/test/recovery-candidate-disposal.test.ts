import {
  RecoveryAuthorityLostError,
  type RecoveryPolicy,
  type RecoverySigner,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import { createRecoveryOutcomeWorld } from './fixtures/recovery-outcome.js'

const worlds: Array<Awaited<ReturnType<typeof createRecoveryOutcomeWorld>>> = []
async function setup(options?: Parameters<typeof createRecoveryOutcomeWorld>[0]) {
  const s = await createRecoveryOutcomeWorld(options)
  worlds.push(s)
  return s
}
afterEach(async () => {
  for (const s of worlds.splice(0)) await s.close()
})
const failure = new Error('Temporary failure')
const allow = (
  assertCurrent: (tx: MemoryScope, signers: Array<RecoverySigner>) => Promise<void>,
): RecoveryPolicy<MemoryScope> => ({
  openCandidate: async () => ({ isSignerAllowed: async () => true, assertCurrent }),
})

for (const stage of ['openCandidate', 'isSignerAllowed'] as const)
  test(`disposal during ${stage} makes the verdict advisory`, async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const hold = async () => {
      entered.resolve()
      await resume.promise
    }
    const assertCurrent = vi.fn(async () => {})
    const s = await setup({
      policy: {
        openCandidate: async () => {
          if (stage === 'openCandidate') await hold()
          return {
            isSignerAllowed: async () => {
              if (stage === 'isSignerAllowed') await hold()
              return true
            },
            assertCurrent,
          }
        },
      },
    })
    const pending = await s.candidate()
    const judging = pending.judgeVerdict(await s.verdict(pending))
    await entered.promise
    pending.onDiscarded?.()
    resume.resolve()
    expect(await judging).toBe('advisory')
    await expect(pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_CANDIDATE_DISPOSED',
    })
    await s.access.replace({ next: pending.group, guard: async () => {} })
    expect(assertCurrent).not.toHaveBeenCalled()
  })

for (const stage of ['guard', 'host'] as const)
  test(`disposal during the ${stage} wins before the candidate precondition`, async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const hold = async () => {
      entered.resolve()
      await resume.promise
    }
    const assertCurrent = vi.fn(async () => {})
    const s = await setup({
      policy: allow(assertCurrent),
      host: async () => {
        if (stage === 'host') await hold()
        return true
      },
      wrap: (access) => ({
        ...access,
        replace: (params) =>
          access.replace({
            ...params,
            guard: async (live) => {
              await params.guard(live)
              if (stage === 'guard') await hold()
            },
          }),
      }),
    })
    const pending = await s.candidate()
    await pending.judgeVerdict(await s.verdict(pending))
    const accepting = pending.onAccepted()
    const result = expect(accepting).rejects.toMatchObject({
      reason: 'RECOVERY_CANDIDATE_DISPOSED',
    })
    await entered.promise
    pending.onDiscarded?.()
    resume.resolve()
    await result
    expect(assertCurrent).not.toHaveBeenCalled()
  })

for (const outcome of ['passes', 'temporary', 'final'] as const)
  test(`disposal during assertCurrent which ${outcome}`, async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const refusal = new RecoveryAuthorityLostError('Authority ended')
    const assertCurrent = vi.fn(async () => {
      entered.resolve()
      await resume.promise
      if (outcome === 'temporary') throw failure
      if (outcome === 'final') throw refusal
    })
    const s = await setup({ policy: allow(assertCurrent) })
    const pending = await s.candidate()
    await pending.judgeVerdict(await s.verdict(pending))
    const accepting = pending.onAccepted()
    const expected =
      outcome === 'passes'
        ? expect(accepting).resolves.toBeUndefined()
        : expect(accepting).rejects.toMatchObject({
            reason:
              outcome === 'final' ? 'RECOVERY_CANDIDATE_REFUSED' : 'RECOVERY_CANDIDATE_DISPOSED',
          })
    await entered.promise
    pending.onDiscarded?.()
    resume.resolve()
    await expected
    if (outcome === 'final') await expect(pending.onAccepted()).rejects.toBe(refusal)
    await s.access.replace({ next: pending.group, guard: async () => {} })
    expect(assertCurrent).toHaveBeenCalledTimes(1)
  })

test('disposal during the transaction write still installs', async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const assertCurrent = vi.fn(async () => {})
  const s = await setup({ policy: allow(assertCurrent) })
  const pending = await s.candidate()
  await pending.judgeVerdict(await s.verdict(pending))
  const stop = s.bobMember.store.intercept('save', (save, scope) => async (input) => {
    const result = await save(input)
    if (scope !== s.scopes.base) {
      entered.resolve()
      await resume.promise
    }
    return result
  })
  const accepting = pending.onAccepted()
  await entered.promise
  pending.onDiscarded?.()
  resume.resolve()
  await accepting
  stop()
  await s.access.replace({ next: pending.group, guard: async () => {} })
  expect(assertCurrent).toHaveBeenCalledTimes(1)
})

test.each(['applied', 'rolled back', 'refused', 'unreadable'] as const)(
  'disposal during an outcome read: %s',
  async (outcome) => {
    const refusal = new RecoveryAuthorityLostError('Ended')
    const assertCurrent = vi.fn(async () => {
      if (outcome === 'refused') throw refusal
    })
    const s = await setup({ policy: allow(assertCurrent) })
    const pending = await s.candidate()
    await pending.judgeVerdict(await s.verdict(pending))
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const read = s.access.readCommitted?.bind(s.access)
    if (read == null) throw new Error('Missing reader')
    vi.spyOn(s.access, 'readCommitted').mockImplementationOnce(async (fn) => {
      entered.resolve()
      await resume.promise
      if (outcome === 'unreadable') throw failure
      return read(fn)
    })
    if (outcome !== 'refused')
      s.failCommit(outcome === 'rolled back' ? 'rolled back' : 'applied', failure)
    const accepting = pending.onAccepted()
    const expected =
      outcome === 'applied'
        ? expect(accepting).resolves.toBeUndefined()
        : expect(accepting).rejects.toMatchObject({
            reason:
              outcome === 'refused'
                ? 'RECOVERY_CANDIDATE_REFUSED'
                : outcome === 'unreadable'
                  ? 'RECOVERY_INSTALL_UNRESOLVED'
                  : 'RECOVERY_CANDIDATE_DISPOSED',
          })
    await entered.promise
    pending.onDiscarded?.()
    resume.resolve()
    await expected
    if (outcome !== 'refused') expect(s.faultReached()).toBe(true)
    if (outcome === 'unreadable') {
      await expect(
        s.access.replace({ next: pending.group, guard: async () => {} }),
      ).rejects.toMatchObject({ reason: 'RECOVERY_CANDIDATE_DISPOSED' })
      await pending.onAccepted()
    }
    if (outcome === 'refused') await expect(pending.onAccepted()).rejects.toBe(refusal)
    await s.access.replace({ next: pending.group, guard: async () => {} })
    expect(assertCurrent).toHaveBeenCalledTimes(1)
  },
)

test('a precondition captured by another caller observes disposal', async () => {
  const s = await setup({ policy: allow(async () => {}) })
  const pending = await s.candidate()
  await pending.judgeVerdict(await s.verdict(pending))
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const replacing = s.access.replace({
    next: pending.group,
    guard: async () => {
      entered.resolve()
      await resume.promise
    },
  })
  const result = expect(replacing).rejects.toMatchObject({ reason: 'RECOVERY_CANDIDATE_DISPOSED' })
  await entered.promise
  pending.onDiscarded?.()
  resume.resolve()
  await result
})

test('disposal before a captured precondition keeps its attempt metadata', async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const reading = Promise.withResolvers<void>()
  const resumeRead = Promise.withResolvers<void>()
  const assertCurrent = vi.fn(async () => {})
  const s = await setup({
    policy: allow(assertCurrent),
    wrap: (access) => ({
      ...access,
      replace: (params) =>
        access.replace({
          ...params,
          guard: async (held) => {
            await params.guard(held)
            entered.resolve()
            await resume.promise
          },
        }),
    }),
  })
  const pending = await s.candidate()
  await pending.judgeVerdict(await s.verdict(pending))
  const read = s.access.readCommitted?.bind(s.access)
  if (read == null) throw new Error('Missing reader')
  vi.spyOn(s.access, 'readCommitted').mockImplementationOnce(async (fn) => {
    reading.resolve()
    await resumeRead.promise
    return read(fn)
  })
  const accepting = pending.onAccepted()
  const result = expect(accepting).resolves.toBeUndefined()
  await entered.promise
  pending.onDiscarded?.()
  resume.resolve()
  await reading.promise
  await s
    .otherRegistry()
    .replaceHandle({ groupID: s.groupID, handle: pending.group.clone(), scope: s.scopes.base })
  resumeRead.resolve()
  await result
  expect(assertCurrent).not.toHaveBeenCalled()
  await pending.onAccepted()
})

test('discarding while a wrapper waits before replace cannot install the candidate', async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const assertCurrent = vi.fn(async () => {
    throw new RecoveryAuthorityLostError('Ended')
  })
  const s = await setup({
    policy: allow(assertCurrent),
    wrap: (access) => ({
      ...access,
      replace: async (params) => {
        entered.resolve()
        await resume.promise
        return access.replace(params)
      },
    }),
  })
  const pending = await s.candidate()
  await pending.judgeVerdict(await s.verdict(pending))
  const epoch = await s.requester.readEpoch()
  const accepting = pending.onAccepted()
  const result = expect(accepting).rejects.toMatchObject({ reason: 'RECOVERY_CANDIDATE_DISPOSED' })
  await entered.promise
  pending.onDiscarded()
  resume.resolve()
  await result
  expect(await s.requester.readEpoch()).toBe(epoch)
  expect(await s.access.readCommitted?.((held) => held.recoveryReceipts)).toEqual([])
  expect(assertCurrent).not.toHaveBeenCalled()
})

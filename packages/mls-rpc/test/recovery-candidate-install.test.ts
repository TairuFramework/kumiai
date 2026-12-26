import { RecoveryAuthorityLostError, type RecoverySigner } from '@kumiai/mls-rpc'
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
) => ({ openCandidate: async () => ({ isSignerAllowed: async () => true, assertCurrent }) })
async function confirmed(s: Awaited<ReturnType<typeof setup>>) {
  const pending = await s.candidate()
  expect(await pending.judgeVerdict(await s.verdict(pending))).toBe('authoritative')
  return pending
}

test('the install checks the counted signers in its own transaction', async () => {
  const assertCurrent = vi.fn(async (tx: MemoryScope, signers: Array<RecoverySigner>) => {
    expect(tx.kind).toBe('transaction')
    expect(signers).toHaveLength(1)
    expect(signers[0]?.did).toBe(s.alice.id)
  })
  const s = await setup({ policy: allow(assertCurrent) })
  const pending = await confirmed(s)
  await pending.onAccepted()
  await pending.onAccepted()
  expect(assertCurrent).toHaveBeenCalledTimes(1)
})

test('without a counted signer the refusal is final', async () => {
  const assertCurrent = vi.fn(async () => {})
  const s = await setup({ policy: allow(assertCurrent) })
  const pending = await s.candidate()
  const error = await pending.onAccepted().catch((error: unknown) => error)
  expect(error).toMatchObject({ reason: 'RECOVERY_CANDIDATE_REFUSED' })
  await expect(pending.onAccepted()).rejects.toBe(error)
  expect(assertCurrent).not.toHaveBeenCalled()
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test('a temporary failure is retried with the same signers and without a new verdict', async () => {
  const observed: Array<Array<RecoverySigner>> = []
  const assertCurrent = vi.fn(async (_tx: MemoryScope, signers: Array<RecoverySigner>) => {
    observed.push(structuredClone(signers))
    signers[0]?.binding?.leafKey.fill(0)
    signers.length = 0
    if (observed.length === 1) throw failure
  })
  const s = await setup({ policy: allow(assertCurrent) })
  const pending = await confirmed(s)
  await expect(pending.onAccepted()).rejects.toBe(failure)
  await pending.onAccepted()
  expect(observed[0]).toEqual(observed[1])
  expect(observed[0]?.[0]?.binding?.leafKey.some((byte) => byte !== 0)).toBe(true)
})

test.each([false, true])('a final refusal is kept when wrapped: %s', async (wrapped) => {
  const refusal = new RecoveryAuthorityLostError('Authority ended', { cause: failure })
  const assertCurrent = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue(undefined)
  const s = await setup({ policy: allow(assertCurrent) })
  if (wrapped)
    s.replace.mockImplementation(async (params) => {
      try {
        await s.replaceOriginal(params)
      } catch (cause) {
        throw new Error('Wrapped', { cause })
      }
    })
  const pending = await confirmed(s)
  await expect(Promise.all([pending.onAccepted(), pending.onAccepted()])).rejects.toBe(refusal)
  await expect(pending.onAccepted()).rejects.toBe(refusal)
  expect(assertCurrent).toHaveBeenCalledTimes(1)
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test.each(['applied', 'rolled back'] as const)(
  'an unknown policy install outcome: %s',
  async (fault) => {
    const assertCurrent = vi.fn(async () => {})
    const s = await setup({ policy: allow(assertCurrent) })
    const pending = await confirmed(s)
    s.failCommit(fault, failure)
    if (fault === 'applied') await pending.onAccepted()
    else {
      await expect(pending.onAccepted()).rejects.toBe(failure)
      await pending.onAccepted()
    }
    expect(s.faultReached()).toBe(true)
    expect(assertCurrent).toHaveBeenCalledTimes(fault === 'applied' ? 1 : 2)
  },
)

test.each(['commit', 'recovery'] as const)(
  'an installed candidate is not checked after a later %s',
  async (kind) => {
    const assertCurrent = vi.fn(async () => {})
    const s = await setup({ policy: allow(assertCurrent) })
    const pending = await confirmed(s)
    let stop = () => {}
    s.replace.mockImplementationOnce(async (input) => {
      try {
        await s.replaceOriginal(input)
      } finally {
        stop = s.unreadable()
      }
    })
    s.failCommit('applied', failure)
    await expect(pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_INSTALL_UNRESOLVED',
      cause: failure,
    })
    expect(s.faultReached()).toBe(true)
    stop()
    await s.responder.processCommit({ commit: pending.commit, context: {} })
    if (kind === 'commit') {
      await s.requester.bootstrapLedger(await s.responder.getLedger())
      await s.process(s.registry, (await s.invite()).commitMessage)
    } else {
      const other = await s.candidate()
      await s.access.replace({ next: other.group.clone(), guard: async () => {} })
    }
    const count = s.replace.mock.calls.length
    await pending.onAccepted()
    expect(s.replace).toHaveBeenCalledTimes(count)
    expect(assertCurrent).toHaveBeenCalledTimes(1)
  },
)

test('a refusal with an unreadable outcome is applied before anything else', async () => {
  const refusal = new RecoveryAuthorityLostError('Ended')
  const assertCurrent = vi.fn(async () => {
    throw refusal
  })
  const s = await setup({ policy: allow(assertCurrent) })
  const pending = await confirmed(s)
  let stop = () => {}
  s.replace.mockImplementationOnce(async (input) => {
    try {
      await s.replaceOriginal(input)
    } finally {
      stop = s.unreadable()
    }
  })
  await expect(pending.onAccepted()).rejects.toMatchObject({
    reason: 'RECOVERY_INSTALL_UNRESOLVED',
    cause: refusal,
  })
  pending.onDiscarded?.()
  stop()
  const count = s.replace.mock.calls.length
  const results = await Promise.allSettled([
    pending.onAccepted(),
    pending.onAccepted(),
    pending.onAccepted(),
  ])
  for (const result of results) expect(result).toEqual({ status: 'rejected', reason: refusal })
  expect(s.replace).toHaveBeenCalledTimes(count)
  expect(assertCurrent).toHaveBeenCalledTimes(1)
})

test.each(['success', 'applied', 'delayed', 'second attempt'] as const)(
  'a skipped precondition is reported: %s',
  async (fault) => {
    const assertCurrent = vi.fn(async () => {
      if (fault === 'second attempt') throw failure
    })
    let skip = fault !== 'second attempt'
    const s = await setup({
      policy: allow(assertCurrent),
      wrap: (access) => ({
        ...access,
        withPrecondition: (next, check) =>
          access.withPrecondition?.(next, async (tx, handle) =>
            skip ? true : check(tx, handle),
          ) ?? (() => {}),
      }),
    })
    const pending = await confirmed(s)
    if (fault === 'second attempt') {
      await expect(pending.onAccepted()).rejects.toBe(failure)
      skip = true
    }
    let stop = () => {}
    if (fault === 'applied' || fault === 'delayed') {
      s.failCommit('applied', failure)
      if (fault === 'delayed')
        s.replace.mockImplementationOnce(async (input) => {
          try {
            await s.replaceOriginal(input)
          } finally {
            stop = s.unreadable()
          }
        })
    }
    if (fault === 'delayed') {
      await expect(pending.onAccepted()).rejects.toMatchObject({
        reason: 'RECOVERY_INSTALL_UNRESOLVED',
      })
      stop()
    }
    const results = await Promise.allSettled([pending.onAccepted(), pending.onAccepted()])
    for (const result of results)
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { reason: 'RECOVERY_PRECONDITION_SKIPPED' },
      })
    await pending.onAccepted()
    expect(s.replace).toHaveBeenCalledTimes(fault === 'second attempt' ? 2 : 1)
    if (fault === 'applied' || fault === 'delayed') expect(s.faultReached()).toBe(true)
  },
)

test.each([false, true])(
  'only authorizeRequester keeps acceptance counts: simple %s',
  async (simple) => {
    const counts: Array<{ reads: number; replaces: number }> = []
    for (const policy of [undefined, { authorizeRequester: async () => true }]) {
      const s = await setup({ ...(simple ? { simple: true } : {}), policy })
      const pending = await s.candidate()
      const read = s.access.readCommitted == null ? undefined : vi.spyOn(s.access, 'readCommitted')
      s.replace.mockRejectedValueOnce(failure)
      await expect(pending.onAccepted()).rejects.toBe(failure)
      await pending.onAccepted()
      counts.push({ reads: read?.mock.calls.length ?? 0, replaces: s.replace.mock.calls.length })
    }
    expect(counts[0]).toEqual(counts[1])
  },
)

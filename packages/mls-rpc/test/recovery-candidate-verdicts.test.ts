import {
  type CandidateAuthority,
  createGroupMLS,
  createRegistryHandleAccess,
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
const authority = (): CandidateAuthority<MemoryScope> => ({
  isSignerAllowed: async () => true,
  assertCurrent: async () => {},
})

test.each(['withPrecondition', 'settlesReplace', 'readCommitted'] as const)(
  'an access without %s refuses the policy at creation',
  async (capability) => {
    const s = await setup()
    const member = s.group.real.members[0]
    if (member == null) throw new Error('Missing requester')
    const access = { ...s.access, [capability]: undefined }
    const openCandidate = vi.fn(async () => authority())
    const params = { access, identity: member.identity, entrySlot: member.slot }
    expect(() => createGroupMLS({ ...params, recoveryPolicy: { openCandidate } })).toThrow(
      expect.objectContaining({ reason: 'RECOVERY_POLICY_UNSUPPORTED' }),
    )
    expect(openCandidate).not.toHaveBeenCalled()
    expect(() => createGroupMLS(params)).not.toThrow()
    expect(() =>
      createGroupMLS({ ...params, recoveryPolicy: { authorizeRequester: async () => true } }),
    ).not.toThrow()
  },
)

test('an access bound to an outer transaction refuses the policy', async () => {
  const s = await setup()
  await s.scopes.withTransaction(s.scopes.base, async (tx) => {
    const member = s.group.real.members[0]
    if (member == null) throw new Error('Missing requester')
    const access = createRegistryHandleAccess({
      registry: s.registry,
      groupID: s.groupID,
      scope: tx,
      initialEpoch: 1,
    })
    expect(() =>
      createGroupMLS({
        access,
        identity: member.identity,
        entrySlot: member.slot,
        recoveryPolicy: { openCandidate: async () => authority() },
      }),
    ).toThrow(expect.objectContaining({ reason: 'RECOVERY_POLICY_UNSUPPORTED' }))
  })
})

test('null first, an authority later', async () => {
  const openCandidate = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(authority())
  const s = await setup({ policy: { openCandidate } })
  const pending = await s.candidate()
  const verdict = await s.verdict(pending)
  expect(await pending.judgeVerdict(verdict)).toBe('advisory')
  expect(await pending.judgeVerdict(verdict)).toBe('authoritative')
  expect(openCandidate).toHaveBeenCalledTimes(2)
})

test.each(['open', 'signer'] as const)(
  'a throw from the %s callback is advisory',
  async (callback) => {
    const allowed = vi
      .fn()
      .mockRejectedValueOnce(new Error('Signer failed'))
      .mockResolvedValue(true)
    const openCandidate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Open failed'))
      .mockResolvedValue({ ...authority(), isSignerAllowed: allowed })
    if (callback === 'signer')
      openCandidate.mockReset().mockResolvedValue({ ...authority(), isSignerAllowed: allowed })
    const s = await setup({ policy: { openCandidate } })
    const pending = await s.candidate()
    const verdict = await s.verdict(pending)
    expect(await pending.judgeVerdict(verdict)).toBe('advisory')
    if (callback === 'open') expect(await pending.judgeVerdict(verdict)).toBe('advisory')
    expect(await pending.judgeVerdict(verdict)).toBe('authoritative')
  },
)

test('verdicts that arrive together open one authority', async () => {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const openCandidate = vi.fn(async () => {
    entered.resolve()
    await resume.promise
    return authority()
  })
  const s = await setup({ policy: { openCandidate } })
  const pending = await s.candidate()
  const verdict = await s.verdict(pending)
  const first = pending.judgeVerdict(verdict)
  const second = pending.judgeVerdict(verdict)
  await entered.promise
  expect(openCandidate).toHaveBeenCalledTimes(1)
  resume.resolve()
  expect(await Promise.all([first, second])).toEqual(['authoritative', 'authoritative'])
})

test.each(['confirmed', 'refused', 'superseded'] as const)(
  'a refused signer cannot count for %s',
  async (kind) => {
    const assertCurrent = vi.fn(async () => {})
    const isSignerAllowed = vi.fn(async () => false)
    const s = await setup({
      policy: { openCandidate: async () => ({ isSignerAllowed, assertCurrent }) },
    })
    const pending = await s.candidate()
    const opened = await s.verdict(pending)
    const verdict =
      kind === 'confirmed'
        ? opened.verdict
        : kind === 'refused'
          ? { ...opened.verdict, verdict: kind, reason: 'policy' as const }
          : { ...opened.verdict, verdict: kind }
    expect(await pending.judgeVerdict({ signer: opened.signer, verdict })).toBe('advisory')
    await expect(pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_CANDIDATE_REFUSED',
    })
    expect(isSignerAllowed).toHaveBeenCalledTimes(1)
    expect(assertCurrent).not.toHaveBeenCalled()
  },
)

test('the policy cannot raise a verdict', async () => {
  const openCandidate = vi.fn(async () => authority())
  const s = await setup({ policy: { openCandidate } })
  const pending = await s.candidate()
  const opened = await s.verdict(pending)
  expect(
    await pending.judgeVerdict({
      ...opened,
      verdict: { ...opened.verdict, commitDigest: 'another' },
    }),
  ).toBe('advisory')
  expect(openCandidate).not.toHaveBeenCalled()
})

test('callbacks get copies and a signer counts once', async () => {
  const observed: Array<RecoverySigner> = []
  const assertCurrent = vi.fn(async (_tx: MemoryScope, signers: Array<RecoverySigner>) => {
    observed.push(...structuredClone(signers))
    signers.length = 0
  })
  let original: RecoverySigner | undefined
  const isSignerAllowed = vi.fn(async (signer: RecoverySigner) => {
    if (original == null) original = structuredClone(signer)
    else expect(signer).toEqual(original)
    signer.did = 'changed'
    signer.binding?.leafKey.fill(0)
    return true
  })
  const s = await setup({
    policy: {
      openCandidate: async ({ group }) => {
        group.epoch = -1
        return { isSignerAllowed, assertCurrent }
      },
    },
  })
  const pending = await s.candidate()
  const opened = await s.verdict(pending)
  await pending.judgeVerdict(opened)
  await pending.judgeVerdict(opened)
  await pending.onAccepted()
  expect(observed).toEqual([original])
  expect(original?.binding?.leafKey.some((byte) => byte !== 0)).toBe(true)
  expect(await pending.judgeVerdict(opened)).toBe('advisory')
})

test.each(['refused', 'superseded'] as const)(
  'an allowed %s verdict does not count as a confirmation',
  async (kind) => {
    const assertCurrent = vi.fn(async () => {})
    const isSignerAllowed = vi.fn(async () => true)
    const s = await setup({
      policy: { openCandidate: async () => ({ isSignerAllowed, assertCurrent }) },
    })
    const pending = await s.candidate()
    const opened = await s.verdict(pending)
    const verdict =
      kind === 'refused'
        ? { ...opened.verdict, verdict: kind, reason: 'policy' as const }
        : { ...opened.verdict, verdict: kind }
    expect(await pending.judgeVerdict({ signer: opened.signer, verdict })).toBe('authoritative')
    await expect(pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_CANDIDATE_REFUSED',
    })
    expect(isSignerAllowed).toHaveBeenCalledTimes(1)
    expect(assertCurrent).not.toHaveBeenCalled()
  },
)

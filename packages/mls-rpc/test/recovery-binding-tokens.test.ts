import {
  commitSelfRemovals,
  exportGroupInfo,
  proposeSelfRemoval,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import type { RecoveryBindingResult } from '../src/recovery.js'
import { createRecoveryBindingState } from '../src/recovery.js'
import { agent, trustedGrant } from './fixtures/controller.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'

test.each(['cited', 'uncited', 'tampered'] as const)(
  'recovery validates a host replacement with %s tokens without changing held tokens',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    try {
      const f = await createDelegatedGroup()
      let offered: RecoveryBindingResult | null = null
      const host = vi.fn(async () => offered)
      const recovery = createRecoveryBindingState({ identity: f.identity, host, now: Date.now })
      const { groupInfo } = await exportGroupInfo({ group: f.source })
      const reply = { groupInfo, ledger: f.source.ledgerTokens, signer: f.creator.id }
      const first = await recovery.join({ group: f.member, reply: reply })
      expect(first).not.toBeNull()
      if (first == null || 'renewalRequired' in first) throw new Error('Missing initial recovery')
      first.markBindingUnusable()
      vi.setSystemTime(170_000)
      const fresh = await f.replacement()
      offered =
        kind === 'cited'
          ? fresh
          : {
              binding: fresh.binding,
              capabilityTokens:
                kind === 'tampered'
                  ? fresh.capabilityTokens.map((token) => `${token}x`)
                  : [
                      ...fresh.capabilityTokens,
                      await trustedGrant(await agent(81), fixtureChain(fresh.binding.head)),
                    ],
            }
      const held = f.member.capabilityTokens
      expect(await recovery.prepare(f.member)).toBe(kind === 'cited' ? 'ready' : 'renewal-required')
      expect(host).toHaveBeenCalledOnce()
      expect(f.member.capabilityTokens).toEqual(held)
      if (kind !== 'cited') {
        expect(await recovery.join({ group: f.member, reply: reply })).toEqual(
          kind === 'uncited' ? { renewalRequired: true } : null,
        )
        expect(f.member.capabilityTokens).toEqual(held)
        return
      }
      const candidate = await recovery.join({ group: f.member, reply: reply })
      if (candidate == null || 'renewalRequired' in candidate)
        throw new Error('Missing fresh candidate')
      expect(candidate.group.bindingOfDID(f.identity.id)?.capabilityDigest).toBe(
        fresh.binding.capabilityDigest,
      )
      expect(f.member.capabilityTokens).toEqual(held)
      await f.source.processMessage({ message: candidate.commitMessage })
      expect(candidate.group.capabilityTokenDigests().sort()).toEqual(
        f.source.capabilityTokenDigests().sort(),
      )
    } finally {
      vi.useRealTimers()
    }
  },
)

test('restoring a member without its current closure refuses the state before recovery', async () => {
  const f = await createDelegatedGroup()
  const serialized = serializeGroupState(f.member)
  await expect(
    restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...serialized, capabilityTokens: JSON.stringify([]) },
    }),
  ).rejects.toMatchObject({ detail: 'capability-missing' })
  const recovery = createRecoveryBindingState({
    identity: f.identity,
    host: undefined,
    now: Date.now,
  })
  expect(await recovery.prepare(f.member)).toBe('ready')
  const { groupInfo } = await exportGroupInfo({ group: f.source })
  const candidate = await recovery.join({
    group: f.member,
    reply: {
      groupInfo,
      ledger: f.source.ledgerTokens,
      signer: f.creator.id,
    },
  })
  if (candidate == null || 'renewalRequired' in candidate)
    throw new Error('Missing recovery after rejected restore')
  await f.source.processMessage({ message: candidate.commitMessage })
  expect(candidate.group.capabilityTokenDigests().sort()).toEqual(
    f.source.capabilityTokenDigests().sort(),
  )
})

test('recovery preparation requires renewal and join refuses a removed member', async () => {
  const f = await createDelegatedGroup()
  const proposal = await proposeSelfRemoval(f.member, { persist: () => {} })
  await f.source.processMessage({ message: proposal.frame })
  const removed = await commitSelfRemovals({ group: f.source, identity: f.creator })
  if (removed == null) throw new Error('Missing removal commit')
  await f.member.processMessage({ message: removed.commitMessage })
  for (const digest of [f.bound.binding.capabilityDigest, f.bound.binding.holderGrantDigest]) {
    if (digest == null) throw new Error('Missing bound member digest')
    expect(f.member.capabilityTokens.has(digest)).toBe(false)
  }
  const recovery = createRecoveryBindingState({
    identity: f.identity,
    host: undefined,
    now: Date.now,
  })
  expect(await recovery.prepare(f.member)).toBe('renewal-required')
  const { groupInfo } = await exportGroupInfo({ group: removed.newGroup })
  expect(
    await recovery.join({
      group: f.member,
      reply: {
        groupInfo,
        ledger: removed.newGroup.ledgerTokens,
        signer: f.creator.id,
      },
    }),
  ).toBeNull()
})

test('the app is not asked for a binding for a reply that cannot be installed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  try {
    const f = await createDelegatedGroup()
    const host = vi.fn(async () => null)
    const recovery = createRecoveryBindingState({ identity: f.identity, host, now: Date.now })
    await recovery.prepare(f.member)
    const reply = {
      groupInfo: (await exportGroupInfo({ group: f.source })).groupInfo,
      ledger: f.source.ledgerTokens,
      signer: f.creator.id,
    }
    const candidate = await recovery.join({ group: f.member, reply })
    if (candidate == null || 'renewalRequired' in candidate)
      throw new Error('Missing initial candidate')
    candidate.markBindingUnusable()
    expect(
      await recovery.join({ group: f.member, reply, lowestEpoch: Number(f.source.epoch) + 2 }),
    ).toBeNull()
    expect(host).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

import { exportGroupInfo, restoreGroupState, serializeGroupState } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import type { RecoveryBindingResult } from '../src/recovery.js'
import { createRecoveryBindingState } from '../src/recovery.js'
import { agent, trustedGrant } from './fixtures/controller.js'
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
      const first = await recovery.join(f.member, reply)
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
                      await trustedGrant(agent(81), fresh.binding.prefix),
                    ],
            }
      const held = f.member.capabilityTokens
      expect(await recovery.prepare(f.member)).toBe(kind === 'cited' ? 'ready' : 'renewal-required')
      expect(host).toHaveBeenCalledOnce()
      expect(f.member.capabilityTokens).toEqual(held)
      if (kind !== 'cited') return
      const candidate = await recovery.join(f.member, reply)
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
      serialized: { ...serialized, capabilityTokens: JSON.stringify([]) },
    }),
  ).rejects.toMatchObject({ reason: 'capability-missing' })
  expect(f.member.capabilityTokenDigests().length).toBeGreaterThan(0)
})

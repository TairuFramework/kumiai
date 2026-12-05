import { exportGroupInfo } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import type { RecoveryBindingResult } from '../src/recovery.js'
import { createRecoveryBindingState } from '../src/recovery.js'
import { agent, trustedGrant } from './fixtures/controller.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'

test.each(['cited', 'uncited'] as const)(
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
              capabilityTokens: [
                ...fresh.capabilityTokens,
                await trustedGrant(agent(81), fresh.binding.prefix),
              ],
            }
      const held = f.member.capabilityTokens
      expect(await recovery.prepare(f.member)).toBe(kind === 'cited' ? 'ready' : 'renewal-required')
      expect(host).toHaveBeenCalledOnce()
      expect(f.member.capabilityTokens).toEqual(held)
      if (kind === 'uncited') return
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

test.each(['prepare', 'join'] as const)(
  'recovery %s requests renewal when the current held closure is missing',
  async (operation) => {
    const f = await createDelegatedGroup()
    vi.spyOn(f.member, 'capabilityTokens', 'get').mockReturnValue(new Map())
    const host = vi.fn(async () => null)
    const recovery = createRecoveryBindingState({ identity: f.identity, host, now: Date.now })
    try {
      if (operation === 'prepare') {
        await expect(recovery.prepare(f.member)).resolves.toBe('renewal-required')
      } else {
        const { groupInfo } = await exportGroupInfo({ group: f.source })
        await expect(
          recovery.join(f.member, {
            groupInfo,
            ledger: f.source.ledgerTokens,
            signer: f.creator.id,
          }),
        ).resolves.toEqual({ renewalRequired: true })
      }
      expect(host).toHaveBeenCalledOnce()
    } finally {
      vi.restoreAllMocks()
    }
  },
)

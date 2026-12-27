import { expect, test, vi } from 'vitest'

import { assertRecoveryBinding } from '../src/lifecycle.js'
import { bindingTokens } from './fixtures/capability-tokens.js'
import { delegatedMember } from './fixtures/delegated-member.js'
import { pipelineGroup, timedBinding } from './fixtures/lifecycle-pipeline.js'

test.each(['direct', 'delegated'] as const)(
  'recovery validates a fresh %s replacement only with its carried closure and preserves held tokens',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    try {
      const { group, identity } = await pipelineGroup()
      const replacement =
        kind === 'delegated'
          ? (await delegatedMember(41, 140)).binding
          : await timedBinding({ identity, iat: 140, exp: 200 })
      const capabilityTokens = bindingTokens(replacement)
      const held = group.capabilityTokens
      const history = group.capabilityTokenHistory
      const params = { now: Date.now, group, identity, controller: replacement }
      await expect(assertRecoveryBinding(params)).rejects.toMatchObject({
        detail: 'capability-missing',
      })
      await expect(assertRecoveryBinding({ ...params, capabilityTokens })).resolves.toEqual({
        deferred: false,
      })
      expect(group.capabilityTokens).toEqual(held)
      expect(group.capabilityTokenHistory).toEqual(history)
      await expect(assertRecoveryBinding(params)).rejects.toMatchObject({
        detail: 'capability-missing',
      })
    } finally {
      vi.useRealTimers()
    }
  },
)

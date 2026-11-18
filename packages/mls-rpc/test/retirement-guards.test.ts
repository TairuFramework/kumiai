import { expect, test, vi } from 'vitest'

import { registryRetainedIngress } from '../src/opened-delivery.js'
import { createRegistryRetirement, type RetirementSlot } from '../src/registry/retirement.js'
import { registrySafety } from '../src/registry/safety.js'
import * as cleanup from '../src/registry/source-cleanup.js'
import { createGatedRegistryFixture } from './fixtures/registry.js'

function coordinator(hook: () => Promise<void> = async () => {}) {
  const key = { groupID: 'retirement-ledger', incarnation: 1 }
  const slot: RetirementSlot = {
    generation: 0,
    retirementGeneration: 0,
    lastRetirementKey: null,
    owner: null,
    hooks: { key, callbacks: new Set([hook]) },
    retirement: null,
  }
  const finished = vi.fn()
  const ledgers = new Set<cleanup.TeardownLedger>()
  const retirement = createRegistryRetirement({
    slot: () => slot,
    assertEntry: () => {},
    handoff: async () => {},
    drainOpened: async () => {},
    prepare: async () => ({ remaining: 0 }),
    ledgers,
    schedule: () => {},
    finished,
    drain: async () => {},
    displace: () => {},
  })
  return { key, retirement, ledgers, finished }
}

test('skipped teardown hooks complete the ledger without running at disposal', async () => {
  const hook = vi.fn(async () => {})
  const f = coordinator(hook)
  const attempt = f.retirement.beginRetirement(f.key)
  await attempt.drain({ hooks: false })
  const unfinished = [...f.ledgers].filter((ledger) => !ledger.done())
  expect(unfinished).toHaveLength(0)
  attempt.settle('committed')
  expect(f.ledgers.size).toBe(0)
  await f.retirement.finish(attempt)
  await Promise.all([...f.ledgers].map((ledger) => ledger.finish()))
  expect(hook).not.toHaveBeenCalled()
})

test.each([false, true])(
  'holder release joins ledger completion and commit proof, committed first=%s',
  async (committedFirst) => {
    const f = coordinator()
    const attempt = f.retirement.beginRetirement(f.key, { reversible: true })
    if (committedFirst) attempt.settle('committed')
    else await f.retirement.finish(attempt)
    expect(f.finished).not.toHaveBeenCalled()
    if (committedFirst) await f.retirement.finish(attempt)
    else attempt.settle('committed')
    expect(f.finished).toHaveBeenCalledTimes(1)
    await f.retirement.finish(attempt)
    expect(f.finished).toHaveBeenCalledTimes(1)
  },
)

test('uncaptured source opening uses the ledger step', () => {
  const create = cleanup.createTeardownLedger
  let opening: (() => void) | undefined
  const run = vi.fn()
  const capture = vi.spyOn(cleanup, 'createTeardownLedger').mockImplementation((params) => {
    opening = params.stopOpening
    const ledger = create(params)
    return {
      ...ledger,
      run: (step) => {
        run(step)
        return ledger.run(step)
      },
    }
  })
  try {
    const f = coordinator()
    const attempt = f.retirement.beginRetirement(f.key)
    expect(run.mock.calls[0]?.[0]).toBe(opening)
    attempt.settle('rolled-back')
  } finally {
    capture.mockRestore()
  }
})

for (const mode of ['real-mls', 'double'] as const) {
  for (const kind of ['seed-replace', 'delete'] as const) {
    test.each(['commit', 'rollback'] as const)(
      `${mode} ${kind} retains ingress until %s proof and preserves rolled-back entries`,
      async (outcome) => {
        const fixture = await createGatedRegistryFixture({
          mode,
          setup: 'empty',
          groupID: `ingress-${mode}-${kind}`,
        })
        const registry = fixture.registry
        const history = await fixture.welcomeHistory('ordinary')
        const key = await registry.seed(history.exact, { packageUse: history.packageUses.exact })
        const holder = registryRetainedIngress(registry, key)
        const entry = {
          topicID: 'held-source-topic',
          logPosition: '1',
          bytes: new Uint8Array([7, 8, 9]),
        }
        holder.add(entry)
        const fault = fixture.armNextWorkFault('pending')
        const operation = (
          kind === 'delete'
            ? registry.delete(key)
            : registry.seed(history.newer, { replace: true, packageUse: history.packageUses.newer })
        ).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        try {
          await fault.rejected
          expect(registryRetainedIngress(registry, key)).toBe(holder)
          expect(holder.entries()).toEqual([entry])
          await fault.finish(outcome)
          const result = await operation
          if (outcome === 'rollback') {
            expect(result).toHaveProperty('error')
            expect(registryRetainedIngress(registry, key)).toBe(holder)
            expect(registryRetainedIngress(registry, key).entries()).toEqual([entry])
          } else {
            expect(result).toHaveProperty('value')
            expect(registryRetainedIngress(registry, key)).not.toBe(holder)
            expect(registryRetainedIngress(registry, key).entries()).toEqual([])
          }
        } finally {
          await fault.finish(outcome)
          await operation
          await fixture.close()
        }
      },
    )
  }

  test(`${mode} inactive seed skips hooks permanently through registry disposal`, async () => {
    const fixture = await createGatedRegistryFixture({
      mode,
      setup: 'empty',
      groupID: `skipped-hooks-${mode}`,
    })
    const hook = vi.fn(async () => {
      throw new Error('Inactive hook must stay skipped')
    })
    try {
      const history = await fixture.welcomeHistory('ordinary')
      const key = await fixture.registry.seed(history.exact, {
        packageUse: history.packageUses.exact,
      })
      await fixture.registry.delete(key)
      registrySafety(fixture.registry)?.onRetire(key, hook)
      await fixture.registry.seed(history.newer, { packageUse: history.packageUses.newer })
      const disposed = await fixture.registry.dispose().catch((error: unknown) => error)
      expect(hook).not.toHaveBeenCalled()
      expect(disposed).toBeUndefined()
    } finally {
      await fixture.close().catch(() => {})
    }
  })
}

import type { AdmissionContext, CoverageToken, EvictionReport, GroupCrypto } from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { createMemoryTransaction } from '../src/memory-transaction.js'

// Exercise the coordinator against real submission roots without a destructive lifecycle.
const { createDrainCoordinator } = await import(
  new URL('../../rpc/src/drain-coordinator.ts', import.meta.url).href
)
const { createHubMux } = await import(new URL('../../rpc/src/hub-mux.ts', import.meta.url).href)
const { FakeHub } = await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type OwnWrite = { startVersion: number; root: boolean }
type OwnOutcome =
  | { kind: 'committed'; writeVersion: number }
  | { kind: 'rolled-back' | 'ambiguous' | 'failed' }
type FenceAdmission = AdmissionContext & {
  advanceExpected?: (token: CoverageToken, write: OwnWrite) => (outcome: OwnOutcome) => void
  settled?: (token: CoverageToken) => void
}
async function fixture(basis: 'coverage' | 'exemption' = 'coverage') {
  const db = createMemoryTransaction({ rows: {} })
  const key = { groupID: 'fenced-group', incarnation: 1 }
  const scope = { groupID: key.groupID, devicePackages: false }
  const row = JSON.stringify([key.groupID, 1, 'probe'])
  const report: EvictionReport = {
    key,
    lifecycleGeneration: 1,
    transition: 'selected',
    path: 'received',
    fromEpoch: 2,
    toEpoch: 3,
    removal: true,
    evicted: [1],
  }
  const hub = new FakeHub()
  const mux = createHubMux({
    hub,
    localDID: 'bob',
    sourceWire: createMemorySourceWire(key),
    onReceiveEnded() {},
  })
  const held = vi.fn(() => vi.fn())
  const clock = { current: () => db.writeVersion(key.groupID) }
  const coordinator = createDrainCoordinator({
    mux,
    key,
    durableClock: clock,
    holdCheckpoints: held,
    crypto: {
      frameEpoch: () => 1,
      pending: {
        exemptions: async () =>
          basis === 'exemption'
            ? [
                {
                  id: 'give-up',
                  key,
                  transition: report.transition,
                  scope: { kind: 'source', key },
                  cause: 'skip',
                  at: 0,
                },
              ]
            : [],
      },
    } as unknown as GroupCrypto,
    lane: {
      heldFrames: () => [],
      retentionDrain: () => ({
        segments: () => [],
        authority: () => 'open',
        frontier: async () => null,
      }),
    },
    relevantProtocols: new Set(),
    initialised: Promise.resolve(),
    now: Date.now,
  })
  cleanups.push(
    () => mux.dispose(),
    () => coordinator.dispose(),
  )
  const context: FenceAdmission = coordinator.context()
  context.admit(report)
  await coordinator.refreshExemptions()
  const token = context.admit(report)
  expect(token?.basis).toBe(basis)
  if (token === null) throw new Error('Missing token')
  const write = () =>
    db.transact(scope, async (tx) => {
      tx.rows.cursor?.set(row, crypto.randomUUID())
    })
  const submit = (selected = token) =>
    db.transact(scope, async (tx) => {
      tx.onSubmit({
        validate(value) {
          if (!context.validate(selected, value)) throw new Error('durable-changed')
        },
      })
      tx.rows.cursor?.set(row, 'submitted')
    })
  return { db, clock, key, scope, row, coordinator, context, token, write, submit, held, report }
}

test.each(['coverage', 'exemption'] as const)(
  'a foreign write between admit and submit refuses with durable-changed (%s)',
  async (basis) => {
    const f = await fixture(basis)
    await f.write()
    await expect(f.submit()).rejects.toThrow('durable-changed')
    expect(f.db.snapshot().cursor?.get(f.row)).not.toBe('submitted')
  },
)

test('a write open at admission that commits later fails validate', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  const pending = f.db.transact(f.scope, async (tx) => {
    tx.rows.cursor?.set(f.row, 'in-flight')
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const token = f.context.admit(f.report)
  expect(token?.durable.writeVersion).toBe(0)
  const submitted = f.submit()
  release.resolve()
  await pending
  await expect(submitted).rejects.toThrow('durable-changed')
})

test('startWriteVersion equals the committed version at submission under the scope lock', async () => {
  const f = await fixture()
  await f.write()
  await f.db.transact(f.scope, async (tx) => {
    expect(tx.startWriteVersion(f.key.groupID)).toBe(1)
    tx.onSubmit({
      validate: (value) =>
        expect(value.startVersion(f.key.groupID)).toBe(f.db.writeVersion(f.key.groupID)),
    })
  })
})

test('own root write advances expected only after a proven commit', async () => {
  const f = await fixture()
  expect(f.context.advanceExpected).toBeTypeOf('function')
  const advance = f.context.advanceExpected
  if (advance === undefined) return
  await f.db.transact(f.scope, async (tx) => {
    const settle = advance(f.token, {
      startVersion: tx.startWriteVersion(f.key.groupID),
      root: true,
    })
    tx.rows.cursor?.set(f.row, 'own')
    expect(f.token.durable.writeVersion).toBe(0)
    tx.onCommit(() => settle({ kind: 'committed', writeVersion: f.db.writeVersion(f.key.groupID) }))
  })
  expect(f.token.durable.writeVersion).toBe(1)
  await expect(f.submit()).resolves.toBeUndefined()
})

for (const kind of [
  'rolled-back',
  'ambiguous',
  'failed',
  'participant',
  'mismatched-start',
] as const) {
  test(`own write ${kind} permanently invalidates the token`, async () => {
    const f = await fixture()
    expect(f.context.advanceExpected).toBeTypeOf('function')
    const advance = f.context.advanceExpected
    if (advance === undefined) return
    const before = f.token.durable.writeVersion
    const failure = new Error('own-write rollback')
    const transaction = f.db.transact(f.scope, async (tx) => {
      const settle = advance(f.token, {
        startVersion: tx.startWriteVersion(f.key.groupID) + (kind === 'mismatched-start' ? 1 : 0),
        root: kind !== 'participant',
      })
      tx.rows.cursor?.set(f.row, 'own row')
      tx.onRollback(() =>
        settle({
          kind: kind === 'ambiguous' ? 'ambiguous' : kind === 'failed' ? 'failed' : 'rolled-back',
        }),
      )
      tx.onCommit(() =>
        settle({ kind: 'committed', writeVersion: f.db.writeVersion(f.key.groupID) }),
      )
      if (kind === 'rolled-back' || kind === 'ambiguous' || kind === 'failed') throw failure
    })
    if (kind === 'rolled-back' || kind === 'ambiguous' || kind === 'failed') {
      await expect(transaction).rejects.toBe(failure)
      expect(f.token.durable.writeVersion).toBe(before)
    } else await transaction
    expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
    // A foreign write must never occupy an anticipated own-write slot.
    await f.write()
    await expect(f.submit()).rejects.toThrow('durable-changed')
  })
}

test('the checkpoint worker is held from admit to settlement and resumes after', async () => {
  const f = await fixture()
  expect(f.held).toHaveBeenCalledTimes(1)
  const release = f.held.mock.results[0]?.value
  expect(release).not.toHaveBeenCalled()
  expect(f.context.settled).toBeTypeOf('function')
  f.context.settled?.(f.token)
  expect(release).toHaveBeenCalledTimes(1)
})

test('a write through a clock-bound portable store between admit and submit refuses with durable-changed', async () => {
  const f = await fixture()
  const { bindDurableClock } = await import('@kumiai/rpc')
  const portable = bindDurableClock(f.clock, { save: f.write })
  await portable.save()
  await expect(f.submit()).rejects.toThrow('durable-changed')
})

test('continuous writer causes several durable-changed aborts with fence-retry status, then stopping the writer lets the next retry admit and validate', async () => {
  const f = await fixture()
  for (let attempt = 0; attempt < 3; attempt++) {
    const previousAttempts = f.coordinator.detail()?.attempts ?? 0
    const token = f.context.admit(f.report)
    expect(token).not.toBeNull()
    if (token === null) throw new Error('Missing retry token')
    await f.write()
    await expect(f.submit(token)).rejects.toThrow('durable-changed')
    f.coordinator.yielded(f.report)
    await vi.waitFor(() => {
      expect(f.coordinator.detail()?.attempts).toBeGreaterThan(previousAttempts)
      expect(f.coordinator.detail()?.nextRetryAt).toBeTypeOf('number')
    })
    expect(f.coordinator.detail()).toMatchObject({
      kind: 'pending-app-drain',
      lastError: expect.objectContaining({ message: 'durable-changed' }),
    })
    expect(f.coordinator.detail()?.attempts).toBeGreaterThanOrEqual(attempt + 1)
    f.context.settled?.(token)
  }
  const ready = defer<void>()
  const stop = f.coordinator.onSettled(() => ready.resolve())
  f.coordinator.retryNow()
  await ready.promise
  stop()
  const token = f.context.admit(f.report)
  expect(token).not.toBeNull()
  if (token === null) throw new Error('Missing retry token')
  await expect(f.submit(token)).resolves.toBeUndefined()
})

test('ambiguous own-write outcome invalidates the token even if later proven committed', async () => {
  const f = await fixture()
  const { memoryFaults } = await import('../src/testing.js')
  const fault = memoryFaults(f.db).rejectCommitPending()
  const advance = f.context.advanceExpected
  if (advance === undefined) throw new Error('Missing advancement contract')
  let proof: { settle(outcome: 'committed' | 'rolled-back'): void } | undefined
  let ownSettle: ((outcome: OwnOutcome) => void) | undefined
  await expect(
    f.db.transact(
      f.scope,
      async (tx) => {
        const settle = advance(f.token, {
          startVersion: tx.startWriteVersion(f.key.groupID),
          root: true,
        })
        ownSettle = settle
        tx.rows.cursor?.set(f.row, 'ambiguous own write')
        tx.onCommit(() =>
          settle({ kind: 'committed', writeVersion: f.db.writeVersion(f.key.groupID) }),
        )
        tx.onRollback(() => settle({ kind: 'rolled-back' }))
        return settle
      },
      {
        onUnknown(settlement) {
          proof = settlement
          // Unknown outcomes cannot authorise expected-version advancement.
          ownSettle?.({ kind: 'ambiguous' })
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'StorageOutcomeUnknownError' })
  await fault.finish('commit')
  if (proof === undefined) throw new Error('Missing outcome settlement')
  proof.settle('committed')
  expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
  await f.write()
  await expect(f.submit()).rejects.toThrow('durable-changed')
})

test('own write inside a participating transaction invalidates the token', async () => {
  const f = await fixture()
  const { bindMemoryOwner } = await import('../src/memory-group-state.js')
  const { createOwnerQueues } = await import('../src/owner-queue.js')
  const owners = createOwnerQueues()
  const advance = f.context.advanceExpected
  if (advance === undefined) throw new Error('Missing advancement contract')
  await owners.run('transition', { groupID: f.key.groupID, ownerDID: null }, async (entry) => {
    await entry.enter('prepare')
    await entry.enter('work')
    await f.db.transact(f.scope, async (tx) => {
      bindMemoryOwner(tx, entry, owners)
      const settle = advance(f.token, {
        startVersion: tx.startWriteVersion(f.key.groupID),
        root: false,
      })
      tx.rows.cursor?.set(f.row, 'participating own row')
      tx.onCommit(() =>
        settle({ kind: 'committed', writeVersion: f.db.writeVersion(f.key.groupID) }),
      )
      await entry.enter('outcome')
    })
    entry.settle('committed')
  })
  expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
  await f.write()
  await expect(f.submit()).rejects.toThrow('durable-changed')
})

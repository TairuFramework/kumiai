import type { DurableClock, EvictionReport, GroupCrypto, GroupTransaction } from '@kumiai/rpc'
import { createDrainCoordinator, createHubMux } from '@kumiai/rpc/testing'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { createMemoryTransaction } from '../src/memory-transaction.js'

// Exercise the coordinator against real submission roots without a destructive lifecycle.
const { FakeHub } = await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(
  basis: 'coverage' | 'exemption' = 'coverage',
  externalClock?: DurableClock,
  externalKey?: EvictionReport['key'],
) {
  const db = createMemoryTransaction({ rows: {} })
  const key = externalKey ?? { groupID: 'fenced-group', incarnation: 1 }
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
  const exemptionRow = JSON.stringify([key.groupID, key.incarnation, 'give-up'])
  if (basis === 'exemption')
    await db.transact(scope, async (tx) => {
      tx.rows['app-drain-exemption']?.set(exemptionRow, {
        id: 'give-up',
        key,
        transition: report.transition,
        scope: { kind: 'source', key },
        cause: 'skip',
        at: 0,
      })
    })
  const hub = new FakeHub()
  const mux = createHubMux({
    hub,
    localDID: 'bob',
    sourceWire: createMemorySourceWire(key),
    onReceiveEnded() {},
  })
  const held = vi.fn(() => vi.fn())
  const clock = externalClock ?? { current: () => db.writeVersion(key.groupID) }
  const coordinator = createDrainCoordinator({
    mux,
    key,
    durableClock: clock,
    holdCheckpoints: held,
    crypto: {
      frameEpoch: () => 1,
      pending: {
        exemptions: async () => [...(db.snapshot()['app-drain-exemption']?.values() ?? [])],
      },
    } as unknown as GroupCrypto,
    lane: {
      heldFrames: () => [],
      retentionDrain: () => ({
        segments: () => [],
        authority: () => 'open',
        frontier: async () => null,
        walk: { frontier: () => null, version: () => 0 },
        stage: async () => {
          throw new Error('No drain frames in this fixture')
        },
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
  const context = coordinator.context()
  const initial = context.admit(report)
  if (initial !== null) context.settled?.(initial)
  held.mockClear()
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
  return {
    db,
    clock,
    key,
    scope,
    row,
    coordinator,
    context,
    token,
    write,
    submit,
    held,
    report,
    exemptionRow,
  }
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

test('own root write advances expected from the transaction after proven commit', async () => {
  const f = await fixture()
  const advance = f.context.advanceExpected
  if (advance === undefined) throw new Error('Missing advancement contract')
  await f.db.transact(f.scope, async (tx) => {
    advance(f.token, tx)
    tx.rows.cursor?.set(f.row, 'own')
    expect(f.token.durable.writeVersion).toBe(0)
  })
  expect(f.token.durable.writeVersion).toBe(1)
  await expect(f.submit()).resolves.toBeUndefined()
})

test('a real mismatched transaction start permanently invalidates the token', async () => {
  const f = await fixture()
  await f.write()
  await f.db.transact(f.scope, async (tx) => {
    f.context.advanceExpected?.(f.token, tx)
    tx.rows.cursor?.set(f.row, 'own after foreign')
  })
  expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
})

test('own rollback permanently invalidates the token before any foreign write', async () => {
  const f = await fixture()
  const failure = new Error('rollback own write')
  await expect(
    f.db.transact(f.scope, async (tx) => {
      f.context.advanceExpected?.(f.token, tx)
      tx.rows.cursor?.set(f.row, 'rolled back')
      throw failure
    }),
  ).rejects.toBe(failure)
  expect(f.clock.current()).toBe(f.token.durable.writeVersion)
  expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
  await f.write()
  await expect(f.submit()).rejects.toThrow('durable-changed')
})

test('the checkpoint worker is held from admit to settlement and resumes after', async () => {
  const f = await fixture()
  expect(f.held).toHaveBeenCalledTimes(1)
  const release = f.held.mock.results[0]?.value
  expect(release).not.toHaveBeenCalled()
  expect(f.context.settled).toBeTypeOf('function')
  f.context.settled?.(f.token)
  expect(release).toHaveBeenCalledTimes(1)
})

test('a real clock-bound portable persistence write between admission and submission refuses', async () => {
  const { durableClockOf } = await import('@kumiai/rpc')
  const { createRealGroup } = await import('./fixtures/real-group.js')
  const { createTransactionalAccess, createTransactionalStore } = await import(
    './fixtures/transactional-access.js'
  )
  const group = await createRealGroup(1, 'portable-durable-fence')
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing portable member')
  const store = createTransactionalStore(member.handle)
  const host = await createTransactionalAccess(member, store)
  const clock = Reflect.get(store, durableClockOf) as DurableClock
  const f = await fixture('coverage', clock, store.control.key)
  const admitted = clock.current()
  await host.access.mutate(async (handle, persist) => {
    await handle.encrypt({ plaintext: new Uint8Array([1, 2, 3]) })
    await persist(handle)
  })
  expect(clock.current()).toBeGreaterThan(admitted)
  const before = store.snapshot()
  await expect(
    host.access.mutate(async (handle, persist) => {
      await persist(handle, {
        submit: {
          validate(context) {
            if (!f.context.validate(f.token, context)) throw new Error('durable-changed')
          },
        },
      })
    }),
  ).rejects.toThrow('durable-changed')
  expect(store.snapshot()).toEqual(before)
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
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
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

test.each(['commit', 'rollback'] as const)(
  'transaction ambiguity invalidates before proof and stays invalid after %s',
  async (outcome) => {
    const f = await fixture()
    const { memoryFaults } = await import('../src/testing.js')
    const fault = memoryFaults(f.db).rejectCommitPending()
    let proof: { settle(outcome: 'committed' | 'rolled-back'): void } | undefined
    await expect(
      f.db.transact(
        f.scope,
        async (tx) => {
          f.context.advanceExpected?.(f.token, tx)
          tx.rows.cursor?.set(f.row, 'unknown own')
        },
        {
          onUnknown(settlement) {
            proof = settlement
          },
        },
      ),
    ).rejects.toMatchObject({ name: 'StorageOutcomeUnknownError' })
    // No caller declares ambiguity. The transaction must notify admission itself.
    expect(f.context.validate(f.token, { startVersion: () => f.token.durable.writeVersion })).toBe(
      false,
    )
    await fault.finish(outcome)
    if (proof === undefined) throw new Error('Missing transaction proof')
    proof.settle(outcome === 'commit' ? 'committed' : 'rolled-back')
    expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
  },
)

test('a real participating device/group transaction invalidates despite a proven own commit', async () => {
  const { createStorageFixture } = await import('./fixtures/storage-persistence.js')
  const { groupDurableVersion } = await import('../src/durable-clock.js')
  const { nextChange } = await import('./fixtures/storage-seed.js')
  const storage = await createStorageFixture({ id: 'fenced-group', mode: 'double' })
  cleanups.push(() => storage.close())
  const device = storage.ports.device
  const f = await fixture('coverage', groupDurableVersion(device.groups, 'fenced-group'))
  await device.transition(
    {
      mutationID: 'participating-own',
      expectedRevision: (await device.load()).revision,
      group: await nextChange(device.groups, 'fenced-group', 'participating-own'),
    },
    async (stores) => {
      if (stores.group === null) throw new Error('Missing participating transaction')
      f.context.advanceExpected?.(f.token, stores.group.tx)
      await stores.group.incarnation(1).cursor.save('participant', '1')
    },
  )
  expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
})

test('a late proof reports only its transaction version, excluding a later foreign commit', async () => {
  const f = await fixture()
  const { memoryFaults } = await import('../src/testing.js')
  const fault = memoryFaults(f.db).rejectCommitPending()
  let proof: { settle(outcome: 'committed' | 'rolled-back'): void } | undefined
  let committed: GroupTransaction | undefined
  await expect(
    f.db.transact(
      f.scope,
      async (tx) => {
        committed = tx
        tx.rows.cursor?.set(f.row, 'first')
      },
      {
        onUnknown(settlement) {
          proof = settlement
        },
      },
    ),
  ).rejects.toMatchObject({ name: 'StorageOutcomeUnknownError' })
  await fault.finish('commit')
  await f.write()
  if (proof === undefined || committed === undefined) throw new Error('Missing transaction')
  proof.settle('committed')
  expect(committed.writeOutcome).toBeTypeOf('function')
  expect(committed.writeOutcome(f.key.groupID)).toEqual({ kind: 'committed', writeVersion: 1 })
  expect(f.clock.current()).toBe(2)
})

test('an own commit deleting an exemption never validates cached exemption rows', async () => {
  const f = await fixture('exemption')
  await f.db.transact(f.scope, async (tx) => {
    f.context.advanceExpected?.(f.token, tx)
    tx.rows['app-drain-exemption']?.delete(f.exemptionRow)
  })
  expect(f.token.durable.writeVersion).toBe(f.clock.current())
  expect(f.context.validate(f.token, { startVersion: () => f.clock.current() })).toBe(false)
})

test('an older token settlement cannot release a newer token checkpoint hold', async () => {
  const f = await fixture()
  const newer = f.context.admit(f.report)
  if (newer === null) throw new Error('Missing newer token')
  expect(f.held).toHaveBeenCalledTimes(2)
  f.context.settled?.(f.token)
  expect(f.held.mock.results[0]?.value).toHaveBeenCalledTimes(1)
  expect(f.held.mock.results[1]?.value).not.toHaveBeenCalled()
  f.context.settled?.(newer)
  expect(f.held.mock.results[1]?.value).toHaveBeenCalledTimes(1)
})

test('an unknown token refuses without projecting a durable-change retry', async () => {
  const f = await fixture()
  expect(f.context.validate({ ...f.token }, { startVersion: () => f.clock.current() })).toBe(false)
  expect(f.coordinator.detail()).toBeNull()
})

test('durable refusal holds checkpoints across recapture, and disposal releases a parked retry', async () => {
  const f = await fixture()
  await f.write()
  await expect(f.submit()).rejects.toThrow('durable-changed')
  f.context.settled?.(f.token)
  const retryRelease = f.held.mock.results[1]?.value
  expect(retryRelease).toBeTypeOf('function')
  expect(retryRelease).not.toHaveBeenCalled()
  const next = f.context.admit(f.report)
  if (next === null) throw new Error('Missing retry token')
  expect(retryRelease).toHaveBeenCalledTimes(1)
  expect(f.held.mock.invocationCallOrder[2]).toBeLessThan(
    retryRelease.mock.invocationCallOrder[0] ?? 0,
  )
  expect(f.held.mock.results[2]?.value).not.toHaveBeenCalled()
  await f.write()
  await expect(f.submit(next)).rejects.toThrow('durable-changed')
  f.context.settled?.(next)
  // A refusal after the protected retry yields to the external writer.
  expect(f.held).toHaveBeenCalledTimes(3)
  const fresh = f.context.admit(f.report)
  if (fresh === null) throw new Error('Missing fresh token')
  await f.write()
  await expect(f.submit(fresh)).rejects.toThrow('durable-changed')
  f.context.settled?.(fresh)
  const parkedRelease = f.held.mock.results[4]?.value
  expect(parkedRelease).toBeTypeOf('function')
  expect(parkedRelease).not.toHaveBeenCalled()
  f.coordinator.dispose()
  expect(parkedRelease).toHaveBeenCalledTimes(1)
})

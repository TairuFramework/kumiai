import { EvictionRefused } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import type { SimpleHandleAccessParams } from '../src/access.js'
import { bindMemoryOwner } from '../src/memory-group-state.js'
import { createOwnerQueues } from '../src/owner-queue.js'
import { SubmissionFenceError } from '../src/persistence-errors.js'
import type { MemoryTransaction, TransactionHookSettlement } from '../src/persistence-types.js'
import { deferred } from '../src/runtime.js'
import { createMemoryTransaction, memoryFaults } from '../src/testing.js'

type Hook = Parameters<MemoryTransaction['onSubmit']>[0]
function register(tx: Pick<MemoryTransaction, 'onSubmit'>, hook: Hook): void {
  tx.onSubmit(hook)
}
const scope = { groupID: 'submit', devicePackages: false }
const rowKey = JSON.stringify(['submit', 1, 'current'])
function write(tx: MemoryTransaction): void {
  tx.rows.state?.set(rowKey, new Uint8Array([1]))
}

test('validate throw aborts with nothing written and no close run', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const before = db.snapshot()
  const calls: Array<string> = []
  const refusal = new Error('fence refused')
  const result = await db
    .transact(scope, async (tx) => {
      register(tx, {
        validate: () => {
          calls.push('v1')
        },
        close: () => {
          calls.push('c1')
        },
      })
      register(tx, {
        validate: () => {
          calls.push('v2')
          throw refusal
        },
        close: () => {
          calls.push('c2')
        },
      })
      tx.onCommit(() => {
        calls.push('committed')
      })
      tx.onRollback(() => {
        calls.push('rolled-back')
      })
      write(tx)
    })
    .catch((error: unknown) => error)
  expect(calls).toEqual(['v1', 'v2', 'rolled-back'])
  expect(result).toBe(refusal)
  expect(db.snapshot()).toEqual(before)
  expect(db.writeVersion('submit')).toBe(0)
})

test('close runs after all validates and before merge', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const calls: Array<string> = []
  await db.transact(scope, async (tx) => {
    register(tx, {
      validate: () => {
        calls.push('v1')
      },
      close: () => {
        expect(db.snapshot().state?.has(rowKey) ?? false).toBe(false)
        calls.push('c1')
      },
    })
    await Promise.resolve()
    register(tx, {
      validate: () => {
        calls.push('v2')
      },
      close: () => {
        calls.push('c2')
      },
    })
    tx.onCommit(() => {
      calls.push('merge')
    })
    write(tx)
  })
  expect(calls).toEqual(['v1', 'v2', 'c1', 'c2', 'merge'])
  expect(db.snapshot().state?.get(rowKey)).toEqual(new Uint8Array([1]))
})

test('close throw is reported and submission proceeds', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const failure = new Error('closure failed')
  const db = createMemoryTransaction({ rows: {} })
  const calls: Array<string> = []
  try {
    const result = await db
      .transact(scope, async (tx) => {
        register(tx, {
          close: () => {
            throw failure
          },
        })
        register(tx, {
          close: () => {
            calls.push('closed')
          },
        })
        write(tx)
      })
      .catch((error: unknown) => error)
    expect(result).toBeUndefined()
    expect(report).toHaveBeenCalledWith(expect.stringContaining('@kumiai/mls-rpc'), failure)
    expect(calls).toEqual(['closed'])
    expect(db.snapshot().state?.get(rowKey)).toEqual(new Uint8Array([1]))
  } finally {
    report.mockRestore()
  }
})

test.each(['reject', 'pending'] as const)(
  'hooks run before the ambiguous branch (%s)',
  async (mode) => {
    const db = createMemoryTransaction({ rows: {} })
    const fault = mode === 'pending' ? memoryFaults(db).rejectCommitPending() : undefined
    if (mode === 'reject') memoryFaults(db).commitThenReject()
    const calls: Array<string> = []
    let settlement!: TransactionHookSettlement
    await expect(
      db.transact(
        scope,
        async (tx) => {
          register(tx, {
            validate: () => {
              calls.push('validate')
            },
            close: () => {
              calls.push('close')
            },
          })
          write(tx)
        },
        {
          onUnknown(value) {
            settlement = value
            calls.push('unknown')
          },
        },
      ),
    ).rejects.toMatchObject({ name: 'StorageOutcomeUnknownError' })
    await fault?.finish('commit')
    settlement.settle('committed')
    expect(calls).toEqual(['validate', 'close', 'unknown'])
    expect(db.snapshot().state?.get(rowKey)).toEqual(new Uint8Array([1]))
  },
)

test.each(['before-commit', 'selector'] as const)(
  'pre-submission failure runs no closure (%s)',
  async (point) => {
    const db = createMemoryTransaction({ rows: {} })
    const before = db.snapshot()
    const calls: Array<string> = []
    if (point === 'before-commit') memoryFaults(db).failNext('before-commit')
    else
      memoryFaults(db).commitThenReject(() => {
        throw new Error('selector failed')
      })
    await expect(
      db.transact(scope, async (tx) => {
        register(tx, {
          validate: () => {
            calls.push('validate')
          },
          close: () => {
            calls.push('close')
          },
        })
        write(tx)
      }),
    ).rejects.toThrow(point === 'before-commit' ? 'before-commit' : 'selector failed')
    expect(calls).toEqual([])
    expect(db.snapshot()).toEqual(before)
  },
)

test.each(['validate', 'before-commit'] as const)(
  "retryRolledBack re-registers hooks and never replays the previous attempt's hooks (%s)",
  async (failure) => {
    const db = createMemoryTransaction({ rows: {} })
    const owners = createOwnerQueues()
    const calls: Array<string> = []
    await owners.run('transition', { groupID: 'submit', ownerDID: null }, async (entry) => {
      await entry.enter('prepare')
      await entry.enter('work')
      if (failure === 'before-commit') memoryFaults(db).failNext('before-commit')
      register(entry, {
        validate: () => {
          calls.push('old')
          throw new Error('retry')
        },
        close: () => {
          calls.push('old-close')
        },
      })
      const first = await db
        .transact(scope, async (tx) => {
          bindMemoryOwner(tx, entry, owners)
          write(tx)
          await entry.enter('outcome')
        })
        .catch((error: unknown) => error)
      const refused = first instanceof Error
      entry.settle(refused ? 'rolled-back' : 'committed')
      expect(calls).toEqual(failure === 'validate' ? ['old'] : [])
      expect(refused).toBe(true)
      await entry.retryRolledBack()
      const second = await db
        .transact(scope, async (tx) => {
          bindMemoryOwner(tx, entry, owners)
          register(tx, {
            validate: () => {
              calls.push('new')
            },
            close: () => {
              calls.push('new-close')
            },
          })
          write(tx)
          await entry.enter('outcome')
        })
        .catch((error: unknown) => error)
      entry.settle(second instanceof Error ? 'rolled-back' : 'committed')
      expect(second).toBeUndefined()
    })
    expect(calls).toEqual(
      failure === 'validate' ? ['old', 'new', 'new-close'] : ['new', 'new-close'],
    )
  },
)

test('participating transaction registers on root', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const before = db.snapshot()
  const owners = createOwnerQueues()
  const calls: Array<string> = []
  await owners.run('transition', { groupID: 'submit', ownerDID: null }, async (entry) => {
    await entry.enter('prepare')
    await entry.enter('work')
    const result = await db
      .transact(scope, async (tx) => {
        bindMemoryOwner(tx, entry, owners)
        register(tx, {
          validate: () => {
            calls.push('participant')
          },
          close: () => {
            calls.push('revoked')
          },
        })
        await Promise.resolve()
        register(entry, {
          validate: () => {
            calls.push('root')
            throw new Error('later fence')
          },
        })
        write(tx)
        await entry.enter('outcome')
      })
      .catch((error: unknown) => error)
    entry.settle(result instanceof Error ? 'rolled-back' : 'committed')
    expect(calls).toEqual(['participant', 'root'])
    expect(result).toBeInstanceOf(Error)
  })
  expect(db.snapshot()).toEqual(before)
})

test('arrival during async preparation is fenced', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const before = db.snapshot()
  const prepared = deferred<void>()
  const release = deferred<void>()
  let arrivals = 0
  let closed = 0
  const pending = db
    .transact(scope, async (tx) => {
      const admitted = arrivals
      register(tx, {
        validate: () => {
          if (arrivals !== admitted) throw new Error('late arrival')
        },
        close: () => {
          closed++
        },
      })
      write(tx)
      prepared.resolve()
      await release.promise
    })
    .catch((error: unknown) => error)
  await prepared.promise
  arrivals++
  release.resolve()
  expect(await pending).toBeInstanceOf(Error)
  expect(closed).toBe(0)
  expect(db.snapshot()).toEqual(before)
})

test('portable fence runs after async preparation and reads the clock at submission', async () => {
  const { bindDurableClock } = await import('@kumiai/rpc')
  const { simpleHandleAccess } = await import('../src/access.js')
  const { createRealGroup } = await import('./fixtures/real-group.js')
  const group = await createRealGroup(1, crypto.randomUUID())
  const entered = deferred<void>()
  const release = deferred<void>()
  let version = 3
  let written = false
  let closed = false
  let seen: number | undefined
  const hostPersist = bindDurableClock(
    { current: () => version },
    async (...args: [unknown, unknown?, { fence(): void }?]) => {
      entered.resolve()
      await release.promise
      args[2]?.fence()
      written = true
      version++
    },
  )
  const access = simpleHandleAccess({
    key: { groupID: group.committer.handle.groupID, incarnation: 1 },
    stateVersion: () => version,
    handle: () => group.committer.handle,
    adopt: bindDurableClock(
      Reflect.get(hostPersist, (await import('@kumiai/rpc')).durableClockOf),
      () => {},
    ),
    persist: hostPersist,
  })
  const context = {
    holding: undefined,
    submit: {
      validate(value: { startVersion(groupID: string): number }) {
        seen = value.startVersion(group.committer.handle.groupID)
        if (seen !== 3) throw new Error('durable changed')
      },
      close() {
        closed = true
      },
    },
  }
  const pending = access
    .mutate(async (handle, persist) => {
      await persist(handle, context)
    })
    .catch((error: unknown) => error)
  await entered.promise
  version = 4
  release.resolve()
  expect(await pending).toBeInstanceOf(Error)
  expect(seen).toBe(4)
  expect(written).toBe(false)
  expect(closed).toBe(false)
})

test('startWriteVersion captures the committed version after acquiring the scope lock', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const entered = deferred<void>()
  const release = deferred<void>()
  const first = db.transact(scope, async (tx) => {
    write(tx)
    entered.resolve()
    await release.promise
  })
  await entered.promise
  let start: number | undefined
  let atSubmission: number | undefined
  const queued = db.transact(scope, async (tx) => {
    start = tx.startWriteVersion('submit')
    expect(() => tx.startWriteVersion('other')).toThrow('scope')
    register(tx, {
      validate(context) {
        atSubmission = context.startVersion('submit')
        expect(atSubmission).toBe(db.writeVersion('submit'))
      },
    })
  })
  expect(db.writeVersion('submit')).toBe(0)
  release.resolve()
  await Promise.all([first, queued])
  expect(start).toBe(1)
  expect(atSubmission).toBe(1)
  expect(db.writeVersion('submit')).toBe(1)
})

test('a reporting failure cannot veto submission after a close throw', async () => {
  const report = vi.spyOn(console, 'error').mockImplementation(() => {
    throw new Error('report failed')
  })
  const db = createMemoryTransaction({ rows: {} })
  let closed = false
  try {
    const result = await db
      .transact(scope, async (tx) => {
        register(tx, {
          close() {
            throw new Error('close failed')
          },
        })
        register(tx, {
          close() {
            closed = true
          },
        })
        write(tx)
      })
      .catch((error: unknown) => error)
    expect(result).toBeUndefined()
    expect(closed).toBe(true)
    expect(db.snapshot().state?.get(rowKey)).toEqual(new Uint8Array([1]))
  } finally {
    report.mockRestore()
  }
})

test('root and participating hooks share registration order', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const owners = createOwnerQueues()
  const calls: Array<string> = []
  await owners.run('transition', { groupID: 'submit', ownerDID: null }, async (entry) => {
    await entry.enter('prepare')
    await entry.enter('work')
    register(entry, {
      validate: () => {
        calls.push('first')
      },
    })
    await db.transact(scope, async (tx) => {
      bindMemoryOwner(tx, entry, owners)
      register(tx, {
        validate: () => {
          calls.push('second')
        },
      })
      register(entry, {
        validate: () => {
          calls.push('third')
        },
      })
      write(tx)
      await entry.enter('outcome')
    })
    entry.settle('committed')
  })
  expect(calls).toEqual(['first', 'second', 'third'])
})

test('a caught write failure runs no submission hooks', async () => {
  const db = createMemoryTransaction({ rows: {} })
  const before = db.snapshot()
  const calls: Array<string> = []
  memoryFaults(db).failNext('after-first-write')
  const result = await db
    .transact(scope, async (tx) => {
      register(tx, {
        validate() {
          calls.push('validate')
        },
        close() {
          calls.push('close')
        },
      })
      try {
        write(tx)
      } catch {
        /* The provider still owes an abort. */
      }
    })
    .catch((error: unknown) => error)
  expect(result).toBeInstanceOf(Error)
  expect(calls).toEqual([])
  expect(db.snapshot()).toEqual(before)
})

test('portable fence is single-use within each persist attempt', async () => {
  const { bindDurableClock } = await import('@kumiai/rpc')
  const { simpleHandleAccess } = await import('../src/access.js')
  const { createRealGroup } = await import('./fixtures/real-group.js')
  const group = await createRealGroup(1, crypto.randomUUID())
  const calls: Array<string> = []
  const clock = { current: () => 0 }
  const access = simpleHandleAccess({
    key: { groupID: group.committer.handle.groupID, incarnation: 1 },
    stateVersion: () => 0,
    handle: () => group.committer.handle,
    adopt: bindDurableClock(clock, () => {}),
    persist: bindDurableClock(
      clock,
      (...args: Parameters<NonNullable<SimpleHandleAccessParams['persist']>>) => {
        const context = args[2]
        context.fence()
        context.fence()
        calls.push('write')
      },
    ),
  })
  for (let attempt = 0; attempt < 2; attempt++)
    await access.mutate(async (handle, persist) => {
      await persist(handle, {
        submit: {
          validate() {
            calls.push('validate')
          },
          close() {
            calls.push('close')
          },
        },
      })
    })
  expect(calls).toEqual(['validate', 'close', 'write', 'validate', 'close', 'write'])
})

test('portable access without persist validates then closes before returning', async () => {
  const { bindDurableClock } = await import('@kumiai/rpc')
  const { simpleHandleAccess } = await import('../src/access.js')
  const { createRealGroup } = await import('./fixtures/real-group.js')
  const group = await createRealGroup(1, crypto.randomUUID())
  const calls: Array<string> = []
  const access = simpleHandleAccess({
    key: { groupID: group.committer.handle.groupID, incarnation: 1 },
    stateVersion: () => 0,
    handle: () => group.committer.handle,
    adopt: bindDurableClock({ current: () => 0 }, () => {}),
  })
  await access.mutate(async (handle, persist) => {
    await persist(handle, {
      submit: {
        validate() {
          calls.push('validate')
        },
        close() {
          calls.push('close')
        },
      },
    })
    calls.push('returned')
  })
  expect(calls).toEqual(['validate', 'close', 'returned'])
})

test.each(['resolved', 'rejected'] as const)(
  'portable host persist %s after a fence refusal preserves submission certainty',
  async (settlement) => {
    const { bindDurableClock } = await import('@kumiai/rpc')
    const { simpleHandleAccess } = await import('../src/access.js')
    const { createRealGroup } = await import('./fixtures/real-group.js')
    const group = await createRealGroup(1, crypto.randomUUID())
    const clock = { current: () => 0 }
    const refusal = new EvictionRefused({
      key: { groupID: group.committer.handle.groupID, incarnation: 1 },
      lifecycleGeneration: 1,
      transition: 'refused-portable-submission',
      path: 'received',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [0],
    })
    const calls: Array<string> = []
    const access = simpleHandleAccess({
      key: { groupID: group.committer.handle.groupID, incarnation: 1 },
      stateVersion: () => 0,
      handle: () => group.committer.handle,
      adopt: bindDurableClock(clock, () => {}),
      persist: bindDurableClock(
        clock,
        (...args: Parameters<NonNullable<SimpleHandleAccessParams['persist']>>) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              args[2].fence()
            } catch {
              /* Host mistakenly ignores the refusal. */
            }
          }
          if (settlement === 'rejected') throw refusal
          calls.push('write')
        },
      ),
    })
    const result = await access
      .mutate(async (handle, persist) => {
        await persist(handle, {
          submit: {
            validate() {
              calls.push('validate')
              throw refusal
            },
            close() {
              calls.push('close')
            },
          },
        })
      })
      .catch((error: unknown) => error)
    if (settlement === 'resolved') {
      expect(result).toBeInstanceOf(SubmissionFenceError)
      expect(result).toMatchObject({
        message: 'Persist resolved after its submission fence refused',
        cause: refusal,
      })
      expect(result).not.toBeInstanceOf(EvictionRefused)
      expect(calls).toEqual(['validate', 'write'])
    } else {
      expect(result).toBe(refusal)
      expect(calls).toEqual(['validate'])
    }
  },
)

for (const fenced of [false, true]) {
  test.each(['resolved', 'rejected'] as const)(
    `portable fence refuses late calls after persist %s (already fenced=${fenced})`,
    async (settlement) => {
      const { bindDurableClock } = await import('@kumiai/rpc')
      const { simpleHandleAccess } = await import('../src/access.js')
      const { SubmissionFenceError } = await import('../src/index.js')
      const { createRealGroup } = await import('./fixtures/real-group.js')
      const group = await createRealGroup(1, crypto.randomUUID())
      const calls: Array<string> = []
      const clock = { current: () => 0 }
      const failure = new Error('host persistence failed')
      let retainedFence: (() => void) | undefined
      const access = simpleHandleAccess({
        key: { groupID: group.committer.handle.groupID, incarnation: 1 },
        stateVersion: () => 0,
        handle: () => group.committer.handle,
        adopt: bindDurableClock(clock, () => {}),
        persist: bindDurableClock(
          clock,
          async (...args: Parameters<NonNullable<SimpleHandleAccessParams['persist']>>) => {
            retainedFence = args[2].fence
            if (fenced) retainedFence()
            if (settlement === 'rejected') throw failure
          },
        ),
      })
      const result = await access
        .mutate(async (handle, persist) => {
          await persist(handle, {
            submit: {
              validate() {
                calls.push('validate')
              },
              close() {
                calls.push('close')
              },
            },
          })
        })
        .catch((error: unknown) => error)
      if (settlement === 'rejected') expect(result).toBe(failure)
      else if (fenced) expect(result).toBeUndefined()
      else expect(result).toBeInstanceOf(SubmissionFenceError)
      if (retainedFence === undefined) throw new Error('Host did not receive a fence')
      let lateError: unknown
      try {
        retainedFence()
      } catch (error) {
        lateError = error
      }
      expect(calls).toEqual(fenced ? ['validate', 'close'] : [])
      expect(lateError).toBeInstanceOf(SubmissionFenceError)
    },
  )
}

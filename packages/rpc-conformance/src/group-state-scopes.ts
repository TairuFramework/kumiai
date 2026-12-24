import { describe, expect, test, vi } from 'vitest'

import type { ConformanceGroupState, ConformanceGroupStateStore } from './group-state-store.js'
import type { ConformancePendingAppFrame } from './pending-group-crypto.js'

export type ConformanceGroupStateScopes<
  TScope,
  TStore extends ConformanceGroupStateStore = ConformanceGroupStateStore,
> = {
  base: TScope
  isTransactionBound(scope: TScope): boolean
  withTransaction<TResult>(scope: TScope, fn: (tx: TScope) => Promise<TResult>): Promise<TResult>
  onCommit(scope: TScope, fn: () => void): void
  onRollback(scope: TScope, fn: () => void): void
  store(scope: TScope): Promise<TStore>
}

export type GroupStateScopesConformanceParams<TScope, TStore extends ConformanceGroupStateStore> = {
  label: string
  createScopes():
    | ConformanceGroupStateScopes<TScope, TStore>
    | Promise<ConformanceGroupStateScopes<TScope, TStore>>
  listOpened(store: TStore, groupID: string): Promise<Array<ConformancePendingAppFrame>>
  concurrentBaseReads: boolean
  concurrentTransactions: boolean
}

function state(byte: number): ConformanceGroupState {
  return {
    mlsState: new Uint8Array([byte]),
    credential: '{}',
    epoch: 1,
    ledgerEntries: '[]',
    capabilityTokens: '["capability"]',
    capabilityTokenHistory: '[["0",["old-capability"]]]',
  }
}

function openedRecord(): ConformancePendingAppFrame {
  return {
    frame: { id: 'f', topicID: 'topic', protocol: 'protocol', segment: 0, position: '1' },
    payload: new Uint8Array([1]),
    senderDID: 'did:key:sender',
  }
}

const TRANSACTION_STEPS = 32

type ReservationOutcome = { granted: number | null } | { error: unknown }

function startReservation(store: ConformanceGroupStateStore): Promise<ReservationOutcome> {
  return store
    .reserveSenderGenerations({ groupID: 'g', epoch: 1, current: 0, size: 64, expectedHWM: 0 })
    .then(
      (granted) => ({ granted }),
      (error: unknown) => ({ error }),
    )
}

async function runTransactionSteps(store: ConformanceGroupStateStore): Promise<void> {
  for (let step = 0; step < TRANSACTION_STEPS; step++) await store.get('g')
}

async function expectReservationKept(
  store: ConformanceGroupStateStore,
  reservation: ReservationOutcome,
): Promise<void> {
  const row = await store.get('g')
  if (row == null || row.deleted) throw new Error('missing group state')
  const mark = row.senderGenerationHWM
  if ('granted' in reservation) expect(mark).toBe(reservation.granted)
  expect(
    await store.reserveSenderGenerations({
      groupID: 'g',
      epoch: 1,
      current: mark,
      size: 64,
      expectedHWM: mark,
    }),
  ).toBe(mark + 64)
}

export function testGroupStateScopesConformance<TScope, TStore extends ConformanceGroupStateStore>(
  params: GroupStateScopesConformanceParams<TScope, TStore>,
): void {
  describe(`GroupStateScopes conformance — ${params.label}`, () => {
    test('the base scope is not transaction-bound and a transaction hands out a distinct bound scope', async () => {
      const scopes = await params.createScopes()
      expect(scopes.isTransactionBound(scopes.base)).toBe(false)
      const first = await scopes.withTransaction(scopes.base, async (tx) => {
        expect(tx).not.toBe(scopes.base)
        expect(scopes.isTransactionBound(tx)).toBe(true)
        return tx
      })
      await scopes.withTransaction(scopes.base, async (tx) => {
        expect(tx).not.toBe(first)
      })
    })

    test('an onCommit callback on the base scope runs before onCommit returns', async () => {
      const scopes = await params.createScopes()
      let ran = false
      scopes.onCommit(scopes.base, () => {
        ran = true
      })
      expect(ran).toBe(true)
      expect(() => {
        scopes.onCommit(scopes.base, () => {
          throw new Error('boom')
        })
      }).toThrow('boom')
    })

    test('an onRollback callback on the base scope never runs', async () => {
      const scopes = await params.createScopes()
      const callback = vi.fn()
      scopes.onRollback(scopes.base, callback)
      await expect(
        scopes.withTransaction(scopes.base, async () => {
          throw new Error('boom')
        }),
      ).rejects.toThrow('boom')
      await scopes.withTransaction(scopes.base, async () => {})
      expect(callback).not.toHaveBeenCalled()
    })

    test('a nested withTransaction on a transaction scope runs inline with the same scope', async () => {
      const scopes = await params.createScopes()
      const callback = vi.fn()
      await scopes.withTransaction(scopes.base, async (tx) => {
        expect(
          await scopes.withTransaction(tx, async (nested) => {
            expect(nested).toBe(tx)
            scopes.onCommit(nested, callback)
            return 42
          }),
        ).toBe(42)
        expect(callback).not.toHaveBeenCalled()
      })
      expect(callback).toHaveBeenCalledTimes(1)
    })

    test('commit callbacks run once, in order, after commit and before withTransaction resolves', async () => {
      const scopes = await params.createScopes()
      const order: Array<number> = []
      const rollback = vi.fn()
      const base = await scopes.store(scopes.base)
      let committed: Promise<unknown> | undefined
      expect(
        await scopes.withTransaction(scopes.base, async (tx) => {
          await (await scopes.store(tx)).save({
            groupID: 'g',
            serialized: state(1),
            stateVersion: 0,
            expected: null,
          })
          scopes.onCommit(tx, () => {
            order.push(1)
            committed = base.get('g')
          })
          scopes.onCommit(tx, () => {
            order.push(2)
            throw new Error('boom')
          })
          scopes.onCommit(tx, () => {
            order.push(3)
          })
          scopes.onRollback(tx, rollback)
          await Promise.resolve()
          expect(order).toEqual([])
          return 42
        }),
      ).toBe(42)
      expect(order).toEqual([1, 2, 3])
      expect(await committed).toMatchObject({ serialized: state(1) })
      expect(rollback).not.toHaveBeenCalled()
    })

    test('a rejected transaction keeps none of its writes and runs only its rollback callbacks', async () => {
      const scopes = await params.createScopes()
      const rollback = vi.fn()
      const commit = vi.fn()
      const boom = new Error('boom')
      await expect(
        scopes.withTransaction(scopes.base, async (tx) => {
          scopes.onCommit(tx, commit)
          scopes.onRollback(tx, rollback)
          await (await scopes.store(tx)).save({
            groupID: 'g',
            serialized: state(1),
            stateVersion: 0,
            expected: null,
          })
          throw boom
        }),
      ).rejects.toBe(boom)
      expect(await (await scopes.store(scopes.base)).get('g')).toBeUndefined()
      expect(rollback).toHaveBeenCalledTimes(1)
      expect(commit).not.toHaveBeenCalled()
    })

    test('a transaction store reads rows committed before the transaction', async () => {
      const scopes = await params.createScopes()
      await (await scopes.store(scopes.base)).save({
        groupID: 'g',
        serialized: state(1),
        stateVersion: 0,
        expected: null,
      })
      await scopes.withTransaction(scopes.base, async (tx) => {
        expect(await (await scopes.store(tx)).get('g')).toMatchObject({
          serialized: state(1),
          stateVersion: 0,
        })
      })
    })

    test('a transaction reads its own writes and the base sees them after commit', async () => {
      const scopes = await params.createScopes()
      const base = await scopes.store(scopes.base)
      expect(
        await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null }),
      ).toBe(true)
      await scopes.withTransaction(scopes.base, async (tx) => {
        const store = await scopes.store(tx)
        expect(
          await store.save({
            groupID: 'g',
            serialized: state(2),
            stateVersion: 1,
            expected: { epoch: 1, stateVersion: 0 },
          }),
        ).toBe(true)
        expect(await store.get('g')).toMatchObject({ serialized: state(2), stateVersion: 1 })
      })
      expect(await base.get('g')).toMatchObject({ serialized: state(2), stateVersion: 1 })
    })

    test('a committed transaction write reaches the base store', async () => {
      const scopes = await params.createScopes()
      await scopes.withTransaction(scopes.base, async (tx) => {
        await (await scopes.store(tx)).save({
          groupID: 'g',
          serialized: state(1),
          stateVersion: 0,
          expected: null,
        })
      })
      expect(await (await scopes.store(scopes.base)).get('g')).toMatchObject({
        serialized: state(1),
      })
    })

    test.runIf(params.concurrentBaseReads)(
      'a transaction write is invisible to the base store until commit',
      async () => {
        const scopes = await params.createScopes()
        const base = await scopes.store(scopes.base)
        await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null })
        await scopes.withTransaction(scopes.base, async (tx) => {
          await (await scopes.store(tx)).save({
            groupID: 'g',
            serialized: state(2),
            stateVersion: 1,
            expected: { epoch: 1, stateVersion: 0 },
          })
          expect(await base.get('g')).toMatchObject({ serialized: state(1), stateVersion: 0 })
        })
      },
    )

    test('a rolled-back saveOpened leaves neither the state nor the record', async () => {
      const scopes = await params.createScopes()
      const base = await scopes.store(scopes.base)
      await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null })
      await expect(
        scopes.withTransaction(scopes.base, async (tx) => {
          expect(
            await (await scopes.store(tx)).saveOpened({
              groupID: 'g',
              serialized: state(2),
              stateVersion: 1,
              expected: { epoch: 1, stateVersion: 0 },
              record: openedRecord(),
            }),
          ).toBe(true)
          throw new Error('boom')
        }),
      ).rejects.toThrow('boom')
      expect(await base.get('g')).toMatchObject({ serialized: state(1), stateVersion: 0 })
      expect(await params.listOpened(base, 'g')).toEqual([])
    })

    test('a second writer at a stale version loses after the first commits', async () => {
      const scopes = await params.createScopes()
      const base = await scopes.store(scopes.base)
      await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null })
      for (const byte of [2, 3]) {
        expect(
          await scopes.withTransaction(scopes.base, async (tx) => {
            return (await scopes.store(tx)).save({
              groupID: 'g',
              serialized: state(byte),
              stateVersion: 1,
              expected: { epoch: 1, stateVersion: 0 },
            })
          }),
        ).toBe(byte === 2)
      }
      expect(await base.get('g')).toMatchObject({ serialized: state(2), stateVersion: 1 })
    })

    test.each([
      { access: 'read', write: false },
      { access: 'wrote', write: true },
    ])(
      'a base reservation stays when a transaction that $access the group rolls back',
      async ({ write }) => {
        const scopes = await params.createScopes()
        const base = await scopes.store(scopes.base)
        await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null })
        const boom = new Error('boom')
        let reservation: Promise<ReservationOutcome> | undefined
        await expect(
          scopes.withTransaction(scopes.base, async (tx) => {
            const store = await scopes.store(tx)
            await store.get('g')
            if (write)
              await store.save({
                groupID: 'g',
                serialized: state(2),
                stateVersion: 1,
                expected: { epoch: 1, stateVersion: 0 },
              })
            reservation = startReservation(base)
            await runTransactionSteps(store)
            throw boom
          }),
        ).rejects.toBe(boom)
        if (reservation == null) throw new Error('missing reservation')
        await expectReservationKept(base, await reservation)
      },
    )

    test.each(['save', 'saveOpened'] as const)(
      'a base reservation made between the read and the %s of a transaction is kept',
      async (method) => {
        const scopes = await params.createScopes()
        const base = await scopes.store(scopes.base)
        await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null })
        let reservation: Promise<ReservationOutcome> | undefined
        await scopes
          .withTransaction(scopes.base, async (tx) => {
            const store = await scopes.store(tx)
            await store.get('g')
            reservation = startReservation(base)
            await runTransactionSteps(store)
            const next = {
              groupID: 'g',
              serialized: state(2),
              stateVersion: 1,
              expected: { epoch: 1, stateVersion: 0 },
            }
            if (method === 'save') await store.save(next)
            else await store.saveOpened({ ...next, record: openedRecord() })
          })
          .catch(() => {})
        if (reservation == null) throw new Error('missing reservation')
        await expectReservationKept(base, await reservation)
      },
    )

    const concurrentCases = [
      {
        name: 'concurrent transactions writing one group at the same expected version: one wins',
        rollback: false,
        expectedVersion: 0,
        wins: false,
      },
      {
        name: 'a writer blocked by a transaction that rolls back proceeds against the committed value',
        rollback: true,
        expectedVersion: 0,
        wins: true,
      },
      {
        name: "a blocked writer's compare-and-swap is evaluated after the lock is released",
        rollback: false,
        expectedVersion: 1,
        wins: true,
      },
    ]
    for (const scenario of concurrentCases) {
      test.runIf(params.concurrentTransactions)(scenario.name, async () => {
        const scopes = await params.createScopes()
        const base = await scopes.store(scopes.base)
        await base.save({ groupID: 'g', serialized: state(1), stateVersion: 0, expected: null })
        const written = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const started = Promise.withResolvers<void>()
        const boom = new Error('boom')
        const first = scopes.withTransaction(scopes.base, async (tx) => {
          expect(await (await scopes.store(tx)).get('g')).toMatchObject({ stateVersion: 0 })
          expect(
            await (await scopes.store(tx)).save({
              groupID: 'g',
              serialized: state(2),
              stateVersion: 1,
              expected: { epoch: 1, stateVersion: 0 },
            }),
          ).toBe(true)
          written.resolve()
          await release.promise
          if (scenario.rollback) throw boom
        })
        const firstResult = first.catch((error: unknown) => error)
        await written.promise
        let secondSettled = false
        const second = scopes.withTransaction(scopes.base, async (tx) => {
          expect(await (await scopes.store(tx)).get('g')).toMatchObject({ stateVersion: 0 })
          const saving = (await scopes.store(tx)).save({
            groupID: 'g',
            serialized: state(3),
            stateVersion: scenario.expectedVersion + 1,
            expected: { epoch: 1, stateVersion: scenario.expectedVersion },
          })
          started.resolve()
          const result = await saving
          secondSettled = true
          return result
        })
        try {
          await started.promise
          await Promise.resolve()
          expect(secondSettled).toBe(false)
        } finally {
          release.resolve()
        }
        expect(await firstResult).toBe(scenario.rollback ? boom : undefined)
        expect(await second).toBe(scenario.wins)
        expect(await base.get('g')).toMatchObject({
          serialized: state(scenario.wins ? 3 : 2),
          stateVersion: scenario.wins ? scenario.expectedVersion + 1 : 1,
        })
      })
    }
  })
}

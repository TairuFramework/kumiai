import { describe, expect, test } from 'vitest'

import type {
  ConformanceGroupKey,
  ConformanceGroupTransaction,
  ConformancePersistenceFixture,
  ConformanceStoragePendingAppFrame,
  HandlerConformanceParams,
  HandlerConformancePorts,
} from './persistence-fixture.js'

export type HandlerFixture<TTx extends ConformanceGroupTransaction> = ConformancePersistenceFixture<
  HandlerConformancePorts<TTx>
>

export function handlerRecord(
  key: ConformanceGroupKey,
  id: string,
  position = id,
  protocol = 'chat',
): ConformanceStoragePendingAppFrame {
  const frame = {
    ...key,
    id,
    position,
    protocol,
    procedure: 'posted',
    topicID: 'handler-topic',
    segment: 3,
  }
  return {
    frame,
    payload: new TextEncoder().encode(
      JSON.stringify({ payload: { typ: 'event', prc: 'posted', data: { id } } }),
    ),
    senderDID: 'did:key:conformance-sender',
    epoch: 3,
    idempotencyKey: JSON.stringify([
      'kumiai/frame/v1',
      key.groupID,
      key.incarnation,
      frame.topicID,
      position,
      protocol,
      frame.procedure,
    ]),
  }
}

export async function saveHandlerRecords<TTx extends ConformanceGroupTransaction>(
  fixture: HandlerFixture<TTx>,
  key: ConformanceGroupKey,
  records: Array<ConformanceStoragePendingAppFrame>,
): Promise<void> {
  await fixture.entry().run(
    { groupID: key.groupID, mutationID: crypto.randomUUID() },
    async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
    async (stores) => {
      await stores.incarnation(key.incarnation).pending.put(records)
    },
  )
}

export function handlerPending<TTx extends ConformanceGroupTransaction>(
  fixture: HandlerFixture<TTx>,
  key: ConformanceGroupKey,
) {
  return fixture.entry().read(key.groupID, (reads) => reads.pendingFrames(key.incarnation))
}

export function handlerCursor<TTx extends ConformanceGroupTransaction>(
  fixture: HandlerFixture<TTx>,
  key: ConformanceGroupKey,
) {
  return fixture
    .entry()
    .read(key.groupID, (reads) => reads.appCursor(key.incarnation, 'handler-topic'))
}

export function testHandlerCompletionConformance<TTx extends ConformanceGroupTransaction>(
  params: HandlerConformanceParams<TTx>,
): void {
  for (const ownershipContext of [
    undefined,
    ...(params.ownershipContext === undefined ? [] : [params.ownershipContext]),
  ]) {
    runHandlerCompletionConformance({
      ...params,
      label: `${params.label} -- ${ownershipContext === undefined ? 'without port' : 'with port'}`,
      ownershipContext,
      createFixture: (id, options) =>
        params.createFixture(id, {
          ...options,
          ...(ownershipContext === undefined ? {} : { ownershipContext: ownershipContext() }),
        }),
    })
  }
}

function runHandlerCompletionConformance<TTx extends ConformanceGroupTransaction>(
  params: HandlerConformanceParams<TTx>,
): void {
  describe(`${params.label} handler completion`, () => {
    test('captured transactional handlers advance the clock only after commit, including external host writes', async () => {
      const key = { groupID: 'handler-clock', incarnation: 1 }
      const fixture = await params.createFixture(key.groupID)
      try {
        const clock = () => fixture.entry().writeVersion(key.groupID)
        await saveHandlerRecords(fixture, key, [
          handlerRecord(key, 'clock-first'),
          handlerRecord(key, 'clock-second'),
        ])
        const completion = fixture.ports.completion(key)
        let before = clock()
        await completion.transact(['clock-first'], async (tx) => {
          await params.writeSideRow(tx, 'clock-effect', new Uint8Array([1]))
          expect(clock()).toBe(before)
        })
        expect(clock()).toBeGreaterThan(before)
        before = clock()
        const failure = new Error('rollback handler')
        await expect(
          completion.transact(['clock-second'], async (tx) => {
            await params.writeSideRow(tx, 'clock-effect', new Uint8Array([2]))
            throw failure
          }),
        ).rejects.toBe(failure)
        expect(clock()).toBe(before)
        await completion.complete(['clock-second'])
        expect(clock()).toBeGreaterThan(before)
        before = clock()
        await saveHandlerRecords(fixture, key, [handlerRecord(key, 'clock-external')])
        expect(clock()).toBeGreaterThan(before)
        before = clock()
        await handlerPending(fixture, key)
        expect(clock()).toBe(before)
      } finally {
        await fixture.close()
      }
    })

    for (const timing of ['synchronous', 'after await'] as const) {
      test(`transactional completion root ${timing} obeys ownership diagnostics`, async () => {
        const key = { groupID: 'handler-root', incarnation: 1 }
        const f = await params.createFixture(key.groupID)
        let enter!: () => void
        const entered = new Promise<void>((resolve) => {
          enter = resolve
        })
        let release!: () => void
        const released = new Promise<void>((resolve) => {
          release = resolve
        })
        let outcome: PromiseSettledResult<unknown> | undefined
        let nested: Promise<void> | undefined
        let completion: Promise<void> | undefined
        try {
          const record = handlerRecord(key, 'root-effect')
          await saveHandlerRecords(f, key, [record])
          completion = f.ports.completion(key).transact(['root-effect'], async (tx, records) => {
            expect(records).toEqual([record])
            if (timing === 'after await')
              await params.writeSideRow(tx, 'root-effect', record.payload)
            nested = f.ports.device.groups.load(key.groupID).then(
              (value) => {
                outcome = { status: 'fulfilled', value }
              },
              (reason: unknown) => {
                outcome = { status: 'rejected', reason }
              },
            )
            enter()
            await released
            await params.writeSideRow(tx, 'root-effect', record.payload)
          })
          await entered
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          if (timing === 'synchronous' || params.ownershipContext !== undefined) {
            expect(
              outcome,
              `${params.ownershipContext === undefined ? 'absent' : 'supplied'} context rejects transactional completion root ${timing}`,
            ).toMatchObject({
              status: 'rejected',
              reason: { name: 'ReentrantOwnershipError' },
            })
          } else {
            expect(
              outcome,
              'absent context cannot diagnose a completion root after await',
            ).toBeUndefined()
          }
          release()
          await completion
          await nested
          if (timing === 'after await' && params.ownershipContext === undefined) {
            expect(
              outcome,
              'undetected completion root completes after ownership release',
            ).toMatchObject({
              status: 'fulfilled',
              value: { groupID: key.groupID },
            })
          }
          expect(await f.inspectSideRow('root-effect')).toEqual(record.payload)
          expect((await handlerPending(f, key)).some((r) => r.frame.id === 'root-effect')).toBe(
            false,
          )
          expect(await handlerCursor(f, key)).toBeNull()
        } finally {
          release()
          await completion
          await nested
          await f.close()
        }
      })
    }

    test('completion removes only saved IDs without prefix proof', async () => {
      const key = { groupID: 'handler-completion', incarnation: 1 }
      const f = await params.createFixture(key.groupID)
      try {
        const a = handlerRecord(key, 'A', '10')
        const b = handlerRecord(key, 'B', '2')
        await saveHandlerRecords(f, key, [a, b])
        const before = await handlerPending(f, key)
        const unrelated = (await f.inspectRawBytes()).filter(
          (r) =>
            !(
              r.groupID === key.groupID &&
              (['group-owner', 'lifetime'].includes(r.namespace) ||
                (r.namespace === 'pending' && ['A', 'B'].includes(r.recordID)))
            ),
        )
        expect(await handlerCursor(f, key)).toBeNull()
        await f.ports.completion(key).complete(['B', 'B', 'missing'])
        expect(await handlerPending(f, key)).toEqual(before.filter((r) => r.frame.id !== 'B'))
        expect(await handlerCursor(f, key)).toBeNull()
        await f.ports.completion(key).complete(['A'])
        expect(await handlerPending(f, key)).toEqual(
          before.filter((r) => !['A', 'B'].includes(r.frame.id)),
        )
        expect(await handlerCursor(f, key)).toBeNull()
        expect(
          (await f.inspectRawBytes()).filter(
            (r) =>
              !(
                r.groupID === key.groupID &&
                (['group-owner', 'lifetime'].includes(r.namespace) ||
                  (r.namespace === 'pending' && ['A', 'B'].includes(r.recordID)))
              ),
          ),
        ).toEqual(unrelated)
        const reopened = await f.reopen()
        expect(await handlerPending(f, key)).toEqual(
          before.filter((r) => !['A', 'B'].includes(r.frame.id)),
        )
        expect(await handlerCursor(f, key)).toBeNull()
        const rows = await f.inspectRows()
        let hooks = 0
        f.onPhase('hook', () => {
          hooks++
        })
        await reopened.completion(key).complete(['A', 'B', 'missing'])
        let invoked = false
        await reopened.completion(key).transact(['A', 'B', 'missing'], async () => {
          invoked = true
        })
        expect(invoked).toBe(false)
        expect(hooks).toBe(0)
        expect(await f.inspectRows()).toEqual(rows)
      } finally {
        await f.close()
      }
    })

    for (const fault of ['before-commit', 'commit-then-reject'] as const) {
      test(`transactional effect and saved completion share ${fault} outcome`, async () => {
        const key = { groupID: `handler-${fault}`, incarnation: 1 }
        const f = await params.createFixture(key.groupID)
        try {
          const record = handlerRecord(key, 'effect', '10')
          await saveHandlerRecords(f, key, [record])
          const before = await handlerPending(f, key)
          let committed = 0
          let rolledBack = 0
          const effect = async (tx: TTx, records: Array<ConformanceStoragePendingAppFrame>) => {
            expect(records).toEqual([record])
            await params.writeSideRow(tx, 'handler-effect', record.payload)
            tx.onCommit(() => {
              committed++
            })
            tx.onRollback(() => {
              rolledBack++
            })
          }
          if (fault === 'before-commit') f.failNext(fault)
          else f.commitThenReject()
          const result = f.ports.completion(key).transact(['effect'], effect)
          if (fault === 'before-commit') {
            await expect(result).rejects.toThrow()
            expect(await handlerPending(f, key)).toEqual(before)
            expect(await f.inspectSideRow('handler-effect')).toBeNull()
            expect(committed).toBe(0)
            expect(rolledBack).toBe(1)
            await f.ports.completion(key).transact(['effect'], effect)
          } else await result
          expect(committed).toBe(1)
          expect(await f.inspectSideRow('handler-effect')).toEqual(record.payload)
          expect((await handlerPending(f, key)).some((r) => r.frame.id === 'effect')).toBe(false)
          expect(await handlerCursor(f, key)).toBeNull()
          const reopened = await f.reopen()
          let duplicate = false
          await reopened.completion(key).transact(['effect'], async () => {
            duplicate = true
          })
          expect(duplicate).toBe(false)
          expect(await f.inspectSideRow('handler-effect')).toEqual(record.payload)
        } finally {
          await f.close()
        }
      })
    }
  })
}

import { afterEach, describe, expect, test, vi } from 'vitest'

import { createHandlerCompletion } from '../src/handler-completion.js'
import { memoryGroupOwnerQueues } from '../src/memory-group-persistence.js'
import { memoryTransactionEntry } from '../src/memory-group-state.js'
import { createRestoreQuarantineWriter } from '../src/memory-incarnation-stores.js'
import type { MemoryTransaction, TransactionalGroupEffects } from '../src/persistence-types.js'
import { memoryFaults } from '../src/testing.js'
import { keys, restoreFixture, savedEntry, work } from './fixtures/restore-quarantine.js'

afterEach(() => vi.restoreAllMocks())
for (const supplied of [false, true])
  describe(`restore quarantine (ownershipContext=${supplied})`, () => {
    test('declared restore atomically fails certified and unproven entries', async () => {
      const f = await restoreFixture(supplied)
      const before = f.db.snapshot()
      const versions = await Promise.all(keys.map((key) => f.view(key)))
      for (const groupID of work.remainingGroups) await f.quarantine(groupID)
      for (const [index, key] of keys.entries()) {
        const view = await f.view(key)
        expect(view.life?.restorePending, 'hold co-commits with every restored removal').toBe(true)
        expect(view.entries, 'certified and unproven debt across all incarnations').toEqual([])
        expect(view.settlement).toBeNull()
        expect(view.events).toEqual([
          { ...key, id: 'unacked', kind: 'accepted', entry: savedEntry(key.incarnation, 7) },
          ...[7, 9].map((seq) => ({
            ...key,
            id: JSON.stringify([
              'database-restored',
              'declared-backup',
              key.groupID,
              key.incarnation,
              seq,
            ]),
            kind: 'failed',
            reason: 'database-restored',
            entry: { ...savedEntry(key.incarnation, seq), status: 'failed' },
          })),
        ])
        expect(view.metadata).toEqual({
          ...versions[index]?.metadata,
          version: (versions[index]?.metadata?.version ?? 0) + 1,
        })
      }
      const after = f.db.snapshot()
      for (const namespace of [
        'state',
        'trust',
        'checkpoints',
        'control',
        'pending',
        'poison',
        'cursor',
        'anchor',
        'recovery-request',
        'device-package',
        'device-last-resort',
        'device-receipt',
        'device-cleanup',
        'device-restore',
      ])
        expect(after[namespace], `preserves ${namespace}`).toEqual(before[namespace])
      expect((await f.device.load()).restoreWork).toEqual(work)
      expect(f.privateOpens(), 'administrative accounting never opens private state').toBe(0)
    })

    test('restore quarantine requires no readable MLS state', async () => {
      for (const damage of ['corrupt', 'null', 'malformed'] as const) {
        const f = await restoreFixture(supplied)
        for (const key of keys) {
          if (damage === 'corrupt')
            memoryFaults(f.db).forceCommittedRow(
              'state',
              JSON.stringify([key.groupID, key.incarnation, 'current']),
              new Uint8Array([255]),
            )
          else
            await f.put(
              { ...key, namespace: 'state', recordID: 'current' },
              damage === 'null' ? null : { malformed: true },
            )
        }
        f.reopen()
        memoryFaults(f.db).forceCommittedRow(
          'control',
          JSON.stringify(['restore-A', 1, 'current']),
          new Uint8Array([255]),
        )
        f.open.mockClear()
        const before = f.db.snapshot().state
        const controlBefore = f.db.snapshot().control
        await f.quarantine()
        expect(f.privateOpens(), 'zero private restore/decrypt invocations').toBe(0)
        expect(f.sourceRestore, 'quarantine never restores an MLS source').not.toHaveBeenCalled()
        expect(f.network, 'quarantine never initiates source network work').not.toHaveBeenCalled()
        expect(f.db.snapshot().state).toEqual(before)
        expect(f.db.snapshot().control).toEqual(controlBefore)
        expect(await f.get({ ...keys[0], namespace: 'outbox', recordID: '7' })).toBeNull()
      }
      for (const namespace of ['outbox', 'device-restore']) {
        const f = await restoreFixture(supplied)
        const id = [...(f.db.snapshot()[namespace]?.keys() ?? [])][0]
        if (id === undefined) throw new Error('Missing corruptible fixture row')
        memoryFaults(f.db).forceCommittedRow(namespace, id, new Uint8Array([255]))
        const before = f.db.snapshot()
        await expect(f.quarantine()).rejects.toThrow()
        expect(f.db.snapshot(), 'required outbox/work decoding rolls back all effects').toEqual(
          before,
        )
      }
    })

    test('forged restore events cannot authorise certified deletion', async () => {
      const f = await restoreFixture(supplied)
      for (const declared of [
        null,
        { ...work, id: 'wrong-work' },
        { ...work, remainingGroups: ['restore-B'] },
      ]) {
        await f.declare(declared)
        const before = f.db.snapshot()
        await expect(f.quarantine()).rejects.toThrow()
        expect(f.db.snapshot()).toEqual(before)
      }
      await f.declare()
      const before = f.db.snapshot()
      for (const operation of [
        'remove',
        'settlement',
        'clear',
        'transport',
        'copied-writer',
      ] as const) {
        const current = await f.device.load()
        const life = await f.device.groups.load('restore-A')
        if (life === null) throw new Error('Missing lifetime')
        const mutationID = crypto.randomUUID()
        await expect(
          f.device.transition(
            {
              expectedRevision: current.revision,
              mutationID,
              group: {
                groupID: 'restore-A',
                mutationID,
                expected: { revision: life.revision, activeIncarnation: life.activeIncarnation },
              },
            },
            async (stores) => {
              if (stores.group === null) throw new Error('Missing group participant')
              const rows = stores.group.incarnation(1)
              await rows.meta.putEvents([
                {
                  ...keys[0],
                  id: JSON.stringify(['database-restored', work.id, 'restore-A', 1, 7]),
                  kind: 'failed',
                  reason: 'database-restored',
                  entry: { ...savedEntry(1, 7), status: 'failed' },
                },
              ])
              if (operation === 'remove') await rows.outbox.remove([7])
              if (operation === 'settlement') await rows.meta.putSettlement(7, null)
              if (operation === 'clear') await rows.outbox.clear()
              if (operation === 'transport') await rows.clearTransport()
              if (operation === 'copied-writer') {
                const entry = memoryTransactionEntry(stores.tx.rows)
                if (entry === undefined) throw new Error('Missing current owner')
                await createRestoreQuarantineWriter({
                  tx: { ...stores.tx },
                  key: keys[0],
                  atRest: f.atRest,
                  entry,
                  workID: work.id,
                })()
              }
            },
          ),
          'ordinary forged events never grant certified removal authority',
        ).rejects.toThrow()
        expect(f.db.snapshot()).toEqual(before)
      }
      await f.quarantine()
      expect((await f.view(keys[0])).entries).toEqual([])
    })

    test('restore captures the status effect getter once before finalisation', async () => {
      let armed = false
      let phase = (): string | undefined => undefined
      const getterPhases: Array<string | undefined> = []
      const effectPhases: Array<string | undefined> = []
      const called: Array<string> = []
      const committed: Array<string> = []
      const statusEffect: NonNullable<TransactionalGroupEffects<MemoryTransaction>['outbox']> =
        async function (this: TransactionalGroupEffects<MemoryTransaction>, tx, event) {
          expect(this, 'captured status effect retains its receiver').toBe(effects)
          effectPhases.push(memoryTransactionEntry(tx.rows)?.phase)
          called.push(event.id)
          tx.onCommit(() => committed.push(event.id))
        }
      const effects: TransactionalGroupEffects<MemoryTransaction> = {
        get outbox() {
          if (!armed) return undefined
          getterPhases.push(phase())
          return getterPhases.length === 1 ? statusEffect : undefined
        },
      }
      const f = await restoreFixture(supplied, effects)
      const owners = memoryGroupOwnerQueues(f.db)
      if (owners === undefined) throw new Error('Missing restore ownership queues')
      phase = () => owners.current()?.phase
      armed = true
      await f.quarantine()
      expect(getterPhases, 'one getter evaluation in work before finalisation').toEqual(['work'])
      const expected = [
        '["database-restored","declared-backup","restore-A",1,7]',
        '["database-restored","declared-backup","restore-A",1,9]',
        '["database-restored","declared-backup","restore-A",2,7]',
        '["database-restored","declared-backup","restore-A",2,9]',
      ]
      expect(called, 'one transactional status effect per restored entry').toEqual(expected)
      expect(effectPhases).toEqual(['effects', 'effects', 'effects', 'effects'])
      expect(committed, 'every status effect participates in the proven transaction').toEqual(
        expected,
      )
      expect((await f.view(keys[0])).entries).toEqual([])
      expect((await f.view(keys[1])).entries).toEqual([])
    })

    test('restore proof exposes hold failure events and removal together', async () => {
      const notifications: Array<unknown> = []
      const proofViews: Array<unknown> = []
      const f = await restoreFixture(supplied, {
        async outbox(tx, event) {
          tx.onCommit(() => {
            notifications.push(event)
            proofViews.push(f.db.snapshot())
          })
        },
      })
      f.assertAuthority()
      for (const point of ['after-first-write', 'before-commit'] as const) {
        const before = f.db.snapshot()
        memoryFaults(f.db).failNext(point)
        await expect(f.quarantine()).rejects.toThrow()
        expect(f.db.snapshot()).toEqual(before)
        expect(notifications).toEqual([])
      }
      for (const outcome of ['rollback', 'commit'] as const) {
        const before = f.db.snapshot()
        const fault = memoryFaults(f.db).rejectCommitPending()
        let settled = false
        const result = f.quarantine().then(
          () => {
            settled = true
          },
          (error: unknown) => error,
        )
        await Promise.race([
          fault.rejected,
          result.then((value) => {
            throw new Error('Quarantine settled before outcome ambiguity', { cause: value })
          }),
        ])
        await fault.barrierWaiting
        const progressed: Array<string> = []
        const readers = [
          f.device.load().then(() => progressed.push('D')),
          f.device.groups.load('restore-A').then(() => progressed.push('G')),
        ]
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(settled).toBe(false)
        expect(progressed).toEqual([])
        expect(notifications, 'no early status notifications').toEqual([])
        await fault.finish(outcome)
        const value = await result
        if (outcome === 'rollback') {
          expect(value).toMatchObject({ name: 'StorageOutcomeUnknownError' })
          expect(f.db.snapshot()).toEqual(before)
          expect(notifications).toEqual([])
        } else {
          expect(value).toBeUndefined()
          expect(settled).toBe(true)
          expect(notifications).toHaveLength(4)
          for (const view of proofViews)
            expect(view, 'proof hooks observe both markers and all restored effects').toEqual(
              f.db.snapshot(),
            )
          expect((await f.view(keys[0])).entries).toEqual([])
          expect((await f.view(keys[0])).life?.restorePending).toBe(true)
        }
        await Promise.all(readers)
      }
      const tampered = await restoreFixture(supplied, {
        async outbox(tx) {
          tx.rows['device-restore']?.clear()
        },
      })
      const unchanged = tampered.db.snapshot()
      await expect(
        tampered.quarantine(),
        'effects cannot alter undeclared namespaces',
      ).rejects.toThrow('Restore effect changed a reserved namespace')
      expect(tampered.db.snapshot()).toEqual(unchanged)
    })

    test('acknowledged restore events never regenerate', async () => {
      const f = await restoreFixture(supplied)
      await f.quarantine()
      const once = f.db.snapshot()
      f.reopen()
      await f.quarantine()
      expect(f.db.snapshot(), 'already held empty groups are exact no-ops').toEqual(once)
      for (const key of keys.filter((key) => key.groupID === 'restore-A')) {
        const view = await f.view(key)
        for (const event of view.events) await f.device.groups.ports(key).outbox.ackEvent(event.id)
      }
      const acknowledged = f.db.snapshot()
      f.reopen()
      await f.quarantine()
      expect(f.db.snapshot(), 'acknowledged failures never regenerate').toEqual(acknowledged)
      expect((await f.device.load()).restoreWork).toEqual(work)
    })

    test('quarantine fails certified debt while canonical plaintext completion survives', async () => {
      const f = await restoreFixture(supplied)
      await f.quarantine()
      expect((await f.view(keys[0])).entries, 'certified terminal debt fails immediately').toEqual(
        [],
      )
      expect(await f.capability().read('restore-A', (reads) => reads.pendingFrames(1))).toEqual([
        f.pending,
      ])
      const completion = createHandlerCompletion({ persistence: f.device.groups, key: keys[0] })
      const completed: Array<unknown> = []
      await completion.transact([f.pending.frame.id], async (tx, records) => {
        expect(records).toEqual([f.pending])
        tx.onCommit(() => {
          completed.push(records)
        })
      })
      expect(completed).toEqual([[f.pending]])
      expect(await f.capability().read('restore-A', (reads) => reads.pendingFrames(1))).toEqual([])
      expect(f.privateOpens(), 'completion stays source-free').toBe(0)
      expect(f.sourceRestore).not.toHaveBeenCalled()
      expect(f.network).not.toHaveBeenCalled()
      expect((await f.device.load()).restoreWork).toEqual(work)
    })
  })

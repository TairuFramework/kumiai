import { encodeClientState } from '@kumiai/mls'
import { forkEventID, type GroupForkEvidence, recoveryUnavailableEventID } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { currentCheckpointFact, prepareCheckpointInstallation } from '../src/checkpoint-capture.js'
import { retirementDomain } from '../src/closing-preparation.js'
import {
  bindEntryCapability,
  coordinatorBinding,
  type EntryReads,
  entryCapability,
} from '../src/entry-capability.js'
import {
  createGroupSafety,
  DisplacedGroupHandleError,
  ForkReportRefusedError,
  ManualRecoveryUnavailableError,
} from '../src/index.js'
import {
  GroupStateConflictError,
  GroupUnavailableError,
  RegistryRetiringError,
} from '../src/persistence-errors.js'
import type { GroupKey } from '../src/persistence-types.js'
import { registryConsumers } from '../src/registry/consumers.js'
import { registrySafety } from '../src/registry/safety.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import { deferred } from '../src/runtime.js'
import { copyEntryReads } from './fixtures/entry-reads.js'
import { createRetainingOwnershipContext } from './fixtures/ownership-context.js'
import {
  createRegistryFixture,
  type RegistryFixture,
  registryFixtureRestore,
  registryFixtureRetirement,
  registryFixtureSafety,
  registryFixtureSafetyParams,
} from './fixtures/registry.js'

function entry(fixture: RegistryFixture) {
  const value = entryCapability(fixture.device.groups)
  if (value === null) throw new Error('Missing entry capability')
  return value
}
async function safety(fixture: RegistryFixture) {
  return registryFixtureSafety(fixture)
}
async function authenticatorEvidence(
  fixture: RegistryFixture,
  key: GroupKey,
): Promise<GroupForkEvidence & { kind: 'epoch-authenticator' }> {
  const trust = await fixture.device.groups.loadTrust(key.groupID)
  if (trust === null) throw new Error('Missing trust')
  const local = trust.installed.authenticator.slice()
  const remote = local.slice()
  remote[0] = (remote[0] ?? 0) ^ 1
  return { kind: 'epoch-authenticator', epoch: trust.installed.epoch, local, remote }
}
function overrideReads(fixture: RegistryFixture, fn: (reads: EntryReads) => EntryReads) {
  const capability = entry(fixture)
  const binding = coordinatorBinding(fixture.device.groups)
  if (binding === null) throw new Error('Missing binding')
  bindEntryCapability({
    persistence: fixture.device.groups,
    coordinatorBinding: binding,
    capability: {
      ...capability,
      read: (groupID, read) => capability.read(groupID, (reads) => read(fn(reads))),
      run: (request, prepare, work) =>
        capability.run(request, (reads, closing) => prepare(fn(reads), closing), work),
    },
  })
}
async function queued(fixture: RegistryFixture, groupID: string) {
  const started = deferred<void>()
  const release = deferred<void>()
  const pending = entry(fixture).read(groupID, async () => {
    started.resolve()
    await release.promise
  })
  await started.promise
  return { release: () => release.resolve(), pending }
}
async function move(fixture: RegistryFixture, key: GroupKey, incarnation: number) {
  const record = await fixture.device.groups.loadState(key)
  const trust = await fixture.device.groups.loadTrust(key.groupID)
  if (record === null || record.deleted || record.state === null) throw new Error('Missing source')
  const handle =
    incarnation === key.incarnation
      ? await fixture.advance(
          await registryFixtureRestore(fixture)({ ...record, state: record.state }),
        )
      : await fixture.makeHandle(0)
  const nextKey = { ...key, incarnation }
  const next = {
    ...record,
    ...nextKey,
    version: incarnation === key.incarnation ? record.version + 1 : 1,
    state: encodeClientState(handle.state),
    epoch: Number(handle.epoch),
    epochAuthenticator: handle.state.keySchedule.epochAuthenticator.slice(),
  }
  const mutationID = crypto.randomUUID()
  return () =>
    entry(fixture).run(
      { groupID: key.groupID, mutationID },
      async (reads, closing) => {
        const life = await reads.lifetime()
        if (life === null) throw new Error('Missing lifetime')
        const lifetime =
          incarnation === key.incarnation
            ? null
            : {
                ...life,
                latestIncarnation: incarnation,
                activeIncarnation: incarnation,
                revision: life.revision + 1,
                mutationID,
              }
        const prepared = {
          expected: life,
          value: {
            state: next,
            lifetime,
            trust: await recoveryTrustFor(handle, nextKey, trust),
            checkpoint: await prepareCheckpointInstallation({
              key: nextKey,
              handle,
              mutationID,
              stateVersion: next.version,
              previousFact: currentCheckpointFact(await reads.checkpoints())?.canonical ?? null,
            }),
          },
        }
        return lifetime === null
          ? prepared
          : closing.freeze({
              source: key,
              reason: 'switch',
              prepared,
              domain: await retirementDomain(reads, lifetime, [next]),
            })
      },
      async (stores, prepared) => {
        if (prepared.lifetime !== null) await stores.lifetime.save(prepared.lifetime)
        await stores.incarnation(incarnation).state.save(prepared.state)
        await stores.trust.save(prepared.trust)
        await stores.checkpoints.put(prepared.checkpoint)
        if (!prepared.state.terminal)
          await stores.checkpoints.put({
            kind: 'publication',
            id: `publication:${prepared.checkpoint.id}`,
            key: nextKey,
            factID: prepared.checkpoint.id,
            frame: null,
            publishID: null,
            accepted: false,
            nextHeartbeatAt: null,
          })
      },
    )
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`group safety (${mode})`, () => {
    const groupID = `safety-${mode}`
    const key = { groupID, incarnation: 1 }
    const create = () => createRegistryFixture({ mode, groupID, setup: 'seeded' })

    test.each(['lifetime', 'apply'] as const)(
      'report preserves a %s conflict raised in work',
      async (boundary) => {
        const fixture = await create()
        try {
          const capability = entry(fixture)
          const binding = coordinatorBinding(fixture.device.groups)
          if (binding === null) throw new Error('Missing binding')
          const conflict = new GroupStateConflictError('Concurrent report transition moved')
          bindEntryCapability({
            persistence: fixture.device.groups,
            coordinatorBinding: binding,
            capability: {
              ...capability,
              run: (request, prepare, work) => {
                return capability.run(request, prepare, (stores, prepared) => {
                  return work(
                    {
                      ...stores,
                      lifetime: {
                        ...stores.lifetime,
                        load: async () => {
                          if (boundary === 'lifetime') throw conflict
                          return stores.lifetime.load()
                        },
                      },
                      incarnation: (incarnation) => {
                        const target = stores.incarnation(incarnation)
                        return {
                          ...target,
                          control: {
                            ...target.control,
                            apply: async () => {
                              throw conflict
                            },
                          },
                        }
                      },
                    },
                    prepared,
                  )
                })
              },
            },
          })
          const api = await safety(fixture)
          const before = await fixture.inspectRows()
          await expect(api.reportFork(key, await authenticatorEvidence(fixture, key))).rejects.toBe(
            conflict,
          )
          expect(await fixture.inspectRows()).toEqual(before)
        } finally {
          await fixture.close()
        }
      },
    )

    test('report preserves invalid refusal for a control read conflict', async () => {
      const fixture = await create()
      try {
        const conflict = new GroupStateConflictError('Unreadable report control')
        overrideReads(fixture, (reads) =>
          copyEntryReads(reads, {
            control: async () => {
              throw conflict
            },
          }),
        )
        const api = await safety(fixture)
        const before = await fixture.inspectRows()
        const work = api.reportFork(key, await authenticatorEvidence(fixture, key))
        await expect(work).rejects.toBeInstanceOf(GroupUnavailableError)
        await expect(work).rejects.toMatchObject({ reason: 'invalid', cause: conflict })
        expect(await fixture.inspectRows()).toEqual(before)
      } finally {
        await fixture.close()
      }
    })

    test('field-only safety projects cold and accounted admission', async () => {
      let fixture = await create()
      try {
        const access = await fixture.registry.access(groupID)
        const recovery = {
          ...key,
          id: recoveryUnavailableEventID(key),
          kind: 'group:recovery-unavailable' as const,
          reason: 'trust-unreadable' as const,
        }
        await fixture.installRows({ key, control: { recoveryUnavailable: recovery } })
        expect(access.admission()).toEqual({
          epoch: 0,
          admissible: false,
          reason: 'recovery-unavailable',
        })
        fixture = await fixture.reopen()
        const cold = await fixture.registry.access(groupID)
        expect(cold.admission()).toEqual({
          epoch: 0,
          admissible: false,
          reason: 'recovery-unavailable',
        })
        const halt = {
          eventID: forkEventID(key),
          evidence: await authenticatorEvidence(fixture, key),
          detectedAt: 42,
        }
        await fixture.installRows({ key, control: { forkHalt: halt } })
        expect(cold.admission()).toEqual({ epoch: 0, admissible: false, reason: 'fork-halted' })
        const api = await safety(fixture)
        expect((await api.events(key)).map((event) => event.kind).sort()).toEqual([
          'group:fork',
          'group:recovery-unavailable',
        ])
        await api.ackEvent(key, recovery.id)
        expect((await api.events(key)).map((event) => event.kind)).toEqual(['group:fork'])
        expect((await fixture.device.groups.ports(key).control.load()).recoveryUnavailable).toEqual(
          recovery,
        )
        expect(await fixture.device.groups.ports(key).control.load()).toMatchObject({
          strand: null,
          controlHold: null,
          forkHalt: halt,
        })
        fixture = await fixture.reopen()
        expect((await fixture.registry.access(groupID)).admission()).toEqual({
          epoch: 0,
          admissible: false,
          reason: 'fork-halted',
        })
      } finally {
        await fixture.close()
      }
    })

    test('committed identity survives unreadable state', async () => {
      const fixture = await create()
      try {
        const api = await safety(fixture)
        const expected = (await fixture.device.groups.loadTrust(groupID))?.installed
        await fixture.corruptState(key)
        const result = await api.epochAuthenticator(key)
        expect(result).toEqual(expected)
        result?.authenticator.fill(0)
        expect(await api.epochAuthenticator(key)).toEqual(expected)
        for (const wrong of [
          { ...key, groupID: 'absent' },
          { ...key, incarnation: 2 },
          { ...key, incarnation: 0 },
        ])
          expect(await api.epochAuthenticator(wrong)).toBeNull()
        await fixture.corruptTrust(groupID)
        expect(await api.epochAuthenticator(key)).toBeNull()
      } finally {
        await fixture.close()
      }
    })

    test('transient trust errors propagate unchanged', async () => {
      const fixture = await create()
      try {
        const error = new Error('Transient trust I/O')
        let fail = false
        overrideReads(fixture, (reads) =>
          copyEntryReads(reads, {
            trust: async () => {
              if (fail) throw error
              return await reads.trust()
            },
          }),
        )
        const access = await fixture.registry.access(groupID)
        fail = true
        const api = await safety(fixture)
        await expect(api.epochAuthenticator(key)).rejects.toBe(error)
        await expect(
          api.reportFork(key, {
            kind: 'unexplained-own-commit',
            epoch: 0,
            position: '1',
            digest: 'unexpected',
          }),
        ).rejects.toBe(error)
        expect(access.admission()).toMatchObject({ admissible: true })
      } finally {
        await fixture.close()
      }
    })

    test('validated report latches in prepare and completion waits for proof', async () => {
      const fixture = await create()
      const held = deferred<void>()
      const release = deferred<void>()
      try {
        const access = await fixture.registry.access(groupID)
        const api = await safety(fixture)
        const evidence = await authenticatorEvidence(fixture, key)
        const notifications: Array<unknown> = []
        access.runtime.onEpochChanged((value) => notifications.push(value))
        fixture.onPhase('work', async () => {
          held.resolve()
          await release.promise
        })
        const fault = fixture.armNextWorkFault('pending')
        let completed = false
        const report = api.reportFork(key, evidence).then(() => {
          completed = true
        })
        await held.promise
        expect(access.admission()).toEqual({ epoch: 0, admissible: false, reason: 'fork-halted' })
        expect(notifications).toEqual([])
        release.resolve()
        await fault.rejected
        expect(completed).toBe(false)
        expect(notifications).toEqual([])
        await fault.finish('commit')
        await report
        expect(await api.events(key)).toHaveLength(1)
        expect(notifications).toHaveLength(1)
      } finally {
        release.resolve()
        await fixture.close()
      }
    })

    test.each(['displaced', 'retiring', 'disposed'] as const)(
      'latched admission preserves the %s access error',
      async (state) => {
        const fixture = await create()
        try {
          const access = await fixture.registry.access(groupID)
          const api = await safety(fixture)
          await api.reportFork(key, await authenticatorEvidence(fixture, key))
          expect(access.admission()).toEqual({
            epoch: 0,
            admissible: false,
            reason: 'fork-halted',
          })
          if (state === 'retiring') {
            const attempt = registryFixtureRetirement(fixture.registry).beginRetirement(key)
            try {
              expect(access.admission).toThrow(new RegistryRetiringError({ key }))
            } finally {
              attempt.settle('rolled-back')
            }
            expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
          } else {
            if (state === 'displaced') await (await move(fixture, key, 2))()
            else await fixture.registry.dispose()
            expect(access.admission).toThrow(
              new DisplacedGroupHandleError(
                state === 'displaced'
                  ? 'Registry owner is no longer current'
                  : 'Registry is disposed',
              ),
            )
          }
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['epoch', 'incarnation'] as const)(
      'report refuses moved %s identity',
      async (kind) => {
        const fixture = await create()
        try {
          const api = await safety(fixture)
          const evidence = await authenticatorEvidence(fixture, key)
          const advance = await move(fixture, key, kind === 'epoch' ? 1 : 2)
          const hold = await queued(fixture, groupID)
          const moving = advance()
          const report = api.reportFork(key, evidence)
          const refused = expect(report).rejects.toMatchObject({
            name: 'ForkReportRefusedError',
            reason: kind === 'epoch' ? 'epoch' : 'key',
          })
          hold.release()
          await moving
          const rows = await fixture.inspectRows()
          await refused
          expect(await fixture.inspectRows()).toEqual(rows)
          expect(await api.events(key)).toEqual([])
          expect((await fixture.registry.access(groupID)).admission().admissible).toBe(true)
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['key', 'local', 'remote', 'future'] as const)(
      'report refuses invalid %s evidence without writes or latch',
      async (invalid) => {
        const fixture = await create()
        try {
          const api = await safety(fixture)
          const access = await fixture.registry.access(groupID)
          const evidence = await authenticatorEvidence(fixture, key)
          if (invalid === 'local') evidence.local[0] = (evidence.local[0] ?? 0) ^ 1
          if (invalid === 'remote') evidence.remote = evidence.local.slice()
          const supplied =
            invalid === 'future'
              ? {
                  kind: 'unexplained-own-commit' as const,
                  epoch: 1,
                  position: '1',
                  digest: 'future',
                }
              : evidence
          if (invalid === 'key') await api.epochAuthenticator({ ...key, groupID: 'wrong' })
          const rows = await fixture.inspectRows()
          await expect(
            api.reportFork(invalid === 'key' ? { ...key, groupID: 'wrong' } : key, supplied),
          ).rejects.toMatchObject({
            name: 'ForkReportRefusedError',
            reason: invalid === 'key' ? 'key' : invalid === 'future' ? 'epoch' : 'authenticator',
          })
          expect(await fixture.inspectRows()).toEqual(rows)
          expect(access.admission().admissible).toBe(true)
          expect(await api.events(key)).toEqual([])
        } finally {
          await fixture.close()
        }
      },
    )

    test('digest reports remain admissible after an epoch move', async () => {
      const fixture = await create()
      try {
        const api = await safety(fixture)
        const advance = await move(fixture, key, 1)
        const hold = await queued(fixture, groupID)
        const moving = advance()
        const report = api.reportFork(key, {
          kind: 'digest-divergence',
          epoch: 0,
          position: '1',
          localDigest: 'local',
          remoteDigest: 'remote',
        })
        hold.release()
        await moving
        await report
        expect(await api.events(key)).toHaveLength(1)
      } finally {
        await fixture.close()
      }
    })

    test('report snapshots caller evidence and key before await', async () => {
      const fixture = await create()
      try {
        const api = await safety(fixture)
        const supplied = { ...key }
        const evidence = await authenticatorEvidence(fixture, key)
        const expected = {
          ...evidence,
          local: evidence.local.slice(),
          remote: evidence.remote.slice(),
        }
        const hold = await queued(fixture, groupID)
        const clock = vi.spyOn(Date, 'now').mockReturnValue(123)
        const report = api.reportFork(supplied, evidence)
        clock.mockReturnValue(456)
        supplied.incarnation = 9
        evidence.epoch = 9
        evidence.local.fill(0)
        evidence.remote.fill(0)
        hold.release()
        await report
        const halt = (await fixture.device.groups.ports(key).control.load()).forkHalt
        expect(halt?.evidence).toEqual(expected)
        expect(halt?.detectedAt).toBe(123)
        expect(halt?.producer).toBe('app-report')
        clock.mockRestore()
      } finally {
        vi.restoreAllMocks()
        await fixture.close()
      }
    })

    test('unreadable report trust persists recovery refusal', async () => {
      const fixture = await create()
      try {
        const access = await fixture.registry.access(groupID)
        const api = await safety(fixture)
        const evidence = await authenticatorEvidence(fixture, key)
        await fixture.corruptTrust(groupID)
        const rows = await fixture.inspectRows()
        await expect(api.reportFork(key, evidence)).rejects.toMatchObject({
          name: 'GroupSafetyHeldError',
          reason: 'recovery-unavailable',
        })
        expect(access.runtime.snapshot()).toBeNull()
        expect(await api.events(key)).toEqual([
          {
            ...key,
            id: recoveryUnavailableEventID(key),
            kind: 'group:recovery-unavailable',
            reason: 'trust-unreadable',
          },
        ])
        expect(await fixture.inspectRows()).not.toEqual(rows)
      } finally {
        await fixture.close()
      }
    })

    test('existing-halt report and ack are storage-neutral and tombstone ack preserves safety', async () => {
      const fixture = await create()
      try {
        const api = await safety(fixture)
        const evidence = await authenticatorEvidence(fixture, key)
        await api.reportFork(key, evidence)
        const halt = (await fixture.device.groups.ports(key).control.load()).forkHalt
        await fixture.installRows({
          key,
          events: [
            {
              ...key,
              id: 'app',
              kind: 'accepted',
              entry: {
                seq: 1,
                protocol: 'app',
                prc: 'message',
                data: new Uint8Array([9]),
                status: 'accepted',
                lastAttempt: null,
              },
            },
          ],
        })
        let rows = await fixture.inspectRows()
        await api.reportFork(key, {
          ...evidence,
          epoch: 999,
          local: new Uint8Array(),
          remote: new Uint8Array(),
        })
        await api.reportFork(key, evidence)
        await api.ackEvent(key, 'absent')
        await expect(api.ackEvent(key, 'app')).rejects.toBeInstanceOf(TypeError)
        expect(await fixture.inspectRows()).toEqual(rows)
        const events = await api.events(key)
        expect(events).toHaveLength(1)
        const first = events[0]
        if (first?.kind !== 'group:fork' || first.halt.evidence.kind !== 'epoch-authenticator')
          throw new Error('Missing authenticator event')
        first.halt.evidence.local.fill(0)
        expect((await fixture.device.groups.ports(key).control.load()).forkHalt).toEqual(halt)
        await fixture.registry.delete(key)
        expect(await api.epochAuthenticator(key)).toBeNull()
        await api.ackEvent(key, forkEventID(key))
        expect(await api.events(key)).toEqual([])
        expect((await fixture.device.groups.ports(key).control.load()).forkHalt).toEqual(halt)
        rows = await fixture.inspectRows()
        await api.ackEvent(key, forkEventID(key))
        await api.reportFork(key, evidence)
        expect(await fixture.inspectRows()).toEqual(rows)
        const appEvents = await entry(fixture).read(groupID, (reads) => reads.events(1))
        expect(appEvents.map((event) => event.id)).toEqual(['app'])
      } finally {
        await fixture.close()
      }
    })

    test('a no-op sentinel retained from another call cannot settle a failed report', async () => {
      const host = createRetainingOwnershipContext()
      const fixture = await createRegistryFixture({
        mode,
        groupID,
        setup: 'seeded',
        ownershipContext: host.port,
      })
      try {
        const api = await safety(fixture)
        await api.ackEvent(key, 'absent')
        const retained = host.retained('Noop')
        const evidence = await authenticatorEvidence(fixture, key)
        const rows = await fixture.inspectRows()
        host.throwOnNextRun(retained)
        await expect(api.reportFork(key, evidence)).rejects.toBe(retained)
        expect(await fixture.inspectRows()).toEqual(rows)
        expect((await fixture.device.groups.ports(key).control.load()).forkHalt).toBeNull()
        await api.ackEvent(key, 'absent')
        expect(await fixture.inspectRows()).toEqual(rows)
        await api.reportFork(key, evidence)
        expect((await fixture.device.groups.ports(key).control.load()).forkHalt).toMatchObject({
          eventID: forkEventID(key),
          producer: 'app-report',
        })
      } finally {
        await fixture.close()
      }
    })

    test.each([
      ['ackEvent', 'Noop'],
      ['clearHold', 'ClearNoop'],
      ['clearTombstone', 'Noop'],
      ['events', 'ConditionNoop'],
    ] as const)('%s recognises only its own no-op sentinel', async (method, name) => {
      const host = createRetainingOwnershipContext()
      const fixture = await createRegistryFixture({
        mode,
        groupID,
        setup: 'seeded',
        ownershipContext: host.port,
      })
      try {
        const api = await safety(fixture)
        const call = async () => {
          if (method === 'ackEvent') await api.ackEvent(key, 'absent')
          else if (method === 'clearHold') await api.clearHold(key)
          else if (method === 'clearTombstone') await api.clearTombstone(groupID)
          else await api.events(key)
        }
        await call()
        const retained = host.retained(name)
        const rows = await fixture.inspectRows()
        host.throwOnNextRun(retained)
        await expect(call()).rejects.toBe(retained)
        expect(await fixture.inspectRows()).toEqual(rows)
        await call()
        expect(await fixture.inspectRows()).toEqual(rows)
      } finally {
        await fixture.close()
      }
    })

    test.each([
      ['trust-unavailable', 'SafetyNoop'],
      ['spent-set-corrupt', 'ConditionAlreadyStored'],
    ] as const)('the %s writer recognises only its own no-op sentinel', async (writer, name) => {
      const host = createRetainingOwnershipContext()
      const fixture = await createRegistryFixture({
        mode,
        groupID,
        setup: 'seeded',
        ownershipContext: host.port,
      })
      try {
        const capability = registrySafety(fixture.registry)
        if (capability === null) throw new Error('Missing registry safety')
        const write = (target: GroupKey) =>
          writer === 'trust-unavailable'
            ? capability.persistTrustUnavailable(target)
            : capability.persistGroupCondition(target, 'spent-set-corrupt', null)
        const conditionID = JSON.stringify(['spent-set-corrupt', groupID, 1])
        const stored = async () =>
          writer === 'trust-unavailable'
            ? (await fixture.device.groups.ports(key).control.load()).recoveryUnavailable !== null
            : (await entry(fixture).read(groupID, (reads) => reads.checkpoints())).some(
                (row) => row.id === conditionID,
              )
        const other = { ...key, incarnation: 2 }
        let rows = await fixture.inspectRows()
        host.forget()
        await write(other)
        expect(await fixture.inspectRows()).toEqual(rows)
        const retained = host.retained(name)
        host.throwOnNextRun(retained)
        await expect(write(key)).rejects.toBe(retained)
        expect(await stored()).toBe(false)
        expect(await fixture.inspectRows()).toEqual(rows)
        await write(key)
        expect(await stored()).toBe(true)
        rows = await fixture.inspectRows()
        await write(key)
        expect(await fixture.inspectRows()).toEqual(rows)
      } finally {
        await fixture.close()
      }
    })

    test('report rollback isolates incarnation latch and unreadable state displaces access', async () => {
      const fixture = await create()
      try {
        const access = await fixture.registry.access(groupID)
        const api = await safety(fixture)
        const evidence = await authenticatorEvidence(fixture, key)
        const rows = await fixture.inspectRows()
        fixture.armNextWorkFault('before-commit')
        await expect(api.reportFork(key, evidence)).rejects.toBeDefined()
        expect(await fixture.inspectRows()).toEqual(rows)
        expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
        await fixture.corruptState(key)
        await fixture.device.groups
          .ports(key)
          .control.apply({ cursor: { position: null, epoch: 0 } }, 'unreadable')
        expect(access.runtime.snapshot()).toBeNull()
        expect(access.admission).toThrow(
          new DisplacedGroupHandleError('Registry owner is no longer current'),
        )
      } finally {
        await fixture.close()
      }
      const fresh = await create()
      try {
        const access = await fresh.registry.access(groupID)
        const consumers = registryConsumers({
          registry: fresh.registry,
          persistence: fresh.device.groups,
        })
        const pushed: Array<string> = []
        const nextPushed: Array<string> = []
        consumers.onSafetyHold(key, (reason) => pushed.push(reason))
        consumers.onSafetyHold({ ...key, incarnation: 2 }, (reason) => nextPushed.push(reason))
        const api = await safety(fresh)
        fresh.armNextWorkFault('before-commit')
        await expect(
          api.reportFork(key, await authenticatorEvidence(fresh, key)),
        ).rejects.toBeDefined()
        expect(pushed).toEqual(['fork-halted'])
        await (await move(fresh, key, 2))()
        expect(access.runtime.snapshot()).toBeNull()
        expect(access.admission).toThrow(
          new DisplacedGroupHandleError('Registry owner is no longer current'),
        )
        expect((await fresh.registry.access(groupID)).admission().admissible).toBe(true)
        expect(nextPushed).toEqual([])
        expect(consumers.safetyHold({ ...key, incarnation: 2 })).toBeNull()
        expect(consumers.safetyHold(key)).toBe('fork-halted')
        expect(await api.epochAuthenticator(key)).toBeNull()
      } finally {
        await fresh.close()
      }
    })

    test('factory rejects foreign binding and unregistered registry; successor requires admission', async () => {
      const fixture = await create()
      const foreign = await createRegistryFixture({
        mode,
        groupID: `${groupID}-foreign`,
        setup: 'seeded',
      })
      try {
        const params = await registryFixtureSafetyParams(fixture)
        expect(() => registryConsumers({ ...params, registry: { ...params.registry } })).toThrow(
          TypeError,
        )
        expect(() => registryConsumers({ ...params, persistence: foreign.device.groups })).toThrow(
          TypeError,
        )
        expect(() =>
          registryConsumers({ ...params, persistence: { ...params.persistence } }),
        ).toThrow(TypeError)
        const consumers = registryConsumers(params)
        expect(consumers.safetyHold(key)).toBeNull()
        expect(() => createGroupSafety({ ...params, registry: { ...params.registry } })).toThrow(
          TypeError,
        )
        expect(() => createGroupSafety({ ...params, persistence: foreign.device.groups })).toThrow(
          TypeError,
        )
        const api = createGroupSafety(params)
        await expect(api.recover(key, { mode: 'resync', targetID: 'hub' })).rejects.toThrow(
          'Unexpected target resolution',
        )
        await expect(
          api.recover(key, { mode: 'successor', successor: key }),
        ).rejects.toBeInstanceOf(TypeError)
        // Reading an absent group writes only its owner marker; prime it before comparing rows.
        await expect(fixture.registry.access(`${groupID}-unadmitted`)).rejects.toThrow()
        const rows = await fixture.inspectRows()
        await expect(
          api.recover(key, {
            mode: 'successor',
            successor: { groupID: `${groupID}-unadmitted`, incarnation: 1 },
          }),
        ).rejects.toBeInstanceOf(ManualRecoveryUnavailableError)
        expect(await fixture.inspectRows()).toEqual(rows)
        expect(new ForkReportRefusedError({ reason: 'authenticator' })).toMatchObject({
          name: 'ForkReportRefusedError',
          reason: 'authenticator',
        })
      } finally {
        await fixture.close()
        await foreign.close()
      }
    })
  })
}

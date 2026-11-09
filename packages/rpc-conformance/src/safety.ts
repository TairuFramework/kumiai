import { describe, expect, test } from 'vitest'

import type { ConformanceCheckpointRecord } from './checkpoint.js'
import type {
  ConformanceControlStore,
  ConformanceEpochIdentity,
  ConformanceForkHalt,
  ConformanceGroupCondition,
  ConformanceGroupConditionEvent,
  ConformanceGroupForkEvidence,
  ConformanceGroupKey,
  ConformanceGroupSafetyEvent,
  ConformanceNotMemberEvidence,
  ConformanceRecoveryUnavailableEvent,
  ConformanceSafetyHold,
} from './control-store.js'
import type { ConformanceGroupMLS } from './group-mls.js'
import type {
  ConformanceCallTimeRecoveryTarget,
  ConformanceManualRecoveryStatus,
} from './manual-recovery.js'
import type { ConformanceBranchAbandonedEvent } from './persistence-fixture.js'
import type { ConformanceRegistryFixture, ConformanceRegistryHandle } from './registry-fixture.js'
import { switchRecovery } from './registry-fixture.js'

export type RosterAbsenceScenario = 'absent' | 'present' | 'wrong-key' | 'expired' | 'imported'
export type RosterAbsenceFixture = {
  requester: ConformanceGroupMLS
  responder: ConformanceGroupMLS
  epoch: number
  requesterDID: string
  responderDID: string
  comparisonEpoch(request: Uint8Array): Promise<number | undefined>
  invalidateSigner(): void
  refuseResponder(
    reason: 'fork-halted' | 'stranded' | 'incomplete' | 'epoch-mismatch',
  ): Promise<void>
  snapshot(): Promise<{ attempt: unknown; state: unknown }>
  close(): Promise<void>
}

export function testRosterAbsenceConformance(params: {
  label: string
  createFixture(scenario?: RosterAbsenceScenario): Promise<RosterAbsenceFixture>
}): void {
  describe(`roster absence: ${params.label}`, () => {
    async function run(
      fn: (fixture: RosterAbsenceFixture) => Promise<void>,
      scenario?: RosterAbsenceScenario,
    ) {
      const fixture = await params.createFixture(scenario)
      try {
        await fn(fixture)
      } finally {
        await fixture.close()
      }
    }
    async function proof(fixture: RosterAbsenceFixture, comparisonEpoch = 1) {
      const requestID = 'roster-absence'
      const held = await fixture.requester.createRecoveryRequest({
        requestID,
        deadlineMs: undefined,
        comparisonEpoch,
      })
      const sealed = await fixture.responder.capturedRecovery?.sealRosterAbsence?.(
        held.request,
        null,
      )
      if (sealed == null) throw new Error('Missing roster absence capability or evidence')
      const check = fixture.requester.capturedRecovery?.checkRosterAbsence
      if (check === undefined) throw new Error('Missing roster absence verifier')
      return { ...held, requestID, sealed, check }
    }
    test('request comparison span reaches real and double roster sealers', () =>
      run(async (fixture) => {
        const held = await proof(fixture)
        expect(await fixture.comparisonEpoch(held.request)).toBe(1)
        const result = await held.check(held.sealed, held.requestID, held.requestKey)
        expect(result).toMatchObject({
          requesterDID: fixture.requesterDID,
          responderDID: fixture.responderDID,
          epoch: fixture.epoch,
          captureHead: null,
          lineage: [{ epoch: 1 }, { epoch: fixture.epoch }],
        })
        const narrow = await proof(fixture, fixture.epoch)
        expect(await fixture.comparisonEpoch(narrow.request)).toBe(fixture.epoch)
        expect(
          (await narrow.check(narrow.sealed, narrow.requestID, narrow.requestKey))?.lineage,
        ).toEqual([{ epoch: fixture.epoch, authHash: expect.any(String) }])
        await expect(fixture.responder.sealGroupInfo(held.request, null)).rejects.toThrow()
      }))
    test('ineligible signer cannot assert absence', () =>
      run(async (fixture) => {
        const held = await proof(fixture)
        fixture.invalidateSigner()
        expect(await held.check(held.sealed, held.requestID, held.requestKey)).toBeNull()
      }))
    test('wrong request cannot assert absence', () =>
      run(async (fixture) => {
        const held = await proof(fixture)
        expect(await held.check(held.sealed, 'another-request', held.requestKey)).toBeNull()
        const another = await fixture.requester.createRecoveryRequest({
          requestID: held.requestID,
          deadlineMs: undefined,
          comparisonEpoch: 1,
        })
        expect(await held.check(held.sealed, held.requestID, another.requestKey)).toBeNull()
      }))
    test('changed leaf for present DID never means removed', () =>
      run(async (fixture) => {
        const held = await fixture.requester.createRecoveryRequest({
          requestID: 'changed-leaf',
          deadlineMs: undefined,
          comparisonEpoch: 1,
        })
        const seal = fixture.responder.capturedRecovery?.sealRosterAbsence
        if (seal === undefined) throw new Error('Missing roster absence sealer')
        expect(await seal(held.request, null)).toBeNull()
      }, 'present'))
    test('roster disclosure requires the complete captured head', () =>
      run(async (fixture) => {
        const held = await fixture.requester.createRecoveryRequest({
          requestID: 'wrong-head',
          deadlineMs: undefined,
          comparisonEpoch: 1,
        })
        const seal = fixture.responder.capturedRecovery?.sealRosterAbsence
        if (seal === undefined) throw new Error('Missing roster absence sealer')
        expect(await seal(held.request, 'different-head')).toBeNull()
      }))
    test.each(['fork-halted', 'stranded', 'incomplete', 'epoch-mismatch'] as const)(
      'roster disclosure refuses an unsafe responder: %s',
      (reason) =>
        run(async (fixture) => {
          const held = await fixture.requester.createRecoveryRequest({
            requestID: 'unsafe-roster',
            deadlineMs: undefined,
            comparisonEpoch: 1,
          })
          await fixture.refuseResponder(reason)
          const seal = fixture.responder.capturedRecovery?.sealRosterAbsence
          if (seal === undefined) throw new Error('Missing roster absence sealer')
          expect(await seal(held.request, null)).toBeNull()
        }),
    )
    test('legacy requests grant no roster disclosure', () =>
      run(async (fixture) => {
        const held = await fixture.requester.createRecoveryRequest({ requestID: 'legacy-roster' })
        const seal = fixture.responder.capturedRecovery?.sealRosterAbsence
        if (seal === undefined) throw new Error('Missing roster absence sealer')
        expect(await seal(held.request, null)).toBeNull()
      }))
    test('absence verification cannot mutate recovery attempt', () =>
      run(async (fixture) => {
        const held = await proof(fixture)
        const before = await fixture.snapshot()
        expect(before.attempt).not.toBeNull()
        expect(await held.check(held.sealed, held.requestID, held.requestKey)).not.toBeNull()
        expect(await held.check(new Uint8Array([0]), held.requestID, held.requestKey)).toBeNull()
        expect(await fixture.snapshot()).toEqual(before)
      }))
    test.each(['wrong-key', 'expired', 'imported'] as const)(
      'former member disclosure requires responder local DID and key history: %s',
      (scenario) =>
        run(async (fixture) => {
          const held = await fixture.requester.createRecoveryRequest({
            requestID: 'no-history',
            deadlineMs: undefined,
            comparisonEpoch: 1,
          })
          const seal = fixture.responder.capturedRecovery?.sealRosterAbsence
          if (seal === undefined) throw new Error('Missing roster absence sealer')
          expect(await seal(held.request, null)).toBeNull()
        }, scenario),
    )
  })
}

export type ConformanceManualRecovery<Hub = never> =
  | { mode: 'resync'; targetID: string; allowOpenFork?: boolean }
  | { mode: 'resync'; target: ConformanceCallTimeRecoveryTarget<Hub>; allowOpenFork?: boolean }
  | { mode: 'successor'; successor: ConformanceGroupKey }

export type ConformanceGroupSafety<Hub = never> = {
  status(key: ConformanceGroupKey): Promise<{
    hold: ConformanceSafetyHold
    condition: ConformanceGroupCondition | null
    evidence: ConformanceNotMemberEvidence | null
    manualRecovery: ConformanceManualRecoveryStatus | null
  }>
  epochAuthenticator(key: ConformanceGroupKey): Promise<ConformanceEpochIdentity | null>
  reportFork(key: ConformanceGroupKey, evidence: ConformanceGroupForkEvidence): Promise<void>
  clearHold(key: ConformanceGroupKey): Promise<void>
  recover(
    key: ConformanceGroupKey,
    choice: ConformanceManualRecovery<Hub>,
  ): Promise<ConformanceGroupKey>
  events(
    key: ConformanceGroupKey,
  ): Promise<
    Array<
      | ConformanceBranchAbandonedEvent
      | ConformanceGroupSafetyEvent
      | ConformanceRecoveryUnavailableEvent
      | ConformanceGroupConditionEvent
    >
  >
  ackEvent(key: ConformanceGroupKey, id: string): Promise<void>
  clearTombstone(groupID: string): Promise<void>
}

function signal() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

const forkID = (key: ConformanceGroupKey) =>
  JSON.stringify(['group:fork', key.groupID, key.incarnation])
const recoveryEvent = (key: ConformanceGroupKey): ConformanceRecoveryUnavailableEvent => ({
  ...key,
  id: JSON.stringify(['group:recovery-unavailable', key.groupID, key.incarnation]),
  kind: 'group:recovery-unavailable',
  reason: 'trust-unreadable',
})

export function runGroupSafetyContract<THandle extends ConformanceRegistryHandle>(
  fixture: ConformanceRegistryFixture<THandle>,
): void {
  async function activeKey() {
    const [lifetime] = await fixture.device.groups.list()
    if (lifetime?.activeIncarnation == null) throw new Error('Missing active fixture lifetime')
    return { groupID: lifetime.groupID, incarnation: lifetime.activeIncarnation }
  }
  async function evidence(key: ConformanceGroupKey) {
    const identity = await fixture.safety().epochAuthenticator(key)
    if (identity === null) throw new Error('Missing committed identity')
    const remote = identity.authenticator.slice()
    remote[0] = (remote[0] ?? 0) ^ 1
    return {
      kind: 'epoch-authenticator' as const,
      epoch: identity.epoch,
      local: identity.authenticator,
      remote,
    }
  }
  async function hold(key: ConformanceGroupKey, reason: 'fork-halted' | 'recovery-unavailable') {
    if (reason === 'fork-halted') await fixture.safety().reportFork(key, await evidence(key))
    else await fixture.installRows({ key, control: { recoveryUnavailable: recoveryEvent(key) } })
  }

  describe('GroupSafety contract', () => {
    test('diagnostic status separates active conditions from hard holds', async () => {
      const key = await activeKey()
      expect(await fixture.safety().status(key)).toEqual({
        hold: null,
        condition: null,
        evidence: null,
        manualRecovery: null,
      })
      await hold(key, 'fork-halted')
      expect(await fixture.safety().status(key)).toEqual({
        hold: 'fork-halted',
        condition: null,
        evidence: null,
        manualRecovery: null,
      })
    })
    test('clearHold releases only the current app report and preserves evidence', async () => {
      const key = await activeKey()
      const access = await fixture.registry.access(key.groupID)
      const before = access.admission()
      await hold(key, 'fork-halted')
      const events = await fixture.safety().events(key)
      await fixture.safety().clearHold(key)
      expect(await fixture.safety().status(key)).toEqual({
        hold: null,
        condition: null,
        evidence: null,
        manualRecovery: null,
      })
      expect(access.admission()).toEqual(before)
      expect(await fixture.safety().events(key)).toEqual(events)
      await fixture.safety().clearHold(key)
      expect(access.admission()).toEqual(before)
    })

    test('host mismatch co-writes field/event/admission', async () => {
      const key = await activeKey()
      const access = await fixture.registry.access(key.groupID)
      const before = await fixture.device.groups.load(key.groupID)
      const control = await fixture.device.groups.ports(key).control.load()
      const reported = await evidence(key)
      await fixture.safety().reportFork(key, reported)
      const after = await fixture.device.groups.ports(key).control.load()
      expect(after).toEqual({
        ...control,
        forkHalt: {
          producer: 'app-report',
          eventID: forkID(key),
          evidence: reported,
          detectedAt: expect.any(Number),
        },
      })
      expect(await fixture.safety().events(key)).toEqual([
        { ...key, id: forkID(key), kind: 'group:fork', halt: after.forkHalt },
      ])
      expect((await fixture.device.groups.load(key.groupID))?.revision).toBe(
        (before?.revision ?? 0) + 1,
      )
      expect(access.admission()).toEqual({
        epoch: reported.epoch,
        admissible: false,
        reason: 'fork-halted',
      })
    })

    test.each(['key', 'epoch', 'local', 'remote'] as const)(
      'invalid %s report writes and latches nothing',
      async (invalid) => {
        const key = await activeKey()
        const access = await fixture.registry.access(key.groupID)
        const reported = await evidence(key)
        if (invalid === 'epoch') reported.epoch++
        if (invalid === 'local') reported.local[0] = (reported.local[0] ?? 0) ^ 1
        if (invalid === 'remote') reported.remote = reported.local.slice()
        const before = await fixture.inspectRows()
        await expect(
          fixture
            .safety()
            .reportFork(
              invalid === 'key' ? { ...key, incarnation: key.incarnation + 1 } : key,
              reported,
            ),
        ).rejects.toMatchObject({
          name: 'ForkReportRefusedError',
          reason: invalid === 'key' || invalid === 'epoch' ? invalid : 'authenticator',
        })
        expect(await fixture.inspectRows()).toEqual(before)
        expect(await fixture.safety().events(key)).toEqual([])
        expect(access.admission().admissible).toBe(true)
      },
    )

    test.each(['authenticator', 'key', 'digest-divergence', 'unexplained-own-commit'] as const)(
      'queued %s report validates the committed identity after a move',
      async (kind) => {
        const key = await activeKey()
        const api = fixture.safety()
        const access = await fixture.registry.access(key.groupID)
        const original = await evidence(key)
        const next = await fixture.advance(await fixture.restoreHostSender(key.groupID))
        const accepted = kind === 'key' ? null : await fixture.acceptedOrdinary(access)
        const started = signal()
        const released = signal()
        fixture.onPhase('work', async () => {
          started.release()
          await released.promise
        })
        const moving =
          kind === 'key'
            ? fixture.registry.seed(next, {
                replace: true,
                packageUse: { sourceID: 'source', ref: 'fresh', kind: 'ordinary' },
              })
            : accepted === null
              ? Promise.reject(new Error('Missing prepared candidate'))
              : access.adopt(accepted.candidate, accepted.expected, accepted.write)
        await started.promise
        const reported: ConformanceGroupForkEvidence =
          kind === 'digest-divergence'
            ? {
                kind,
                epoch: original.epoch,
                position: '1',
                localDigest: 'local',
                remoteDigest: 'remote',
              }
            : kind === 'unexplained-own-commit'
              ? { kind, epoch: original.epoch, position: '1', digest: 'unexpected' }
              : original
        const report = api.reportFork(key, reported).then(
          () => null,
          (error: unknown) => error,
        )
        try {
          released.release()
          await moving
          if (kind === 'authenticator' || kind === 'key') {
            const before = await fixture.inspectRows()
            expect(await report).toMatchObject({
              name: 'ForkReportRefusedError',
              reason: kind === 'key' ? 'key' : 'epoch',
            })
            expect(await fixture.inspectRows()).toEqual(before)
            expect(await api.events(key)).toEqual([])
            expect((await fixture.registry.access(key.groupID)).admission().admissible).toBe(true)
          } else {
            expect(await report).toBeNull()
            expect(
              (await fixture.device.groups.ports(key).control.load()).forkHalt?.evidence,
            ).toEqual(reported)
          }
        } finally {
          released.release()
        }
      },
    )

    test('defensive committed identity/events', async () => {
      const key = await activeKey()
      const api = fixture.safety()
      const identity = await api.epochAuthenticator(key)
      const reported = await evidence(key)
      await fixture.corruptState(key)
      expect(await api.epochAuthenticator(key)).toEqual(identity)
      const copy = await api.epochAuthenticator(key)
      copy?.authenticator.fill(0)
      expect(await api.epochAuthenticator(key)).toEqual(identity)
      await api.reportFork(key, reported)
      const expected = await api.events(key)
      const [event] = await api.events(key)
      if (event?.kind !== 'group:fork' || event.halt.evidence.kind !== 'epoch-authenticator')
        throw new Error('Missing authenticator event')
      event.halt.evidence.local.fill(0)
      event.halt.evidence.remote.fill(0)
      event.halt.detectedAt++
      expect(await api.events(key)).toEqual(expected)
      expect((await fixture.device.groups.ports(key).control.load()).forkHalt).toEqual(
        expected[0]?.kind === 'group:fork' ? expected[0].halt : null,
      )
    })

    test('Read has no revision/marker effects', async () => {
      const key = await activeKey()
      const api = fixture.safety()
      // The provider may initialise a marker-neutral owner row at its first barrier.
      await api.epochAuthenticator({ ...key, groupID: 'absent' })
      const before = await fixture.inspectRows()
      await api.epochAuthenticator(key)
      await api.events(key)
      for (const wrong of [
        { ...key, incarnation: 0 },
        { ...key, incarnation: key.incarnation + 1 },
        { ...key, groupID: 'absent' },
      ])
        expect(await api.epochAuthenticator(wrong)).toBeNull()
      expect(await fixture.inspectRows()).toEqual(before)
      await fixture.corruptTrust(key.groupID)
      const damaged = await fixture.inspectRows()
      expect(await api.epochAuthenticator(key)).toBeNull()
      expect(await api.events(key)).toEqual([])
      expect(await fixture.inspectRows()).toEqual(damaged)
    })

    test.each(['fork-halted', 'recovery-unavailable'] as const)(
      'ack retains %s across reopen/tombstone',
      async (reason) => {
        const key = await activeKey()
        await fixture.registry.access(key.groupID)
        await hold(key, reason)
        const control = await fixture.device.groups.ports(key).control.load()
        const [event] = await fixture.safety().events(key)
        if (event === undefined) throw new Error('Missing safety event')
        await expect(
          fixture.device.groups.ports(key).outbox.ackEvent(event.id),
        ).rejects.toMatchObject({ name: 'TypeError' })
        let cold = await fixture.reopen()
        try {
          expect(await cold.safety().events(key)).toEqual([event])
          expect((await cold.registry.access(key.groupID)).admission()).toMatchObject({ reason })
          await cold.registry.delete(key)
          cold = await cold.reopen()
          expect(await cold.safety().epochAuthenticator(key)).toBeNull()
          expect(await cold.safety().events(key)).toEqual([event])
          await cold.safety().ackEvent(key, event.id)
          cold = await cold.reopen()
          expect(await cold.safety().events(key)).toEqual([])
          expect(await cold.device.groups.ports(key).control.load()).toEqual(control)
          const before = await cold.inspectRows()
          await cold.safety().ackEvent(key, event.id)
          await cold.device.groups.ports(key).outbox.ackEvent(event.id)
          expect(await cold.inspectRows()).toEqual(before)
        } finally {
          await cold.close()
        }
      },
    )

    test('retired ack leaves active incarnation unchanged', async () => {
      const key = await activeKey()
      await hold(key, 'recovery-unavailable')
      const fresh = await fixture.makeHandle(2, key.groupID)
      const next = await fixture.registry.seed(fresh, {
        replace: true,
        packageUse: { sourceID: 'source', ref: 'fresh', kind: 'ordinary' },
      })
      const access = await fixture.registry.access(key.groupID)
      const snapshot = access.runtime.snapshot()
      const state = await fixture.device.groups.loadState(next)
      const control = await fixture.device.groups.ports(next).control.load()
      const [event] = await fixture.safety().events(key)
      if (event === undefined) throw new Error('Missing retired event')
      await fixture.safety().ackEvent(key, event.id)
      expect(await fixture.safety().events(key)).toEqual([])
      expect(await fixture.device.groups.loadState(next)).toEqual(state)
      expect(await fixture.device.groups.ports(next).control.load()).toEqual(control)
      expect(access.runtime.snapshot()).toEqual(snapshot)
      expect(access.admission().admissible).toBe(true)
      expect(await fixture.safety().epochAuthenticator(key)).toBeNull()
      expect((await fixture.device.groups.ports(key).control.load()).recoveryUnavailable).toEqual(
        event,
      )
    })

    test('existing-halt reports are storage-neutral', async () => {
      const key = await activeKey()
      const reported = await evidence(key)
      await fixture.safety().reportFork(key, reported)
      const cold = await fixture.reopen()
      try {
        const access = await cold.registry.access(key.groupID)
        const original = await cold.safety().events(key)
        let before = await cold.inspectRows()
        const different: ConformanceGroupForkEvidence = {
          kind: 'unexplained-own-commit',
          epoch: 999,
          position: 'different',
          digest: 'different',
        }
        await cold.safety().reportFork(key, different)
        expect(await cold.safety().events(key)).toEqual(original)
        expect(await cold.inspectRows()).toEqual(before)
        await cold.safety().ackEvent(key, forkID(key))
        before = await cold.inspectRows()
        await cold.safety().reportFork(key, different)
        expect(await cold.safety().events(key)).toEqual([])
        expect(await cold.inspectRows()).toEqual(before)
        expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
      } finally {
        await cold.close()
      }
    })

    for (const path of ['source', 'cold', 'held'] as const) {
      test.each(['missing', 'corrupt', 'empty-spent'] as const)(
        `trust loss via ${path} access persists once (%s)`,
        async (damage) => {
          const key = await activeKey()
          const access = path === 'held' ? await fixture.registry.access(key.groupID) : null
          if (damage === 'missing') await fixture.removeTrust(key.groupID)
          if (damage === 'corrupt') await fixture.corruptTrust(key.groupID)
          if (damage === 'empty-spent') await fixture.corruptTrust(key.groupID, 'empty-spent')
          const revision = (await fixture.device.groups.load(key.groupID))?.revision
          const invoked = false
          const work =
            path === 'source'
              ? fixture.registry.recoverySource(key.groupID)
              : access === null
                ? fixture.registry.access(key.groupID)
                : access.read()
          const error =
            damage === 'empty-spent'
              ? { name: 'SpentSetCorruptError' }
              : { name: 'GroupUnavailableError', reason: 'recovery-unavailable' }
          await expect(work).rejects.toMatchObject(error)
          expect(invoked).toBe(false)
          expect(
            (await fixture.device.groups.ports(key).control.load()).recoveryUnavailable,
          ).toEqual(damage === 'empty-spent' ? null : recoveryEvent(key))
          const events = await fixture.safety().events(key)
          expect(events).toEqual([
            damage === 'empty-spent'
              ? expect.objectContaining({ kind: 'spent-set-corrupt', ...key })
              : recoveryEvent(key),
          ])
          expect((await fixture.device.groups.load(key.groupID))?.revision).toBe(
            (revision ?? 0) + 1,
          )
          const before = await fixture.inspectRows()
          await expect(fixture.registry.recoverySource(key.groupID)).rejects.toMatchObject(error)
          expect(await fixture.inspectRows()).toEqual(before)
          const event = events[0]
          if (event === undefined) throw new Error('Missing diagnosis event')
          await fixture.safety().ackEvent(key, event.id)
          const cold = await fixture.reopen()
          try {
            const acknowledged = await cold.inspectRows()
            await expect(cold.registry.recoverySource(key.groupID)).rejects.toMatchObject(error)
            expect(await cold.safety().events(key)).toEqual([])
            expect(await cold.inspectRows()).toEqual(acknowledged)
          } finally {
            await cold.close()
          }
        },
      )
    }

    test.each(['source', 'cold', 'held', 'authenticator', 'report'] as const)(
      'transient error at %s does not diagnose loss',
      async (path) => {
        const key = await activeKey()
        const api = fixture.safety()
        const reported = await evidence(key)
        const access = path === 'held' ? await fixture.registry.access(key.groupID) : null
        const error = new Error('Transient retained trust I/O')
        const before = await fixture.inspectRows()
        fixture.failTrustReads(error)
        const work =
          path === 'source'
            ? fixture.registry.recoverySource(key.groupID)
            : path === 'authenticator'
              ? api.epochAuthenticator(key)
              : path === 'report'
                ? api.reportFork(key, reported)
                : access === null
                  ? fixture.registry.access(key.groupID)
                  : access.read()
        await expect(work).rejects.toBe(error)
        fixture.failTrustReads(null)
        expect(await fixture.inspectRows()).toEqual(before)
        expect(await api.events(key)).toEqual([])
        expect((await fixture.registry.access(key.groupID)).admission().admissible).toBe(true)
      },
    )

    test.each(['missing', 'corrupt', 'empty-spent'] as const)(
      'lost %s spent trust refuses fresh Welcome unchanged',
      async (damage) => {
        const key = await activeKey()
        const fresh = await fixture.makeHandle(2, key.groupID)
        if (damage === 'missing') await fixture.removeTrust(key.groupID)
        if (damage === 'corrupt') await fixture.corruptTrust(key.groupID)
        if (damage === 'empty-spent') await fixture.corruptTrust(key.groupID, 'empty-spent')
        const before = await fixture.inspectRows()
        const beforeState = await fixture.device.groups.loadState(key)
        await expect(
          fixture.registry.seed(fresh, {
            replace: true,
            packageUse: { sourceID: 'source', ref: 'fresh', kind: 'ordinary' },
          }),
        ).rejects.toMatchObject(
          damage === 'empty-spent'
            ? { name: 'SpentSetCorruptError' }
            : { name: 'SeedAdmissionRefusedError', reason: 'unavailable' },
        )
        if (damage === 'empty-spent') {
          expect(await fixture.safety().status(key)).toMatchObject({
            condition: 'spent-set-corrupt',
          })
          expect((await fixture.inspectRows()).trust).toEqual(before.trust)
          const afterState = await fixture.device.groups.loadState(key)
          expect(afterState).toEqual({ ...beforeState, version: afterState?.version })
        } else expect(await fixture.inspectRows()).toEqual(before)
      },
    )

    test.each(['active', 'tombstone'] as const)(
      'field-only recovery hold with valid %s trust readmits n+1',
      async (source) => {
        const key = await activeKey()
        await hold(key, 'recovery-unavailable')
        if (source === 'tombstone') await fixture.registry.delete(key)
        const fresh = await fixture.makeHandle(2, key.groupID)
        expect(
          await fixture.registry.seed(fresh, {
            replace: true,
            packageUse: { sourceID: 'source', ref: 'fresh', kind: 'ordinary' },
          }),
        ).toEqual({ ...key, incarnation: key.incarnation + 1 })
        expect((await fixture.registry.access(key.groupID)).admission().admissible).toBe(true)
        expect(await fixture.safety().events(key)).toEqual([recoveryEvent(key)])
        expect((await fixture.device.groups.ports(key).control.load()).recoveryUnavailable).toEqual(
          recoveryEvent(key),
        )
      },
    )

    test('fork tombstone refuses ordinary Welcome', async () => {
      const key = await activeKey()
      await hold(key, 'fork-halted')
      await fixture.registry.delete(key)
      const cold = await fixture.reopen()
      try {
        const fresh = await cold.makeHandle(2, key.groupID)
        const before = await cold.inspectRows()
        await expect(
          cold.registry.seed(fresh, {
            replace: true,
            packageUse: { sourceID: 'source', ref: 'fresh', kind: 'ordinary' },
          }),
        ).rejects.toMatchObject({ name: 'SeedAdmissionRefusedError', reason: 'fork-halted' })
        expect(await cold.inspectRows()).toEqual(before)
      } finally {
        await cold.close()
      }
    })

    test.each(['fork-halted', 'recovery-unavailable'] as const)(
      'switch refuses %s after ack',
      async (reason) => {
        const key = await activeKey()
        const recovery = await fixture.confirmedRecovery(key, { confirm: true })
        const access = await fixture.registry.access(key.groupID)
        let drained = false
        access.onRetire(async () => {
          drained = true
        })
        await hold(key, reason)
        const [event] = await fixture.safety().events(key)
        if (event === undefined) throw new Error('Missing safety event')
        await fixture.safety().ackEvent(key, event.id)
        const before = await fixture.inspectRows()
        await expect(
          switchRecovery(fixture, fixture.registry, recovery.candidate, {
            source: recovery.source,
            rejoinID: recovery.record.id,
            proof: recovery.proof,
            write: {
              mutationID:
                'format' in recovery.record
                  ? (recovery.record.switchMutationID ?? crypto.randomUUID())
                  : crypto.randomUUID(),
              source: { rejoinID: recovery.record.id },
              destination: {
                control: {
                  cursor: {
                    position: recovery.proof.position,
                    epoch: Number(recovery.candidate.epoch),
                  },
                },
              },
            },
          }),
        ).rejects.toMatchObject({ name: 'RegistryResyncRefusedError', reason })
        expect(drained).toBe(false)
        expect(await fixture.inspectRows()).toEqual(before)
      },
    )

    const freshUse = (ref: string) => ({ sourceID: 'source', ref, kind: 'ordinary' as const })
    async function admitSuccessor(groupID = 'admitted-successor') {
      return await fixture.registry.seed(await fixture.makeHandle(0, groupID), {
        packageUse: null,
      })
    }
    async function successorRows(successor: ConformanceGroupKey) {
      return {
        lifetime: await fixture.device.groups.load(successor.groupID),
        state: await fixture.device.groups.loadState(successor),
        trust: await fixture.device.groups.loadTrust(successor.groupID),
        control: await fixture.device.groups.ports(successor).control.load(),
        outbox: await fixture.device.groups.ports(successor).outbox.list(),
      }
    }

    test('successor must already be admitted', async () => {
      const key = await activeKey()
      const unavailable = { name: 'ManualRecoveryUnavailableError' }
      // Reading an absent group writes only its owner marker; prime it before comparing rows.
      await expect(fixture.registry.access('missing-successor')).rejects.toThrow()
      let before = await fixture.inspectRows()
      await expect(
        fixture.safety().recover(key, {
          mode: 'successor',
          successor: { groupID: 'missing-successor', incarnation: 1 },
        }),
      ).rejects.toMatchObject(unavailable)
      expect(await fixture.inspectRows()).toEqual(before)
      await expect(
        fixture.safety().recover(key, { mode: 'successor', successor: { ...key } }),
      ).rejects.toBeInstanceOf(TypeError)
      const admitted = await admitSuccessor()
      before = await fixture.inspectRows()
      await expect(
        fixture.safety().recover(key, {
          mode: 'successor',
          successor: { ...admitted, incarnation: admitted.incarnation + 1 },
        }),
      ).rejects.toMatchObject(unavailable)
      expect(await fixture.inspectRows()).toEqual(before)
      await fixture.safety().reportFork(admitted, await evidence(admitted))
      before = await fixture.inspectRows()
      await expect(
        fixture.safety().recover(key, { mode: 'successor', successor: admitted }),
      ).rejects.toMatchObject(unavailable)
      expect(await fixture.inspectRows()).toEqual(before)
      const deleted = await admitSuccessor('deleted-successor')
      await fixture.registry.delete(deleted)
      before = await fixture.inspectRows()
      await expect(
        fixture.safety().recover(key, { mode: 'successor', successor: deleted }),
      ).rejects.toMatchObject(unavailable)
      expect(await fixture.inspectRows()).toEqual(before)
      expect((await fixture.safety().status(key)).manualRecovery).toBeNull()
      expect((await fixture.registry.access(key.groupID)).admission().admissible).toBe(true)
    })

    test('successor retires source without copying state', async () => {
      const key = await activeKey()
      const successor = await admitSuccessor()
      const successorBefore = await successorRows(successor)
      const sourceState = await fixture.device.groups.loadState(key)
      const retired = await fixture.safety().recover(key, { mode: 'successor', successor })
      expect(retired).toEqual(successor)
      expect(await successorRows(successor)).toEqual(successorBefore)
      expect(await fixture.device.groups.load(key.groupID)).toMatchObject({
        activeIncarnation: null,
        latestIncarnation: key.incarnation,
      })
      expect(sourceState).toMatchObject({ deleted: false })
      expect(await fixture.device.groups.loadState(key)).toMatchObject({ deleted: true })
      await expect(fixture.registry.access(key.groupID)).rejects.toMatchObject({
        name: 'GroupUnavailableError',
      })
      expect((await fixture.safety().status(key)).manualRecovery).toMatchObject({
        kind: 'completed',
        reason: null,
      })
      const rows = await fixture.inspectRows()
      // Completion is idempotent; a later choice cannot reopen the retired source.
      expect(await fixture.safety().recover(key, { mode: 'successor', successor })).toEqual(
        successor,
      )
      expect(await fixture.inspectRows()).toEqual(rows)
      await expect(
        fixture.safety().recover(key, {
          mode: 'successor',
          successor: await admitSuccessor('other-successor'),
        }),
      ).rejects.toThrow()
      expect(await successorRows(successor)).toEqual(successorBefore)
      expect((await fixture.registry.access(successor.groupID)).admission().admissible).toBe(true)
    })

    test('old Welcome cannot bypass successor tombstone', async () => {
      const key = await activeKey()
      const successor = await admitSuccessor()
      const older = await fixture.makeHandle(1, key.groupID)
      const newer = await fixture.makeHandle(3, key.groupID)
      await fixture.safety().recover(key, { mode: 'successor', successor })
      const before = await fixture.inspectRows()
      for (const [handle, ref] of [
        [older, 'older'],
        [newer, 'newer'],
      ] as const)
        for (const replace of [undefined, true])
          await expect(
            fixture.registry.seed(handle, { replace, packageUse: freshUse(ref) }),
          ).rejects.toMatchObject({
            name: 'SeedAdmissionRefusedError',
            reason: 'successor-tombstone',
          })
      expect(await fixture.inspectRows()).toEqual(before)
      const cold = await fixture.reopen()
      try {
        // Restart leaves no private state for the retired source; only the tombstone decides.
        expect(await cold.device.groups.loadState(key)).toMatchObject({ deleted: true })
        const rows = await cold.inspectRows()
        await expect(
          cold.registry.seed(await cold.makeHandle(2, key.groupID), {
            replace: true,
            packageUse: freshUse('restarted'),
          }),
        ).rejects.toMatchObject({
          name: 'SeedAdmissionRefusedError',
          reason: 'successor-tombstone',
        })
        expect(await cold.inspectRows()).toEqual(rows)
      } finally {
        await cold.close()
      }
    })

    test('explicit tombstone clear preserves spent checks', async () => {
      const key = await activeKey()
      const successor = await admitSuccessor()
      const fresh = await fixture.makeHandle(2, key.groupID)
      const untouched = await fixture.inspectRows()
      await fixture.safety().clearTombstone(key.groupID)
      expect(await fixture.inspectRows()).toEqual(untouched)
      await fixture.safety().recover(key, { mode: 'successor', successor })
      await expect(
        fixture.registry.seed(fresh, { replace: true, packageUse: freshUse('fresh') }),
      ).rejects.toMatchObject({ reason: 'successor-tombstone' })
      const successorBefore = await successorRows(successor)
      await fixture.safety().clearTombstone(key.groupID)
      const cleared = await fixture.inspectRows()
      await fixture.safety().clearTombstone(key.groupID)
      expect(await fixture.inspectRows()).toEqual(cleared)
      const next = await fixture.registry.seed(fresh, {
        replace: true,
        packageUse: freshUse('fresh'),
      })
      expect(next).toEqual({ ...key, incarnation: key.incarnation + 1 })
      expect((await fixture.registry.access(key.groupID)).admission().admissible).toBe(true)
      expect(await successorRows(successor)).toEqual(successorBefore)
      await fixture.registry.delete(next)
      const rows = await fixture.inspectRows()
      await expect(
        fixture.registry.seed(fresh, { replace: true, packageUse: freshUse('replay') }),
      ).rejects.toMatchObject({ name: 'SeedAdmissionRefusedError', reason: 'spent' })
      expect(await fixture.inspectRows()).toEqual(rows)
    })

    test('tombstone clear never releases a safety latch', async () => {
      const key = await activeKey()
      const successor = await admitSuccessor()
      await hold(key, 'fork-halted')
      expect(await fixture.safety().recover(key, { mode: 'successor', successor })).toEqual(
        successor,
      )
      await fixture.safety().clearTombstone(key.groupID)
      const rows = await fixture.inspectRows()
      await expect(
        fixture.registry.seed(await fixture.makeHandle(2, key.groupID), {
          replace: true,
          packageUse: freshUse('halted'),
        }),
      ).rejects.toMatchObject({ name: 'SeedAdmissionRefusedError', reason: 'fork-halted' })
      expect(await fixture.inspectRows()).toEqual(rows)
      expect((await fixture.device.groups.ports(key).control.load()).forkHalt).not.toBeNull()
    })

    test('successor retirement preserves owed work and history', async () => {
      const key = await activeKey()
      const successor = await admitSuccessor()
      const access = await fixture.registry.access(key.groupID)
      const certified = {
        seq: 41,
        protocol: 'chat',
        prc: 'posted',
        data: new Uint8Array([13]),
        status: 'accepted' as const,
        lastAttempt: {
          incarnation: key.incarnation,
          epoch: access.epoch(),
          segment: 0,
          floor: null,
          attempts: 1,
          publishID: 'owed-certified-attempt',
          topicID: 'owed-app-topic',
        },
      }
      const uncertified = { ...certified, seq: 42, data: new Uint8Array([14]), lastAttempt: null }
      const settlement = {
        attemptID: 'owed-certified-attempt',
        topicID: 'owed-app-topic',
        sequenceID: 'owed-certified-position',
        outcome: 'published' as const,
      }
      const welcome = {
        opID: 'owed-welcome',
        welcome: new Uint8Array([12]),
        recipients: [fixture.identity.id],
      }
      await fixture.installRows({
        key,
        control: {
          putOperations: [
            {
              id: 'abandoned-operation',
              kind: 'rotation',
              revokes: false,
              body: new Uint8Array([11]),
              seq: 1,
              enqueuedAt: 1,
              deadline: 30_001,
              stage: 'intent',
            },
          ],
          putOutcomes: [{ id: 'owed-outcome', opID: null, at: 2, kind: 'unknown' }],
          putWelcomes: [welcome],
        },
        outbox: [certified, uncertified],
        settlements: [{ seq: certified.seq, value: settlement }],
      })
      await hold(key, 'fork-halted')
      const [halt] = await fixture.safety().events(key)
      const order: Array<string> = []
      access.onRetire(async () => {
        order.push(`hook:${(await fixture.device.groups.load(key.groupID))?.activeIncarnation}`)
      })
      await expect(
        fixture.safety().recover(key, { mode: 'successor', successor }),
      ).resolves.toEqual(successor)
      order.push(`after:${(await fixture.device.groups.load(key.groupID))?.activeIncarnation}`)
      expect(order).toEqual([`hook:${key.incarnation}`, 'after:null'])
      const control = await fixture.device.groups.ports(key).control.load()
      expect(control.welcomes).toEqual([welcome])
      expect(control.operations).toEqual([])
      expect(control.outcomes).toEqual(
        expect.arrayContaining([
          { id: 'owed-outcome', opID: null, at: 2, kind: 'unknown' },
          expect.objectContaining({ id: 'abandoned-operation', kind: 'unknown' }),
        ]),
      )
      expect(control.forkHalt).not.toBeNull()
      const ports = fixture.device.groups.ports(key)
      expect(await ports.outbox.list()).toEqual([])
      expect(await ports.outbox.loadSettlement(certified.seq)).toBeNull()
      const events = await ports.outbox.events()
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'published',
            entry: certified,
            occurrence: {
              incarnation: key.incarnation,
              segment: 0,
              topicID: 'owed-app-topic',
              position: 'owed-certified-position',
            },
          }),
          expect.objectContaining({ kind: 'failed', entry: { ...uncertified, status: 'failed' } }),
        ]),
      )
      expect(await fixture.safety().events(key)).toEqual([halt])
      const served = await fixture.serveRetiredWelcomes(key, async () => {})
      expect(served).toMatchObject({ remaining: [], failures: [] })
    })

    test.each(['state', 'trust'] as const)(
      'source %s corruption does not require private restoration for successor',
      async (damage) => {
        const key = await activeKey()
        const successor = await admitSuccessor()
        if (damage === 'state') await fixture.corruptState(key)
        else await fixture.corruptTrust(key.groupID)
        const cold = await fixture.reopen()
        try {
          const restores = cold.restoreCount(key.groupID)
          expect(await cold.safety().recover(key, { mode: 'successor', successor })).toEqual(
            successor,
          )
          expect(cold.restoreCount(key.groupID)).toBe(restores)
          expect(await cold.device.groups.load(key.groupID)).toMatchObject({
            activeIncarnation: null,
          })
          expect((await cold.safety().status(key)).manualRecovery).toMatchObject({
            kind: 'completed',
          })
          expect((await cold.registry.access(successor.groupID)).admission().admissible).toBe(true)
        } finally {
          await cold.close()
        }
      },
    )
  })
}

export type ReportedHoldStorageFixture = {
  key: ConformanceGroupKey
  control: ConformanceControlStore
  report(): Promise<ConformanceForkHalt>
  clear(): Promise<void>
  records(): Promise<Array<ConformanceCheckpointRecord>>
  reopen(): Promise<{
    control: ConformanceControlStore
    records(): Promise<Array<ConformanceCheckpointRecord>>
  }>
  close(): Promise<void>
}

export function testReportedHoldStorageConformance(params: {
  label: string
  createFixture(): Promise<ReportedHoldStorageFixture>
}): void {
  describe(`reported hold storage: ${params.label}`, () => {
    async function run(work: (fixture: ReportedHoldStorageFixture) => Promise<void>) {
      const fixture = await params.createFixture()
      try {
        await work(fixture)
      } finally {
        await fixture.close()
      }
    }
    test('clear retains the exact report and provenance across reopen', () =>
      run(async (f) => {
        const halt = await f.report()
        expect(halt.producer).toBe('app-report')
        await f.clear()
        await f.clear()
        const reopened = await f.reopen()
        expect((await reopened.control.load()).forkHalt).toBeNull()
        const records = await reopened.records()
        expect(records).toContainEqual(
          expect.objectContaining({ kind: 'hold-history', key: f.key, halt }),
        )
        expect(records).toContainEqual(
          expect.objectContaining({
            kind: 'app-hold',
            key: f.key,
            producer: 'app-report',
            clearedAt: expect.any(Number),
          }),
        )
        const before = await reopened.records()
        records.splice(0)
        expect(await reopened.records()).toEqual(before)
      }))
    test('bare clear requests have no release authority', () =>
      run(async (f) => {
        const halt = await f.report()
        const provenance = (await f.records()).find((row) => row.kind === 'app-hold')
        if (provenance?.kind !== 'app-hold') throw new Error('Missing report provenance')
        const before = await f.control.load()
        const records = await f.records()
        const mutation = await f.control.lastMutation()
        await expect(
          f.control.apply(
            {
              clearAppHold: {
                eventID: halt.eventID,
                reportMutationID: provenance.reportMutationID,
              },
            },
            'bare-clear',
          ),
        ).rejects.toThrow()
        expect(await f.control.load()).toEqual(before)
        expect(await f.control.lastMutation()).toBe(mutation)
        expect(await f.records()).toEqual(records)
      }))
    test('internal halt never inherits cleared app ownership', () =>
      run(async (f) => {
        const halt = await f.report()
        await f.clear()
        const internal = { ...halt, producer: 'internal' as const }
        await f.control.apply({ forkHalt: internal }, 'internal-report')
        const before = await f.control.load()
        const records = await f.records()
        await f.clear()
        expect(await f.control.load()).toEqual(before)
        expect(await f.records()).toEqual(records)
      }))
    test('successive reports keep distinct immutable histories', () =>
      run(async (f) => {
        const first = await f.report()
        await f.clear()
        const second = await f.report()
        await f.clear()
        const histories = (await f.records()).filter((row) => row.kind === 'hold-history')
        expect(histories.map((row) => row.halt)).toEqual([first, second])
        expect(new Set(histories.map((row) => row.id)).size).toBe(2)
      }))
  })
}

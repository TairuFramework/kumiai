import { describe, expect, test } from 'vitest'

import type { ConformanceControlChanges, ConformanceWelcomeObligation } from './control-store.js'
import type {
  ConformanceRegistryFixture,
  ConformanceRegistryHandle,
  ConformanceRegistrySwitchWrite,
} from './registry-fixture.js'
import { switchRecovery } from './registry-fixture.js'

type RegistryConformanceParams<THandle extends ConformanceRegistryHandle> = {
  name: string
  createFixture(options: {
    groupID: string
    setup: 'empty' | 'seeded'
  }): Promise<ConformanceRegistryFixture<THandle>>
}

function signal() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const caught = <TValue>(promise: Promise<TValue>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
function switchWrite<THandle extends ConformanceRegistryHandle>(
  recovery: Awaited<ReturnType<ConformanceRegistryFixture<THandle>['confirmedRecovery']>>,
): ConformanceRegistrySwitchWrite {
  return {
    mutationID:
      'format' in recovery.record
        ? (recovery.record.switchMutationID ?? crypto.randomUUID())
        : crypto.randomUUID(),
    source: { rejoinID: recovery.record.id },
    destination: {
      control: {
        cursor: { position: recovery.proof.position, epoch: Number(recovery.candidate.epoch) },
      },
    },
  }
}

export function testRegistryConformance<THandle extends ConformanceRegistryHandle>(
  params: RegistryConformanceParams<THandle>,
): void {
  describe(`registry conformance: ${params.name}`, () => {
    const groupID = 'registry-contract'
    const key = { groupID, incarnation: 1 }
    const create = (setup: 'empty' | 'seeded' = 'seeded') =>
      params.createFixture({ groupID, setup })

    test.each(['missing', 'owed', 'adopted ID'] as const)(
      'ordinary switch preserves the unknown outcome of a superseded manual attempt / %s',
      async (outcome) => {
        let fixture = await create()
        try {
          const manual = await fixture.confirmedRecovery(key)
          const ordinary = await fixture.confirmedRecovery(key, { confirm: true })
          if (!('format' in manual.record) || !('format' in ordinary.record))
            throw new Error('Captured recovery required')
          const selected = outcome === 'adopted ID' ? ordinary.record : manual.record
          const saved = await fixture.manualRecovery().authoriseManualRecovery(key, {
            mode: 'resync',
            targetID: selected.target.targetID,
            commitTopicID: selected.target.topicID,
            allowOpenFork: false,
          })
          await fixture
            .manualRecovery()
            .manualRecoveryControl(saved.id)
            .apply(
              {
                putRejoin: { ...selected, trigger: 'manual', authorisationID: saved.id },
              },
              'save-superseded-candidate',
            )
          const accepted = await fixture.manualRecovery().readManualRecovery(saved.id)
          if (accepted?.attempt == null) throw new Error('Missing manual attempt')
          await fixture.manualRecovery().authoriseManualRecovery(key, {
            mode: 'successor',
            successor: { groupID: 'unexecuted-successor', incarnation: 1 },
          })
          const prior = { id: 'independent-outcome', opID: null, at: 17, kind: 'unknown' as const }
          const owed = { id: selected.id, opID: null, at: 42, kind: 'unknown' as const }
          const welcome = {
            opID: 'independent-invite',
            welcome: new Uint8Array([7, 8, 9]),
            recipients: ['recipient'],
          }
          const otherIncarnation = { ...key, incarnation: key.incarnation + 1 }
          await fixture.installRows({
            key,
            control: {
              putOutcomes: outcome === 'owed' ? [prior, owed] : [prior],
              putWelcomes: [welcome],
              putSettledRejoins: [
                {
                  id: 'prior-accepted-candidate',
                  origin: {
                    sourceKey: key,
                    target: ordinary.record.target,
                    searchFrom: ordinary.record.searchFrom,
                  },
                  kind: 'accepted-unadoptable',
                  acceptedEpoch: ordinary.record.epochAfter,
                  epochAfter: ordinary.record.epochAfter,
                  digest: ordinary.record.digest,
                  payloadDigest: ordinary.record.payloadDigest,
                  leafDigest: 'prior-accepted-leaf',
                  ledgerBefore: ordinary.record.ledgerBefore,
                },
              ],
            },
            manualRecoveries: [
              {
                ...accepted,
                id: 'other-incarnation-authorisation',
                source: otherIncarnation,
                attempt: {
                  ...accepted.attempt,
                  id: 'other-incarnation-attempt',
                  authorisationID: 'other-incarnation-authorisation',
                  source: { ...accepted.attempt.source, key: otherIncarnation },
                },
              },
              {
                ...accepted,
                id: 'completed-authorisation',
                stage: 'completed',
                destination: otherIncarnation,
                attempt: {
                  ...accepted.attempt,
                  id: 'completed-attempt',
                  authorisationID: 'completed-authorisation',
                  stage: 'adopted',
                  destinationKey: otherIncarnation,
                },
              },
            ],
          })
          const otherGroup = { groupID: 'other-manual-group', incarnation: key.incarnation }
          await fixture.registry.seed(await fixture.makeHandle(0, otherGroup.groupID), {
            packageUse: null,
          })
          await fixture.installRows({
            key: otherGroup,
            manualRecoveries: [
              {
                ...accepted,
                id: 'other-group-authorisation',
                source: otherGroup,
                attempt: {
                  ...accepted.attempt,
                  id: 'other-group-attempt',
                  authorisationID: 'other-group-authorisation',
                  source: { ...accepted.attempt.source, key: otherGroup },
                },
              },
            ],
          })
          const before = await fixture.device.groups.ports(key).control.load()
          const source = await fixture.registry.recoverySource(groupID)
          const input = {
            source,
            rejoinID: ordinary.record.id,
            proof: ordinary.proof,
            write: switchWrite(ordinary),
          }
          await switchRecovery(fixture, fixture.registry, ordinary.candidate, input)
          const expected =
            outcome === 'adopted ID'
              ? [prior]
              : [
                  prior,
                  {
                    ...owed,
                    at: outcome === 'owed' ? owed.at : expect.any(Number),
                  },
                ]
          const retired = await fixture.device.groups.ports(key).control.load()
          expect(
            retired.outcomes,
            'exactly one unknown is owed for the abandoned manual ID',
          ).toEqual(expected)
          expect(retired.rejoin).toEqual({
            ...ordinary.record,
            stage: 'adopted',
            destinationKey: otherIncarnation,
          })
          expect(retired.welcomes).toEqual(before.welcomes)
          expect(retired.settledRejoins).toEqual(before.settledRejoins)
          expect(await fixture.manualRecovery().readManualRecovery(saved.id)).toEqual(accepted)
          expect((await fixture.device.groups.ports(otherGroup).control.load()).outcomes).toEqual(
            [],
          )
          fixture = await fixture.reopen()
          const restores = fixture.restoreCount(groupID)
          expect(await fixture.resolveRecoverySwitch(ordinary.record)).toEqual({
            kind: 'committed',
            destination: otherIncarnation,
          })
          expect(fixture.restoreCount(groupID)).toBe(restores)
          expect(await fixture.device.groups.ports(key).control.load()).toEqual(retired)
          await fixture.device.groups
            .ports(key)
            .control.apply({ deleteOutcomes: [selected.id] }, 'ack-superseded-manual')
          expect((await fixture.device.groups.ports(key).control.load()).outcomes).toEqual([prior])
          expect(
            (await fixture.device.groups.ports(otherIncarnation).control.load()).outcomes,
          ).toEqual([])
          expect(await fixture.manualRecovery().readManualRecovery(saved.id)).toEqual(accepted)
          fixture = await fixture.reopen()
          expect((await fixture.device.groups.ports(key).control.load()).outcomes).toEqual([prior])
        } finally {
          await fixture.close()
        }
      },
    )

    test('confirmed abandonment is replayable and acknowledged independently after retirement', async () => {
      let fixture = await create()
      try {
        const recovery = await fixture.confirmedRecovery(key, { confirm: true, format: 'legacy' })
        const params = {
          source: recovery.source,
          rejoinID: recovery.record.id,
          proof: recovery.proof,
          write: switchWrite(recovery),
        }
        expect(await fixture.safety().events(key)).toEqual([])
        await switchRecovery(fixture, fixture.registry, recovery.candidate, params)
        const reports = (await fixture.safety().events(key)).filter(
          (event) => event.kind === 'branch-abandoned',
        )
        expect(reports).toHaveLength(1)
        expect(reports[0]).toMatchObject({
          ...key,
          epochs: 'unknown',
          ownMessages: [],
          othersSeen: 0,
          coverage: {
            ancestry: { kind: 'partial', reasons: ['unknown-ancestry'] },
            ephemeral: { kind: 'partial', reasons: ['ephemeral-uncovered'] },
          },
        })
        fixture = await fixture.reopen()
        expect(await fixture.safety().events(key)).toEqual(reports)
        expect((await fixture.device.groups.ports(key).control.load()).rejoin).toMatchObject({
          id: recovery.record.id,
          stage: 'adopted',
        })
        expect(await fixture.safety().events(key)).toEqual(reports)
        const destination = { ...key, incarnation: 2 }
        const before = await fixture.device.groups.loadState(destination)
        const report = reports[0]
        if (report === undefined) throw new Error('Missing abandonment')
        await fixture.safety().ackEvent(key, report.id)
        expect(await fixture.safety().events(key)).toEqual([])
        expect(await fixture.device.groups.loadState(destination)).toEqual(before)
        fixture = await fixture.reopen()
        expect(await fixture.safety().events(key)).toEqual([])
      } finally {
        await fixture.close()
      }
    })

    test('complete fixture reopen preserves committed access and starts cold', async () => {
      let fixture = await create()
      try {
        expect(fixture.registry, 'complete initial fixture forwards registry').toBeDefined()
        expect(fixture.safety, 'complete fixture forwards safety').toEqual(expect.any(Function))
        const forwarding = Object.getOwnPropertyNames(fixture).map(
          (name) => [name, typeof Reflect.get(fixture, name)] as const,
        )
        const before = (await fixture.registry.access(groupID)).runtime.snapshot()
        for (let round = 0; round < 2; round++) {
          fixture = await fixture.reopen()
          for (const [name, type] of forwarding)
            expect(
              typeof Reflect.get(fixture, name),
              `complete reopened fixture forwards ${name}`,
            ).toBe(type)
          expect(fixture.coldLoadCount(groupID)).toBe(0)
          expect((await fixture.registry.access(groupID)).runtime.snapshot()).toEqual(before)
          expect(await fixture.safety().epochAuthenticator({ groupID, incarnation: 1 })).toEqual(
            before === null
              ? null
              : {
                  groupID,
                  incarnation: before.incarnation,
                  epoch: before.epoch,
                  authenticator: before.authenticator,
                },
          )
        }
      } finally {
        await fixture.close()
      }
    })

    test('cold access shares one restore and pure reads change no rows or runtime', async () => {
      const fixture = await create()
      try {
        await fixture.registry.start()
        const before = await fixture.inspectRows()
        const held = fixture.holdColdPublication(groupID)
        const first = fixture.registry.access(groupID)
        await held.started
        const second = fixture.registry.access(groupID)
        held.release()
        const [access, shared] = await Promise.all([first, second])
        expect(shared).toBe(access)
        expect(fixture.restoreCount(groupID)).toBe(1)
        let notifications = 0
        access.runtime.onEpochChanged(() => {
          notifications++
        })
        expect((await access.read()).roster.map((member) => member.did)).toContain(
          fixture.identity.id,
        )
        expect((await access.readControl()).snapshot.source).toEqual((await access.read()).source)
        expect(notifications).toBe(0)
        expect(await fixture.inspectRows()).toEqual(before)
      } finally {
        await fixture.close()
      }
    })

    test.each(['absent', 'state', 'trust', 'empty-spent', 'missing-bytes', 'metadata'] as const)(
      'unavailable %s exposes no handle or fabricated snapshot',
      async (fault) => {
        const fixture = await create(fault === 'absent' ? 'empty' : 'seeded')
        try {
          if (fault === 'state') await fixture.corruptState(key)
          if (fault === 'trust') await fixture.corruptTrust(groupID)
          if (fault === 'empty-spent') await fixture.corruptTrust(groupID, 'empty-spent')
          if (fault === 'missing-bytes') await fixture.removeStateBytes(key)
          if (fault === 'metadata')
            await fixture.mutateMetadata(key, (value) => ({ ...(value as object), version: -1 }))
          if (fault === 'empty-spent') {
            await expect(fixture.registry.access(groupID)).rejects.toMatchObject({
              name: 'SpentSetCorruptError',
            })
            expect(await fixture.safety().status(key)).toMatchObject({
              hold: 'spent-set-corrupt',
              condition: 'spent-set-corrupt',
            })
            expect(
              (await fixture.device.groups.ports(key).control.load()).recoveryUnavailable,
            ).toBeNull()
            return
          }
          await expect(fixture.registry.access(groupID)).rejects.toMatchObject({
            name: 'GroupUnavailableError',
            reason:
              fault === 'trust'
                ? 'recovery-unavailable'
                : fault === 'absent'
                  ? 'absent'
                  : fault === 'metadata'
                    ? 'invalid'
                    : 'state-unreadable',
          })
          if (fault === 'state' || fault === 'missing-bytes') {
            expect((await fixture.registry.recoverySource(groupID)).key).toEqual(key)
          }
        } finally {
          await fixture.close()
        }
      },
    )

    test('backup declaration retains full quarantine across reconstruction', async () => {
      let fixture = await create()
      try {
        const owner = fixture.registry
        await Promise.all([owner.declareRestoredFromBackup(), owner.declareRestoredFromBackup()])
        const work = (await fixture.device.load()).restoreWork
        expect(work).toEqual({
          id: expect.any(String),
          stage: 'invalidate',
          remainingGroups: [groupID],
        })
        await expect(owner.start()).rejects.toMatchObject({ reason: 'restore-pending' })
        expect((await fixture.device.groups.load(groupID))?.restorePending).toBe(true)
        expect((await fixture.device.load()).restoreWork).toEqual(work)
        const before = await fixture.inspectRows()
        await owner.declareRestoredFromBackup()
        await expect(owner.access(groupID)).rejects.toMatchObject({ reason: 'restore-pending' })
        await expect(owner.sourceWire(key)).rejects.toMatchObject({ reason: 'restore-pending' })
        expect(await fixture.inspectRows()).toEqual(before)
        fixture = await fixture.reopen()
        await expect(fixture.registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
        expect((await fixture.device.load()).restoreWork).toEqual(work)
        expect(fixture.restoreCount(groupID)).toBe(0)
      } finally {
        await fixture.close()
      }
    })

    test('device use reserves admission before late backup declaration', async () => {
      const fixture = await create()
      try {
        const started = fixture.registry.start()
        await expect(fixture.registry.declareRestoredFromBackup()).rejects.toBeInstanceOf(TypeError)
        await started
        expect((await fixture.device.load()).restoreWork).toBeNull()
      } finally {
        await fixture.close()
      }
    })

    test('restorePending gates start, access, seed, switch and delete', async () => {
      let fixture = await create()
      try {
        const recovery = await fixture.confirmedRecovery(key, { confirm: true })
        // Managed request admission completes startup. Exercise quarantine on a cold registry.
        fixture = await fixture.reopen()
        const lifetime = await fixture.device.groups.load(groupID)
        if (lifetime === null) throw new Error('Missing lifetime')
        const mutationID = crypto.randomUUID()
        await fixture.device.groups.transition(
          { groupID, mutationID, expected: lifetime },
          async (stores) => {
            await stores.lifetime.save({
              ...lifetime,
              revision: lifetime.revision + 1,
              mutationID,
              restorePending: true,
            })
          },
        )
        const before = await fixture.inspectRows()
        const candidate = await fixture.makeHandle(2)
        const owner = fixture.registry
        for (const call of [
          () => owner.start(),
          () => owner.access(groupID),
          async () =>
            owner.seed(candidate, {
              replace: true,
              packageUse: await fixture.packageUse(),
            }),
          () =>
            switchRecovery(fixture, owner, recovery.candidate, {
              source: recovery.source,
              rejoinID: recovery.record.id,
              proof: recovery.proof,
              write: switchWrite(recovery),
            }),
          () => owner.delete(key),
        ])
          await expect(call()).rejects.toMatchObject({ reason: 'restore-pending' })
        expect(await fixture.inspectRows()).toEqual(before)
      } finally {
        await fixture.close()
      }
    })

    test.each(['retainKeysForGenerations', 'maximumForwardRatchetSteps'] as const)(
      'registry refuses %s below its required window',
      async (field) => {
        const fixture = await create('empty')
        try {
          Object.assign(fixture.environment.options, { keyRetention: { [field]: 999 } })
          expect(() => fixture.registry).toThrow('>= 1000')
          expect(fixture.restoreCount(groupID)).toBe(0)
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['missing', 'source', 'ref'] as const)(
      'non-genesis seed refuses %s package metadata before installing',
      async (fault) => {
        const fixture = await create('empty')
        try {
          const handle = await fixture.makeHandle(1)
          await fixture.device.groups.load(groupID)
          const before = await fixture.inspectRows()
          const packageUse =
            fault === 'missing'
              ? null
              : {
                  sourceID: fault === 'source' ? '' : 'source',
                  ref: fault === 'ref' ? '' : 'ref',
                  kind: 'ordinary' as const,
                }
          await expect(fixture.registry.seed(handle, { packageUse })).rejects.toMatchObject({
            name: 'SeedAdmissionRefusedError',
            reason: 'invalid-package-use',
          })
          expect(await fixture.inspectRows()).toEqual(before)
        } finally {
          await fixture.close()
        }
      },
    )

    test('genesis requires absence and null package; all installations spend once', async () => {
      const fixture = await create('empty')
      try {
        const genesis = await fixture.makeHandle(0)
        await expect(
          fixture.registry.seed(genesis, {
            packageUse: await fixture.packageUse(),
          }),
        ).rejects.toMatchObject({ name: 'SeedAdmissionRefusedError', reason: 'invalid-genesis' })
        expect(await fixture.registry.seed(genesis, { packageUse: null })).toEqual(key)
        await expect(
          fixture.registry.seed(genesis, { packageUse: null, replace: true }),
        ).rejects.toMatchObject({ reason: 'spent' })
        await expect(
          fixture.registry.seed(await fixture.makeHandle(0), { packageUse: null, replace: true }),
        ).rejects.toMatchObject({ reason: 'invalid-genesis' })
        expect(
          (await fixture.device.groups.loadTrust(groupID))?.spentEpochAuthenticators,
        ).toHaveLength(1)
      } finally {
        await fixture.close()
      }
    })

    test.each(['ordinary', 'last-resort'] as const)(
      'Welcome admission and tombstone preserve %s spent identity',
      async (kind) => {
        const fixture = await create('empty')
        try {
          const history = await fixture.welcomeHistory(kind)
          const owner = fixture.registry
          const refs = ['exact', 'alternate', 'newer', 'unusedOlder'] as const
          expect(new Set(refs.map((candidate) => history.packageUses[candidate].ref)).size).toBe(
            kind === 'ordinary' ? 4 : 1,
          )
          expect(history.packageUses.restored).toEqual(history.packageUses.exact)
          const source = fixture.packages.sources.find(
            (source) =>
              source.sourceID === history.packageUses.exact.sourceID && source.kind === kind,
          )
          if (source === undefined) throw new Error('Missing history package source')
          await owner.seed(history.exact, { packageUse: history.packageUses.exact })
          expect(await source.receipt(history.packageUses.exact.ref)).toEqual(
            kind === 'ordinary' ? { groupID } : null,
          )
          const access = await owner.access(groupID)
          for (const replace of [undefined, false])
            await expect(
              owner.seed(history.newer, { replace, packageUse: history.packageUses.newer }),
            ).rejects.toMatchObject({ reason: 'replace-required' })
          expect(await source.receipt(history.packageUses.newer.ref)).toBeNull()
          expect((await access.read()).epoch).toBe(Number(history.exact.epoch))
          expect(
            await owner.seed(history.newer, {
              replace: true,
              packageUse: history.packageUses.newer,
            }),
          ).toEqual({ groupID, incarnation: 2 })
          expect(await fixture.device.groups.listAppDrainNotices(groupID)).toMatchObject([
            { exemption: { cause: 'replace', key, scope: { kind: 'source', key } } },
          ])
          const rows = await fixture.inspectRows()
          expect(
            await owner.seed(history.unusedOlder, { packageUse: history.packageUses.unusedOlder }),
          ).toEqual({ groupID, incarnation: 2 })
          expect(await fixture.inspectRows()).toEqual(rows)
          expect(await source.receipt(history.packageUses.unusedOlder.ref)).toBeNull()
          for (const candidate of [history.exact, history.restored])
            await expect(
              owner.seed(candidate, { replace: true, packageUse: history.packageUses.exact }),
            ).rejects.toMatchObject({ reason: 'spent' })
          expect(history.restored).not.toBe(history.exact)
          expect(await fixture.authenticator(history.restored)).toEqual(
            await fixture.authenticator(history.exact),
          )
          await expect(access.read()).rejects.toMatchObject({
            name: 'DisplacedGroupHandleError',
          })
          expect(access.runtime.snapshot()).toBeNull()
          await owner.delete({ groupID, incarnation: 2 })
          expect(
            await owner.seed(history.unusedOlder, { packageUse: history.packageUses.unusedOlder }),
          ).toEqual({ groupID, incarnation: 3 })
          expect(
            (await fixture.device.groups.loadTrust(groupID))?.spentEpochAuthenticators,
          ).toHaveLength(3)
        } finally {
          await fixture.close()
        }
      },
    )

    for (const cause of ['replace', 'delete'] as const) {
      test(`${cause} atomically records a durable source give-up for an unattached source`, async () => {
        let fixture = await create('empty')
        try {
          const history = await fixture.welcomeHistory('ordinary')
          await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact })
          const mutate = () =>
            cause === 'delete'
              ? fixture.registry.delete(key)
              : fixture.registry.seed(history.newer, {
                  replace: true,
                  packageUse: history.packageUses.newer,
                })
          const before = await fixture.device.groups.load(groupID)
          const state = await fixture.device.groups.loadState(key)
          fixture.armNextWorkFault('before-commit')
          await expect(mutate()).rejects.toThrow()
          expect(await fixture.device.groups.load(groupID)).toEqual(before)
          expect(await fixture.device.groups.loadState(key)).toEqual(state)
          expect(await fixture.device.groups.loadState(key)).toMatchObject({ deleted: false })
          expect(await fixture.device.groups.listAppDrainNotices(groupID)).toEqual([])
          await mutate()
          const lifetime = await fixture.device.groups.load(groupID)
          const notices = await fixture.device.groups.listAppDrainNotices(groupID)
          expect(notices).toHaveLength(1)
          expect(notices[0]).toEqual({
            id: expect.any(String),
            exemption: {
              id: notices[0]?.id,
              key,
              transition: lifetime?.mutationID,
              cause,
              scope: { kind: 'source', key },
              at: expect.any(Number),
            },
          })
          fixture = await fixture.reopen()
          expect(await fixture.device.groups.listAppDrainNotices(groupID)).toEqual(notices)
          const notice = notices[0]
          if (notice === undefined) throw new Error('Missing give-up notice')
          await fixture.device.groups.ackAppDrainNotice(groupID, notice.id)
          expect(await fixture.device.groups.listAppDrainNotices(groupID)).toEqual([])
        } finally {
          await fixture.close()
        }
      })
    }

    test('retirement hook refusal restores source and a competing loser cannot lift the winning hold', async () => {
      const fixture = await create('empty')
      const release = signal()
      try {
        const history = await fixture.welcomeHistory('ordinary')
        const owner = fixture.registry
        await owner.seed(history.exact, { packageUse: history.packageUses.exact })
        const access = await owner.access(groupID)
        const entered = signal()
        const remove = access.onRetire(async () => {
          expect(await fixture.device.groups.load(groupID)).toMatchObject({ activeIncarnation: 1 })
          entered.release()
          await release.promise
          throw new Error('Host refused retirement')
        })
        const attempt = caught(
          owner.seed(history.newer, { replace: true, packageUse: history.packageUses.newer }),
        )
        await entered.promise
        await expect(owner.delete(key)).rejects.toMatchObject({ name: 'RegistryRetiringError' })
        await expect(access.read()).rejects.toMatchObject({ name: 'RegistryRetiringError' })
        release.release()
        expect(await attempt).toMatchObject({ error: { name: 'RegistryRetireHookError' } })
        expect(await fixture.device.groups.listAppDrainNotices(groupID)).toEqual([])
        remove()
        expect((await access.read()).epoch).toBe(Number(history.exact.epoch))
        expect(
          (await fixture.device.groups.loadTrust(groupID))?.spentEpochAuthenticators,
        ).toHaveLength(1)
      } finally {
        release.release()
        await fixture.close()
      }
    })

    test('named adoptions co-write source and trust', async () => {
      const fixture = await create()
      try {
        const access = await fixture.registry.access(groupID)
        for (const epoch of [1, 2]) {
          const accepted = await fixture.acceptedOrdinary(access)
          expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
            'installed',
          )
          expect((await access.read()).epoch).toBe(epoch)
        }
        expect(
          (await fixture.device.groups.loadTrust(groupID))?.spentEpochAuthenticators,
        ).toHaveLength(3)
      } finally {
        await fixture.close()
      }
    })

    test('unregistered candidate references refuse without changing storage', async () => {
      const fixture = await create()
      try {
        const access = await fixture.registry.access(groupID)
        const accepted = await fixture.acceptedOrdinary(access)
        const before = await fixture.inspectRows()
        expect(
          await access.adopt({ id: crypto.randomUUID() }, accepted.expected, accepted.write),
        ).toBe('moved')
        expect(await fixture.inspectRows()).toEqual(before)
      } finally {
        await fixture.close()
      }
    })

    test('dispose refuses every later lifecycle operation without writes', async () => {
      const fixture = await create()
      try {
        const recovery = await fixture.confirmedRecovery(key, { confirm: true })
        const owner = fixture.registry
        const access = await owner.access(groupID)
        await owner.dispose()
        const before = await fixture.inspectRows()
        const candidate = await fixture.makeHandle(3)
        for (const call of [
          () => owner.access(groupID),
          async () =>
            owner.seed(candidate, {
              replace: true,
              packageUse: await fixture.packageUse(),
            }),
          () =>
            switchRecovery(fixture, owner, recovery.candidate, {
              source: recovery.source,
              rejoinID: recovery.record.id,
              proof: recovery.proof,
              write: switchWrite(recovery),
            }),
          () => owner.delete(key),
        ])
          await expect(call()).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
        expect(access.runtime.snapshot()).toBeNull()
        expect(await fixture.inspectRows()).toEqual(before)
      } finally {
        await fixture.close()
      }
    })

    test.each(['adopt'] as const)(
      'ordinary %s refuses incomplete occurrence written as landed with a Welcome',
      async (method) => {
        const fixture = await create()
        try {
          const access = await fixture.registry.access(groupID)
          const own = await fixture.acceptedOrdinary(access)
          const occurrence = own.write.expected?.occurrence
          if (occurrence === undefined) throw new Error('Missing own occurrence')
          await fixture.installRows({
            key: access.key,
            control: {
              cursor: {
                position: null,
                epoch: occurrence.source.identity?.epoch ?? 0,
                incomplete: true,
              },
            },
          })
          occurrence.coverage = 'incomplete'
          own.write.changes.putWelcomes = [
            { opID: 'rotation', welcome: new Uint8Array([7]), recipients: ['bob'] },
          ]
          const before = await fixture.inspectRows()
          if (method === 'adopt')
            expect(await access.adopt(own.candidate, own.expected, own.write)).toBe('moved')
          else
            await expect(
              access.adopt(own.candidate, own.expected, own.write),
            ).rejects.toMatchObject({
              name: 'ControlAdoptionMovedError',
            })
          expect(await fixture.inspectRows()).toEqual(before)
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['adopt'] as const)(
      'ordinary %s requires the accepted candidate and replay never reinstalls',
      async (method) => {
        const fixture = await create()
        try {
          const access = await fixture.registry.access(groupID)
          const accepted = await fixture.acceptedOrdinary(access)
          const before = await fixture.inspectRows()
          if (method === 'adopt')
            expect(await access.adopt(accepted.alternate, accepted.expected, accepted.write)).toBe(
              'moved',
            )
          else
            await expect(
              access.adopt(accepted.alternate, accepted.expected, accepted.write),
            ).rejects.toMatchObject({ name: 'ControlAdoptionMovedError' })
          expect(await fixture.inspectRows()).toEqual(before)
          if (method === 'adopt')
            expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
              'installed',
            )
          else await access.adopt(accepted.candidate, accepted.expected, accepted.write)
          const installed = await fixture.inspectRows()
          if (method === 'adopt')
            expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
              'noop',
            )
          else await access.adopt(accepted.candidate, accepted.expected, accepted.write)
          expect(await fixture.inspectRows()).toEqual(installed)
          expect(access.epoch()).toBe(1)
        } finally {
          await fixture.close()
        }
      },
    )

    test.each([
      'key',
      'version',
      'identity',
      'revision',
      'unconfirmed',
      'spent',
      'cursor',
      'verdict',
    ] as const)('switch refuses %s without writes and preserves the source', async (fault) => {
      const fixture = await create()
      try {
        const recovery = await fixture.confirmedRecovery(key, { confirm: true })
        const owner = fixture.registry
        const access = await owner.access(groupID)
        const source = await owner.recoverySource(groupID)
        const write = switchWrite(recovery)
        let proof = recovery.proof
        if (fault === 'key') source.key.incarnation++
        if (fault === 'version') source.stateVersion++
        if (fault === 'identity' && source.identity !== null) source.identity.authenticator.fill(0)
        if (fault === 'revision') source.lifetimeRevision--
        if (fault === 'unconfirmed')
          await fixture.installRows({
            key,
            control: { putRejoin: { ...recovery.record, stage: 'published' } },
          })
        if (fault === 'spent') {
          const trust = await fixture.device.groups.loadTrust(groupID)
          if (trust === null) throw new Error('Missing trust')
          trust.spentEpochAuthenticators.push(await fixture.authenticator(recovery.candidate))
          await fixture.installRows({ key, trust })
        }
        if (fault === 'cursor') write.destination.control.cursor.position = 'wrong-position'
        if (fault === 'verdict') proof = { ...proof, verdict: new Uint8Array([0]) }
        const before = await fixture.inspectRows()
        const outcome = await caught(
          switchRecovery(fixture, owner, recovery.candidate, {
            source,
            rejoinID: recovery.record.id,
            proof,
            write,
          }),
        )
        expect(outcome).toHaveProperty('error')
        expect(await fixture.inspectRows()).toEqual(before)
        if (
          'error' in outcome &&
          outcome.error instanceof Error &&
          outcome.error.name === 'GroupUnavailableError'
        ) {
          expect(access.runtime.snapshot()).toBeNull()
          await expect(access.read()).rejects.toMatchObject({
            name: 'DisplacedGroupHandleError',
          })
        }
        expect(
          await (await owner.access(groupID))
            .read()
            .then((snapshot) => snapshot.source.key.groupID),
        ).toBe(groupID)
      } finally {
        await fixture.close()
      }
    })

    test('switch work rechecks metadata even when lifetime and state bytes are unchanged', async () => {
      const fixture = await create()
      try {
        const recovery = await fixture.confirmedRecovery(key, { confirm: true })
        const owner = fixture.registry
        const source = await owner.recoverySource(groupID)
        const lifetime = await fixture.device.groups.load(groupID)
        const state = await fixture.device.groups.loadState(key)
        if (state === null) throw new Error('Missing source state')
        const stateRows = (await fixture.inspectRows()).state
        const trust = await fixture.device.groups.loadTrust(groupID)
        const control = await fixture.device.groups.ports(key).control.load()
        let workReached = false
        fixture.onPhase('work', async () => {
          workReached = true
          await fixture.mutateMetadata(key, (value) => ({
            ...(value as object),
            version: source.stateVersion + 1,
          }))
        })
        const outcome = await caught(
          switchRecovery(fixture, owner, recovery.candidate, {
            source,
            rejoinID: recovery.record.id,
            proof: recovery.proof,
            write: switchWrite(recovery),
          }),
        )
        expect(workReached).toBe(true)
        expect(outcome).toMatchObject({ error: { name: 'RegistrySourceMovedError' } })
        expect(await fixture.device.groups.load(groupID)).toEqual(lifetime)
        expect(await fixture.device.groups.loadState(key)).toEqual({
          ...state,
          version: source.stateVersion + 1,
        })
        expect((await fixture.inspectRows()).state).toEqual(stateRows)
        expect(await fixture.device.groups.loadTrust(groupID)).toEqual(trust)
        expect(await fixture.device.groups.ports(key).control.load()).toEqual(control)
        expect(await fixture.device.groups.loadState({ groupID, incarnation: 2 })).toBeNull()
      } finally {
        await fixture.close()
      }
    })

    test('retired Welcome obligations deliver independently of build occurrence evidence', async () => {
      const fixture = await create('empty')
      try {
        const history = await fixture.welcomeHistory('ordinary')
        await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact })
        const welcome: ConformanceWelcomeObligation = {
          opID: 'owed-invite',
          welcome: new Uint8Array([7, 8, 9]),
          recipients: ['recipient'],
        }
        await fixture.installRows({ key, control: { putWelcomes: [welcome] } })
        await fixture.registry.seed(history.newer, {
          replace: true,
          packageUse: history.packageUses.newer,
        })
        const restored = fixture.restoreCount(groupID)
        const delivered: Array<ConformanceWelcomeObligation> = []
        const result = await fixture.serveRetiredWelcomes(key, async (value) => {
          expect(await fixture.device.groups.load(groupID)).toMatchObject({ activeIncarnation: 2 })
          delivered.push(value)
        })
        expect(delivered).toEqual([welcome])
        expect(result).toMatchObject({ remaining: [], failures: [] })
        expect(fixture.restoreCount(groupID)).toBe(restored)
      } finally {
        await fixture.close()
      }
    })

    test('delete refuses owed control, then tombstones and permanently displaces', async () => {
      const fixture = await create()
      try {
        const owner = fixture.registry
        let access = await owner.access(groupID)
        await fixture.installRows({
          key,
          control: { putOutcomes: [{ id: 'owed', opID: null, at: 1, kind: 'unknown' }] },
        })
        const before = await fixture.inspectRows()
        await expect(owner.delete(key)).rejects.toMatchObject({
          name: 'GroupControlUnsettledError',
        })
        expect(await fixture.inspectRows()).toEqual(before)
        const fresh = await owner.access(groupID)
        expect(fresh.key).toEqual(access.key)
        access = fresh
        await fixture.device.groups
          .ports(key)
          .control.apply({ deleteOutcomes: ['owed'] }, 'ack-control')
        const reads: Array<Promise<unknown>> = []
        const accesses: Array<Promise<unknown>> = []
        access.runtime.onEpochChanged((snapshot) => {
          if (snapshot !== null) return
          try {
            reads.push(fixture.device.groups.load(groupID))
          } catch (error) {
            reads.push(Promise.reject(error))
          }
          accesses.push(caught(owner.access(groupID)))
        })
        await owner.delete(key)
        expect(reads).toHaveLength(1)
        await expect(
          Promise.all(reads),
          'delete listeners run after owner release',
        ).resolves.toMatchObject([{ activeIncarnation: null }])
        expect(
          await Promise.all(accesses),
          'delete listeners run after retirement settles',
        ).toMatchObject([{ error: { name: 'GroupUnavailableError' } }])
        expect(await fixture.device.groups.loadState(key)).toMatchObject({ deleted: true })
        expect(access.runtime.snapshot()).toBeNull()
        await expect(access.read()).rejects.toMatchObject({
          name: 'DisplacedGroupHandleError',
        })
        await expect(owner.access(groupID)).rejects.toMatchObject({ name: 'GroupUnavailableError' })
      } finally {
        await fixture.close()
      }
    })

    test('snapshots are defensive and listeners run FIFO outside ownership despite failures', async () => {
      const fixture = await create()
      const delayed = signal()
      try {
        const access = await fixture.registry.access(groupID)
        const snapshot = access.runtime.snapshot()
        if (snapshot === null) throw new Error('Missing snapshot')
        snapshot.authenticator.fill(0)
        ;(snapshot.members as Set<string>).clear()
        expect(access.runtime.snapshot()?.members.has(fixture.identity.id)).toBe(true)
        expect(access.runtime.snapshot()?.authenticator).not.toEqual(snapshot.authenticator)
        const order: Array<number> = []
        const reads: Array<Promise<unknown>> = []
        access.runtime.onEpochChanged((value) => {
          order.push(value?.stateVersion ?? -1)
          reads.push(fixture.device.groups.load(groupID))
          return delayed.promise
        })
        access.runtime.onEpochChanged(() => {
          throw new Error('Listener refused')
        })
        await fixture.device.groups
          .ports(key)
          .control.apply({ cursor: { position: '1', epoch: 0 } }, 'fifo-1')
        await fixture.device.groups
          .ports(key)
          .control.apply({ cursor: { position: '2', epoch: 0 } }, 'fifo-2')
        expect(order).toEqual([2, 3])
        expect((await Promise.all(reads)).every((value) => value !== null)).toBe(true)
      } finally {
        delayed.release()
        await fixture.close()
      }
    })
  })
}

export function testRegistryCrashConformance<THandle extends ConformanceRegistryHandle>(
  params: RegistryConformanceParams<THandle>,
): void {
  describe(`registry crash conformance: ${params.name}`, () => {
    const groupID = 'registry-crash-contract'
    const key = { groupID, incarnation: 1 }
    const destination = { groupID, incarnation: 2 }
    const create = (setup: 'empty' | 'seeded' = 'empty') => params.createFixture({ groupID, setup })

    const reported = {
      kind: 'unexplained-own-commit' as const,
      epoch: 0,
      position: '1',
      digest: 'unexpected',
    }
    const eventID = JSON.stringify(['group:fork', groupID, 1])

    test('halt committed before notification replays identical body/ID', async () => {
      let fixture = await create('seeded')
      let notifications = 0
      const observe = async () => {
        const access = await fixture.registry.access(groupID)
        access.runtime.onEpochChanged(() => {
          notifications++
        })
      }
      try {
        await observe()
        const fault = fixture.armNextWorkFault('commit-then-reject')
        await fixture.safety().reportFork(key, reported)
        const mutationID = await fault.mutationID
        const halt = (await fixture.device.groups.ports(key).control.load()).forkHalt
        const events = [{ ...key, id: eventID, kind: 'group:fork', halt }]
        expect(await fixture.safety().events(key)).toEqual(events)
        expect(notifications).toBe(1)
        fixture = await fixture.reopen()
        notifications = 0
        await observe()
        expect(await fixture.device.groups.resolve(groupID, mutationID)).toBe('committed')
        expect(await fixture.safety().events(key)).toEqual(events)
        expect((await fixture.registry.access(groupID)).admission()).toMatchObject({
          reason: 'fork-halted',
        })
        expect(notifications).toBe(0)
        fixture = await fixture.reopen()
        notifications = 0
        await observe()
        expect(await fixture.safety().events(key)).toEqual(events)
        expect(notifications).toBe(0)
        await fixture.safety().ackEvent(key, eventID)
        fixture = await fixture.reopen()
        notifications = 0
        await observe()
        expect(await fixture.safety().events(key)).toEqual([])
        expect((await fixture.device.groups.ports(key).control.load()).forkHalt).toEqual(halt)
        expect(notifications).toBe(0)
      } finally {
        await fixture.close()
      }
    })

    test('work-phase trust read failure writes no safety evidence', async () => {
      const fixture = await create('seeded')
      try {
        const access = await fixture.registry.access(groupID)
        const before = await fixture.inspectRows()
        const error = new Error('Transient retained trust work I/O')
        let workCalls = 0
        fixture.onPhase('work', () => {
          workCalls++
          fixture.failTrustReads(error)
        })
        await expect(fixture.safety().reportFork(key, reported)).rejects.toBe(error)
        fixture.failTrustReads(null)
        expect(workCalls).toBe(1)
        expect(await fixture.inspectRows()).toEqual(before)
        expect(await fixture.safety().events(key)).toEqual([])
        expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
      } finally {
        fixture.failTrustReads(null)
        await fixture.close()
      }
    })

    test.each(['after-first-write', 'before-commit'] as const)(
      'rolled-back report holds only live incarnation (%s)',
      async (point) => {
        let fixture = await create('seeded')
        try {
          const access = await fixture.registry.access(groupID)
          const before = await fixture.inspectRows()
          fixture.armNextWorkFault(point)
          await expect(fixture.safety().reportFork(key, reported)).rejects.toMatchObject({
            message: `Injected ${point} failure`,
          })
          expect(await fixture.inspectRows()).toEqual(before)
          expect(await fixture.safety().events(key)).toEqual([])
          expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
          const other = await fixture.makeHandle(0, `${groupID}-other`)
          const otherKey = await fixture.registry.seed(other, { packageUse: null })
          expect((await fixture.registry.access(otherKey.groupID)).admission().admissible).toBe(
            true,
          )
          fixture = await fixture.reopen()
          expect((await fixture.registry.access(groupID)).admission().admissible).toBe(true)
          const next = await fixture.registry.seed(await fixture.makeHandle(2), {
            replace: true,
            packageUse: await fixture.packageUse(),
          })
          expect(next).toEqual(destination)
          expect((await fixture.registry.access(groupID)).admission().admissible).toBe(true)
          expect(await fixture.safety().events(key)).toEqual([])
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['commit', 'rollback'] as const)(
      'ambiguous report proves both-or-neither before Read release (%s)',
      async (outcome) => {
        const fixture = await create('seeded')
        const api = fixture.safety()
        const pending = fixture.armNextWorkFault('pending')
        let finished = false
        let proof: { started: Promise<void>; release(): void } | undefined
        try {
          const access = await fixture.registry.access(groupID)
          const notifications: Array<unknown> = []
          access.runtime.onEpochChanged((value) => notifications.push(value))
          let reportSettled = false
          const report = caught(api.reportFork(key, reported)).then((result) => {
            reportSettled = true
            return result
          })
          const mutationID = await pending.mutationID
          proof = fixture.holdProof(mutationID)
          await pending.rejected
          await proof.started
          expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
          expect(reportSettled, 'report remains pending while proof is held').toBe(false)
          expect(notifications).toEqual([])
          let eventsSettled = false
          const eventsRead = caught(api.events(key)).then((result) => {
            eventsSettled = true
            return result
          })
          let identitySettled = false
          const identityRead = caught(api.epochAuthenticator(key)).then((result) => {
            identitySettled = true
            return result
          })
          await turn()
          expect(reportSettled, 'report remains pending while proof is held').toBe(false)
          expect(eventsSettled, 'events Read remains pending while proof is held').toBe(false)
          expect(identitySettled, 'identity Read remains pending while proof is held').toBe(false)
          await fixture.registry.seed(await fixture.makeHandle(0, `${groupID}-other`), {
            packageUse: null,
          })
          await pending.finish(outcome)
          finished = true
          await turn()
          expect(reportSettled, 'report remains pending before proof release').toBe(false)
          expect(eventsSettled, 'events Read remains pending before proof release').toBe(false)
          expect(identitySettled, 'identity Read remains pending before proof release').toBe(false)
          expect(notifications).toEqual([])
          proof.release()
          const result = await report
          if (outcome === 'commit') expect(result).toEqual({ value: undefined })
          else expect(result).toHaveProperty('error')
          const events = await eventsRead
          const identity = await identityRead
          const halt = (await fixture.device.groups.ports(key).control.load()).forkHalt
          expect(identity).toEqual({
            value: (await fixture.device.groups.loadTrust(groupID))?.installed,
          })
          if (outcome === 'commit') {
            expect(halt).toEqual({
              producer: 'app-report',
              eventID,
              evidence: reported,
              detectedAt: expect.any(Number),
            })
            expect(events).toEqual({ value: [{ ...key, id: eventID, kind: 'group:fork', halt }] })
            expect(notifications).toHaveLength(1)
          } else {
            expect(halt).toBeNull()
            expect(events).toEqual({ value: [] })
            expect(notifications).toEqual([])
          }
          expect(access.admission()).toMatchObject({ reason: 'fork-halted' })
        } finally {
          proof?.release()
          if (!finished) await pending.finish('rollback')
          await fixture.close()
        }
      },
    )

    test('seed committed before reopen retains marker proof and refuses fresh spent seed', async () => {
      let fixture = await create()
      try {
        const history = await fixture.welcomeHistory('ordinary')
        const fault = fixture.armNextWorkFault('commit-then-reject')
        expect(
          await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact }),
        ).toEqual(key)
        const mutationID = await fault.mutationID
        fixture = await fixture.reopen()
        expect((await fixture.registry.access(groupID)).key).toEqual(key)
        expect(await fixture.device.groups.resolve(groupID, mutationID)).toBe('committed')
        await expect(
          fixture.registry.seed(history.restored, {
            replace: true,
            packageUse: history.packageUses.restored,
          }),
        ).rejects.toMatchObject({ name: 'SeedAdmissionRefusedError', reason: 'spent' })
      } finally {
        await fixture.close()
      }
    })

    test('superseded seed resolve is uncertain while access and spent admission remain correct', async () => {
      let fixture = await create()
      try {
        const history = await fixture.welcomeHistory('ordinary')
        const fault = fixture.armNextWorkFault('commit-then-reject')
        await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact })
        const mutationID = await fault.mutationID
        await fixture.device.groups
          .ports(key)
          .control.apply({ deleteOutcomes: [] }, 'later-control')
        fixture = await fixture.reopen()
        await expect(fixture.device.groups.resolve(groupID, mutationID)).rejects.toMatchObject({
          name: 'GroupStateUncertainError',
        })
        expect((await fixture.registry.access(groupID)).key).toEqual(key)
        await expect(
          fixture.registry.seed(history.exact, {
            replace: true,
            packageUse: history.packageUses.exact,
          }),
        ).rejects.toMatchObject({ reason: 'spent' })
      } finally {
        await fixture.close()
      }
    })

    for (const kind of ['ordinary', 'last-resort'] as const) {
      test.each(['commit', 'rollback'] as const)(
        `pending switch %s reopens spent Welcome identities (${kind})`,
        async (outcome) => {
          let fixture = await create()
          let finished = false
          let submitted = false
          let fault:
            | { rejected: Promise<void>; finish(outcome: 'commit' | 'rollback'): Promise<void> }
            | undefined
          try {
            const history = await fixture.welcomeHistory(kind)
            const owner = fixture.registry
            await owner.seed(history.exact, { packageUse: history.packageUses.exact })
            const sourceAccess = await owner.access(groupID)
            const accepted = await fixture.acceptedOrdinary(sourceAccess)
            await sourceAccess.adopt(accepted.candidate, accepted.expected, accepted.write)
            const advancedState = await fixture.device.groups.loadState(key)
            if (advancedState === null || advancedState.deleted)
              throw new Error('Missing source state')
            const sourceEpoch = sourceAccess.runtime.snapshot()?.epoch
            if (sourceEpoch === undefined) throw new Error('Missing source epoch')
            const sentinels = {
              putOperations: [
                {
                  id: 'old-operation',
                  kind: 'rotation',
                  revokes: false,
                  body: new Uint8Array([11]),
                  seq: 1,
                  enqueuedAt: 1,
                  deadline: 30_001,
                  stage: 'intent',
                },
              ],
              putOutcomes: [{ id: 'old-outcome', opID: null, at: 2, kind: 'unknown' }],
              putWelcomes: [
                {
                  opID: 'old-welcome',
                  welcome: new Uint8Array([12]),
                  recipients: [fixture.identity.id],
                },
              ],
              putApplied: [
                {
                  epoch: sourceEpoch,
                  digest: 'old-applied',
                  payloadDigest: 'old-payload',
                  sequenceID: 'old-control-position',
                  opID: null,
                  removed: true,
                },
              ],
              putResponses: [
                {
                  position: 'old-response',
                  epoch: sourceEpoch,
                  digest: 'old-response-digest',
                  kind: 'applied',
                  epochAfter: sourceEpoch + 1,
                },
              ],
              cursor: { position: 'old-control-position', epoch: sourceEpoch },
            } satisfies ConformanceControlChanges<string>
            const certified = {
              seq: 41,
              protocol: 'chat',
              prc: 'posted',
              data: new Uint8Array([13]),
              status: 'accepted' as const,
              lastAttempt: {
                incarnation: key.incarnation,
                epoch: sourceEpoch,
                segment: 0,
                floor: null,
                attempts: 1,
                publishID: 'old-certified-attempt',
                topicID: 'old-app-topic',
              },
            }
            const uncertified = {
              ...certified,
              seq: 42,
              data: new Uint8Array([14]),
              lastAttempt: null,
            }
            const settlement = {
              attemptID: 'old-certified-attempt',
              topicID: 'old-app-topic',
              sequenceID: 'old-certified-position',
              outcome: 'published' as const,
            }
            const sourceAnchor = {
              anchor: { epoch: sourceEpoch, secret: new Uint8Array(32).fill(15) },
            }
            await fixture.installRows({
              key,
              state: {
                ...advancedState,
                version: advancedState.version + 1,
                senderHWM: Math.max(advancedState.senderHWM, 7),
              },
              control: sentinels,
              anchor: sourceAnchor,
              outbox: [certified, uncertified],
              settlements: [{ seq: certified.seq, value: settlement }],
            })
            const sourcePorts = fixture.device.groups.ports(key)
            await sourcePorts.cursor.save({
              topicID: 'old-app-topic',
              position: 'old-app-position',
            })
            const sourceState = await fixture.device.groups.loadState(key)
            expect(
              sourceState !== null && !sourceState.deleted ? sourceState.senderHWM : null,
              'isolation source has nonzero sender progress',
            ).toBeGreaterThan(0)
            const sourceControl = await sourcePorts.control.load()
            for (const namespace of [
              'operations',
              'outcomes',
              'welcomes',
              'applied',
              'responses',
            ] as const)
              expect(
                sourceControl[namespace],
                `isolation source populates ${namespace}`,
              ).not.toEqual([])
            expect(await sourcePorts.outbox.list(), 'isolation source populates outbox').toEqual([
              certified,
              uncertified,
            ])
            expect(await sourcePorts.outbox.loadSettlement(certified.seq)).toEqual(settlement)
            expect(await sourcePorts.anchor.load()).toEqual(sourceAnchor)
            expect(sourceControl.cursor).toEqual(sentinels.cursor)
            expect(
              await sourcePorts.cursor.load('old-app-topic'),
              'isolation source saves application cursor',
            ).toBe('old-app-position')
            const advancedAuthenticator = (await sourceAccess.read()).source.identity?.authenticator
            // This case exercises independent source sender progress through the legacy codec.
            const recovery = await fixture.confirmedRecovery(key, {
              confirm: true,
              format: 'legacy',
            })
            const source = await owner.recoverySource(groupID)
            const write = switchWrite(recovery)
            const snapshot = sourceAccess.runtime.snapshot()
            if (snapshot === null) throw new Error('Missing source snapshot')
            const publicationSnapshot = { ...snapshot, stateVersion: snapshot.stateVersion + 1 }
            const published = {
              ...key,
              id: expect.any(String),
              kind: 'published',
              entry: certified,
              occurrence: {
                incarnation: key.incarnation,
                segment: 0,
                topicID: settlement.topicID,
                position: settlement.sequenceID,
              },
            }
            let teardownCalls = 0
            sourceAccess.onRetire(async () => {
              // Teardown may join a same-group root only after release.
              await fixture.device.groups.load(groupID)
              teardownCalls++
            })
            let publicationDrained = false
            fixture.onRetirePrepared(key, async () => {
              expect(await sourcePorts.outbox.list()).toEqual([uncertified])
              expect(await sourcePorts.outbox.loadSettlement(certified.seq)).toBeNull()
              expect(await sourcePorts.outbox.events()).toEqual([published])
              publicationDrained = true
            })
            let notifications = 0
            sourceAccess.runtime.onEpochChanged(() => {
              notifications++
            })
            const pending = fixture.armWorkFault(write.mutationID, 'pending')
            fault = pending
            const operation = caught(
              switchRecovery(fixture, owner, recovery.candidate, {
                source,
                rejoinID: recovery.record.id,
                proof: recovery.proof,
                write,
              }),
            )
            await Promise.race([
              pending.rejected.then(() => {
                submitted = true
              }),
              operation.then((result) => {
                if ('error' in result) throw result.error
                throw new Error('Switch completed before pending proof')
              }),
            ])
            await expect(sourceAccess.read()).rejects.toMatchObject({
              name: 'RegistryRetiringError',
            })
            expect(publicationDrained).toBe(true)
            expect(teardownCalls, 'ambiguous submission runs no teardown').toBe(0)
            expect(sourceAccess.runtime.snapshot()).toEqual(publicationSnapshot)
            expect(notifications).toBe(1)
            const other = await fixture.makeHandle(0, `${groupID}-B`)
            expect(await owner.seed(other, { packageUse: null })).toEqual({
              groupID: other.groupID,
              incarnation: 1,
            })
            await pending.finish(outcome)
            finished = true
            if (outcome === 'commit') {
              expect(await operation).toEqual({ value: destination })
              await expect.poll(() => teardownCalls).toBe(1)
            } else {
              expect(await operation).toHaveProperty('error')
              expect(teardownCalls, 'rollback runs no teardown').toBe(0)
            }
            if (outcome === 'rollback') {
              expect(await fixture.device.groups.loadState(destination)).toBeNull()
              const fresh = await owner.access(groupID)
              expect((await fresh.read()).source.identity?.authenticator).toEqual(
                advancedAuthenticator,
              )
            }
            const spentBefore = source.trust.spentEpochAuthenticators
            fixture = await fixture.reopen()
            const trust = await fixture.device.groups.loadTrust(groupID)
            if (outcome === 'commit') {
              expect(await fixture.device.groups.loadState(key)).toMatchObject({ deleted: true })
              expect(
                await fixture.device.groups.loadState(destination),
                'destination starts with fresh sender progress',
              ).toMatchObject({
                version: 1,
                senderHWM: 16,
                state: fixture.stateBytes(await fixture.restoreHostSender(groupID)),
              })
              const ports = fixture.device.groups.ports(destination)
              expect(
                await ports.control.load(),
                'destination control namespaces are isolated',
              ).toMatchObject({
                operations: [],
                outcomes: [],
                welcomes: [],
                applied: [],
                responses: [],
                rejoin: null,
                cursor: {
                  position: recovery.proof.position,
                  epoch: Number(recovery.candidate.epoch),
                },
              })
              expect(await ports.outbox.list(), 'destination outbox is isolated').toEqual([])
              expect(await ports.outbox.loadSettlement(certified.seq)).toBeNull()
              expect(await ports.outbox.events()).toEqual([])
              expect(
                await ports.cursor.load('old-app-topic'),
                'destination application cursor is isolated',
              ).toBeNull()
              const destinationAnchor = await ports.anchor.load()
              expect(destinationAnchor).toMatchObject({
                anchor: { epoch: Number(recovery.candidate.epoch) },
              })
              expect(destinationAnchor?.anchor.secret, 'destination anchor is fresh').not.toEqual(
                sourceAnchor.anchor.secret,
              )
              const retired = await fixture.device.groups.ports(key).control.load()
              expect(retired.operations).toEqual([])
              expect(
                retired.outcomes,
                'source retains owed outcomes and settles queued work',
              ).toEqual([
                ...sourceControl.outcomes,
                {
                  id: 'old-operation',
                  opID: 'old-operation',
                  kind: 'unknown',
                  at: expect.any(Number),
                },
              ])
              expect(retired.welcomes, 'source retains Welcome obligations').toEqual(
                sourceControl.welcomes,
              )
              expect(retired.applied).toEqual(sourceControl.applied)
              expect(retired.responses).toEqual(sourceControl.responses)
              expect(retired.cursor).toEqual(sentinels.cursor)
              expect(retired.rejoin, 'source retains adopted recovery continuation').toEqual({
                ...recovery.record,
                stage: 'adopted',
                ...('format' in recovery.record ? { destinationKey: destination } : {}),
              })
              const retiredPorts = fixture.device.groups.ports(key)
              expect(await retiredPorts.outbox.list()).toEqual([])
              expect(await retiredPorts.outbox.loadSettlement(certified.seq)).toBeNull()
              expect(
                await retiredPorts.outbox.events(),
                'source retains uncertified failure event',
              ).toEqual([
                published,
                {
                  ...key,
                  id: JSON.stringify(['incarnation-abandoned', groupID, 1, uncertified.seq]),
                  kind: 'failed',
                  reason: 'incarnation-abandoned',
                  entry: { ...uncertified, status: 'failed' },
                  nextIncarnation: destination.incarnation,
                },
              ])
              expect(await retiredPorts.cursor.load('old-app-topic')).toBe('old-app-position')
              expect(await retiredPorts.anchor.load()).toEqual(sourceAnchor)
            } else {
              expect(await fixture.device.groups.ports(key).control.load()).toEqual({
                ...sourceControl,
                rejoin: recovery.record,
              })
              expect(await fixture.device.groups.ports(key).outbox.list()).toEqual([uncertified])
              expect(await fixture.device.groups.ports(key).outbox.events()).toEqual([published])
              expect(await fixture.device.groups.ports(key).cursor.load('old-app-topic')).toBe(
                'old-app-position',
              )
            }
            expect(trust?.spentEpochAuthenticators).toHaveLength(
              spentBefore.length + (outcome === 'commit' ? 1 : 0),
            )
            if (outcome === 'rollback') expect(trust?.spentEpochAuthenticators).toEqual(spentBefore)
            for (const candidate of [history.exact, history.restored])
              await expect(
                fixture.registry.seed(candidate, {
                  replace: true,
                  packageUse: history.packageUses.exact,
                }),
              ).rejects.toMatchObject({ name: 'SeedAdmissionRefusedError', reason: 'spent' })
            expect((await fixture.registry.access(groupID)).key).toEqual(
              outcome === 'commit' ? destination : key,
            )
          } finally {
            if (!finished && submitted && fault !== undefined) await fault.finish('rollback')
            await fixture.close()
          }
        },
      )
    }

    test('adopted switch replay survives marker supersession and preserves missing-token continuation', async () => {
      let fixture = await create('seeded')
      try {
        const recovery = await fixture.confirmedRecovery(key, {
          confirm: true,
          missingLedger: true,
        })
        expect(
          recovery.record.ledgerBefore.some(
            (token) => !recovery.candidate.ledgerTokens.includes(token),
          ),
        ).toBe(true)
        const source = await fixture.registry.recoverySource(groupID)
        const write = switchWrite(recovery)
        const switchParams = { source, rejoinID: recovery.record.id, proof: recovery.proof, write }
        expect(
          await switchRecovery(fixture, fixture.registry, recovery.candidate, switchParams),
        ).toEqual(destination)
        await fixture.device.groups
          .ports(destination)
          .control.apply({ deleteOutcomes: [] }, 'later-control')
        fixture = await fixture.reopen()
        const access = await fixture.registry.access(groupID)
        let hooks = 0
        access.onRetire(async () => {
          hooks++
        })
        const before = await fixture.inspectRows()
        const count = fixture.restoreCount(groupID)
        if (!('format' in recovery.record)) throw new Error('Captured recovery required')
        expect(await fixture.resolveRecoverySwitch(recovery.record)).toEqual({
          kind: 'committed',
          destination,
        })
        expect(hooks).toBe(0)
        expect(fixture.restoreCount(groupID)).toBe(count)
        expect(await fixture.inspectRows()).toEqual(before)
        expect((await fixture.device.groups.ports(key).control.load()).rejoin).toEqual({
          ...recovery.record,
          stage: 'adopted',
          ...('format' in recovery.record ? { destinationKey: destination } : {}),
        })
        await expect(fixture.registry.delete(destination)).rejects.toMatchObject({
          name: 'GroupControlUnsettledError',
        })
      } finally {
        await fixture.close()
      }
    })

    test('retirement events replay with stable IDs and data until individual acknowledgement', async () => {
      let fixture = await create()
      try {
        const history = await fixture.welcomeHistory('ordinary')
        await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact })
        const entries = [1, 2, 3].map((seq) => ({
          seq,
          protocol: 'chat',
          prc: 'post',
          data: new Uint8Array([seq]),
          status: 'accepted' as const,
          lastAttempt:
            seq === 1
              ? null
              : {
                  incarnation: 1,
                  epoch: Number(history.exact.epoch),
                  floor: null,
                  attempts: 1,
                  publishID: seq === 2 ? 'unproven-attempt' : 'certified-attempt',
                  segment: 1,
                  topicID: 'old-topic',
                },
        }))
        const settlement = {
          sequenceID: 'published-position',
          attemptID: 'certified-attempt',
          topicID: 'old-topic',
          outcome: 'published' as const,
        }
        await fixture.installRows({
          key,
          outbox: entries,
          settlements: [{ seq: 3, value: settlement }],
        })
        await fixture.registry.seed(history.newer, {
          replace: true,
          packageUse: history.packageUses.newer,
        })
        const events = await fixture.device.groups.ports(key).outbox.events()
        expect(events).toHaveLength(3)
        expect(events[0]).toMatchObject({
          ...key,
          kind: 'published',
          entry: entries[2],
          occurrence: {
            incarnation: key.incarnation,
            segment: 1,
            topicID: settlement.topicID,
            position: settlement.sequenceID,
          },
        })
        expect(events.slice(1)).toMatchObject([
          { reason: 'incarnation-abandoned', nextIncarnation: 2 },
          { reason: 'incarnation-abandoned', nextIncarnation: 2 },
        ])
        fixture = await fixture.reopen()
        expect(fixture.restoreCount(groupID)).toBe(0)
        const ports = fixture.device.groups.ports(key)
        expect(await ports.outbox.events()).toEqual(events)
        expect(await ports.outbox.list()).toEqual([])
        expect(await ports.outbox.loadSettlement(3)).toBeNull()
        const event = events[1]
        if (event === undefined) throw new Error('Missing retirement event')
        await ports.outbox.ackEvent(event.id)
        fixture = await fixture.reopen()
        expect(await fixture.device.groups.ports(key).outbox.events()).toEqual([
          events[0],
          ...events.slice(2),
        ])
        expect(fixture.restoreCount(groupID)).toBe(0)
      } finally {
        await fixture.close()
      }
    })

    test('Welcome acceptance before obligation deletion crash repeats exact bytes after reopen', async () => {
      let fixture = await create()
      try {
        const history = await fixture.welcomeHistory('ordinary')
        await fixture.registry.seed(history.exact, { packageUse: history.packageUses.exact })
        const welcome: ConformanceWelcomeObligation = {
          opID: 'owed-welcome',
          welcome: new Uint8Array([7, 8, 9]),
          recipients: ['recipient'],
        }
        await fixture.installRows({ key, control: { putWelcomes: [welcome] } })
        await fixture.registry.seed(history.newer, {
          replace: true,
          packageUse: history.packageUses.newer,
        })
        const delivered: Array<typeof welcome> = []
        fixture.armNextWorkFault('before-commit')
        const first = await fixture.serveRetiredWelcomes(key, async (value) => {
          delivered.push(value)
        })
        expect(first.remaining).toEqual([welcome.opID])
        expect(first.failures).toHaveLength(1)
        fixture = await fixture.reopen()
        const second = await fixture.serveRetiredWelcomes(key, async (value) => {
          delivered.push(value)
        })
        expect(second.remaining).toEqual([])
        expect(second.failures).toEqual([])
        expect(delivered).toEqual([welcome, welcome])
        expect(fixture.restoreCount(groupID)).toBe(0)
      } finally {
        await fixture.close()
      }
    })

    test('initially absent seed waits earlier pending work while unrelated group proceeds', async () => {
      const fixture = await create()
      await fixture.registry.start()
      const genesis = await fixture.makeHandle(0)
      const pending = fixture.armNextWorkFault('pending')
      let finished = false
      try {
        const earlier = caught(fixture.registry.seed(genesis, { packageUse: null }))
        await pending.rejected
        let published = false
        const seed = caught(
          fixture.registry.seed(genesis, { packageUse: null }).then((value) => {
            published = true
            return value
          }),
        )
        await turn()
        expect(published).toBe(false)
        await fixture.registry.seed(await fixture.makeHandle(0, `${groupID}-B`), {
          packageUse: null,
        })
        await pending.finish('rollback')
        finished = true
        expect(await earlier).toHaveProperty('error')
        expect(await seed).toEqual({ value: key })
      } finally {
        if (!finished) await pending.finish('rollback')
        await fixture.close()
      }
    })

    for (const action of ['seed', 'switch', 'delete'] as const) {
      test.each(['completion', 'proof'] as const)(
        `${action} waits unfinished %s without publication or late writes`,
        async (boundary) => {
          const fixture = await create('seeded')
          let finished = false
          let pending:
            | { rejected: Promise<void>; finish(outcome: 'commit' | 'rollback'): Promise<void> }
            | undefined
          let proof: { started: Promise<void>; release(): void } | undefined
          try {
            const recovery = await fixture.confirmedRecovery(key, { confirm: true })
            if (action === 'delete')
              await fixture.device.groups
                .ports(key)
                .control.apply({ deleteRejoin: true }, 'clear-rejoin-before-completion')
            const candidate = await fixture.makeHandle(3)
            const owner = fixture.registry
            const access = await owner.access(groupID)
            const snapshot = access.runtime.snapshot()
            pending = fixture.armWorkFault('earlier-completion', 'pending')
            proof = boundary === 'proof' ? fixture.holdProof('earlier-completion') : undefined
            const earlier = caught(
              fixture.device.groups
                .ports(key)
                .control.apply({ deleteOutcomes: [] }, 'earlier-completion'),
            )
            await pending.rejected
            if (proof !== undefined) await proof.started
            let done = false
            const operation = caught(
              (action === 'seed'
                ? owner.seed(candidate, {
                    replace: true,
                    packageUse: await fixture.packageUse(),
                  })
                : action === 'switch'
                  ? switchRecovery(fixture, owner, recovery.candidate, {
                      source: recovery.source,
                      rejoinID: recovery.record.id,
                      proof: recovery.proof,
                      write: switchWrite(recovery),
                    })
                  : owner.delete(key)
              ).then((value) => {
                done = true
                return value
              }),
            )
            await turn()
            expect(done).toBe(false)
            expect(access.runtime.snapshot()).toEqual(snapshot)
            await owner.seed(await fixture.makeHandle(0, `${groupID}-B`), { packageUse: null })
            expect(done).toBe(false)
            if (boundary === 'proof') {
              await pending.finish('commit')
              finished = true
              await turn()
              expect(done).toBe(false)
              proof?.release()
            } else {
              await pending.finish('rollback')
              finished = true
            }
            await earlier
            const result = await operation
            if (action === 'seed') expect(result).toEqual({ value: destination })
            else if (action === 'delete') expect(result).toEqual({ value: undefined })
            else if (action === 'switch' && boundary === 'completion')
              expect(result).toEqual({ value: destination })
            else expect(result).toHaveProperty('error')
            const rows = await fixture.inspectRows()
            await turn()
            expect(await fixture.inspectRows()).toEqual(rows)
            if (action === 'seed') expect(done).toBe(true)
          } finally {
            proof?.release()
            if (!finished) await pending?.finish('rollback')
            await fixture.close()
          }
        },
      )
    }

    test.each(['seed', 'switch'] as const)(
      'dispose awaits in-flight %s settlement and permits no late writes',
      async (action) => {
        const fixture = await create('seeded')
        const release = signal()
        let operation: ReturnType<typeof caught<unknown>> | undefined
        let disposal: ReturnType<typeof caught<void>> | undefined
        try {
          const recovery = await fixture.confirmedRecovery(key, { confirm: true })
          const owner = fixture.registry
          const access = await owner.access(groupID)
          const entered = signal()
          access.onRetire(async () => {
            entered.release()
            await release.promise
          })
          const candidate = await fixture.makeHandle(3)
          operation = caught<unknown>(
            action === 'seed'
              ? owner.seed(candidate, {
                  replace: true,
                  packageUse: await fixture.packageUse(),
                })
              : switchRecovery(fixture, owner, recovery.candidate, {
                  source: recovery.source,
                  rejoinID: recovery.record.id,
                  proof: recovery.proof,
                  write: switchWrite(recovery),
                }),
          )
          await entered.promise
          let disposed = false
          disposal = caught(
            owner.dispose().then(() => {
              disposed = true
            }),
          )
          await turn()
          expect(disposed).toBe(false)
          release.release()
          await operation
          expect(await disposal).toEqual({ value: undefined })
          const before = await fixture.inspectRows()
          await turn()
          expect(await fixture.inspectRows()).toEqual(before)
          expect(access.runtime.snapshot()).toBeNull()
        } finally {
          release.release()
          await operation
          await disposal
          await fixture.close()
        }
      },
    )

    for (const action of ['seed', 'switch', 'delete'] as const) {
      test.each(['commit', 'rollback', 'refusal'] as const)(
        `cold restore versus ${action} ${'%s'} discards stale loads and preserves the winning hold`,
        async (outcome) => {
          const fixture = await create('seeded')
          let held: ReturnType<typeof fixture.holdColdPublication> | undefined
          let restoring: ReturnType<typeof fixture.holdRestore> | undefined
          let pending:
            | { rejected: Promise<void>; finish(outcome: 'commit' | 'rollback'): Promise<void> }
            | undefined
          let finished = false
          try {
            const recovery = await fixture.confirmedRecovery(key, { confirm: true })
            if (action === 'delete')
              await fixture.device.groups
                .ports(key)
                .control.apply({ deleteRejoin: true }, 'clear-rejoin')
            const candidate = await fixture.makeHandle(3)
            const owner = fixture.registry
            await owner.start()
            const write = switchWrite(recovery)
            const switchParams = {
              source: recovery.source,
              rejoinID: recovery.record.id,
              proof: recovery.proof,
              write,
            }
            const managed =
              action === 'switch'
                ? await fixture.manageRecoveryCandidate(owner, recovery.candidate, switchParams)
                : null

            held =
              action === 'delete'
                ? fixture.holdRestore(groupID)
                : fixture.holdColdPublication(groupID)
            if (action !== 'delete') restoring = fixture.holdRestore(groupID)
            let returned = false
            const opening = caught(
              owner.access(groupID).then((value) => {
                returned = true
                return value
              }),
            )
            await (restoring ?? held).started
            const suspendedColdLoads = fixture.coldLoadCount(groupID)
            expect(suspendedColdLoads, 'suspended access started one cold state load').toBe(1)
            if (outcome === 'refusal') fixture.armNextWorkFault('before-commit')
            if (outcome !== 'refusal') pending = fixture.armNextWorkFault('pending')
            const operation = caught<unknown>(
              action === 'seed'
                ? owner.seed(candidate, {
                    replace: true,
                    packageUse: await fixture.packageUse(),
                  })
                : action === 'switch'
                  ? owner.switchIncarnation(
                      managed ??
                        (() => {
                          throw new Error('Missing managed candidate')
                        })(),
                      switchParams,
                    )
                  : owner.delete(key),
            )
            // Admission queues behind restore; hold its returned result before publication.
            await turn()
            if (restoring !== undefined) {
              restoring.release()
              await held.started
            } else held.release()
            if (pending !== undefined) {
              await pending.rejected
              expect(returned).toBe(false)
              await expect(owner.access(groupID)).rejects.toMatchObject({
                name: 'RegistryRetiringError',
              })
              await expect(owner.delete(key)).rejects.toMatchObject({
                name: 'RegistryRetiringError',
              })
              await expect(owner.access(groupID)).rejects.toMatchObject({
                name: 'RegistryRetiringError',
              })
              await pending.finish(outcome === 'commit' ? 'commit' : 'rollback')
              finished = true
            }
            await operation
            held.release()
            const old = await opening
            if (outcome === 'commit' && action === 'delete') expect(old).toHaveProperty('error')
            else if ('value' in old)
              expect(old.value.key).toEqual(outcome === 'commit' ? destination : key)
            const result = await operation
            if (outcome === 'commit') {
              expect(result).toHaveProperty('value')
              if (action === 'delete')
                await expect(owner.access(groupID)).rejects.toMatchObject({ reason: 'deleted' })
              else expect((await owner.access(groupID)).key).toEqual(destination)
            } else {
              expect(result).toHaveProperty('error')
              const access = await owner.access(groupID)
              expect(access.key).toEqual(key)
              expect(access.runtime.snapshot()?.available).toBe(true)
              expect(
                fixture.coldLoadCount(groupID),
                'rollback/refusal reactivation starts a new cold state load',
              ).toBeGreaterThan(suspendedColdLoads)
            }
          } finally {
            restoring?.release()
            held?.release()
            if (!finished && pending !== undefined) await pending.finish('rollback')
            await fixture.close()
          }
        },
      )
    }
  })
}

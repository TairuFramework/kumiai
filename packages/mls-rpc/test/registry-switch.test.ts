import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitKeyRotation,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeClientState,
  processWelcome,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  APP_TOPIC_LABEL,
  asLogPosition,
  type CapturedRejoinRecord,
  type ControlChanges,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import type * as AppLaneModule from '../../rpc/lib/app-lane.js'
import { createGroupCrypto } from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import * as openedDelivery from '../src/opened-delivery.js'
import {
  decodeCapturedRecoveryCandidate,
  decodeRecoveryCandidate,
  encodeRecoveryCandidate,
} from '../src/recovery-codec.js'
import { recoveryTrustDigest } from '../src/recovery-trust-digest.js'
import { setAdmissionExecution } from '../src/registry/admission-configuration.js'
import { createRecoveryContinuationPort } from '../src/registry/continuation.js'
import { registrySafety } from '../src/registry/safety.js'
import { SourceCleanup } from '../src/registry/source-cleanup.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import type { RegistrySwitchWrite } from '../src/registry/types.js'
import { deferred } from '../src/runtime.js'
import { drainRegistryMaintenance, gateRegistryMaintenance } from '../src/testing.js'
import { preparedTransition } from './fixtures/closing.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { registerUnmanagedFixtureRequest } from './fixtures/recovery-request.js'
import {
  createGatedRegistryFixture as createRegistryFixture,
  type PendingFault,
  type RegistryFixtureBase,
  registryFixtureCapturedRecovery,
  registryFixtureRestore,
  registryFixtureRetirement,
} from './fixtures/registry.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'
import { testRegistryBackgroundWarmup } from './fixtures/registry-maintenance.js'
import { createRegistryRecovery } from './fixtures/registry-recovery.js'
import { createFixtureRegistry } from './fixtures/registry-restoration.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { nextChange } from './fixtures/storage-seed.js'

const cleanupReports = vi.hoisted(() => vi.fn())
vi.mock('@sozai/log', () => ({ getReporter: () => cleanupReports }))

const groupID = 'registry-switch'
const key = { groupID, incarnation: 1 }
const destination = { groupID, incarnation: 2 }
const utf8 = (value: string) => new TextEncoder().encode(value)

function registry(fixture: RegistryFixtureBase) {
  const owner = createFixtureRegistry({
    persistence: fixture.device,
    providerID: fixture.device.providerID,
    packages: fixture.packages,
    recovery: fixture.environment,
    restore: registryFixtureRestore(fixture),
    restoreCandidate: async () => {
      throw new Error('Switch must not restore a candidate')
    },
  })
  gateRegistryMaintenance(owner)
  return owner
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`incarnation switch -- ${mode}`, () => {
    async function setup(extra?: ControlChanges) {
      const fixture = await createRegistryFixture({ mode, setup: 'seeded', groupID })
      if (extra !== undefined) await fixture.installRows({ key, control: extra })
      const owner = registry(fixture)
      const recovery = await fixture.confirmedRecovery(key, {
        confirm: true,
        format: 'legacy',
        registry: owner,
      })
      const access = await owner.access(groupID)
      let hooks = 0
      access.onRetire(async () => {
        hooks++
      })
      const write: RegistrySwitchWrite = {
        mutationID: crypto.randomUUID(),
        source: { rejoinID: recovery.record.id },
        destination: {
          control: {
            cursor: {
              position: recovery.proof.position,
              epoch: Number(recovery.candidate.epoch),
            },
          },
        },
      }
      const params = {
        source: recovery.source,
        rejoinID: recovery.record.id,
        proof: recovery.proof,
        write,
      }
      return { fixture, owner, access, recovery, params, hooks: () => hooks }
    }
    test('hook failure is reported and retried while the switch stays committed', async () => {
      const s = await setup()
      cleanupReports.mockClear()
      const hook = vi.fn(async () => {
        if (hook.mock.calls.length === 1) throw new Error('Cleanup failed once')
      })
      s.access.onRetire(hook)
      const holder = openedDelivery.registryRetainedIngress(s.owner, key)
      try {
        const result = await run(s).catch((error: unknown) => error)
        expect(result).toEqual(destination)
        expect(await s.fixture.device.groups.load(groupID)).toMatchObject({ activeIncarnation: 2 })
        await expect.poll(() => hook.mock.calls.length).toBe(2)
        expect(cleanupReports).toHaveBeenCalledWith('Source cleanup failed', expect.any(Error))
        await expect
          .poll(() => openedDelivery.registryRetainedIngress(s.owner, key))
          .not.toBe(holder)
        expect((await s.owner.access(groupID)).key).toEqual(destination)
      } finally {
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test.each(['rollback', 'commit'] as const)(
      'switch preparation calls zero terminal helpers until proven %s',
      async (outcome) => {
        const s = await setup()
        const terminal = vi.fn(async () => {})
        const scheduled = vi.spyOn(SourceCleanup.prototype, 'schedule')
        s.access.onRetire(terminal)
        const fault = s.fixture.armWorkFault(s.params.write.mutationID, 'pending')
        const operation = run(s).catch((error: unknown) => error)
        try {
          await fault.rejected
          expect(terminal).not.toHaveBeenCalled()
          expect(s.hooks()).toBe(0)
          await fault.finish(outcome)
          await operation
          if (outcome === 'commit') await expect.poll(() => terminal.mock.calls.length).toBe(1)
          else {
            expect(terminal).not.toHaveBeenCalled()
            expect(scheduled).not.toHaveBeenCalled()
          }
        } finally {
          scheduled.mockRestore()
          await fault.finish(outcome)
          await operation
          await s.owner.dispose()
          await s.fixture.close()
        }
      },
    )

    test('rejecting hook forever then registry dispose stops retries', async () => {
      const s = await setup()
      const hook = vi.fn(async () => {
        throw new Error('Cleanup always fails')
      })
      s.access.onRetire(hook)
      try {
        expect(await run(s).catch((error: unknown) => error)).toEqual(destination)
        await expect.poll(() => hook.mock.calls.length).toBeGreaterThanOrEqual(2)
        await s.owner.dispose().catch(() => {})
        const count = hook.mock.calls.length
        vi.useFakeTimers()
        await vi.advanceTimersByTimeAsync(30_000)
        expect(hook).toHaveBeenCalledTimes(count)
      } finally {
        vi.useRealTimers()
        await s.fixture.close()
      }
    })

    test('pending opened work before submission blocks with switch-blocked and never submits', async () => {
      const s = await setup()
      const entry = entryCapability(s.fixture.device.groups)
      if (entry === null) throw new Error('Missing entry')
      await entry.run(
        { groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: null }),
        async (stores) => {
          await stores.incarnation(1).pending.put([
            {
              frame: {
                ...key,
                id: 'blocked',
                protocol: 'chat',
                procedure: 'posted',
                topicID: 'held-topic',
                segment: 0,
                position: '1',
              },
              payload: new Uint8Array([1]),
              senderDID: randomIdentity().id,
              epoch: 0,
              idempotencyKey: 'blocked',
            },
          ])
        },
      )
      const retirement = registryFixtureRetirement(s.owner)
      const begin = retirement.beginRetirement.bind(retirement)
      const preparations: Array<ReturnType<typeof vi.fn>> = []
      const beginnings = vi.spyOn(retirement, 'beginRetirement').mockImplementation((...args) => {
        const attempt = begin(...args)
        preparations.push(vi.spyOn(attempt, 'prepare'))
        return attempt
      })
      const blocks = vi.fn()
      const stop = registrySafety(s.owner)?.onSwitchBlocked(key, blocks)
      const writes = vi.spyOn(entry, 'run')
      try {
        for (let workerAttempt = 0; workerAttempt < 2; workerAttempt++)
          await expect(run(s)).rejects.toThrow('Opened preparation has remaining work')
        expect(preparations.map((prepare) => prepare.mock.calls.length)).toEqual([1, 1])
        expect(blocks).toHaveBeenCalledWith({ key, reason: 'opened-records', pending: 1 })
        expect(await registrySafety(s.owner)?.switchBlocked(key)).toEqual({
          key,
          reason: 'opened-records',
          pending: 1,
        })
        expect(
          writes.mock.calls.some(([request]) => request.mutationID === s.params.write.mutationID),
        ).toBe(false)
        expect(s.hooks()).toBe(0)
        expect(await s.fixture.device.groups.load(groupID)).toMatchObject({ activeIncarnation: 1 })
      } finally {
        stop?.()
        beginnings.mockRestore()
        writes.mockRestore()
        await entry.run(
          { groupID, mutationID: crypto.randomUUID() },
          async (reads) => ({ expected: await reads.lifetime(), value: null }),
          async (stores) => {
            await stores.incarnation(1).pending.complete(['blocked'])
          },
        )
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test('registry disposal joins an in-flight cleanup retry without repeating successful steps', async () => {
      const s = await setup()
      const entered = defer<void>()
      const release = defer<void>()
      const a = vi.fn(async () => {})
      const b = vi.fn(async () => {
        if (b.mock.calls.length === 1) throw new Error('Retry B')
        entered.resolve()
        await release.promise
      })
      const peerStop = vi.fn(async () => {})
      registryFixtureRetirement(s.owner).capture(key, {
        buildToken: {},
        stopOpening: () => {},
        peer: { dispose: peerStop },
      })
      s.access.onRetire(a)
      s.access.onRetire(b)
      let disposal: Promise<void> | undefined
      let disposed = false
      try {
        expect(await run(s)).toEqual(destination)
        await entered.promise
        disposal = s.owner.dispose().then(() => {
          disposed = true
        })
        const entry = entryCapability(s.fixture.device.groups)
        if (entry === null) throw new Error('Missing entry')
        await expect(s.owner.access(groupID)).rejects.toThrow('disposed')
        await entry.read(groupID, async () => {})
        expect(disposed).toBe(false)
        expect(a).toHaveBeenCalledTimes(1)
        expect(b).toHaveBeenCalledTimes(2)
        expect(peerStop).toHaveBeenCalledTimes(1)
        release.resolve()
        await disposal
        expect(a).toHaveBeenCalledTimes(1)
        expect(b).toHaveBeenCalledTimes(2)
        expect(peerStop).toHaveBeenCalledTimes(1)
      } finally {
        release.resolve()
        await disposal
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test('preparation never runs while entry ownership or a scheduler turn is held', async () => {
      const s = await setup()
      const entry = entryCapability(s.fixture.device.groups)
      if (entry === null) throw new Error('Missing entry')
      let prepared = false
      registryFixtureRetirement(s.owner).onPrepared(key, async () => {
        entry.assertRoot()
        expect(entry.activity(groupID).pending).toBe(0)
        expect(registrySourceExecutor(s.owner).executor.quiescing(key)).not.toBeNull()
        await entry.read(groupID, async () => {})
        prepared = true
      })
      try {
        expect(await run(s)).toEqual(destination)
        expect(prepared).toBe(true)
      } finally {
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test('registry dispose with two retired failing sources and an active destination joins every ledger', async () => {
      const s = await setup()
      const retirement = registryFixtureRetirement(s.owner)
      const stopped = [vi.fn(async () => {}), vi.fn(async () => {}), vi.fn(async () => {})] as const
      const trace: Array<string> = []
      const hook = async () => {
        trace.push('retired hook')
        throw new Error('Retired source hook failed')
      }
      retirement.capture(key, {
        buildToken: {},
        stopOpening: () => {},
        peer: { dispose: stopped[0] },
      })
      s.access.onRetire(hook)
      try {
        expect(await run(s)).toEqual(destination)
        const access = await s.owner.access(groupID)
        access.onRetire(hook)
        retirement.capture(destination, {
          buildToken: {},
          stopOpening: () => {},
          peer: { dispose: stopped[1] },
        })
        const recovery = await s.fixture.confirmedRecovery(destination, {
          confirm: true,
          format: 'legacy',
          registry: s.owner,
        })
        const next = await switchRecovery(s.owner, recovery.candidate, {
          source: await s.owner.recoverySource(groupID),
          rejoinID: recovery.record.id,
          proof: recovery.proof,
          write: {
            mutationID: crypto.randomUUID(),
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
        })
        expect(next).toEqual({ groupID, incarnation: 3 })
        await s.owner.access(groupID)
        retirement.capture(next, {
          buildToken: {},
          stopOpening: () => {},
          peer: { dispose: stopped[2] },
        })
        const entry = entryCapability(s.fixture.device.groups)
        if (entry === null) throw new Error('Missing entry')
        const read = entry.read.bind(entry)
        const barrier = vi.spyOn(entry, 'read').mockImplementation((...args) => {
          trace.push('barrier')
          return read(...args)
        })
        await expect(s.owner.dispose()).rejects.toBeInstanceOf(AggregateError)
        expect(barrier).toHaveBeenCalledWith(groupID, expect.any(Function))
        expect(trace.at(-1)).toBe('barrier')
        for (const stop of stopped) expect(stop).toHaveBeenCalledTimes(1)
        const reports = cleanupReports.mock.calls.length
        vi.useFakeTimers()
        await vi.advanceTimersByTimeAsync(30_000)
        expect(cleanupReports).toHaveBeenCalledTimes(reports)
        barrier.mockRestore()
      } finally {
        vi.useRealTimers()
        await s.owner.dispose().catch(() => {})
        await s.fixture.close()
      }
    })

    test.each(['commit', 'rollback'] as const)(
      'live preparation has zero terminal calls before phase 1 and during ambiguous %s',
      async (outcome) => {
        const fixture = await createRegistryFixture({ mode, setup: 'seeded', groupID })
        const laneModule = (await import(
          new URL('../../rpc/lib/app-lane.js', import.meta.url).href
        )) as typeof AppLaneModule
        const createLane = laneModule.createAppLane
        let lane: AppLaneModule.AppLane | undefined
        vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) => {
          lane = createLane(params)
          return lane
        })
        let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
        let fault: PendingFault | undefined
        let operation: Promise<unknown> | undefined
        let submitted = false
        try {
          running = await startLeaseRotationPeer({
            mode,
            fixture,
            key,
            outbox: fixture.device.groups.ports(key).outbox,
          })
          await running.owner.ready
          const peer = running.owner.peer()
          if (peer === null || lane === undefined) throw new Error('Missing live source')
          const recovery = await fixture.confirmedRecovery(key, { confirm: true, format: 'legacy' })
          gateRegistryMaintenance(fixture.registry).release()
          await drainRegistryMaintenance(await fixture.registry.access(groupID))
          const source = await fixture.registry.recoverySource(groupID)
          const handoff = vi.spyOn(openedDelivery, 'handoffStoredOpened')
          const join = vi.spyOn(openedDelivery, 'joinStoredOpened')
          const stopOpening = vi.spyOn(lane, 'stopOpening')
          const handoffOpened = vi.spyOn(lane, 'handoffOpened')
          const drainOpened = vi.spyOn(peer, 'drainOpened')
          const dispose = vi.spyOn(peer, 'dispose')
          const hook = vi.fn(async () => {})
          registryFixtureRetirement(fixture.registry).onPrepared(key, async () => {
            expect(stopOpening).not.toHaveBeenCalled()
            for (const spy of [handoff, join, handoffOpened, drainOpened, hook, dispose])
              expect(spy).not.toHaveBeenCalled()
          })
          ;(await fixture.registry.access(groupID)).onRetire(hook)
          const params = {
            source,
            rejoinID: recovery.record.id,
            proof: recovery.proof,
            write: {
              mutationID: crypto.randomUUID(),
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
          }
          const validate = vi.fn(() => {
            expect(stopOpening).not.toHaveBeenCalled()
            for (const spy of [handoff, join, handoffOpened, drainOpened, hook, dispose])
              expect(spy).not.toHaveBeenCalled()
          })
          setAdmissionExecution(params, { submit: { validate } })
          fault = fixture.armWorkFault(params.write.mutationID, 'pending')
          operation = switchRecovery(fixture.registry, recovery.candidate, params).catch(
            (error: unknown) => error,
          )
          await Promise.race([
            fault.rejected.then(() => {
              submitted = true
            }),
            operation.then((result) => {
              throw result
            }),
          ])
          expect(validate).toHaveBeenCalledTimes(1)
          expect(stopOpening).toHaveBeenCalledTimes(1)
          for (const spy of [handoff, join, handoffOpened, drainOpened, hook, dispose])
            expect(spy).not.toHaveBeenCalled()
          await fault.finish(outcome)
          await operation
          if (outcome === 'commit') {
            await expect.poll(() => dispose.mock.calls.length).toBe(1)
            expect(hook).toHaveBeenCalledTimes(1)
            expect(handoff).toHaveBeenCalledTimes(1)
            expect(handoffOpened).toHaveBeenCalled()
            expect(join).toHaveBeenCalled()
          } else {
            for (const spy of [handoff, join, handoffOpened, drainOpened, hook, dispose])
              expect(spy).not.toHaveBeenCalled()
          }
        } finally {
          if (submitted) await fault?.finish(outcome)
          await operation
          running?.owner.dispose()
          await running?.owner.drained().catch(() => {})
          vi.restoreAllMocks()
          await fixture.close()
        }
      },
    )

    test('registry dispose with an active source peer stops it through teardown and drains ownership after hook rejection', async () => {
      const s = await setup()
      const entry = entryCapability(s.fixture.device.groups)
      if (entry === null) throw new Error('Missing entry')
      const trace: Array<string> = []
      const read = entry.read.bind(entry)
      const barrier = vi.spyOn(entry, 'read').mockImplementation((...args) => {
        trace.push('barrier')
        return read(...args)
      })
      const dispose = vi.fn(async () => {
        trace.push('peer stopped')
      })
      registryFixtureRetirement(s.owner).capture(key, {
        buildToken: {},
        stopOpening: () => {},
        peer: { dispose },
      })
      s.access.onRetire(async () => {
        trace.push('hook rejected')
        throw new Error('Active hook failed')
      })
      try {
        await expect(s.owner.dispose()).rejects.toMatchObject({ name: 'RegistryRetireHookError' })
        expect(dispose).toHaveBeenCalledTimes(1)
        expect(trace).toContain('hook rejected')
        expect(trace.at(-1)).toBe('barrier')
      } finally {
        barrier.mockRestore()
        await s.fixture.close()
      }
    })

    type Setup = Awaited<ReturnType<typeof setup>>
    const run = (s: Setup) => switchRecovery(s.owner, s.recovery.candidate, s.params)
    async function unchanged(s: Setup, name?: string) {
      const before = await s.fixture.inspectRows()
      const call = expect(run(s)).rejects
      if (name === undefined) await call.toThrow()
      else await call.toMatchObject({ name })
      expect(await s.fixture.inspectRows()).toEqual(before)
      s.access = await s.owner.access(groupID)
      expect(await s.access.read().then((snapshot) => snapshot.source.key.groupID)).toBe(groupID)
    }

    test.each(['legacy', 'captured'] as const)(
      '%s fixture preserves origin and exact bytes through a confirmed switch',
      async (format) => {
        const fixture = await createRegistryFixture({ mode, setup: 'seeded', groupID })
        try {
          const stored = await fixture.device.groups.loadState(key)
          if (stored === null || stored.deleted) throw new Error('Missing fixture source')
          const owner = registry(fixture)
          const recovery =
            format === 'captured'
              ? await registryFixtureCapturedRecovery(fixture, key, {
                  confirm: true,
                  registry: owner,
                })
              : await fixture.confirmedRecovery(key, {
                  confirm: true,
                  format: 'legacy',
                  registry: owner,
                })
          const before = structuredClone(recovery.record)
          if ('format' in recovery.record) {
            expect(recovery.record.source.identity?.epoch).toBe(stored.epoch)
            expect(recovery.record.source.stateVersion).toBe(stored.version)
            const snapshot = decodeCapturedRecoveryCandidate(
              recovery.record.candidate,
              recovery.rawRequestKey,
            )
            expect(snapshot.source).toEqual(recovery.record.source)
            expect(snapshot.target).toEqual(recovery.record.target)
            expect(snapshot.attestedReply.length).toBeGreaterThan(0)
            expect(recovery.record.expectedHead).toBe(recovery.record.captureHead)
            expect(recovery.record.searchFrom).toBe(recovery.record.captureHead)
          } else {
            expect(recovery.record.source.epoch).toBe(stored.epoch)
          }
          if ('format' in recovery.record && recovery.record.switchMutationID === null)
            throw new Error('Missing switch ID')
          await switchRecovery(owner, recovery.candidate, {
            source: recovery.source,
            rejoinID: recovery.record.id,
            proof: recovery.proof,
            write: {
              mutationID:
                'format' in recovery.record && recovery.record.switchMutationID !== null
                  ? recovery.record.switchMutationID
                  : crypto.randomUUID(),
              source: { rejoinID: recovery.record.id },
              destination: {
                control: {
                  cursor: { position: recovery.proof.position, epoch: recovery.record.epochAfter },
                },
              },
            },
          })
          expect((await fixture.device.groups.ports(key).control.load()).rejoin).toEqual({
            ...before,
            stage: 'adopted',
            ...('format' in before ? { destinationKey: destination } : {}),
          })
          const installed = await fixture.device.groups.loadState(destination)
          if (installed === null || installed.deleted) throw new Error('Missing destination')
          expect(installed.epoch).toBe(before.epochAfter)
          expect(before.epochAfter).toBeGreaterThan(stored.epoch)
          expect(recovery.record).toEqual(before)
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['confirmed', 'adopted', 'after-drain', 'work'] as const)(
      'malformed captured switch record is retained on refusal or movement: %s',
      async (phase) => {
        const s = await setup()
        try {
          const { source: _source, ...common } = s.recovery.record
          Reflect.deleteProperty(common, 'conflictEpoch')
          const record: CapturedRejoinRecord = {
            ...common,
            stage: phase === 'adopted' ? 'adopted' : 'confirmed',
            format: 2,
            source: {
              ...s.recovery.source,
              trustDigest: recoveryTrustDigest(s.recovery.source.trust),
            },
            target: {
              targetID: s.recovery.proof.targetID,
              topicID: s.recovery.proof.topicID,
              groupInfoEpoch: s.recovery.proof.groupInfoEpoch,
              groupInfoAuthenticator: s.recovery.source.trust.installed.authenticator.slice(),
              captureHead: s.recovery.proof.captureHead,
            },
            captureHead: s.recovery.proof.captureHead,
            searchFrom: s.recovery.proof.captureHead,
            trigger: 'automatic',
            authorisationID: null,
            switchMutationID: s.params.write.mutationID,
            destinationKey: phase === 'adopted' ? destination : null,
          }
          const save = () => s.fixture.installRows({ key, control: { putRejoin: record } })
          if (phase === 'after-drain') registryFixtureRetirement(s.owner).onPrepared(key, save)
          else if (phase === 'work') {
            const capability = entryCapability(s.fixture.device.groups)
            if (capability === null) throw new Error('Missing entry capability')
            const run = capability.run.bind(capability)
            vi.spyOn(capability, 'run').mockImplementation((request, prepare, work) =>
              run(request, prepare, async (stores, prepared) => {
                if (request.mutationID === null) throw new Error('Missing switch mutation ID')
                await stores
                  .incarnation(key.incarnation)
                  .control.apply({ putRejoin: record }, request.mutationID)
                return work(stores, prepared)
              }),
            )
          } else await save()
          const before = await s.fixture.inspectRows()
          await expect(run(s)).rejects.toMatchObject(
            phase === 'work'
              ? {
                  name: 'GroupStateConflictError',
                  message: 'Registry switch confirmed record moved',
                }
              : phase === 'adopted'
                ? { reason: 'unaccepted' }
                : phase === 'confirmed'
                  ? { name: 'RecoveryCandidateError' }
                  : { name: 'RegistrySourceMovedError', message: 'Registry switch source moved' },
          )
          expect((await s.fixture.device.groups.ports(key).control.load()).rejoin).toEqual(
            phase === 'work' ? s.recovery.record : record,
          )
          expect(await s.fixture.device.groups.load(groupID)).toMatchObject({
            activeIncarnation: 1,
          })
          expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
          if (phase !== 'after-drain') expect(await s.fixture.inspectRows()).toEqual(before)
        } finally {
          await s.fixture.close()
        }
      },
    )

    test.each(['device', 'group'] as const)(
      'switch refuses pending %s restore before retirement',
      async (scope) => {
        const fixture = await createRegistryFixture({ mode, setup: 'seeded', groupID })
        try {
          const preparationOwner = registry(fixture)
          const recovery = await fixture.confirmedRecovery(key, {
            confirm: true,
            format: 'legacy',
            registry: preparationOwner,
          })
          await preparationOwner.dispose()
          const owner = registry(fixture)
          if (scope === 'device') {
            await owner.declareRestoredFromBackup()
          } else {
            await fixture.device.groups.transition(
              await nextChange(fixture.device.groups, groupID, 'pending-group-restore'),
              async (stores) => {
                const lifetime = await stores.lifetime.load()
                if (lifetime === null) throw new Error('Missing source lifetime')
                await stores.lifetime.save({
                  ...lifetime,
                  revision: lifetime.revision + 1,
                  mutationID: 'pending-group-restore',
                  restorePending: true,
                })
              },
            )
          }
          const retirement = registryFixtureRetirement(owner)
          const begin = vi.spyOn(retirement, 'beginRetirement')
          const before = await fixture.inspectRows()
          const restores = fixture.restoreCount(groupID)
          await expect(
            switchRecovery(owner, recovery.candidate, {
              source: recovery.source,
              rejoinID: recovery.record.id,
              proof: recovery.proof,
              write: {
                mutationID: crypto.randomUUID(),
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
          ).rejects.toMatchObject({ reason: 'restore-pending' })
          expect(begin).not.toHaveBeenCalled()
          expect(await fixture.inspectRows()).toEqual(before)
          if (scope === 'device')
            expect((await fixture.device.load()).restoreWork).toEqual({
              id: expect.any(String),
              stage: 'invalidate',
              remainingGroups: [groupID],
            })
          expect(fixture.restoreCount(groupID)).toBe(restores)
          expect(() => retirement.assertAvailable(groupID)).not.toThrow()
          await owner.dispose()
        } finally {
          await fixture.close()
        }
      },
    )

    test('switch recovers unreadable source ciphertext without restoring the old handle', async () => {
      const fixture = await createRegistryFixture({ mode, setup: 'seeded', groupID })
      try {
        const owner = registry(fixture)
        const recovery = await fixture.confirmedRecovery(key, {
          confirm: true,
          format: 'legacy',
          registry: owner,
        })
        await fixture.corruptState(key)
        await expect(fixture.device.groups.loadState(key)).rejects.toThrow()
        const source = await owner.recoverySource(groupID)
        expect(source).toEqual(recovery.source)
        const restores = fixture.restoreCount(groupID)
        expect(
          await switchRecovery(owner, recovery.candidate, {
            source,
            rejoinID: recovery.record.id,
            proof: recovery.proof,
            write: {
              mutationID: crypto.randomUUID(),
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
        ).toEqual(destination)
        expect(fixture.restoreCount(groupID)).toBe(restores + 2)
        expect(await fixture.device.groups.loadState(key)).toMatchObject({ deleted: true })
        expect(await fixture.device.groups.loadState(destination)).toMatchObject({
          version: 1,
          deleted: false,
          ledger: recovery.candidate.ledgerTokens,
          senderHWM: 16,
        })
        expect(await fixture.device.groups.ports(key).control.load()).toMatchObject({
          rejoin: { ...recovery.record, stage: 'adopted' },
        })
        expect((await owner.access(groupID)).key).toEqual(destination)
        await owner.dispose()
      } finally {
        await fixture.close()
      }
    })

    test('switch atomicity and isolation', async () => {
      const s = await setup({
        putApplied: [
          {
            epoch: 0,
            digest: 'old',
            payloadDigest: 'old-payload',
            sequenceID: 'old-position',
            opID: null,
            removed: false,
          },
        ],
        putResponses: [
          {
            position: asLogPosition('old-response'),
            digest: 'old',
            kind: 'applied',
            epoch: 0,
            epochAfter: 1,
          },
        ],
        putOperations: [
          {
            id: 'queued',
            kind: 'rotation',
            revokes: true,
            body: utf8('rotate'),
            seq: 1,
            enqueuedAt: 1,
            deadline: 100,
            stage: 'intent',
          },
        ],
        cursor: { position: asLogPosition('old-position'), epoch: 0 },
      })
      try {
        const groups = s.fixture.device.groups
        const oldSecret = (
          await createGroupCrypto({ access: s.access }).exportSecret({ label: APP_TOPIC_LABEL })
        ).secret
        await s.fixture.installRows({
          key,
          anchor: { anchor: { epoch: 0, secret: oldSecret } },
          outbox: [
            {
              seq: 3,
              protocol: 'chat',
              prc: 'send',
              data: utf8('old'),
              status: 'accepted',
              lastAttempt: null,
            },
          ],
        })
        s.params.source = await s.owner.recoverySource(groupID)
        expect(await run(s)).toEqual(destination)
        await expect.poll(s.hooks).toBe(1)
        expect(await groups.loadState(key)).toMatchObject({ deleted: true })
        expect(await groups.loadState(destination)).toMatchObject({
          version: 1,
          deleted: false,
          state: encodeClientState((await s.fixture.restoreHostSender(groupID)).state),
          senderHWM: 16,
          ledger: s.recovery.candidate.ledgerTokens,
        })
        expect(await groups.ports(destination).control.load()).toEqual({
          schemaVersion: 1,
          commitOnce: null,
          spentSource: null,
          controlHold: null,
          forkHalt: null,
          forkRecoveryAttempt: null,
          recoveryUnavailable: null,
          strand: null,
          operations: [],
          rejoin: null,
          recoveryEpochFloor: null,
          settledRejoins: [],
          outcomes: [],
          welcomes: [],
          applied: [],
          responses: [],
          cursor: {
            position: s.recovery.proof.position,
            epoch: Number(s.recovery.candidate.epoch),
          },
        })
        const anchor = await groups.ports(destination).anchor.load()
        expect(anchor).toEqual({
          anchor: {
            epoch: Number(s.recovery.candidate.epoch),
            secret: await s.recovery.candidate.exportSecret({
              label: APP_TOPIC_LABEL,
              context: new Uint8Array(),
              length: 32,
            }),
          },
        })
        expect(anchor?.anchor.secret).not.toEqual(oldSecret)
        expect(await groups.ports(destination).cursor.load('app-topic')).toBeNull()
        expect(await groups.ports(destination).outbox.list()).toEqual([])
        expect(await groups.ports(key).control.load()).toMatchObject({
          rejoin: { ...s.recovery.record, stage: 'adopted' },
          operations: [],
          outcomes: [{ id: 'queued', kind: 'unknown' }],
        })
        expect(await groups.ports(key).outbox.events()).toMatchObject([
          { kind: 'failed', reason: 'incarnation-abandoned', nextIncarnation: 2 },
        ])
        expect(s.access.runtime.snapshot()).toBeNull()
        await expect(s.access.read()).rejects.toMatchObject({
          name: 'DisplacedGroupHandleError',
        })
        expect((await s.owner.access(groupID)).key).toEqual(destination)
      } finally {
        await s.fixture.close()
      }
    })

    test('switch runtime notification runs after ownership release', async () => {
      const s = await setup()
      try {
        const read = deferred<unknown>()
        s.access.runtime.onEpochChanged(() => {
          try {
            void s.fixture.device.groups.load(groupID).then(read.resolve, read.resolve)
          } catch (error) {
            read.resolve(error)
          }
        })
        await run(s)
        expect(await read.promise).toMatchObject({ activeIncarnation: 2 })
      } finally {
        await s.fixture.close()
      }
    })

    test('A4 source installs a lower-epoch external candidate with a fresh anchor', async () => {
      const fixture = await createRegistryFixture({ mode, setup: 'empty', groupID })
      try {
        const options = fixture.environment.options
        const signer = randomIdentity()
        const genesis = (await createGroup({ identity: fixture.identity, groupID, ...options }))
          .group
        const bundle = await createKeyPackageBundle({ identity: signer })
        const { invite } = await createInvite({
          group: genesis,
          identity: fixture.identity,
          recipientDID: signer.id,
          permission: 'member',
        })
        const added = await commitInvite({
          group: genesis,
          keyPackage: bundle.publicPackage,
          invite,
        })
        const remote = (
          await processWelcome({
            identity: signer,
            invite,
            welcome: added.welcomeMessage,
            keyPackageBundle: bundle,
            options,
          })
        ).group
        let handle = added.newGroup
        while (handle.epoch < 4n) handle = (await commitKeyRotation(handle)).newGroup
        handle = await registryHandle({ mode, handle, options })
        const recovery = await createRegistryRecovery({
          mode,
          identity: fixture.identity,
          options,
          source: handle,
          sourceKey: key,
          responder: {
            identity: signer,
            group: await registryHandle({ mode, handle: remote, options }),
          },
        })
        expect(handle.epoch).toBe(4n)
        expect(recovery.candidate.epoch).toBe(2n)
        const secret = await handle.exportSecret({
          label: APP_TOPIC_LABEL,
          context: new Uint8Array(),
          length: 32,
        })
        await fixture.installRows({
          key,
          state: {
            ...key,
            version: 1,
            deleted: false,
            terminal: false,
            epoch: 4,
            epochAuthenticator: handle.state.keySchedule.epochAuthenticator,
            state: encodeClientState(handle.state),
            credential: handle.credential,
            ledger: handle.ledgerTokens,
            senderHWM: 42,
          },
          trust: recoveryTrustFor(handle, key, null),
          anchor: {
            anchor: { epoch: 4, secret },
            pending: {
              epochBefore: 3,
              epochAfter: 4,
              rosterBefore: [fixture.identity.id],
              forced: true,
              advance: 'source-rotation',
            },
          },
        })
        const owner = registry(fixture)
        await registerUnmanagedFixtureRequest(owner, fixture.device.groups, recovery.record)
        await fixture.installRows({ key, control: { putRejoin: recovery.record } })
        await switchRecovery(owner, recovery.candidate, {
          source: await owner.recoverySource(groupID),
          rejoinID: recovery.record.id,
          proof: recovery.proof,
          write: {
            mutationID: 'lower-epoch-switch',
            source: { rejoinID: recovery.record.id },
            destination: { control: { cursor: { position: recovery.proof.position, epoch: 2 } } },
          },
        })
        const state = await fixture.device.groups.loadState(destination)
        expect(state).toMatchObject({
          epoch: 2,
          version: 1,
          senderHWM: 16,
        })
        const anchor = await fixture.device.groups.ports(destination).anchor.load()
        expect(anchor?.anchor.epoch).toBe(2)
        expect(anchor?.anchor.secret).not.toEqual(secret)
        expect(anchor).not.toHaveProperty('pending')
      } finally {
        await fixture.close()
      }
    })

    test.each([
      'key',
      'version',
      'identity',
      'revision',
      'trust',
      'unconfirmed',
      'refused',
      'spent',
      'cursor position',
      'cursor epoch',
      'rejoinID',
      'write rejoinID',
      'candidate history',
    ] as const)('switch stale and unaccepted guards: %s', async (fault) => {
      const s = await setup()
      try {
        if (fault === 'key') s.params.source.key.incarnation++
        if (fault === 'version') s.params.source.stateVersion++
        if (fault === 'identity' && s.params.source.identity !== null)
          s.params.source.identity.authenticator.fill(0)
        if (fault === 'revision') s.params.source.lifetimeRevision--
        if (fault === 'trust')
          s.params.source.trust.registry.controllers = new Map(
            s.params.source.trust.registry.controllers,
          ).set('unrelated-controller', {
            attestations: new Map(),
            removedMembers: new Map(),
            survivorGrants: new Map(),
            genFloor: 1,
            timeFloor: 0,
          })
        if (fault === 'unconfirmed' || fault === 'refused')
          await s.fixture.installRows({
            key,
            control: {
              putRejoin: {
                ...s.recovery.record,
                stage: fault === 'refused' ? 'refused' : 'published',
              },
            },
          })
        if (fault === 'spent') {
          const trust = await s.fixture.device.groups.loadTrust(groupID)
          if (trust === null) throw new Error('Missing trust')
          trust.spentEpochAuthenticators.push(
            s.recovery.candidate.state.keySchedule.epochAuthenticator.slice(),
          )
          await s.fixture.installRows({ key, trust })
          s.params.source = await s.owner.recoverySource(groupID)
        }
        if (fault === 'cursor position')
          s.params.write.destination.control.cursor.position = asLogPosition('wrong')
        if (fault === 'cursor epoch') s.params.write.destination.control.cursor.epoch++
        if (fault === 'rejoinID') s.params.rejoinID = 'wrong'
        if (fault === 'write rejoinID') s.params.write.source.rejoinID = 'wrong'
        if (fault === 'candidate history') {
          const snapshot = decodeRecoveryCandidate(
            s.recovery.record.candidate,
            s.recovery.rawRequestKey,
          )
          snapshot.state.keySchedule.exporterSecret.fill(0)
          await s.fixture.installRows({
            key,
            control: {
              putRejoin: {
                ...s.recovery.record,
                candidate: encodeRecoveryCandidate(snapshot, s.recovery.rawRequestKey),
              },
            },
          })
          s.params.source = await s.owner.recoverySource(groupID)
        }
        await unchanged(s)
      } finally {
        await s.fixture.close()
      }
    })

    test('switch mid-write rollback runs no teardown', async () => {
      const s = await setup()
      try {
        s.fixture.armWorkFault(s.params.write.mutationID, 'after-first-write')
        await unchanged(s)
        expect(s.hooks()).toBe(0)
        expect(await run(s)).toEqual(destination)
      } finally {
        await s.fixture.close()
      }
    })

    test('switch replay resolves adopted evidence before stale source and spent', async () => {
      const s = await setup({ putOutcomes: [{ id: 'owed', opID: null, kind: 'unknown', at: 1 }] })
      try {
        expect(await run(s)).toEqual(destination)
        await s.fixture.device.groups
          .ports(key)
          .control.apply({ deleteOutcomes: ['owed'] }, 'later-owed-write')
        const before = await s.fixture.inspectRows()
        const restores = s.fixture.restoreCount(groupID)
        expect(await run(s)).toEqual(destination)
        s.params.write.mutationID = 'different-replay-mutation'
        expect(await run(s)).toEqual(destination)
        await expect.poll(s.hooks).toBe(1)
        expect(s.fixture.restoreCount(groupID)).toBe(restores)
        expect(await s.fixture.inspectRows()).toEqual(before)
        s.params.proof = { ...s.params.proof, payloadDigest: 'different' }
        await expect(run(s)).rejects.toThrow()
        s.params.proof = s.recovery.proof
        const alternate = await s.fixture.advance(s.recovery.candidate)
        await expect(switchRecovery(s.owner, alternate, s.params)).rejects.toThrow()
        expect(await s.fixture.inspectRows()).toEqual(before)
        // Replay is still owed after the installed incarnation is retired.
        const groups = s.fixture.device.groups
        await preparedTransition(
          groups,
          await nextChange(groups, groupID, 'delete-destination'),
          async (reads) => {
            const lifetime = await reads.lifetime()
            if (lifetime === null) throw new Error('Missing lifetime')
            return {
              states: [],
              lifetime: {
                ...lifetime,
                activeIncarnation: null,
                revision: lifetime.revision + 1,
                mutationID: 'delete-destination',
              },
            }
          },
          async (stores) => {
            const lifetime = await stores.lifetime.load()
            if (lifetime === null) throw new Error('Missing lifetime')
            await stores.lifetime.save({
              ...lifetime,
              activeIncarnation: null,
              revision: lifetime.revision + 1,
              mutationID: 'delete-destination',
            })
          },
        )
        const deleted = await s.fixture.inspectRows()
        expect(await run(s)).toEqual(destination)
        expect(await s.fixture.inspectRows()).toEqual(deleted)
      } finally {
        await s.fixture.close()
      }
    })

    test('registry maintenance moves a captured switch source and preserves recovery evidence', async () => {
      const s = await setup()
      try {
        await s.fixture.device.groups
          .ports(key)
          .control.apply({ deleteOutcomes: [] }, s.params.write.mutationID)
        const control = s.fixture.device.groups.ports(key).control
        const before = await control.load()
        const version = s.access.stateVersion()
        gateRegistryMaintenance(s.owner).release()
        await drainRegistryMaintenance(s.access)
        expect(s.access.stateVersion()).toBe(version + 1)
        await expect(
          s.fixture.device.groups.resolve(groupID, s.params.write.mutationID),
        ).rejects.toMatchObject({
          name: 'GroupStateUncertainError',
        })
        await unchanged(s, 'RegistrySourceMovedError')
        expect(await control.load()).toEqual(before)
        expect(await control.lastMutation()).toBe(s.params.write.mutationID)
        expect(s.hooks()).toBe(0)
      } finally {
        await s.fixture.close()
      }
    })

    test('committed marker without adopted evidence refuses conflict', async () => {
      const s = await setup()
      try {
        await s.fixture.device.groups
          .ports(key)
          .control.apply({ deleteOutcomes: [] }, s.params.write.mutationID)
        await unchanged(s, 'GroupStateConflictError')
        expect(s.hooks()).toBe(0)
      } finally {
        await s.fixture.close()
      }
    })

    test('switch reopen retains bootstrap continuation', async () => {
      const s = await setup()
      let current = s.fixture
      try {
        const missing = await signLedgerEntry({
          identity: s.fixture.identity,
          entry: {
            type: 'kumiai.role',
            groupID,
            subject: s.fixture.identity.id,
            value: 'member',
          },
        })
        const state = await s.fixture.device.groups.loadState(key)
        const trust = await s.fixture.device.groups.loadTrust(groupID)
        if (state === null || state.deleted || trust === null) throw new Error('Missing source')
        const ledger = [missing, ...state.ledger, missing]
        s.recovery.record.ledgerBefore = ledger
        await s.fixture.installRows({
          key,
          state: { ...state, version: state.version + 1, ledger },
          trust: { ...trust, ledger },
          control: { putRejoin: s.recovery.record },
        })
        s.params.source = await s.owner.recoverySource(groupID)
        expect(s.recovery.candidate.ledgerTokens).not.toContain(missing)
        await run(s)
        current = await s.fixture.reopen()
        const control = await current.device.groups.ports(key).control.load()
        expect(control.rejoin).toEqual({ ...s.recovery.record, stage: 'adopted' })
        expect(control.rejoin?.ledgerBefore).toEqual(ledger)
        const continuation = await createRecoveryContinuationPort({
          registry: registry(current),
          persistence: current.device.groups,
        }).loadRecoveryContinuation(destination)
        expect(continuation).toEqual({ source: key, destination, record: control.rejoin })
        expect(control.outcomes.some((row) => row.id === s.recovery.record.id)).toBe(false)
        expect((await current.device.groups.ports(destination).control.load()).operations).toEqual(
          [],
        )
      } finally {
        await current.close()
      }
    })

    test('switch revision-only drift refuses', async () => {
      const s = await setup({
        putWelcomes: [{ opID: 'owed', welcome: utf8('welcome'), recipients: ['recipient'] }],
      })
      try {
        await run(s)
        const next = await s.fixture.confirmedRecovery(destination, {
          registry: s.owner,
          confirm: true,
          format: 'legacy',
        })
        const savedSource = await s.owner.recoverySource(groupID)
        await s.fixture.device.groups
          .ports(key)
          .control.apply({ deleteWelcomes: ['owed'] }, 'retired-owed-only')
        const fresh = await s.owner.recoverySource(groupID)
        expect(fresh.key).toEqual(savedSource.key)
        expect(fresh.identity).toEqual(savedSource.identity)
        expect(fresh.stateVersion).toEqual(savedSource.stateVersion)
        expect(fresh.trust).toEqual(savedSource.trust)
        expect(fresh.lifetimeRevision).toBe(savedSource.lifetimeRevision + 1)
        const before = await s.fixture.inspectRows()
        let writes = 0
        s.fixture.onPhase('work', () => {
          writes++
        })
        await expect(
          switchRecovery(s.owner, next.candidate, {
            source: savedSource,
            rejoinID: next.record.id,
            proof: next.proof,
            write: {
              mutationID: 'revision-drift-switch',
              source: { rejoinID: next.record.id },
              destination: {
                control: {
                  cursor: { position: next.proof.position, epoch: Number(next.candidate.epoch) },
                },
              },
            },
          }),
        ).rejects.toThrow()
        expect(writes).toBe(0)
        expect(await s.fixture.inspectRows()).toEqual(before)
      } finally {
        await s.fixture.close()
      }
    })

    test.each([
      'source applied',
      'source responses',
      'source cursor',
      'source anchor',
      'destination applied',
      'destination responses',
      'destination operations',
      'app cursor',
      'anchor',
      'progress',
      'anchorLanded',
    ] as const)('switch inherited destination fields refuse: %s', async (field) => {
      const s = await setup()
      try {
        const write = structuredClone(s.params.write)
        const source = write.source as unknown as Record<string, unknown>
        const dest = write.destination as unknown as Record<string, unknown>
        const control = write.destination.control as unknown as Record<string, unknown>
        if (field.startsWith('source ')) source[field.slice(7)] = []
        else if (field.startsWith('destination ')) control[field.slice(12)] = []
        else dest[field] = []
        s.params.write = write
        await unchanged(s, 'TypeError')
        expect(s.hooks()).toBe(0)
      } finally {
        await s.fixture.close()
      }
    })

    test('competing switches cannot undo winner preparation fence', async () => {
      const s = await setup()
      const entered = deferred<void>()
      const released = deferred<void>()
      try {
        registryFixtureRetirement(s.owner).onPrepared(key, async () => {
          entered.resolve()
          await released.promise
        })
        const first = run(s)
        await entered.promise
        await expect(
          switchRecovery(s.owner, s.recovery.candidate, {
            ...s.params,
            write: { ...s.params.write, mutationID: 'competitor' },
          }),
        ).rejects.toMatchObject({ name: 'RegistryRetiringError' })
        await expect(s.access.read()).rejects.toMatchObject({
          name: 'RegistryRetiringError',
        })
        released.resolve()
        expect(await first).toEqual(destination)
      } finally {
        released.resolve()
        await s.fixture.close()
      }
    })

    test('an ambiguous switch releases its quiesce lease while outcome proof remains pending', async () => {
      const s = await setup()
      const fault = s.fixture.armWorkFault(s.params.write.mutationID, 'pending')
      const executor = registrySourceExecutor(s.owner).executor
      const operation = run(s).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      try {
        await fault.rejected
        expect(executor.quiescing(key)).toBeNull()
      } finally {
        await fault.finish('rollback')
        await operation
        await s.fixture.close()
      }
    })

    test.each(['commit', 'rollback'] as const)(
      'switch ambiguous proof retains hold: %s',
      async (outcome) => {
        const s = await setup()
        try {
          const before = await s.fixture.inspectRows()
          const fault = s.fixture.armWorkFault(s.params.write.mutationID, 'pending')
          const changes: Array<unknown> = []
          s.access.runtime.onEpochChanged((value) => {
            changes.push(value)
          })
          const operation = run(s)
          const result = operation.then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          )
          await fault.rejected
          expect(s.access.runtime.snapshot()?.incarnation).toBe(1)
          expect(changes).toEqual([])
          await expect(s.access.read()).rejects.toMatchObject({
            name: 'RegistryRetiringError',
          })
          const replay =
            outcome === 'commit'
              ? run(s).then(
                  (value) => ({ value }),
                  (error: unknown) => ({ error }),
                )
              : undefined
          await fault.finish(outcome)
          const settled = await result
          if (outcome === 'commit') {
            expect(settled).toEqual({ value: destination })
            expect(await replay).toEqual({ value: destination })
            expect(changes).toEqual([null])
            await expect.poll(s.hooks).toBe(1)
          } else {
            expect(settled).toHaveProperty('error')
            expect(await s.fixture.inspectRows()).toEqual(before)
            expect(changes).toEqual([])
            s.access = await s.owner.access(groupID)
            expect(await s.access.read().then((snapshot) => snapshot.source.key.groupID)).toBe(
              groupID,
            )
            expect(s.hooks()).toBe(0)
            expect(await run(s)).toEqual(destination)
            await expect.poll(s.hooks).toBe(1)
          }
        } finally {
          await s.fixture.close()
        }
      },
    )

    test('old applied cannot mask self-removal', async () => {
      const s = await setup({
        putApplied: [
          {
            epoch: 100,
            digest: 'old-removal',
            payloadDigest: 'old',
            sequenceID: 'old',
            opID: null,
            removed: true,
          },
        ],
      })
      try {
        await run(s)
        const groups = s.fixture.device.groups
        await preparedTransition(
          groups,
          await nextChange(groups, groupID, 'self-removal'),
          async (reads) => {
            const state = await reads.state(2)
            if (state === null || state.deleted) throw new Error('Missing state')
            return {
              states: [{ ...state, version: state.version + 1, terminal: true }],
              lifetime: null,
            }
          },
          async (stores) => {
            const rows = stores.incarnation(2)
            const state = await rows.state.load()
            if (state === null || state.deleted) throw new Error('Missing destination')
            await rows.state.save({ ...state, version: state.version + 1, terminal: true })
            await rows.control.apply(
              {
                putApplied: [
                  {
                    epoch: state.epoch,
                    digest: 'new-removal',
                    payloadDigest: 'new',
                    sequenceID: 'new',
                    opID: null,
                    removed: true,
                  },
                ],
              },
              'self-removal',
            )
          },
        )
        await expect(s.owner.access(groupID)).rejects.toMatchObject({ name: 'PeerRemovedError' })
        expect((await groups.readEvidence(destination)).terminal).toBe(true)
        expect((await groups.readEvidence(destination)).applied).toHaveLength(1)
      } finally {
        await s.fixture.close()
      }
    })
  })
}

testRegistryBackgroundWarmup('switch')

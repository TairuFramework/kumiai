import { randomIdentity } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import {
  APP_TOPIC_LABEL,
  asLogPosition,
  bindOpenedDelivery,
  commitTopic,
  controlBatch,
  createOpenedAppHandler,
  digestAppliedCommit,
  encodeAppAAD,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerReply,
  encodeLedgerRequest,
  encodeRecoveryConfirmRequest,
  encodeRecoveryReply,
  encodeRecoveryRequest,
  encodeRecoveryVerdict,
  frameID,
  type GroupPeerParams,
  type GroupProtocolDefinition,
  HANDSHAKE_KIND,
  OpenedDeliveryReentryError,
  openedDeliveryBinding,
  PeerRemovedError,
  type PendingAppFrame,
  protocolTopic,
  rendezvousTopic,
  runOpenedDelivery,
  sourceDrainAdmission,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, wireformats } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import type * as AppLaneModule from '../../rpc/lib/app-lane.js'
import type * as BufferedControlModule from '../../rpc/lib/buffered-control.js'
import type * as CheckpointWorkerModule from '../../rpc/lib/checkpoint-worker.js'
import type * as HostBoundaryModule from '../../rpc/lib/host-boundary.js'
import type * as HubMuxModule from '../../rpc/lib/hub-mux.js'
import { autoRotationRequest } from '../src/auto-rotation.js'
import * as checkpoint from '../src/checkpoint.js'
import { observeSourceClosure, retirementDomain } from '../src/closing-preparation.js'
import * as entryCrypto from '../src/crypto.js'
import { coordinatorBinding, entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import type { MemoryTransaction } from '../src/persistence-types.js'
import { registryDeliveryAdapter, registryDeliverySlot } from '../src/record-delivery-adapter.js'
import * as coldModule from '../src/registry/cold.js'
import * as liveSendModule from '../src/registry/live-send.js'
import {
  deleteIncarnations,
  prepareIncarnationRetirement,
  retireIncarnation,
} from '../src/registry/retired.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { registrySafety } from '../src/registry/safety.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { retireToSuccessor } from '../src/successor.js'
import { testAdmission } from './fixtures/admission.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { buildRealCommit, createRealGroup } from './fixtures/real-group.js'
import {
  createRegistryFixture,
  type PendingFault,
  registryFixtureObserveDecrypts,
  registryFixtureObserveRestoredControl,
  registryFixtureObserveStagedDecrypts,
} from './fixtures/registry.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'
import { writeSideRow } from './fixtures/storage-persistence.js'

for (const mode of ['real-mls', 'double'] as const) {
  for (const supplied of [true, false]) {
    describe(`opened lifecycle (${mode}, ownership context ${supplied})`, () => {
      async function setup(coldDelivery = true) {
        const context = createAsyncLocalOwnershipContext()
        const groupID = crypto.randomUUID()
        const entered = defer<void>()
        const release = defer<void>()
        const delivered: Array<string> = []
        const fixture = await createRegistryFixture({
          mode,
          groupID,
          setup: 'seeded',
          backgroundMaintenance: 'gated',
          openedDeliveryContext: context,
          ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
          deliverOpened: !coldDelivery
            ? undefined
            : async (record) => {
                delivered.push(record.frame.id)
                entered.resolve()
                await release.promise
              },
        })
        const key = { groupID, incarnation: 1 }
        const capability = entryCapability(fixture.device.groups)
        if (capability === null) throw new Error('Missing capability')
        const record = (id: string) => ({
          frame: {
            ...key,
            id,
            protocol: 'chat',
            procedure: 'posted',
            topicID: 'old-topic',
            segment: 0,
            position: '2',
          },
          payload: encodeEventFrame({ prc: 'posted', data: { text: id } }),
          senderDID: randomIdentity().id,
          epoch: 0,
          idempotencyKey: id,
        })
        const plant = async (id: string) =>
          capability.run(
            { groupID, mutationID: crypto.randomUUID() },
            async (reads) => ({ expected: await reads.lifetime(), value: null }),
            async (stores) => {
              await stores.incarnation(1).pending.put([record(id)])
            },
          )
        const pending = () => capability.read(groupID, (reads) => reads.pendingFrames(1))
        return {
          fixture,
          key,
          capability,
          context,
          entered,
          release,
          delivered,
          plant,
          pending,
          coldDelivery,
        }
      }

      test.each(['retirement', 'deletion', 'clearTransport'] as const)(
        'each erasure primitive independently refuses pending rows: %s',
        async (primitive) => {
          const env = await setup()
          try {
            await env.plant('retained')
            const before = await env.fixture.inspectRows()
            let clears = 0
            const work = () => {
              const mutationID = crypto.randomUUID()
              return env.capability.run(
                { groupID: env.key.groupID, mutationID },
                async (reads, closing) => {
                  const previous = await reads.lifetime()
                  if (previous === null) throw new Error('Missing source')
                  const lifetime = {
                    ...previous,
                    activeIncarnation: null,
                    revision: previous.revision + 1,
                    mutationID,
                  }
                  const prepared = {
                    expected: previous,
                    value: {
                      lifetime,
                      retirement: await prepareIncarnationRetirement(reads, {
                        source: env.key,
                        nextIncarnation: null,
                        mutationID,
                        at: 12,
                      }),
                    },
                  }
                  return primitive === 'clearTransport'
                    ? prepared
                    : closing.freeze({
                        source: env.key,
                        reason: 'delete',
                        prepared,
                        domain: await retirementDomain(reads, lifetime),
                      })
                },
                async (stores, prepared) => {
                  const original = stores.incarnation
                  stores.incarnation = (incarnation) => {
                    const rows = original(incarnation)
                    return {
                      ...rows,
                      clearTransport: async () => {
                        clears++
                        await rows.clearTransport()
                      },
                    }
                  }
                  if (primitive === 'retirement') {
                    await retireIncarnation(stores, prepared.retirement)
                    await stores.lifetime.save(prepared.lifetime)
                  } else if (primitive === 'deletion')
                    await deleteIncarnations(stores, env.key, prepared.lifetime)
                  else await stores.incarnation(1).clearTransport()
                },
              )
            }
            const refusal = await work().then(
              () => null,
              (error: unknown) => error,
            )
            expect.soft(refusal).toMatchObject({
              name:
                primitive === 'clearTransport'
                  ? 'GroupStateConflictError'
                  : 'GroupControlUnsettledError',
              message:
                primitive === 'retirement'
                  ? 'Opened application records prevent retirement'
                  : primitive === 'deletion'
                    ? 'Opened application records prevent deletion'
                    : 'Pending application records prevent transport clearing',
            })
            if (primitive === 'deletion') expect.soft(clears).toBe(0)
            expect(await env.fixture.inspectRows()).toEqual(before)
            await env.capability.run(
              { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
              async (reads) => ({ expected: await reads.lifetime(), value: null }),
              async (stores) => {
                await stores.incarnation(1).pending.complete(['retained'])
              },
            )
            await expect(work()).resolves.toBeUndefined()
          } finally {
            env.release.resolve()
            await env.fixture.close()
          }
        },
      )

      async function lifecycle(
        env: Awaited<ReturnType<typeof setup>>,
        kind: 'delete' | 'Welcome-readmission' | 'resync' | 'successor',
      ) {
        let begin: () => Promise<unknown>
        if (kind === 'delete') begin = () => env.fixture.registry.delete(env.key)
        else if (kind === 'Welcome-readmission') {
          const candidate = await env.fixture.makeHandle(2)
          begin = async () =>
            env.fixture.registry.seed(candidate, {
              replace: true,
              packageUse: await env.fixture.packageUse(),
            })
        } else if (kind === 'resync') {
          // Storage-only fixtures supply a reversible dispatcher for their saved handlers.
          if (env.coldDelivery) {
            const access = await env.fixture.registry.access(env.key.groupID)
            const binding = openedDeliveryBinding(access.pending)
            if (binding === undefined) throw new Error('Missing opened binding')
            const deliver = async (record: PendingAppFrame) => {
              env.delivered.push(record.frame.id)
              env.entered.resolve()
              await env.release.promise
            }
            binding.attach(env.context, {
              deliver,
              handoff: async () => {},
              completed: async () => {},
              async prepare() {
                for (const record of await binding.list())
                  await binding.claim(record, async () => {
                    await runOpenedDelivery(env.context, { key: env.key }, () => deliver(record))
                    await binding.complete(record.frame.id)
                  })
                return { remaining: (await binding.list()).length }
              },
            })
          }
          const recovery = await env.fixture.confirmedRecovery(env.key, {
            confirm: true,
            format: 'legacy',
          })
          begin = async () =>
            switchRecovery(env.fixture.registry, recovery.candidate, {
              source: await env.fixture.registry.recoverySource(env.key.groupID),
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
        } else {
          const successor = await env.fixture.registry.seed(
            await env.fixture.makeHandle(0, `${env.key.groupID}-successor`),
            { packageUse: null },
          )
          begin = () =>
            retireToSuccessor({
              registry: env.fixture.registry,
              persistence: env.fixture.device.groups,
              source: env.key,
              successor,
            })
        }
        return begin
      }

      test.each(['resync', 'delete', 'successor'] as const)(
        'transactional handoff commits once before retirement clears (%s)',
        async (kind) => {
          const env = await setup(false)
          const release = defer<void>()
          const entered = defer<void>()
          const faultReady = defer<PendingFault>()
          const run = env.capability.run.bind(env.capability)
          const completion = createHandlerCompletion({
            persistence: env.fixture.device.groups,
            key: env.key,
          })
          const original = completion.transact.bind(completion)
          let arm = false
          const transact = vi.spyOn(completion, 'transact').mockImplementation((ids, handle) => {
            arm = true
            return original(ids, handle)
          })
          env.capability.run = (request, prepare, work, effects) => {
            if (arm && effects !== undefined && request.mutationID !== null) {
              arm = false
              faultReady.resolve(env.fixture.armWorkFault(request.mutationID, 'pending'))
            }
            return run(request, prepare, work, effects)
          }
          let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
          let work: Promise<unknown> | undefined
          let fault: PendingFault | undefined
          let calls = 0
          let commits = 0
          let settled = false
          try {
            running = await startLeaseRotationPeer({
              mode,
              fixture: env.fixture,
              key: env.key,
              outbox: env.fixture.device.groups.ports(env.key).outbox,
              handler: {
                mode: 'transactional',
                handle: async ({ tx }) => {
                  calls++
                  tx.onCommit(() => commits++)
                  await writeSideRow(tx, 'atomic', new Uint8Array([calls]))
                  entered.resolve()
                  await release.promise
                },
              },
            })
            await running.owner.ready
            const begin = await lifecycle(env, kind)
            await env.plant('atomic')
            const peer = running.owner.peer()
            if (peer === null) throw new Error('Missing peer')
            const liveDrain = peer.drainOpened()
            void liveDrain.catch(() => {})
            await entered.promise
            work = (async () => {
              const started = performance.now()
              for (;;) {
                try {
                  await begin()
                  settled = true
                  return
                } catch (error) {
                  // Both the planted row and handler completion can move this optimistic source.
                  if (
                    !(error instanceof Error) ||
                    error.name !== 'RegistrySourceMovedError' ||
                    performance.now() - started >= 30_000
                  )
                    throw error
                }
              }
            })()
            void work.catch(() => {})
            release.resolve()
            fault = await faultReady.promise
            await fault.rejected
            expect(settled).toBe(false)
            expect(calls).toBe(1)
            expect(commits).toBe(0)
            expect((await env.fixture.inspectRows())['host-side']?.get('atomic') ?? null).toBeNull()
            expect((await env.fixture.inspectRows()).pending?.size).toBe(1)
            await fault.finish('commit')
            await work
            await liveDrain
            expect({ calls, commits }).toEqual({ calls: 1, commits: 1 })
            expect(transact).toHaveBeenCalledOnce()
            expect(env.delivered).toEqual([])
            expect(await env.pending()).toEqual([])
            running.owner.dispose()
            await running.owner.drained()
            env.capability.run = run
            const reopened = await env.fixture.reopen()
            try {
              expect((await reopened.inspectRows())['host-side']?.get('atomic') ?? null).toEqual(
                new Uint8Array([1]),
              )
            } finally {
              await reopened.close()
            }
          } finally {
            release.resolve()
            await fault?.finish('commit')
            await work?.catch(() => {})
            env.capability.run = run
            transact.mockRestore()
            running?.owner.dispose()
            await running?.owner.drained()
            await env.fixture.close()
          }
        },
      )

      test.each(
        (['at-least-once', 'transactional'] as const)
          .flatMap((policy) =>
            [true, false].map((restart) => ({ policy, restart, interruption: 'idle' })),
          )
          .concat(
            (['at-least-once', 'transactional'] as const).flatMap((policy) =>
              [
                'builder-continuation',
                'crypto-access-pending',
                'receive-between-frames',
                'mls-creation-pending',
                'captured-restore-pending',
                'captured-registry-restore-pending',
              ].map((interruption) => ({ policy, restart: false, interruption })),
            ),
          )
          .concat(
            [
              'replay-only',
              'separate-route',
              'preparation-timer',
              'control-continuation',
              'startup-continuation',
              'ledger-request',
              'ledger-timer',
              'ledger-continuation',
              'ledger-seal-continuation',
              'inbound-and-timers',
              'fetch-pending',
              'fetch-failure',
              'fetch-backoff',
              'prepare-failure',
              'ahead',
            ].map((interruption) => ({
              policy: 'at-least-once' as const,
              restart: false,
              interruption,
            })),
          )
          .map((row) => ({ ...row, live: false }))
          .concat(
            mode === 'real-mls' && supplied
              ? [
                  {
                    policy: 'at-least-once' as const,
                    restart: false,
                    interruption: 'idle',
                    live: true,
                  },
                  {
                    policy: 'transactional' as const,
                    restart: false,
                    interruption: 'idle',
                    live: true,
                  },
                  ...[
                    'checkpoint-refresh',
                    'replay-only',
                    'fetch-pending',
                    'fetch-failure',
                    'fetch-backoff',
                    'prepare-failure',
                    'ahead',
                  ].map((interruption) => ({
                    policy: 'at-least-once' as const,
                    restart: false,
                    interruption,
                    live: true,
                  })),
                ]
              : [],
          ),
      )(
        'terminal self-removal drains saved plaintext without crypto or network ($policy, restart $restart, $interruption, live $live)',
        async ({ policy, restart, interruption, live }) => {
          const separate = [
            'separate-route',
            'preparation-timer',
            'control-continuation',
            'builder-continuation',
            'crypto-access-pending',
            'receive-between-frames',
            'mls-creation-pending',
            'captured-restore-pending',
            'captured-registry-restore-pending',
            'startup-continuation',
            'ledger-request',
            'ledger-timer',
            'ledger-continuation',
            'ledger-seal-continuation',
            'inbound-and-timers',
          ].includes(interruption)
          const interrupted =
            !['idle', 'replay-only', 'checkpoint-refresh'].includes(interruption) && !separate
          const context = createAsyncLocalOwnershipContext()
          const groupID = crypto.randomUUID()
          const group = await createRealGroup(1, groupID)
          const local = group.members[0]
          if (local === undefined) throw new Error('Missing receiver')
          const key = { groupID, incarnation: 1 }
          const entered = defer<void>()
          const release = defer<void>()
          let failing = true
          const stalled = vi.fn()
          let calls = 0
          const dispatcher = vi.fn()
          const handle = async (event: { epoch: number; tx?: MemoryTransaction }) => {
            calls++
            dispatcher(event)
            entered.resolve()
            if (live) {
              if (event.tx !== undefined)
                await writeSideRow(event.tx, 'live-preparation', new Uint8Array([calls]))
              return
            }
            await release.promise
            if (event.tx === undefined)
              expect(await fixture.device.groups.loadState(key)).toMatchObject({ terminal: true })
            if (failing) throw new Error('Handler remains blocked')
            if (event.tx !== undefined)
              await writeSideRow(event.tx, 'terminal', new Uint8Array([1]))
          }
          let fixture: Awaited<ReturnType<typeof createRegistryFixture>>
          fixture = await createRegistryFixture({
            mode,
            groupID,
            identity: local.identity,
            setup: 'empty',
            backgroundMaintenance: 'gated',
            options: { resolveLedgerEntries: local.slot.resolve },
            ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
            openedDeliveryContext: context,
            openedHandler: !restart
              ? undefined
              : (binding) => {
                  const handler = createOpenedAppHandler({
                    ...binding,
                    localDID: fixture.identity.id,
                    protocols: {
                      chat: { posted: { type: 'event', retain: 'log', data: { type: 'object' } } },
                    },
                    handlers: {
                      chat: {
                        posted: {
                          mode: policy,
                          handle,
                        },
                      },
                    },
                  })
                  return handler
                },
          })
          const completions = [0, 1].map(() => ({
            entered: defer<void>(),
            release: defer<void>(),
          }))
          let completionIndex = 0
          const holdCompletion = async () => {
            const completion = completions[completionIndex++]
            if (completion === undefined) throw new Error('Unexpected completion')
            completion.entered.resolve()
            await completion.release.promise
          }
          let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
          let restoreCompletion: (() => void) | undefined
          const releaseControl = defer<void>()
          const releaseTerminalDelivery = defer<void>()
          const startupEntered = defer<void>()
          const releaseFetch = defer<void>()
          const releaseLedger = defer<void>()
          const builderEntered = defer<void>()
          const releaseBuilder = defer<void>()
          const builderFinished = defer<void>()
          let builderError: unknown
          let queuedCrypto: Promise<unknown> | undefined
          const senderReads = vi.fn()
          const receiveDecrypt = vi.fn()
          const captureLive = vi.spyOn(liveSendModule, 'createLiveSend')
          const captureCold = vi.spyOn(coldModule, 'loadValidatedGroup')
          const rawSeal = vi.spyOn(entryCrypto, 'sealEntries')
          let localMux: HubMuxModule.HubMux | undefined
          const inbound = new Map<string, Parameters<HubMuxModule.HubMux['onInbound']>[1]>()
          const muxModule = (await import(
            new URL('../../rpc/lib/hub-mux.js', import.meta.url).href
          )) as typeof HubMuxModule
          const createMux = muxModule.createHubMux
          const captureMux = vi.spyOn(muxModule, 'createHubMux').mockImplementation((params) => {
            localMux = createMux(params)
            const register = localMux.onInbound.bind(localMux)
            localMux.onInbound = (...args) => {
              inbound.set(args[0], args[1])
              return register(...args)
            }
            return localMux
          })
          let ledgerRequest: (() => Promise<unknown>) | undefined
          let removalReplay: Promise<unknown> | undefined
          let restoreNetwork: (() => void) | undefined
          let restoreTimers: (() => void) | undefined
          const retryTimers: Array<ReturnType<typeof setTimeout>> = []
          let cancelledRetries: (() => boolean) | undefined
          let armedAtTerminal: Array<unknown> = []
          let firedRetryTimers: (() => number) | undefined
          let discoveryAdvanced = false
          let retryClockStart = 0
          let offered: ReturnType<typeof vi.fn> | undefined
          const intakeModule = (await import(
            new URL('../../rpc/lib/buffered-control.js', import.meta.url).href
          )) as typeof BufferedControlModule
          let intake: BufferedControlModule.BufferedControlIntake | undefined
          const createIntake = intakeModule.createBufferedControlIntake
          const capture = vi
            .spyOn(intakeModule, 'createBufferedControlIntake')
            .mockImplementation((params) => {
              intake = createIntake(params)
              return intake
            })
          const hostModule = (await import(
            new URL('../../rpc/lib/host-boundary.js', import.meta.url).href
          )) as typeof HostBoundaryModule
          const wrapHost = hostModule.wrapPeerHost
          let peerParams: GroupPeerParams<Record<string, GroupProtocolDefinition>> | undefined
          const captureHost = vi
            .spyOn(hostModule, 'wrapPeerHost')
            .mockImplementation((boundary, input) => {
              let hostInput = input
              if (interruption.startsWith('builder-')) {
                const buildInput = input as GroupPeerParams<Record<string, GroupProtocolDefinition>>
                const prepare = buildInput.prepareBuild
                if (prepare === undefined) throw new Error('Missing builder')
                const heldBuild: typeof prepare = async (op, frame) => {
                  try {
                    return await prepare(op, async (built, seal) => {
                      if (interruption === 'builder-continuation') {
                        builderEntered.resolve()
                        await releaseBuilder.promise
                      }
                      expect(seal.sealed).toBeInstanceOf(Uint8Array)
                      return frame(built, seal)
                    })
                  } catch (error) {
                    builderError = error
                    throw error
                  } finally {
                    builderFinished.resolve()
                  }
                }
                hostInput = {
                  ...buildInput,
                  prepareBuild: heldBuild,
                }
              }
              hostInput = { ...hostInput, onAppDeliveryStalled: stalled }
              const params = wrapHost(boundary, hostInput)
              peerParams = params as typeof peerParams
              if (
                interruption === 'startup-continuation' &&
                peerParams?.anchorStore !== undefined
              ) {
                const store = peerParams.anchorStore
                vi.spyOn(store, 'load').mockResolvedValueOnce(null)
                vi.spyOn(store, 'save').mockImplementationOnce(async () => {
                  startupEntered.resolve()
                  throw new Error('Retry anchor save')
                })
              }
              return params
            })
          const laneModule = (await import(
            new URL('../../rpc/lib/app-lane.js', import.meta.url).href
          )) as typeof AppLaneModule
          let lane:
            | Pick<AppLaneModule.AppLaneParams, 'crypto' | 'batch' | 'deliveryWalk'>
            | undefined
          const createLane = laneModule.createAppLane
          const captureLane = vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) => {
            lane = params
            return createLane(params)
          })
          const checkpointModule = (await import(
            new URL('../../rpc/lib/checkpoint-worker.js', import.meta.url).href
          )) as typeof CheckpointWorkerModule
          const createWorker = checkpointModule.createCheckpointWorker
          let checkpointWorker: ReturnType<typeof createWorker> | undefined
          let checkpointService: Parameters<typeof createWorker>[0]['checkpoints'] | undefined
          let checkpointTurn: Promise<void> | undefined
          const checkpointWindow = defer<void>()
          let releaseCheckpointRead: (() => void) | undefined
          const captureCheckpoint = vi
            .spyOn(checkpointModule, 'createCheckpointWorker')
            .mockImplementation((params) => {
              checkpointService = params.checkpoints
              checkpointWorker = createWorker(params)
              return checkpointWorker
            })
          const stop = new AbortController()
          const reports = vi.spyOn(console, 'error')
          let work: Promise<void> | undefined
          try {
            const options = fixture.environment.options ?? {}
            await fixture.registry.seed(
              await registryHandle({ mode, handle: local.handle, options }),
              {
                packageUse: await fixture.packageUse(),
              },
            )
            const sender = await registryHandle({
              mode,
              handle: group.committer.handle,
              options: {
                ...options,
                resolveLedgerEntries: group.committer.slot.resolve,
              },
            })
            if (!restart && interruption !== 'startup-continuation') {
              running = await startLeaseRotationPeer({
                mode,
                fixture,
                key,
                outbox: fixture.device.groups.ports(key).outbox,
                openedDeliveryContext: context,
                handler: { mode: policy, handle },
                freezeHub: interruption === 'inbound-and-timers',
                recovery: { getDelayMs: () => 20 },
              })
              await running.owner.ready
              await running.owner.peer()?.replay()
              if (intake === undefined) throw new Error('Missing control intake')
              offered = vi.spyOn(intake, 'offer')
            }
            capture.mockRestore()
            const openedAccess = await fixture.registry.access(groupID)
            const liveEvents: Array<string> = []
            const refusedSubmissions: Array<unknown> = []
            let preparingLive = false
            if (live) {
              const walk = lane?.deliveryWalk
              if (walk === undefined) throw new Error('Missing live delivery walk')
              const eligible = walk.eligible.bind(walk)
              vi.spyOn(walk, 'eligible').mockImplementation(
                (record) => preparingLive && eligible(record),
              )
              const prepare = fixture.registry.prepareStoredOpened.bind(fixture.registry)
              vi.spyOn(fixture.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
                expect(
                  registrySourceExecutor(fixture.registry).executor.quiescing(key),
                ).not.toBeNull()
                liveEvents.push('prepare')
                // Force the already-started refresh to commit after coverage capture.
                if (interruption === 'checkpoint-refresh') await checkpointTurn
                preparingLive = true
                return prepare(key)
              })
              const binding = coordinatorBinding(fixture.device.groups)
              if (binding === null) throw new Error('Missing source binding')
              const unsubscribe = observeSourceClosure(binding, () => {
                liveEvents.push('close')
                checkpointWindow.resolve()
                expect(
                  dispatcher,
                  'preparation completes both saved frames before closure',
                ).toHaveBeenCalledTimes(2)
              })
              stop.signal.addEventListener('abort', unsubscribe, { once: true })
            }
            const appSecret = live
              ? await peerParams?.crypto.exportSecret({ label: APP_TOPIC_LABEL })
              : undefined
            const appTopic =
              appSecret === undefined ? 'chat' : protocolTopic({ ...appSecret, protocol: 'chat' })
            const expectedAAD = encodeAppAAD({ topicID: appTopic, intent: 'log' })
            const inputs = []
            for (const position of live ? ['000000000001', '000000000002'] : ['2', '3']) {
              const ciphertext = await sender.encrypt({
                plaintext: encodeEventFrame({
                  prc: 'posted',
                  data: { text: `terminal-${position}` },
                }),
                aad: expectedAAD,
              })
              inputs.push({
                frame: {
                  ...key,
                  id: frameID(appTopic, ciphertext),
                  protocol: 'chat',
                  topicID: appTopic,
                  segment: openedAccess.epoch(),
                  position,
                },
                ciphertext,
                expectedAAD,
              })
            }
            expect(await openedAccess.openBatch(inputs)).toMatchObject([
              { kind: 'opened' },
              { kind: 'opened' },
            ])
            const pending = await openedAccess.pending.list()
            if (live) {
              for (const input of inputs)
                await running?.hub.publish({
                  topicID: appTopic,
                  senderDID: group.committer.identity.id,
                  retain: 'log',
                  payload: input.ciphertext,
                })
            }
            const savedPending = pending[0]
            if (savedPending === undefined) throw new Error('Missing opened record')
            const newCiphertext = await sender.encrypt({
              plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'must-not-open' } }),
              aad: expectedAAD,
            })
            const mls = await createRegistryGroupMLS({
              registry: fixture.registry,
              key,
              recovery: fixture.environment,
              identity: fixture.identity,
              entrySlot: local.slot,
              target: { targetID: 'terminal-hub', topicID: 'terminal-commits' },
            })
            const route = controlBatch(mls)
            if (route === undefined) throw new Error('Missing control route')
            const commit =
              mode === 'real-mls'
                ? await buildRealCommit(group, { removes: 0 })
                : memoryModel(sender).buildCommit([], { removes: [local.identity.id] })
            const recoverySecret = await mls.exportRecoverySecret()
            const topicID = commitTopic(recoverySecret)
            const rendezvous = rendezvousTopic(recoverySecret)
            const liveAnchor = await peerParams?.crypto.exportSecret({ label: APP_TOPIC_LABEL })
            const appCiphertext =
              liveAnchor === undefined
                ? undefined
                : await sender.encrypt({
                    plaintext: encodeEventFrame({
                      prc: 'posted',
                      data: { text: 'must-not-open-live' },
                    }),
                    aad: encodeAppAAD({
                      topicID: protocolTopic({
                        secret: liveAnchor.secret,
                        epoch: liveAnchor.epoch,
                        protocol: 'chat',
                      }),
                      intent: 'log',
                    }),
                  })
            const deliver = (topic: string, payload: Uint8Array) => {
              const listener = inbound.get(topic)
              if (listener === undefined) throw new Error('Missing inbound listener')
              const ack = vi.fn()
              listener(
                {
                  topicID: topic,
                  senderDID: group.committer.identity.id,
                  sequenceID: '000000000001',
                  payload,
                },
                ack,
              )
              expect(ack).toHaveBeenCalledOnce()
            }
            const remotePublish = running?.hub.publish.bind(running.hub)
            const wake = async () => {
              if (interruption === 'replay-only') return
              await remotePublish?.({
                topicID,
                senderDID: group.committer.identity.id,
                payload: new Uint8Array([255]),
                retain: 'log',
              })
            }
            const position = asLogPosition('0001')
            const submitRemoval = async () => {
              const snapshot = await fixture.device.groups.ports(key).control.load()
              const operations = snapshot.operations
              const result = await route.run({
                source: 'terminal-removal',
                admission: testAdmission,
                prepare: async (scope) => {
                  const epoch = await scope.readEpoch()
                  return scope.prepareCommit({
                    commit,
                    context: {
                      adoption: (staged) => ({
                        mutationID: crypto.randomUUID(),
                        changes: {
                          commitOnce: null,
                          deleteOperations: operations.map((op) => op.id),
                          putOutcomes: operations.map((op) => ({
                            id: op.id,
                            opID: op.id,
                            at: Date.now(),
                            kind: 'unknown',
                          })),
                          cursor: { ...snapshot.cursor, position, epoch: staged.epochAfter },
                          putApplied: [
                            {
                              epoch,
                              digest: digestAppliedCommit(commit),
                              payloadDigest: 'terminal-removal',
                              sequenceID: position,
                              opID: null,
                              removed: staged.removed,
                            },
                          ],
                        },
                      }),
                    },
                  })
                },
              })
              expect(result.value).toMatchObject({ applied: true })
            }
            if (interruption === 'startup-continuation') {
              vi.useFakeTimers()
              running = await startLeaseRotationPeer({
                mode,
                fixture,
                key,
                outbox: fixture.device.groups.ports(key).outbox,
                openedDeliveryContext: context,
                handler: { mode: policy, handle },
                recovery: { getDelayMs: () => 20 },
              })
              await startupEntered.promise
              for (let turn = 0; turn < 100; turn++) await Promise.resolve()
              expect(vi.getTimerCount()).toBeGreaterThan(0)
            }
            ledgerRequest = async () =>
              remotePublish?.({
                topicID: rendezvous,
                senderDID: group.committer.identity.id,
                payload: encodeHandshakeFrame({
                  kind: HANDSHAKE_KIND.ledgerRequest,
                  payload: encodeLedgerRequest({
                    requestID: 'terminal-ledger',
                    request: new Uint8Array([1]),
                  }),
                }),
              })
            if (running !== undefined && separate) {
              if (!vi.isFakeTimers()) vi.useFakeTimers()
              if (
                interruption === 'captured-restore-pending' ||
                interruption === 'captured-registry-restore-pending'
              ) {
                const supplied =
                  interruption === 'captured-registry-restore-pending'
                    ? captureCold.mock.calls.find(([, groupID]) => groupID === key.groupID)?.[3]
                        .restore
                    : captureLive.mock.calls.find(
                        ([params]) =>
                          params.owner.key.groupID === key.groupID &&
                          params.owner.key.incarnation === key.incarnation,
                      )?.[0].environment.restore
                const record = await fixture.device.groups.loadState(key)
                if (
                  supplied === undefined ||
                  record === null ||
                  record.deleted ||
                  record.state === null
                )
                  throw new Error('Missing supplied restorer')
                const source = { ...record, state: record.state }
                queuedCrypto = releaseBuilder.promise
                  .then(() => supplied(source))
                  .catch((error: unknown) => error)
              }
              if (interruption === 'mls-creation-pending') {
                const access = fixture.registry.access.bind(fixture.registry)
                vi.spyOn(fixture.registry, 'access').mockImplementationOnce(async (...args) => {
                  builderEntered.resolve()
                  await releaseBuilder.promise
                  return access(...args)
                })
                queuedCrypto = createRegistryGroupMLS({
                  registry: fixture.registry,
                  key,
                  recovery: fixture.environment,
                  identity: fixture.identity,
                  entrySlot: local.slot,
                  target: { targetID: 'terminal-hub', topicID: 'terminal-commits' },
                })
                  .then((port) => port.readEpoch())
                  .catch((error: unknown) => error)
                expect(
                  await Promise.race([
                    builderEntered.promise.then(() => true),
                    queuedCrypto.then(() => false),
                  ]),
                ).toBe(true)
              }
              if (interruption === 'receive-between-frames') {
                registryFixtureObserveRestoredControl(fixture, (handle) => {
                  const read = handle.readSenderData.bind(handle)
                  const decrypt = handle.decrypt.bind(handle)
                  handle.readSenderData = (...args) => {
                    senderReads()
                    return read(...args)
                  }
                  handle.decrypt = async (...args) => {
                    receiveDecrypt()
                    const result = await decrypt(...args)
                    builderEntered.resolve()
                    await releaseBuilder.promise
                    return result
                  }
                })
                const frames = await Promise.all(
                  [1, 2].map(async (value) => ({
                    ciphertext: await sender.encrypt({
                      plaintext: new Uint8Array([value]),
                      aad: new Uint8Array(),
                    }),
                    expectedAAD: new Uint8Array(),
                  })),
                )
                queuedCrypto = openedAccess.receive(frames).catch((error: unknown) => error)
                expect(
                  await Promise.race([
                    builderEntered.promise.then(() => true),
                    queuedCrypto.then(() => false),
                  ]),
                ).toBe(true)
              }
              if (interruption === 'crypto-access-pending') {
                const source = registrySourceExecutor(fixture.registry).executor
                const execute = source.execute.bind(source)
                vi.spyOn(source, 'execute').mockImplementationOnce(async (request) => {
                  builderEntered.resolve()
                  await releaseBuilder.promise
                  return execute(request)
                })
                if (peerParams === undefined) throw new Error('Missing peer crypto')
                const peerCrypto = peerParams.crypto
                queuedCrypto = Promise.resolve()
                  .then(() => peerCrypto.sealEntries(new Uint8Array([1])))
                  .catch((error: unknown) => error)
                await builderEntered.promise
              }
              if (interruption.startsWith('builder-')) {
                const identity = (await fixture.device.groups.readEvidence(key)).source.identity
                if (identity === null) throw new Error('Missing build source')
                await fixture.device.groups.ports(key).control.apply(
                  {
                    putOperations: [
                      {
                        ...autoRotationRequest(identity),
                        stage: 'intent',
                        seq: 1,
                        enqueuedAt: Date.now(),
                        deadline: Date.now() + 30_000,
                      },
                    ],
                  },
                  crypto.randomUUID(),
                )
                await running.owner.peer()?.replay()
                await vi.advanceTimersByTimeAsync(0)
                await builderEntered.promise
              }
              if (interruption === 'control-continuation') {
                const binding = controlBatch(running.mls())
                if (binding === undefined) throw new Error('Missing control binding')
                const run = binding.run.bind(binding)
                const queued = defer<void>()
                vi.spyOn(binding, 'run').mockImplementation(async (work) => {
                  queued.resolve()
                  await releaseControl.promise
                  return await run(work)
                })
                await remotePublish?.({
                  topicID,
                  senderDID: group.committer.identity.id,
                  payload: new Uint8Array([255]),
                  retain: 'log',
                })
                removalReplay = running.owner.peer()?.replay()
                await queued.promise
              }
              if (interruption === 'preparation-timer') {
                if (intake === undefined) throw new Error('Missing intake')
                const binding = controlBatch(running.mls())
                if (binding === undefined) throw new Error('Missing control binding')
                vi.spyOn(binding, 'run').mockRejectedValueOnce(new Error('Retry preparation'))
                await remotePublish?.({
                  topicID,
                  senderDID: group.committer.identity.id,
                  payload: new Uint8Array([255]),
                  retain: 'log',
                })
                await running.owner.peer()?.replay()
                expect(vi.getTimerCount()).toBeGreaterThan(0)
              }
              if (
                interruption === 'ledger-timer' ||
                interruption === 'ledger-continuation' ||
                interruption === 'ledger-seal-continuation'
              ) {
                if (
                  interruption === 'ledger-continuation' ||
                  interruption === 'ledger-seal-continuation'
                ) {
                  const checked = defer<void>()
                  const liveMLS = peerParams?.mls
                  if (liveMLS === undefined) throw new Error('Missing live MLS')
                  if (interruption === 'ledger-seal-continuation') {
                    vi.spyOn(liveMLS, 'isLedgerComplete').mockResolvedValueOnce(true)
                    vi.spyOn(liveMLS, 'sealLedger').mockImplementationOnce(async () => {
                      checked.resolve()
                      await releaseLedger.promise
                      return new Uint8Array([1])
                    })
                  } else
                    vi.spyOn(liveMLS, 'isLedgerComplete').mockImplementationOnce(async () => {
                      checked.resolve()
                      await releaseLedger.promise
                      return true
                    })
                  await ledgerRequest()
                  await vi.advanceTimersByTimeAsync(300)
                  expect(liveMLS.isLedgerComplete).toHaveBeenCalled()
                  if (interruption === 'ledger-seal-continuation')
                    expect(liveMLS.sealLedger).toHaveBeenCalled()
                  await checked.promise
                } else {
                  await ledgerRequest()
                  for (let turn = 0; turn < 100; turn++) await Promise.resolve()
                }
              }
            }
            if (interruption === 'receive-between-frames') {
              const capability = entryCapability(fixture.device.groups)
              if (capability === null) throw new Error('Missing entry capability')
              let read = false
              const waiting = capability.read(key.groupID, async () => {
                read = true
              })
              await vi.advanceTimersByTimeAsync(0)
              expect(read).toBe(false)
              releaseBuilder.resolve()
              expect(await queuedCrypto).toMatchObject([{ kind: 'opened' }, { kind: 'opened' }])
              await waiting
            }
            if (running !== undefined && !separate) {
              // These rows exercise terminal release while live control work is suspended.
              // Hold automatic release until the completion/network witnesses are installed.
              const peer = running.owner.peer()
              if (peer === null) throw new Error('Missing live peer')

              const admission = sourceDrainAdmission(peer)
              if (admission !== undefined) {
                if (interruption === 'checkpoint-refresh') {
                  if (checkpointWorker === undefined || checkpointService === undefined)
                    throw new Error('Missing checkpoint worker')
                  await checkpointWorker.resume()
                  const read = checkpointService.readRecords.bind(checkpointService)
                  vi.spyOn(checkpointService, 'readRecords').mockImplementation(async () => {
                    const gate = defer<void>()
                    releaseCheckpointRead = gate.resolve
                    await gate.promise
                    return read()
                  })
                  const admit = admission.admit.bind(admission)
                  vi.spyOn(admission, 'admit').mockImplementation((report) => {
                    if (refusedSubmissions.length >= 3) return null
                    // resume enters readRecords synchronously, before admit holds the worker.
                    // A retry must keep that hold, so only the first refresh can start.
                    checkpointTurn = checkpointWorker?.resume()
                    const token = admit(report)
                    releaseCheckpointRead?.()
                    releaseCheckpointRead = undefined
                    return token
                  })
                }
                const validate = admission.validate.bind(admission)
                vi.spyOn(admission, 'validate').mockImplementation((token, submit) => {
                  const valid = validate(token, submit)
                  if (!valid) {
                    refusedSubmissions.push({
                      token: structuredClone(token),
                      startVersion: submit.startVersion(key.groupID),
                      drain: peer.appDrain(),
                    })
                    if (interruption === 'checkpoint-refresh') {
                      expect(liveEvents).not.toContain('close')
                      expect(token.durable.retainedIngress).toBe(0)
                      if (refusedSubmissions.length > 1)
                        expect(submit.startVersion(key.groupID)).toBe(
                          token.durable.writeVersion + 1,
                        )
                    }
                    if (refusedSubmissions.length === 3) checkpointWindow.resolve()
                  }
                  return valid
                })
              }
              const drain = peer.drainOpened.bind(peer)
              if (!live)
                vi.spyOn(peer, 'drainOpened').mockImplementation(async () => {
                  await releaseTerminalDelivery.promise
                  await drain()
                })
              if (interrupted) {
                vi.useFakeTimers({ shouldClearNativeTimers: true })
                if (checkpointWorker === undefined) throw new Error('Missing checkpoint worker')
                // Finish startup and replace its native idle timer before observing control retries.
                await checkpointWorker.resume()
                const schedule = globalThis.setTimeout
                const clear = globalThis.clearTimeout
                const cleared: Array<unknown> = []
                const fired = new Set<unknown>()
                retryClockStart = Date.now()
                // Later restoreAllMocks must not reinstall this fake clock.
                globalThis.setTimeout = new Proxy(schedule, {
                  apply(target, receiver: unknown, args: Array<unknown>) {
                    const callback = args[0] as (...args: Array<unknown>) => void
                    const handle = Reflect.apply(target, receiver, [
                      (...values: Array<unknown>) => {
                        fired.add(handle)
                        callback(...values)
                      },
                      ...args.slice(1),
                    ]) as ReturnType<typeof setTimeout>
                    const delay = args[1]
                    if (typeof delay === 'number' && delay >= 1000 && delay <= 60_000)
                      retryTimers.push(handle)
                    return handle
                  },
                })
                globalThis.clearTimeout = new Proxy(clear, {
                  apply(target, receiver: unknown, args: Array<unknown>) {
                    cleared.push(args[0])
                    return Reflect.apply(target, receiver, args)
                  },
                })
                cancelledRetries = () =>
                  (live && interruption === 'ahead' ? armedAtTerminal : retryTimers).every(
                    (timer) => cleared.includes(timer),
                  )
                firedRetryTimers = () => armedAtTerminal.filter((timer) => fired.has(timer)).length
                const binding = coordinatorBinding(fixture.device.groups)
                if (binding === null) throw new Error('Missing terminal binding')
                const unsubscribe = observeSourceClosure(
                  binding,
                  () => {
                    // Phase-2 terminal notification, before source-stop cancels its retry.
                    armedAtTerminal = retryTimers.filter(
                      (timer) => !cleared.includes(timer) && !fired.has(timer),
                    )
                  },
                  { beforeRevocation: true },
                )
                stop.signal.addEventListener('abort', unsubscribe, { once: true })
                restoreTimers = () => {
                  globalThis.setTimeout = schedule
                  globalThis.clearTimeout = clear
                }
              }
              if (interruption === 'ahead') {
                if (live) {
                  const port = peerParams?.mls
                  if (port === undefined) throw new Error('Missing live recovery port')
                  // Park the failed recovery on backoff, without keeping a request in flight.
                  vi.spyOn(port, 'prepareRecovery').mockRejectedValue(
                    new Error('Ahead recovery unavailable'),
                  )
                }
                let ahead: Uint8Array
                if (mode === 'double') {
                  const parsed: unknown = JSON.parse(new TextDecoder().decode(commit))
                  if (parsed === null || typeof parsed !== 'object')
                    throw new Error('Missing model commit')
                  ahead = new TextEncoder().encode(JSON.stringify({ ...parsed, epoch: 99 }))
                } else {
                  const parsed = decode(mlsMessageDecoder, commit)
                  if (parsed?.wireformat !== wireformats.mls_private_message)
                    throw new Error('Missing private commit')
                  parsed.privateMessage.epoch += 3n
                  ahead = encode(mlsMessageEncoder, parsed)
                }
                await remotePublish?.({
                  topicID,
                  senderDID: group.committer.identity.id,
                  payload: encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.commit,
                    payload: encodeCommitFrame({ commit: ahead, sealedEntries: new Uint8Array() }),
                  }),
                  retain: 'log',
                })
                await running.owner.peer()?.replay()
                expect(
                  (await fixture.device.groups.ports(key).control.load()).cursor?.incomplete,
                ).toBe(true)
                expect(vi.getTimerCount()).toBeGreaterThan(0)
                const fetch = running.hub.fetchTopic.bind(running.hub)
                const network = vi
                  .spyOn(running.hub, 'fetchTopic')
                  .mockImplementation(async (request) => ({
                    ...(await fetch(request)),
                    gap: request.topicID === topicID,
                  }))
                restoreNetwork = () => network.mockRestore()
              } else if (interruption === 'prepare-failure') {
                if (intake === undefined) throw new Error('Missing control intake')
                vi.spyOn(intake, 'consumed').mockImplementationOnce(() => {
                  throw new Error('Late control notification failed')
                })
              } else if (interrupted) {
                const binding = controlBatch(running.mls())
                if (binding === undefined) throw new Error('Missing live control binding')
                const run = binding.run.bind(binding)
                binding.run = async (input) => {
                  await releaseControl.promise
                  return await run(input)
                }
                const fetch = running.hub.fetchTopic.bind(running.hub)
                const network = vi.spyOn(running.hub, 'fetchTopic')
                restoreNetwork = () => network.mockRestore()
                let first = true
                const fetching = defer<void>()
                network.mockImplementation(async (request) => {
                  if (request.topicID !== topicID) return await fetch(request)
                  if (first) {
                    first = false
                    const page = await fetch(request)
                    const removal = page.messages[0]
                    if (removal === undefined) throw new Error('Missing removal frame')
                    return {
                      ...page,
                      messages: [
                        removal,
                        ...Array.from({ length: 99 }, (_, index) => ({
                          ...removal,
                          sequenceID: String(Number(removal.sequenceID) + index + 1).padStart(
                            12,
                            '0',
                          ),
                          payload: new Uint8Array([255]),
                        })),
                      ],
                      head: '000000000200',
                    }
                  }
                  fetching.resolve()
                  if (interruption !== 'fetch-backoff') await releaseFetch.promise
                  if (interruption !== 'fetch-pending') throw new Error('Interrupted control fetch')
                  return {
                    messages: [
                      {
                        topicID,
                        senderDID: group.committer.identity.id,
                        sequenceID: '000000000101',
                        payload: new Uint8Array([255]),
                      },
                    ],
                    head: '000000000101',
                    oldest: '000000000001',
                    gap: false,
                  }
                })
                removalReplay = fetching.promise
              }
              if (interruption === 'ahead') {
                // Spend a fixed 100 ms once; observations never spend retry time.
                await vi.advanceTimersByTimeAsync(100)
                await vi.waitFor(
                  async () => {
                    expect(retryTimers.length).toBeGreaterThan(0)
                    expect(vi.getTimerCount()).toBeGreaterThan(0)
                  },
                  {
                    timeout: 25_000,
                    interval: 0,
                    message: 'ahead recovery arms its retry before removal',
                  },
                )
              }
              const liveBinding = controlBatch(running.mls())
              if (liveBinding === undefined) throw new Error('Missing live control binding')
              const runLive = liveBinding.run.bind(liveBinding)
              if (!live)
                vi.spyOn(liveBinding, 'run').mockImplementation(async (input) => {
                  await releaseControl.promise
                  return runLive(input)
                })
              // Resume a complete hub reply before the live removal arrives; keep the armed recovery retry.
              if (live && interruption === 'ahead') {
                restoreNetwork?.()
                await peer.replay()
              }
              await remotePublish?.({
                topicID,
                senderDID: group.committer.identity.id,
                payload: encodeHandshakeFrame({
                  kind: HANDSHAKE_KIND.commit,
                  payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
                }),
                retain: 'log',
              })
              if (removalReplay !== undefined) {
                await removalReplay
                if (interruption === 'fetch-backoff')
                  await vi.waitFor(
                    () => {
                      expect(retryTimers.length).toBeGreaterThan(0)
                      expect(vi.getTimerCount()).toBeGreaterThan(0)
                    },
                    {
                      timeout: 25_000,
                      interval: 0,
                      message: 'failed control fetch arms its retry before removal',
                    },
                  )
              } else {
                removalReplay = running.owner.peer()?.replay()
                void removalReplay?.catch(() => {})
              }
              // Use the independent host route for the submitted terminal transition.
              // The live removal path now refuses nonempty preparation (covered separately).
              if (!live) await submitRemoval()
              releaseControl.resolve()
              if (live) {
                releaseFetch.resolve()
                await peer.retryAppDelivery()
                if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
              }
              if (interruption === 'checkpoint-refresh') {
                await checkpointWindow.promise
                if (refusedSubmissions.length === 3) {
                  expect(await fixture.device.groups.loadState(key)).toMatchObject({
                    terminal: false,
                  })
                  expect(calls).toBe(2)
                }
                expect(
                  refusedSubmissions.length,
                  `terminal self-removal must escape checkpoint refresh contention within three attempts: ${JSON.stringify(refusedSubmissions)}`,
                ).toBeLessThan(3)
                expect(refusedSubmissions).toHaveLength(1)
              }
              await vi.waitFor(
                async () => {
                  // Spend exactly the initial live discovery delay once across setup and cleanup.
                  // Read terminal first: no observation may advance time after it is reached.
                  const terminalState = await fixture.device.groups.loadState(key)
                  const terminal =
                    terminalState !== null && !terminalState.deleted && terminalState.terminal
                  if (
                    !terminal &&
                    live &&
                    interruption === 'ahead' &&
                    vi.isFakeTimers() &&
                    !discoveryAdvanced
                  ) {
                    discoveryAdvanced = true
                    await vi.advanceTimersByTimeAsync(900)
                  }
                  // Retry a refused fence without spending any more clock time.
                  if (
                    live &&
                    peer.appDrain()?.topics.some(({ reason }) => reason === 'fence-retry')
                  ) {
                    await peer.retryAppDelivery()
                    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
                  }
                  expect(
                    await fixture.device.groups.loadState(key),
                    JSON.stringify({
                      status: running?.owner.status(),
                      drain: peer.appDrain(),
                      liveEpoch: running?.mls().sendAdmission().epoch,
                      calls,
                      liveEvents,
                      refusedSubmissions: refusedSubmissions.slice(-3),
                    }),
                  ).toMatchObject({ terminal: true })
                  expect(await openedAccess.pending.list()).toEqual(live ? [] : pending)
                  expect(calls).toBe(live ? 2 : 0)
                  if (interruption === 'ahead')
                    expect(
                      (await fixture.device.groups.ports(key).control.load()).cursor?.incomplete,
                    ).toBe(live ? undefined : true)
                  if (interrupted) {
                    expect(Date.now() - retryClockStart, 'poll count cannot spend retry time').toBe(
                      interruption === 'ahead' ? (live ? 1000 : 100) : 0,
                    )
                    expect(
                      firedRetryTimers?.(),
                      'terminal retries must be cancelled, not fired',
                    ).toBe(0)
                  }
                  // Fetch-pending, fetch-failure and prepare-failure can close before arming a retry.
                  if (interruption === 'ahead' || interruption === 'fetch-backoff') {
                    expect(retryTimers.length).toBeGreaterThan(0)
                    expect(
                      armedAtTerminal.length,
                      'terminal closure must observe an armed retry',
                    ).toBeGreaterThan(0)
                  }
                  expect(cancelledRetries?.() ?? true).toBe(true)
                },
                {
                  timeout: 25_000,
                  // Poll observations do not advance retry time.
                  interval: 0,
                  message: 'terminal removal cancels retries and preserves saved plaintext',
                },
              )
              offered?.mockClear()
              releaseFetch.resolve()
              for (let turn = 0; turn < 200; turn++) await Promise.resolve()
              if (interruption === 'ahead')
                expect(
                  (await fixture.device.groups.ports(key).control.load()).cursor?.incomplete,
                ).toBe(live ? undefined : true)
              if (interruption === 'ahead' || interruption === 'fetch-backoff')
                expect(retryTimers.length).toBeGreaterThan(0)
              expect(cancelledRetries?.() ?? true).toBe(true)
              restoreTimers?.()
              restoreTimers = undefined
              expect(offered).not.toHaveBeenCalled()
              restoreNetwork?.()
            } else await submitRemoval()
            if (live) {
              expect(liveEvents[0]).toBe('prepare')
              expect(liveEvents.at(-1)).toBe('close')
              expect(liveEvents.filter((event) => event === 'close')).toHaveLength(1)
              expect(dispatcher.mock.calls.map(([event]) => event.frame.id)).toEqual(
                inputs.map(({ frame }) => frame.id),
              )
              await vi.waitFor(() =>
                expect(registrySourceExecutor(fixture.registry).executor.quiescing(key)).toBeNull(),
              )
              const snapshot = await fixture.device.groups.ports(key).control.load()
              expect(snapshot.applied).toContainEqual(
                expect.objectContaining({ removed: true, digest: digestAppliedCommit(commit) }),
              )
              return
            }
            const fetch = running === undefined ? vi.fn() : vi.spyOn(running.hub, 'fetchTopic')
            const publish = running === undefined ? vi.fn() : vi.spyOn(running.hub, 'publish')
            rawSeal.mockClear()
            senderReads.mockClear()
            receiveDecrypt.mockClear()
            expect(await fixture.device.groups.loadState(key)).toMatchObject({ terminal: true })
            expect(await openedAccess.pending.list()).toEqual(pending)
            expect(calls).toBe(0)
            const decrypt = vi.fn()
            registryFixtureObserveDecrypts(fixture, decrypt)
            registryFixtureObserveStagedDecrypts(fixture, decrypt)
            const refused = await openedAccess
              .openBatch([
                {
                  frame: {
                    ...savedPending.frame,
                    id: frameID('chat', newCiphertext),
                    position: '4',
                  },
                  ciphertext: newCiphertext,
                  expectedAAD,
                },
              ])
              .then(
                () => null,
                (error: unknown) => error,
              )
            expect(decrypt).not.toHaveBeenCalled()
            expect(refused).toMatchObject({ name: 'PeerRemovedError' })
            expect(await openedAccess.pending.list()).toEqual(pending)
            const open = vi.spyOn(openedAccess, 'openBatch')
            if (restart) fixture = await fixture.reopen()
            const capability = entryCapability(fixture.device.groups)
            if (capability === null) throw new Error('Missing entry capability')
            capability.failureSignal = AbortSignal.any([
              stop.signal,
              ...(capability.failureSignal === undefined ? [] : [capability.failureSignal]),
            ])
            const completion = createHandlerCompletion({ persistence: fixture.device.groups, key })
            if (policy === 'at-least-once') {
              const complete = completion.complete.bind(completion)
              const spy = vi.spyOn(completion, 'complete').mockImplementation(async (ids) => {
                await complete(ids)
                await holdCompletion()
              })
              restoreCompletion = () => spy.mockRestore()
            } else {
              const transact = completion.transact.bind(completion)
              const spy = vi
                .spyOn(completion, 'transact')
                .mockImplementation(async (ids, handle) => {
                  await transact(ids, handle)
                  await holdCompletion()
                })
              restoreCompletion = () => spy.mockRestore()
            }
            const restores = fixture.restores()
            const access = vi.spyOn(fixture.registry, 'access').mockClear()
            const receive = vi.fn()
            fixture.overrideRestore(async () => {
              receive()
              throw new PeerRemovedError('Terminal drain attempted crypto')
            })
            const blocks: Array<unknown> = []
            const safety = registrySafety(fixture.registry)
            if (safety === null) throw new Error('Missing safety port')
            const unsubscribe = safety.onSwitchBlocked(key, (block) => blocks.push(block))
            if (running !== undefined) {
              if (interruption === 'startup-continuation') {
                releaseControl.resolve()
                await vi.advanceTimersByTimeAsync(100)
                await expect(running.owner.ready).resolves.toBeUndefined()
              }
              const selection = intake === undefined ? undefined : vi.spyOn(intake, 'next')
              if (interruption === 'ledger-request' || interruption === 'inbound-and-timers') {
                const schedule = globalThis.setTimeout
                let responders = 0
                globalThis.setTimeout = new Proxy(schedule, {
                  apply(target, receiver: unknown, args: Array<unknown>) {
                    if (args[1] === 20) responders++
                    return Reflect.apply(target, receiver, args)
                  },
                })
                try {
                  deliver(
                    rendezvous,
                    encodeHandshakeFrame({
                      kind: HANDSHAKE_KIND.ledgerRequest,
                      payload: encodeLedgerRequest({
                        requestID: 'terminal-ledger',
                        request: new Uint8Array([1]),
                      }),
                    }),
                  )
                  for (let turn = 0; turn < 100; turn++) await Promise.resolve()
                  expect(responders).toBe(0)
                } finally {
                  globalThis.setTimeout = schedule
                }
              }
              if (peerParams?.mls === undefined || localMux === undefined)
                throw new Error('Missing peer boundaries')
              const ledgerCheck = vi.spyOn(peerParams.mls, 'isLedgerComplete')
              const ledgerSeal = vi.spyOn(peerParams.mls, 'sealLedger')
              const localPublish = vi.spyOn(localMux, 'publish')
              ledgerCheck.mockClear()
              ledgerSeal.mockClear()
              releaseLedger.resolve()
              if (
                [
                  'crypto-access-pending',
                  'receive-between-frames',
                  'mls-creation-pending',
                  'captured-restore-pending',
                  'captured-registry-restore-pending',
                ].includes(interruption)
              ) {
                releaseBuilder.resolve()
                const result = await queuedCrypto
                expect(senderReads).not.toHaveBeenCalled()
                expect(receiveDecrypt).not.toHaveBeenCalled()
                expect(fixture.restores()).toBe(restores)
                expect(rawSeal).not.toHaveBeenCalled()
                expect(result).toMatchObject(
                  interruption !== 'receive-between-frames'
                    ? { name: 'PeerRemovedError' }
                    : [{ kind: 'opened' }, { kind: 'opened' }],
                )
              }
              if (interruption.startsWith('builder-')) {
                releaseBuilder.resolve()
                await builderFinished.promise
                expect(rawSeal).not.toHaveBeenCalled()
                expect(builderError).toMatchObject({ name: 'PeerRemovedError' })
              }
              if (interruption === 'control-continuation') {
                releaseControl.resolve()
                await expect(removalReplay).resolves.toEqual({})
              }
              if (interruption === 'inbound-and-timers') {
                if (peerParams === undefined) throw new Error('Missing peer ports')
                const refusals: Array<{ name: string; error: unknown }> = []
                const refuse = async (port: object, name: string, args: Array<unknown> = []) => {
                  const result = await Promise.resolve()
                    .then(() => Reflect.apply(Reflect.get(port, name), port, args))
                    .then(
                      () => null,
                      (error: unknown) => error,
                    )
                  refusals.push({ name, error: result })
                }
                for (const [port, allowed] of [
                  [peerParams.crypto, ['epoch', 'frameEpoch', 'frameAAD']],
                  [
                    peerParams.mls,
                    ['sendAdmission', 'isLedgerComplete', 'onSafetyHold', 'onSafetyChanged'],
                  ],
                  [peerParams.mls?.capturedRecovery, []],
                  [peerParams.validation, []],
                ] as const) {
                  if (port === undefined) continue
                  for (const name of Object.keys(port))
                    if (
                      typeof Reflect.get(port, name) === 'function' &&
                      !(allowed as ReadonlyArray<string>).includes(name)
                    )
                      await refuse(port, name)
                }
                if (lane?.batch === undefined) throw new Error('Missing app batch')
                await refuse(lane.batch, 'openReady')
                await refuse(peerParams, 'prepareBuild')
                await refuse(peerParams, 'adopt')
                if (peerParams.appPublication !== undefined)
                  await refuse(peerParams.appPublication, 'prepare')
                await refuse(peerParams.hub, 'fetchTopic', [
                  { subscriberDID: local.identity.id, topicID },
                ])
                await refuse(peerParams.hub, 'publish', [
                  { senderDID: local.identity.id, topicID, payload: new Uint8Array([1]) },
                ])
                expect(refusals).toEqual(
                  refusals.map(({ name }: { name: string }) => ({
                    name,
                    error: expect.objectContaining({ name: 'PeerRemovedError' }),
                  })),
                )
                await expect(peerParams.mls?.isLedgerComplete()).resolves.toBe(false)
                for (const payload of [
                  encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.recoveryConfirmRequest,
                    payload: encodeRecoveryConfirmRequest({
                      requestID: 'terminal-confirm',
                      request: new Uint8Array([1]),
                      position,
                      commitDigest: digestAppliedCommit(commit),
                      commit,
                      signature: new Uint8Array([1]),
                    }),
                  }),
                  encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.recoveryVerdict,
                    payload: encodeRecoveryVerdict({
                      requestID: 'terminal-confirm',
                      sealed: new Uint8Array([1]),
                    }),
                  }),
                  encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.recoveryRequest,
                    payload: encodeRecoveryRequest({
                      requestID: 'terminal-recovery',
                      request: new Uint8Array([1]),
                    }),
                  }),
                  encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.ledgerReply,
                    payload: encodeLedgerReply({
                      requestID: 'terminal-ledger',
                      sealed: new Uint8Array([1]),
                    }),
                  }),
                  encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.recoveryReply,
                    payload: encodeRecoveryReply({
                      requestID: 'terminal-recovery',
                      groupInfo: new Uint8Array([1]),
                    }),
                  }),
                ])
                  deliver(rendezvous, payload)
                deliver(
                  topicID,
                  encodeHandshakeFrame({
                    kind: HANDSHAKE_KIND.commit,
                    payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
                  }),
                )
                const peer = running.owner.peer()
                if (peer == null || liveAnchor === undefined || appCiphertext === undefined)
                  throw new Error('Missing live peer')
                await remotePublish?.({
                  topicID: protocolTopic({
                    secret: liveAnchor.secret,
                    epoch: liveAnchor.epoch,
                    protocol: 'chat',
                  }),
                  senderDID: group.committer.identity.id,
                  payload: appCiphertext,
                  retain: 'log',
                })
                await expect(peer.resync()).rejects.toMatchObject({ name: 'PeerRemovedError' })
                await expect(peer.recover()).rejects.toMatchObject({ name: 'PeerRemovedError' })
                await expect(
                  peer.enqueue({
                    id: 'terminal-operation',
                    kind: 'rotation',
                    revokes: false,
                    body: new Uint8Array(),
                  }),
                ).rejects.toMatchObject({ name: 'PeerRemovedError' })
                const chat = peer.protocol('chat')
                await expect(chat.to(group.committer.identity.id)).rejects.toMatchObject({
                  name: 'PeerRemovedError',
                })
                await refuse(chat, 'request', ['posted'])
                await refuse(chat, 'gather', ['posted'])
                expect(refusals.slice(-2)).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({
                      name: 'request',
                      error: expect.objectContaining({ name: 'PeerRemovedError' }),
                    }),
                    expect.objectContaining({
                      name: 'gather',
                      error: expect.objectContaining({ name: 'PeerRemovedError' }),
                    }),
                  ]),
                )
                await peer.retryAppDelivery()
                peer.reauthorize()
              }
              if (separate) await expect(vi.advanceTimersByTimeAsync(2000)).resolves.toBeDefined()
              if (selection !== undefined) expect(selection).not.toHaveBeenCalled()
              if (interruption.startsWith('ledger-')) {
                expect(ledgerCheck).not.toHaveBeenCalled()
                expect(ledgerSeal).not.toHaveBeenCalled()
                expect(localPublish).not.toHaveBeenCalled()
              }
              ledgerCheck.mockRestore()
              ledgerSeal.mockRestore()
              localPublish.mockRestore()
              expect(receive).not.toHaveBeenCalled()
              expect(fetch).not.toHaveBeenCalled()
              expect(publish).not.toHaveBeenCalled()
              const read = vi.spyOn(capability, 'read')
              await expect(running.owner.peer()?.replay()).resolves.toEqual({})
              if (interruption !== 'startup-continuation') expect(read).not.toHaveBeenCalled()
              expect(fetch).not.toHaveBeenCalled()
              read.mockRestore()
              await wake()
              expect(fetch).not.toHaveBeenCalled()
            }
            if (interruption === 'startup-continuation') {
              await vi.advanceTimersByTimeAsync(0)
              for (let turn = 0; turn < 100; turn++) await Promise.resolve()
              expect(calls).toBeGreaterThan(0)
            }
            let settled = false
            releaseTerminalDelivery.resolve()
            // A stalled handler rejects the terminal delete; durable retries continue and a later delete rejoins.
            let deleteError: unknown
            work = fixture.registry.delete(key).then(
              () => {
                settled = true
              },
              (error: unknown) => {
                deleteError = error
              },
            )
            await Promise.race([entered.promise, work])
            expect(settled).toBe(false)
            if (!vi.isFakeTimers()) vi.useFakeTimers()
            await running?.owner.peer()?.replay()
            await wake()
            await vi.advanceTimersByTimeAsync(1000)
            expect(fetch).not.toHaveBeenCalled()
            expect(decrypt).not.toHaveBeenCalled()
            expect(publish).not.toHaveBeenCalled()
            release.resolve()
            await vi.waitFor(
              () =>
                expect(deleteError, 'throwing handler must reject the terminal delete').toEqual(
                  new Error('Handler remains blocked'),
                ),
              { interval: 0 },
            )
            const binding = coordinatorBinding(fixture.device.groups)
            if (binding === null) throw new Error('Missing delivery binding')
            const delivery = registryDeliverySlot(binding, key).current
            if (delivery === undefined) throw new Error('Missing delivery service')
            const retry = registryDeliveryAdapter(delivery).dispatchRetry?.('chat')
            expect(retry).toEqual({ initialMs: 100, maxMs: 15_000 })
            expect(calls, 'the stored retry has not fired before the exact step').toBe(1)
            const first = pending[0]
            if (first === undefined) throw new Error('Missing saved frame')
            const state = delivery.owner.status(first.frame.id)?.lifecycle
            expect(state).toMatchObject({ kind: 'active', nextRetryAt: Date.now() + 100 })
            await vi.advanceTimersByTimeAsync(100)
            await vi.advanceTimersByTimeAsync(0)
            const deadline = Date.now()
            await expect
              .poll(
                () => {
                  expect(Date.now(), 'observing the retry must not advance fake time').toBe(
                    deadline,
                  )
                  return calls
                },
                { interval: 0, message: 'the stored retry fires at its exact deadline' },
              )
              .toBeGreaterThanOrEqual(2)
            await work
            // Startup interrupted before source attachment uses the reporter, as does restart.
            if (running !== undefined && interruption !== 'startup-continuation')
              expect(stalled).toHaveBeenCalledWith(
                expect.objectContaining({
                  groupID: topicID,
                  topicID: pending[0]?.frame.topicID,
                  position: pending[0]?.frame.position,
                  protocol: 'chat',
                  reason: 'delivery-failed',
                  error: new Error('Handler remains blocked'),
                }),
              )
            else {
              expect(
                stalled,
                'the reporter route has no attached delivery callback',
              ).not.toHaveBeenCalled()
              expect(reports).toHaveBeenCalledWith(
                '[@kumiai/mls-rpc] Stored app delivery stalled; retrying',
                new Error('Handler remains blocked'),
              )
            }
            await running?.owner.peer()?.replay()
            await wake()
            running?.owner.peer()?.retryAppDelivery()
            await vi.advanceTimersByTimeAsync(60_000)
            expect(settled).toBe(false)
            expect((await fixture.inspectRows()).pending?.size).toBe(2)
            expect(await fixture.device.groups.loadState(key)).toMatchObject({ terminal: true })
            expect(blocks).toContainEqual({ key, reason: 'opened-records', pending: 2 })
            expect((await fixture.inspectRows())['host-side']?.get('terminal') ?? null).toBeNull()
            expect(open).not.toHaveBeenCalled()
            expect(receive).not.toHaveBeenCalled()
            expect(access).not.toHaveBeenCalled()
            expect(fetch).not.toHaveBeenCalled()
            expect(publish).not.toHaveBeenCalled()
            expect(fixture.restores()).toBe(restores)
            failing = false
            await vi.advanceTimersByTimeAsync(15_000)
            for (const [index, completion] of completions.entries()) {
              await completion.entered.promise
              if (index === 1) {
                // Record one has resumed; this rejoin must wait behind record two's completion.
                work = fixture.registry.delete(key).then(() => {
                  settled = true
                })
                void work.catch(() => {})
                let observations = 0
                await vi.waitFor(async () => {
                  expect(settled, 'rejoined delete must wait for the last held completion').toBe(
                    false,
                  )
                  expect((await fixture.device.groups.load(groupID))?.activeIncarnation).toBe(1)
                  expect(await fixture.device.groups.loadState(key)).toMatchObject({
                    terminal: true,
                  })
                  expect(++observations).toBeGreaterThanOrEqual(3)
                })
              }
              await vi.advanceTimersByTimeAsync(200)
              expect(settled).toBe(false)
              expect((await fixture.inspectRows()).pending?.size ?? 0).toBe(1 - index)
              expect((await fixture.device.groups.load(groupID))?.activeIncarnation).toBe(1)
              expect(await fixture.device.groups.loadState(key)).toMatchObject({ terminal: true })
              completion.release.resolve()
            }
            vi.useRealTimers()
            await work
            expect(settled).toBe(true)
            unsubscribe()
            expect((await fixture.device.groups.load(groupID))?.activeIncarnation).toBeNull()
            expect(mls.sendAdmission()).toMatchObject({ admissible: false, reason: 'terminal' })
            expect((await fixture.inspectRows()).pending?.size ?? 0).toBe(0)
            expect(open).not.toHaveBeenCalled()
            expect(receive).not.toHaveBeenCalled()
            expect(access).not.toHaveBeenCalled()
            expect(fetch).not.toHaveBeenCalled()
            expect(publish).not.toHaveBeenCalled()
            if (policy === 'transactional')
              expect((await fixture.inspectRows())['host-side']?.get('terminal') ?? null).toEqual(
                new Uint8Array([1]),
              )
          } finally {
            releaseCheckpointRead?.()
            releaseTerminalDelivery.resolve()
            releaseBuilder.resolve()
            await queuedCrypto
            captureLive.mockRestore()
            captureCold.mockRestore()
            rawSeal.mockRestore()
            releaseControl.resolve()
            releaseFetch.resolve()
            releaseLedger.resolve()
            capture.mockRestore()
            captureHost.mockRestore()
            captureLane.mockRestore()
            captureMux.mockRestore()
            captureCheckpoint.mockRestore()
            restoreTimers?.()
            restoreNetwork?.()
            failing = false
            release.resolve()
            for (const completion of completions) completion.release.resolve()
            // A failed witness must also let an admitted retry reach its released completion gates.
            if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(60_000)
            vi.useRealTimers()
            stop.abort(new Error('Terminal witness ended'))
            await work?.catch(() => {})
            restoreCompletion?.()
            running?.owner.dispose()
            await running?.owner.drained()
            await fixture.close()
            reports.mockRestore()
          }
        },
      )

      test.each(['delete', 'Welcome-readmission', 'resync', 'successor'] as const)(
        'every retirement drains pending before transport clearing: %s',
        async (kind) => {
          const env = await setup()
          let work: Promise<unknown> | undefined
          try {
            const begin = await lifecycle(env, kind)
            await env.plant('source-work')
            let settled = false
            work = begin().finally(() => {
              settled = true
            })
            void work.catch(() => {})
            await vi.waitFor(() => expect(env.delivered).toEqual(['source-work']), {
              timeout: 2000,
            })
            expect(settled).toBe(false)
            expect(await env.pending()).toHaveLength(1)
            expect(await env.fixture.device.groups.load(env.key.groupID)).toMatchObject({
              activeIncarnation: 1,
            })
            env.release.resolve()
            await work
            expect(await env.pending()).toEqual([])
            expect(env.delivered).toEqual(['source-work'])
            expect(
              (await env.fixture.device.groups.load(env.key.groupID))?.activeIncarnation,
            ).not.toBe(1)
          } finally {
            env.release.resolve()
            await work?.catch(() => {})
            await env.fixture.close()
          }
        },
      )

      test('fixture recovery installation excludes checkpoint writes after its revision read', async () => {
        const env = await setup(false)
        const blocked = defer<void>()
        const release = defer<void>()
        const admitted = defer<void>()
        const finished = defer<void>()
        const groups = env.fixture.device.groups
        const revisions = new Map<string, number>()
        const initialLifetime = await groups.load(env.key.groupID)
        if (initialLifetime === null) throw new Error('Missing fixture lifetime')
        let latestRevision = initialLifetime.revision
        let installing = false
        let checkpointWriting = false
        let held = false
        let capturedRevision: number | undefined
        let fixtureMutationID: string | null | undefined
        let checkpointMutationID: string | null | undefined
        let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
        const observe = env.capability.observe(env.key.groupID, (proof) => {
          if (proof.lifetime !== null) {
            latestRevision = proof.lifetime.revision
            revisions.set(proof.mutationID, latestRevision)
            if (
              installing &&
              capturedRevision !== undefined &&
              proof.mutationID !== checkpointMutationID
            )
              fixtureMutationID ??= proof.mutationID
          }
        })
        const create = checkpoint.createRegistryCheckpointService
        const serviceSpy = vi
          .spyOn(checkpoint, 'createRegistryCheckpointService')
          .mockImplementation((registry, key) => {
            const service = create(registry, key)
            const update = service.updateRecords.bind(service)
            service.updateRecords = async (change) => {
              if (held || !change.put?.some((row) => row.kind === 'cursor')) return update(change)
              held = true
              blocked.resolve()
              await release.promise
              checkpointWriting = true
              const work = update(change)
              checkpointWriting = false
              try {
                await work
              } finally {
                finished.resolve()
              }
            }
            return service
          })
        const install = env.fixture.installRows.bind(env.fixture)
        const installSpy = vi.spyOn(env.fixture, 'installRows').mockImplementation(async (rows) => {
          installing = true
          try {
            await install(rows)
          } finally {
            installing = false
          }
        })
        const load = groups.load.bind(groups)
        const loadSpy = vi.spyOn(groups, 'load').mockImplementation(async (groupID) => {
          const lifetime = await load(groupID)
          if (installing && capturedRevision === undefined && lifetime !== null) {
            capturedRevision = lifetime.revision
            release.resolve()
            // A root read has released ownership, so force the competing proof before transition.
            await finished.promise
          }
          return lifetime
        })
        const run = env.capability.run.bind(env.capability)
        const runSpy = vi
          .spyOn(env.capability, 'run')
          .mockImplementation((request, prepare, work, effects) => {
            const result = run(request, prepare, work, effects)
            if (checkpointWriting) {
              checkpointMutationID = request.mutationID
              admitted.resolve()
            }
            return result
          })
        try {
          running = await startLeaseRotationPeer({
            mode,
            fixture: env.fixture,
            key: env.key,
            outbox: groups.ports(env.key).outbox,
          })
          await blocked.promise
          env.fixture.onPhase('work', async () => {
            if (!installing) throw new Error('Expected fixture installation entry')
            // Prepare has captured the last proven revision; ownership excludes competing proofs.
            capturedRevision = latestRevision
            release.resolve()
            await admitted.promise
          })
          const recovery = await env.fixture.confirmedRecovery(env.key, {
            confirm: true,
            format: 'legacy',
          })
          await finished.promise
          if (
            capturedRevision === undefined ||
            fixtureMutationID == null ||
            checkpointMutationID == null
          )
            throw new Error('Missing fixture/checkpoint revision evidence')
          expect(revisions.get(fixtureMutationID)).toBe(capturedRevision + 1)
          expect(revisions.get(checkpointMutationID)).toBe(capturedRevision + 2)
          expect((await groups.ports(env.key).control.load()).rejoin).toEqual(recovery.record)
        } finally {
          release.resolve()
          running?.owner.dispose()
          await running?.owner.drained()
          serviceSpy.mockRestore()
          installSpy.mockRestore()
          loadSpy.mockRestore()
          runSpy.mockRestore()
          observe()
          await env.fixture.close()
        }
      })

      test.each(['resync', 'delete'] as const)(
        'live handler drains unadmitted backlog without registry delivery: %s',
        { timeout: 180_000 },
        async (kind) => {
          const env = await setup(false)
          const release = defer<void>()
          const calls: Array<unknown> = []
          let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
          let work: Promise<unknown> | undefined
          let settled = false
          try {
            await env.plant('first')
            await env.plant('second')
            running = await startLeaseRotationPeer({
              mode,
              fixture: env.fixture,
              key: env.key,
              outbox: env.fixture.device.groups.ports(env.key).outbox,
              handler: async (event) => {
                calls.push(event.data)
                await release.promise
              },
            })
            await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 30_000 })
            expect(calls).toEqual([{ text: 'first' }])
            const begin = await lifecycle(env, kind)
            work = begin().then(() => {
              settled = true
            })
            void work.catch(() => {})
            await vi.waitFor(() => expect(running?.owner.status().kind).toBe('switch-blocked'), {
              timeout: 30_000,
            })
            expect(await env.pending()).toHaveLength(2)
            release.resolve()
            await vi.waitFor(() => expect(settled).toBe(true), { timeout: 30_000 })
            await work
            expect(calls).toEqual([{ text: 'first' }, { text: 'second' }])
            expect(await env.pending()).toEqual([])
            expect(running.owner.status().kind).not.toBe('switch-blocked')
          } finally {
            release.resolve()
            if (work !== undefined && !settled) {
              await env.capability.run(
                { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
                async (reads) => ({ expected: await reads.lifetime(), value: null }),
                async (stores) => {
                  await stores.incarnation(1).pending.complete(['first', 'second'])
                },
              )
            }
            await work?.catch(() => {})
            running?.owner.dispose()
            await running?.owner.drained()
            await env.fixture.close()
          }
        },
      )

      test.each(['delete', 'Welcome-readmission', 'resync', 'successor'] as const)(
        'new pending work found by lifecycle recheck causes another drain: %s',
        async (kind) => {
          const env = await setup()
          let work: Promise<unknown> | undefined
          try {
            const begin = await lifecycle(env, kind)
            env.release.resolve()
            const retirement = registryRetirement(env.fixture.registry)
            const original = retirement.drainOpened
            let injected = false
            const inject = vi.fn(async () => {
              if (!injected) {
                injected = true
                await env.plant('late-open')
              }
            })
            const stop = kind === 'resync' ? retirement.onPrepared(env.key, inject) : () => {}
            const drain = vi.spyOn(retirement, 'drainOpened').mockImplementation(async (key) => {
              await original(key)
              if (kind !== 'resync') await inject()
            })
            work = begin()
            await expect(work.then(() => 'completed')).resolves.toBe('completed')
            expect(injected).toBe(true)
            expect(env.delivered).toEqual(['late-open'])
            expect(
              kind === 'resync' ? inject.mock.calls.length : drain.mock.calls.length,
            ).toBeGreaterThanOrEqual(2)
            stop()
            expect(await env.pending()).toEqual([])
            drain.mockRestore()
          } finally {
            env.release.resolve()
            await work?.catch(() => {})
            await env.fixture.close()
          }
        },
      )

      test('three pending rechecks refuse deletion and release owner creation', async () => {
        const env = await setup()
        try {
          env.release.resolve()
          const retirement = registryRetirement(env.fixture.registry)
          const original = retirement.drainOpened
          let changes = 0
          const drain = vi.spyOn(retirement, 'drainOpened').mockImplementation(async (key) => {
            await original(key)
            changes++
            await env.plant(`late-${changes}`)
          })
          await expect(env.fixture.registry.delete(env.key)).rejects.toMatchObject({
            name: 'GroupControlUnsettledError',
            message: 'Group work changed during three deletion drains',
          })
          expect(changes).toBe(3)
          expect(await env.pending()).toHaveLength(1)
          drain.mockRestore()
          expect((await env.fixture.registry.access(env.key.groupID)).key).toEqual(env.key)
        } finally {
          env.release.resolve()
          await env.fixture.close()
        }
      })

      test('switch revalidates a proven administrative version after publication drainage', async () => {
        const env = await setup()
        try {
          await env.fixture.registry.access(env.key.groupID)
          const outbox = env.fixture.device.groups.ports(env.key).outbox
          await outbox.put({
            seq: 13,
            protocol: 'chat',
            prc: 'posted',
            data: encodeEventFrame({ prc: 'posted', data: { text: 'certified' } }),
            status: 'accepted',
            lastAttempt: {
              incarnation: 1,
              epoch: 0,
              segment: 0,
              floor: null,
              attempts: 1,
              publishID: 'source-attempt',
              topicID: 'source-topic',
            },
          })
          const state = await env.fixture.device.groups.loadState(env.key)
          if (state === null || state.deleted) throw new Error('Missing source')
          expect(
            await outbox.recordSettlement(
              13,
              {
                attemptID: 'source-attempt',
                topicID: 'source-topic',
                sequenceID: '42',
                outcome: 'published',
              },
              {
                identity: {
                  ...env.key,
                  epoch: state.epoch,
                  authenticator: state.epochAuthenticator,
                },
                stateVersion: state.version,
                attemptID: 'source-attempt',
              },
            ),
          ).toEqual({ recorded: true })
          const begin = await lifecycle(env, 'resync')
          await expect(begin()).resolves.toEqual({ ...env.key, incarnation: 2 })
          expect(await outbox.loadSettlement(13)).toBeNull()
          expect(await outbox.events()).toContainEqual(
            expect.objectContaining({
              kind: 'published',
              occurrence: { incarnation: 1, segment: 0, topicID: 'source-topic', position: '42' },
            }),
          )
          expect(env.delivered).toEqual([])
        } finally {
          env.release.resolve()
          await env.fixture.close()
        }
      })

      test('old completion cannot write the new incarnation cursor', async () => {
        const env = await setup()
        try {
          const readmit = await lifecycle(env, 'Welcome-readmission')
          await readmit()
          const key = { ...env.key, incarnation: 2 }
          const record = {
            frame: {
              ...key,
              id: 'active-work',
              protocol: 'chat',
              procedure: 'posted',
              topicID: 'new-topic',
              segment: 2,
              position: '1',
            },
            payload: encodeEventFrame({ prc: 'posted', data: { text: 'active' } }),
            senderDID: randomIdentity().id,
            epoch: 2,
            idempotencyKey: 'active',
          }
          await env.capability.run(
            { groupID: key.groupID, mutationID: crypto.randomUUID() },
            async (reads) => ({ expected: await reads.lifetime(), value: null }),
            async (stores) => {
              await stores.incarnation(2).pending.put([record])
              await stores.incarnation(2).cursor.save('new-topic', '0')
            },
          )
          const before = await env.fixture.inspectRows()
          await createHandlerCompletion({
            persistence: env.fixture.device.groups,
            key: env.key,
          }).complete(['active-work'])
          expect(await env.fixture.inspectRows()).toEqual(before)
          env.release.resolve()
          await expect(env.fixture.registry.delete(env.key)).rejects.toMatchObject({
            name: 'DisplacedGroupHandleError',
          })
          expect(env.delivered).toEqual([])
          expect(await env.fixture.inspectRows()).toEqual(before)
          expect(await env.capability.read(key.groupID, (reads) => reads.pendingFrames(2))).toEqual(
            [record],
          )
        } finally {
          env.release.resolve()
          await env.fixture.close()
        }
      })

      test('terminal reconstruction drains before clearing', async () => {
        const env = await setup()
        let reopened: Awaited<ReturnType<typeof env.fixture.reopen>> | undefined
        let work: Promise<void> | undefined
        try {
          await env.plant('terminal-open')
          const state = await env.fixture.device.groups.loadState(env.key)
          if (state === null || state.deleted) throw new Error('Missing source')
          await env.fixture.installRows({
            key: env.key,
            state: { ...state, version: state.version + 1, terminal: true, state: null },
          })
          const control = await env.fixture.device.groups.ports(env.key).control.load()
          reopened = await env.fixture.reopen()
          const restores = reopened.restores()
          work = reopened.registry.delete(env.key)
          await env.entered.promise
          expect(reopened.restores()).toBe(restores)
          expect(await reopened.device.groups.load(env.key.groupID)).toMatchObject({
            activeIncarnation: 1,
          })
          env.release.resolve()
          await work
          expect(env.delivered).toEqual(['terminal-open'])
          expect(await reopened.device.groups.ports(env.key).control.load()).toEqual(control)
        } finally {
          env.release.resolve()
          await work?.catch(() => {})
          await (reopened ?? env.fixture).close()
        }
      })

      test('delivery can seed a different group without joining its own retirement', async () => {
        const env = await setup()
        try {
          const groupID = `${env.key.groupID}-other`
          const candidate = await env.fixture.makeHandle(0, groupID)
          const source = await env.fixture.device.groups.load(env.key.groupID)
          await runOpenedDelivery(env.context, { key: env.key }, async () => {
            await Promise.resolve()
            expect(await env.fixture.registry.seed(candidate, { packageUse: null })).toEqual({
              groupID,
              incarnation: 1,
            })
          })
          expect(await env.fixture.device.groups.load(env.key.groupID)).toEqual(source)
        } finally {
          env.release.resolve()
          await env.fixture.close()
        }
      })

      test.each(['retire', 'switch', 'readmit', 'delete', 'successor'] as const)(
        'handler lifecycle reentry refuses instead of self-waiting: %s',
        async (kind) => {
          const env = await setup()
          try {
            const candidate = await env.fixture.makeHandle(2)
            const before = await env.fixture.inspectRows()
            const begin = vi.spyOn(registryRetirement(env.fixture.registry), 'beginRetirement')
            let result: unknown
            await runOpenedDelivery(env.context, { key: env.key }, async () => {
              await Promise.resolve()
              try {
                if (kind === 'retire')
                  registryRetirement(env.fixture.registry).beginRetirement(env.key)
                else if (kind === 'delete') await env.fixture.registry.delete(env.key)
                else if (kind === 'readmit')
                  await env.fixture.registry.seed(candidate, { replace: true, packageUse: null })
                else if (kind === 'successor')
                  await retireToSuccessor({
                    registry: env.fixture.registry,
                    persistence: env.fixture.device.groups,
                    source: env.key,
                    successor: { groupID: 'other', incarnation: 1 },
                  })
                else
                  await switchRecovery(env.fixture.registry, candidate, {
                    source: await env.fixture.registry.recoverySource(env.key.groupID),
                    rejoinID: 'absent',
                    proof: {
                      targetID: 'hub',
                      topicID: 'commits',
                      groupInfoEpoch: 2,
                      captureHead: null,
                      position: asLogPosition('1'),
                      payloadDigest: 'digest',
                      verdict: new Uint8Array(),
                    },
                    write: {
                      mutationID: 'forbidden',
                      source: { rejoinID: 'absent' },
                      destination: {
                        control: { cursor: { position: asLogPosition('1'), epoch: 2 } },
                      },
                    },
                  })
              } catch (error) {
                result = error
              }
            })
            expect(result).toBeInstanceOf(OpenedDeliveryReentryError)
            if (kind === 'delete') expect(begin).not.toHaveBeenCalled()
            expect(await env.fixture.inspectRows()).toEqual(before)
          } finally {
            env.release.resolve()
            await env.fixture.close()
          }
        },
      )

      async function liveRetirement(advance: boolean) {
        const env = await setup()
        const release = defer<void>()
        const entered = defer<void>()
        let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
        let work: Promise<unknown> | undefined
        try {
          await env.plant('live')
          const access = await env.fixture.registry.access(env.key.groupID)
          const binding = openedDeliveryBinding(access.pending)
          if (binding === undefined) throw new Error('Missing opened binding')
          if (!binding.completion) throw new Error('Missing canonical completion')
          const canonicalCompletion = vi.spyOn(binding.completion, 'complete')
          const attach = binding.attach
          const handedOff = vi.fn()
          // Instrument the facade without mutating the immutable generation binding.
          bindOpenedDelivery(access.pending, {
            ...binding,
            attach: (context, source) =>
              attach(context, {
                ...source,
                handoff: () => {
                  handedOff()
                  return source.handoff()
                },
              }),
          })
          let calls = 0
          running = await startLeaseRotationPeer({
            mode,
            fixture: env.fixture,
            key: env.key,
            outbox: env.fixture.device.groups.ports(env.key).outbox,
            handler: async () => {
              calls++
              entered.resolve()
              await release.promise
            },
          })
          await entered.promise
          let settled = false
          if (advance) vi.useFakeTimers()
          const retirement = registryRetirement(env.fixture.registry)
          const begin = retirement.beginRetirement
          const fenced = defer<void>()
          vi.spyOn(retirement, 'beginRetirement').mockImplementation((key) => {
            const attempt = begin(key)
            fenced.resolve()
            expect(handedOff).toHaveBeenCalledTimes(1)
            return attempt
          })
          if (advance) {
            const attempt = retirement.beginRetirement(env.key)
            work = attempt.drain().then(() => {
              settled = true
              attempt.settle('rolled-back')
            })
          } else {
            work = env.fixture.registry.delete(env.key).then(() => {
              settled = true
            })
          }
          void work.catch(() => {})
          await fenced.promise
          await expect(access.pending.complete('live')).rejects.toMatchObject({
            name: 'RegistryRetiringError',
          })
          expect(settled).toBe(false)
          if (advance) {
            await vi.advanceTimersByTimeAsync(6000)
            expect(settled).toBe(false)
            expect(await env.pending()).toHaveLength(1)
            expect(await env.fixture.device.groups.load(env.key.groupID)).toMatchObject({
              activeIncarnation: 1,
            })
            expect(await env.capability.read(env.key.groupID, (reads) => reads.events(1))).toEqual(
              [],
            )
            expect(running.owner.status()).toEqual({
              kind: 'switch-blocked',
              key: env.key,
              reason: 'opened-records',
              pending: 1,
            })
            vi.useRealTimers()
          }
          release.resolve()
          await expect(work).resolves.toBeUndefined()
          expect(canonicalCompletion).toHaveBeenCalledExactlyOnceWith(['live'])
          expect(binding.delivery?.owner.status('live')?.lifecycle).toMatchObject({
            kind: 'settled',
            outcome: 'delivered',
          })
          expect(calls).toBe(1)
          expect(env.delivered).toEqual([])
          expect(await env.pending()).toEqual([])
        } finally {
          release.resolve()
          env.release.resolve()
          await work?.catch(() => {})
          vi.restoreAllMocks()
          running?.owner.dispose()
          await running?.owner.drained()
          await env.fixture.close()
          vi.useRealTimers()
        }
      }
      test('retirement hands suspended live delivery to exact-key completion', () =>
        liveRetirement(false))
      test('timeout never erases opened records or certifies retirement', () =>
        liveRetirement(true))
    })
  }
}

import { encodeEventFrame } from '@kumiai/broadcast'
import {
  appBatch,
  appFrameIdempotencyKey,
  asLogPosition,
  type BatchKind,
  bindAppCompletionCoverage,
  bindControlBatch,
  bindDurableClock,
  type ControlBatchBinding,
  commitTopic,
  controlBatch,
  DeliveryAttemptStopped,
  durableClockOf,
  encodeAppAAD,
  encodeCommitFrame,
  encodeHandshakeFrame,
  frameID,
  type GroupProcedureHandlers,
  HANDSHAKE_KIND,
  type LogHub,
  openedDeliveryBinding,
  protocolTopic,
  type StrandObservation,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, wireformats } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import type * as appLaneTypes from '../../rpc/lib/app-lane.js'
import type * as bufferedControlTypes from '../../rpc/lib/buffered-control.js'
import type { BufferedControlIntake } from '../../rpc/lib/buffered-control.js'
import { createRegistryAppPublication } from '../src/app-publication.js'
import { finaliseAppSettlements } from '../src/app-settlement.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import { physicalRecordKey } from '../src/persistence-codec.js'
import type { MemoryTransaction } from '../src/persistence-types.js'
import { registryControlBatch } from '../src/registry/control-batch.js'
import { registryLiveSend } from '../src/registry/live-send.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { orderedCoverage } from './fixtures/handler-completion.js'
import {
  createAsyncLocalOwnershipContext,
  openedDeliveryContext,
} from './fixtures/ownership-context.js'
import { registryFixtureObserveRestoredControl } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { requireValue } from './fixtures/require-value.js'
import { writeSideRow } from './fixtures/storage-persistence.js'
import { createVersionedGroupPeerWithControlWalk as createGroupPeerWithControlWalk } from './fixtures/versioned-peer.js'

const protocol = { posted: { type: 'event', retain: 'log', data: { type: 'object' } } } as const
const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }

type Mode = 'real-mls' | 'double'
type CryptoGroup = Awaited<ReturnType<typeof createRegistryCryptoGroup>>
async function setup(
  mode: Mode,
  handler: GroupProcedureHandlers<typeof protocol, MemoryTransaction>['posted'],
  names = ['chat'],
  existingGroup?: CryptoGroup,
  retained?: Map<string, Array<{ sequenceID: string; payload: Uint8Array }>>,
  recordControl = false,
  startupControl = false,
  onStrand?: (notice: StrandObservation) => void,
) {
  const group =
    existingGroup ??
    (await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    }))
  const f = group.fixture()
  const key = group.key
  const access = group.access()
  const groupCrypto = group.receiver()
  const hub = new FakeHub()
  const messages = retained ?? new Map<string, Array<{ sequenceID: string; payload: Uint8Array }>>()
  const fetch = vi
    .spyOn(hub, 'fetchTopic')
    .mockImplementation(async ({ topicID, after, limit }) => {
      const all = messages.get(topicID) ?? []
      return {
        messages: all
          .filter((frame) => after == null || frame.sequenceID > after)
          .slice(0, limit)
          .map((frame) => ({ ...frame, topicID, senderDID: group.sender.identity.id })),
        head: all.at(-1)?.sequenceID ?? null,
        oldest: all[0]?.sequenceID ?? null,
        gap: false,
      }
    })
  const ports = f.device.groups.ports(key)
  const completion = createHandlerCompletion({ persistence: f.device.groups, key })
  const completed = vi.spyOn(completion, 'complete')
  const unwrap = vi.spyOn(groupCrypto, 'unwrap')
  const mls = await createRegistryGroupMLS({
    registry: f.registry,
    key,
    recovery: f.environment,
    target: { targetID: 'batch-hub', topicID: 'batch-commits' },
    identity: f.identity,
    entrySlot: createLedgerEntrySlot(),
  })
  const controlTopicID = commitTopic(await mls.exportRecoverySecret())
  const scheduler = appBatch(groupCrypto)?.scheduler
  const selectedControl = vi.fn()
  const recording: ControlBatchBinding = {
    key,
    run: (input) => {
      if (scheduler === undefined) throw new Error('Missing scheduler')
      return scheduler.schedule({
        ...input,
        kind: 'control',
        run: async () => {
          selectedControl()
          throw new Error('Control preparation is outside the readiness checkpoint')
        },
      })
    },
  }
  const actual = controlBatch(mls)
  const controlReady = vi.spyOn(actual ?? recording, 'run')
  if (recordControl) {
    if (actual === undefined) bindControlBatch(mls, recording)
    else controlReady.mockImplementation(recording.run)
  }
  if (startupControl)
    messages.set(controlTopicID, [{ sequenceID: '10', payload: new Uint8Array([255]) }])
  const { peer, controlWalk } = createGroupPeerWithControlWalk({
    sourceWire: await f.registry.sourceWire(key),
    hub,
    onStrand,
    recovery: { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 0 },
    crypto: groupCrypto,
    completion,
    openedDeliveryContext,
    mls,
    control: ports.control,
    anchorStore: ports.anchor,
    appCursorStore: ports.cursor,
    appOutbox: ports.outbox,
    appPublication: createRegistryAppPublication(access),
    appOutboxLimit: 16,
    localDID: f.identity.id,
    protocols: Object.fromEntries(names.map((name) => [name, protocol])),
    handlers: Object.fromEntries(names.map((name) => [name, { posted: handler }])),
    readEvidence: () => f.device.groups.readEvidence(key),
    validation: createControlValidationPort({
      access,
      identity: f.identity,
      options: f.environment.options,
      restoreCandidate: async () => {
        throw new Error('No own build')
      },
    }),
    prepareBuild: bindDurableClock(Reflect.get(access, durableClockOf), async () => {
      throw new Error('No own build')
    }),
    adopt: bindDurableClock(Reflect.get(access, durableClockOf), async () => {
      throw new Error('No own adoption')
    }),
    deliverWelcome: async () => {},
  })
  await peer.replay()
  const anchor = await ports.anchor.load()
  if (anchor === null) throw new Error('Missing anchor')
  peer.retryAppDelivery()
  await vi.waitFor(() => {
    for (const name of names) {
      const topic = protocolTopic({
        secret: anchor.anchor.secret,
        epoch: anchor.anchor.epoch,
        protocol: name,
      })
      expect(fetch.mock.calls.some(([request]) => request.topicID === topic)).toBe(true)
    }
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await scheduler?.schedule({
    source: 'startup-app-pull-settled',
    kind: 'accounting',
    run: async () => {},
  })
  const topicID = protocolTopic({
    secret: anchor.anchor.secret,
    epoch: anchor.anchor.epoch,
    protocol: 'chat',
  })
  const seal = async (position: string, data = {}) => {
    const payload = await group.sender.handle.encrypt({
      plaintext: encodeEventFrame({ prc: 'posted', data }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    return { sequenceID: position, payload }
  }
  return {
    group,
    hub,
    mls,
    controlReady,
    controlTopicID,
    selectedControl,
    f,
    key,
    peer,
    controlWalk,
    ports,
    completion,
    completed,
    groupCrypto,
    unwrap,
    messages,
    fetch,
    topicID,
    seal,
    async close() {
      await peer.dispose()
      try {
        await peer.drained()
      } finally {
        await group.close()
      }
    },
  }
}

for (const mode of ['real-mls', 'double'] as const)
  describe(`retained batches / ${mode}`, () => {
    test.each(['default', 'transactional'] as const)(
      'own disposal during completion apply is clean and reopens exactly once / %s',
      async (policy) => {
        let committed = 0
        const handler =
          policy === 'transactional'
            ? {
                mode: 'transactional' as const,
                handle: async ({ tx }: { tx: MemoryTransaction }) => {
                  await writeSideRow(tx, 'mid-apply-delivery', new Uint8Array([1]))
                  tx.onCommit(() => {
                    committed++
                  })
                },
              }
            : async () => {
                committed++
              }
        const s = await setup(mode, handler)
        const entered = defer<void>()
        const release = defer<void>()
        let held = false
        try {
          const capability = entryCapability(s.f.device.groups)
          if (!capability || !s.groupCrypto.pending) throw new Error('Missing completion entry')
          const binding = openedDeliveryBinding(s.groupCrypto.pending)
          if (!binding?.delivery) throw new Error('Missing delivery owner')
          const failures: Array<unknown> = []
          const subscription = binding.delivery.owner.subscribe((event) => {
            if (event.failure !== null) failures.push(event.failure)
          })
          const run = capability.run.bind(capability)
          vi.spyOn(capability, 'run').mockImplementation((request, prepare, work, effects) =>
            run(request, prepare, work, async (stores, prepared, result) =>
              effects?.(
                {
                  ...stores,
                  incarnation(incarnation) {
                    const rows = stores.incarnation(incarnation)
                    return {
                      ...rows,
                      pending: {
                        ...rows.pending,
                        async complete(ids) {
                          await rows.pending.complete(ids)
                          if (!held && ids.length > 0) {
                            held = true
                            entered.resolve()
                            await release.promise
                          }
                        },
                      },
                    }
                  },
                },
                prepared,
                result,
              ),
            ),
          )
          s.messages.set(s.topicID, [await s.seal('1')])
          s.peer.retryAppDelivery()
          await entered.promise
          const closing = (async () => {
            await s.peer.dispose()
            await s.peer.drained()
          })()
          const outcome = closing.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          release.resolve()
          expect(await outcome, 'own disposal must resolve after mid-apply withdrawal').toEqual({
            ok: true,
          })
          expect(failures, 'own disposal must not record a drain failure').toEqual([])
          expect(binding.delivery.owner.failure()).toBeNull()
          expect(committed).toBe(policy === 'transactional' ? 0 : 1)
          expect(await s.group.access().pending.list()).toHaveLength(
            policy === 'transactional' ? 1 : 0,
          )
          subscription.unsubscribe()
          await s.group.reopen()
          const reopened = await setup(mode, handler, ['chat'], s.group, s.messages)
          try {
            await vi.waitFor(() =>
              expect(committed, 'exactly one committed delivery after reopen').toBe(1),
            )
            await reopened.peer.prepareOpenedDrain()
            expect(await reopened.group.access().pending.list()).toEqual([])
            await vi.waitFor(async () =>
              expect(await reopened.ports.cursor.load(s.topicID)).toBe('1'),
            )
            reopened.peer.retryAppDelivery()
            await reopened.peer.prepareOpenedDrain()
            expect(committed).toBe(1)
          } finally {
            await reopened.peer.dispose()
            await reopened.peer.drained()
          }
        } finally {
          release.resolve()
          await s.close().catch(() => {})
        }
      },
    )
    test('live admitted source keeps mid-apply coverage loss as a failure and commits once on retry', async () => {
      const laneModule = (await import(
        new URL('../../rpc/lib/app-lane.js', import.meta.url).href
      )) as typeof appLaneTypes
      let captured: appLaneTypes.AppLane | undefined
      const createLane = laneModule.createAppLane
      const capture = vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) => {
        captured = createLane(params)
        return captured
      })
      let committed = 0
      const s = await setup(mode, {
        mode: 'transactional',
        handle: async ({ tx }) => {
          await writeSideRow(tx, 'live-withdrawal-effect', new Uint8Array([1]))
          tx.onCommit(() => {
            committed++
          })
        },
      })
      capture.mockRestore()
      const lane = captured
      const entered = defer<void>()
      const release = defer<void>()
      let held = false
      try {
        if (!lane || !s.groupCrypto.pending) throw new Error('Missing live lane')
        const binding = openedDeliveryBinding(s.groupCrypto.pending)
        if (!binding?.delivery) throw new Error('Missing adapter owner')
        const failures: Array<unknown> = []
        const observe = binding.delivery.owner.subscribe((event) => {
          if (event.failure) failures.push(event.failure.error)
        })
        const capability = requireValue(entryCapability(s.f.device.groups))
        const run = capability.run.bind(capability)
        vi.spyOn(capability, 'run').mockImplementation((request, prepare, work, effects) =>
          run(
            request,
            prepare,
            work,
            (stores, prepared, result) =>
              effects?.(
                {
                  ...stores,
                  incarnation(incarnation) {
                    const rows = stores.incarnation(incarnation)
                    return {
                      ...rows,
                      pending: {
                        ...rows.pending,
                        async complete(ids) {
                          await rows.pending.complete(ids)
                          if (!held && ids.length > 0) {
                            held = true
                            entered.resolve()
                            await release.promise
                          }
                        },
                      },
                    }
                  },
                },
                prepared,
                result,
              ) ?? Promise.resolve(),
          ),
        )
        s.messages.set(s.topicID, [await s.seal('1')])
        s.peer.retryAppDelivery()
        await entered.promise
        vi.useFakeTimers()
        lane.reset()
        release.resolve()
        await vi.waitFor(() =>
          expect(failures, 'live coverage withdrawal must record a failure').toHaveLength(1),
        )
        expect(failures[0]).toMatchObject({
          name: 'GroupStateConflictError',
          message: 'Coverage changed during completion effects',
        })
        expect(binding.delivery.owner.failure()?.error).toBe(failures[0])
        expect(committed, 'withdrawn transactional effects must roll back').toBe(0)
        expect(
          Object.values(await s.f.inspectRows()).some((rows) => rows.has('live-withdrawal-effect')),
        ).toBe(false)
        expect(await s.group.access().pending.list()).toHaveLength(1)
        s.peer.retryAppDelivery()
        await vi.waitFor(() =>
          expect(committed, 'retry must commit the transactional effect once').toBe(1),
        )
        await s.peer.prepareOpenedDrain()
        expect(await s.group.access().pending.list()).toEqual([])
        expect(binding.delivery.owner.failure()).toBeNull()
        s.peer.retryAppDelivery()
        await s.peer.prepareOpenedDrain()
        expect(committed).toBe(1)
        observe.unsubscribe()
      } finally {
        release.resolve()
        vi.useRealTimers()
        capture.mockRestore()
        await s.close()
      }
    })

    test('explicit buffered prefix reconciliation waits for selected proof', async () => {
      const s = await setup(mode, async () => {})
      try {
        expect((await s.controlWalk.reconcileCommitPrefix()).kind).toBe('complete')
        const topicID = s.controlTopicID
        const epoch = s.group.access().epoch()
        const commit = await s.group.prepareCommit()
        s.messages.set(topicID, [
          {
            sequenceID: '10',
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
            }),
          },
        ])
        const prefix = await s.controlWalk.reconcileCommitPrefix()
        expect(prefix.kind).toBe('complete')
        expect(s.group.access().epoch()).toBe(epoch + 1)
        expect(s.controlWalk.head()).toBe('10')
        expect((await s.ports.control.load()).cursor?.position).toBe('10')
      } finally {
        await s.close()
      }
    })
    test.each([false, true])(
      'withheld topic fetch cannot block already-ready peer sources (damaged=%s)',
      async (damaged) => {
        const handlerRelease = defer<void>()
        const s = await setup(mode, async () => handlerRelease.promise, ['A', 'B'])
        const fetchRelease = defer<void>()
        let withheld = false
        try {
          const anchor = requireValue(await s.ports.anchor.load()).anchor
          const [a, b] = ['A', 'B'].map((name) =>
            protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: name }),
          )
          if (a === undefined || b === undefined) throw new Error('Missing topics')
          s.messages.set(b, [
            {
              sequenceID: '01',
              payload: await s.group.sender.handle.encrypt({
                plaintext: encodeEventFrame({ prc: 'posted' }),
                aad: encodeAppAAD({ topicID: b, intent: 'log' }),
              }),
            },
          ])
          s.messages.set(a, [
            {
              sequenceID: '01',
              payload: damaged
                ? new Uint8Array([255])
                : await s.group.sender.handle.encrypt({
                    plaintext: encodeEventFrame({ prc: 'posted' }),
                    aad: encodeAppAAD({ topicID: a, intent: 'log' }),
                  }),
            },
          ])
          const fetch = requireValue(s.fetch.getMockImplementation())
          s.fetch.mockImplementation(async (input) => {
            if (input.topicID === a) {
              withheld = true
              await fetchRelease.promise
            }
            return fetch(input)
          })
          const topic = s.controlTopicID
          const before = s.group.access().epoch()
          const commit = await s.group.prepareCommit()
          s.peer.retryAppDelivery()
          s.messages.set(topic, [
            {
              sequenceID: '10',
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.commit,
                payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
              }),
            },
          ])
          await s.hub.publish({
            topicID: topic,
            senderDID: s.group.sender.identity.id,
            payload: new Uint8Array([255]),
            retain: 'log',
          })
          await vi.waitFor(
            async () => {
              expect(withheld).toBe(true)
              expect(s.group.access().epoch()).toBe(before + 1)
              expect(
                (await s.group.access().pending.list()).some((row) => row.frame.topicID === b),
              ).toBe(true)
              expect((await s.ports.control.load()).controlHold).toBeNull()
            },
            { timeout: 25_000, message: 'withheld fetch leaves ready peer sources unblocked' },
          )
        } finally {
          fetchRelease.resolve()
          handlerRelease.resolve()
          await s.close()
        }
      },
    )
    test('control prerequisites never hold a selected turn across network work', async () => {
      const s = await setup(mode, async () => {}, ['B'])
      const held = defer<void>()
      const network = defer<void>()
      const networkEntered = defer<void>()
      const bFetchEntered = defer<void>()
      const bFetchReleased = defer<void>()
      let networkStarted = false
      let bProven = false
      try {
        const scheduler = requireValue(appBatch(s.groupCrypto)).scheduler
        const binding = requireValue(appBatch(s.groupCrypto))
        const openReady = binding.openReady.bind(binding)
        vi.spyOn(binding, 'openReady').mockImplementation(async (...args) => {
          const result = await openReady(...args)
          bProven ||= result.results.some(
            (opened) => opened.kind === 'opened' && opened.record.frame.protocol === 'B',
          )
          return result
        })
        const started = defer<void>()
        const turn = scheduler.schedule({
          source: 'held',
          kind: 'open',
          run: async () => {
            started.resolve()
            await held.promise
          },
        })
        await started.promise
        const anchor = requireValue(await s.ports.anchor.load()).anchor
        const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'B' })
        const fetch = s.fetch.getMockImplementation()
        if (fetch === undefined) throw new Error('Missing fetch')
        s.fetch.mockImplementation(async (input) => {
          if (input.topicID === topicID) {
            bFetchEntered.resolve()
            await bFetchReleased.promise
          }
          return fetch(input)
        })
        s.messages.set(topicID, [
          {
            sequenceID: '01',
            payload: await s.group.sender.handle.encrypt({
              plaintext: encodeEventFrame({ prc: 'posted' }),
              aad: encodeAppAAD({ topicID, intent: 'log' }),
            }),
          },
        ])
        registryFixtureObserveRestoredControl(s.f, (handle) => {
          vi.spyOn(handle, 'isLedgerComplete').mockResolvedValue(false)
        })
        const publish = s.hub.publish.bind(s.hub)
        vi.spyOn(s.hub, 'publish').mockImplementation(async (input) => {
          if (input.payload[3] === HANDSHAKE_KIND.ledgerRequest) {
            networkStarted = true
            networkEntered.resolve()
            await network.promise
          }
          return publish(input)
        })
        const controlTopic = s.controlTopicID
        s.messages.set(controlTopic, [{ sequenceID: '10', payload: new Uint8Array([255]) }])
        await s.hub.publish({
          topicID: controlTopic,
          payload: new Uint8Array([0]),
          senderDID: s.group.sender.identity.id,
          retain: 'log',
        })
        s.peer.retryAppDelivery()
        for (let i = 0; i < 80; i++) await Promise.resolve()
        const before = await s.ports.control.load()
        held.resolve()
        await turn
        await networkEntered.promise
        await bFetchEntered.promise
        // Reproduce a fetch that becomes ready after the old fixed microtask wait.
        setTimeout(() => bFetchReleased.resolve(), 0)
        await vi.waitFor(
          () => expect(bProven, 'B completes while ledger network is blocked').toBe(true),
          { timeout: 2000 },
        )
        expect(networkStarted).toBe(true)
        expect(await s.ports.control.load()).toEqual(before)
        expect(s.controlReady).toHaveBeenCalledOnce()
      } finally {
        held.resolve()
        bFetchReleased.resolve()
        network.resolve()
        await s.close()
      }
    })
    for (const accounting of ['ordinary', 'own', 'fallback-supplied', 'fallback-absent'] as const)
      test(
        accounting === 'ordinary'
          ? 'one peer advertises buffered B before replenishing A'
          : accounting === 'own'
            ? 'own accounting cannot bypass buffered control and B'
            : `accounting fallback retains arbitration and cancellation (${accounting})`,
        async () => {
          const releases: Array<() => void> = []
          let proofObserved: (() => void) | undefined
          const fallback = accounting.startsWith('fallback')
          const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
            backgroundMaintenance: 'gated',
            ownershipContext:
              accounting !== 'fallback-absent' ? createAsyncLocalOwnershipContext() : undefined,
            beforeRegistry: fallback
              ? (capability) => {
                  const observe = capability.observe.bind(capability)
                  vi.spyOn(capability, 'observe').mockImplementation(
                    (groupID, onProof, afterRelease, prepare) =>
                      observe(
                        groupID,
                        (observation) => {
                          onProof(observation)
                          proofObserved?.()
                          releases.push(() => afterRelease?.(observation))
                        },
                        undefined,
                        prepare,
                      ),
                  )
                }
              : undefined,
          })
          const s = await setup(mode, async () => {}, ['A', 'B'], group)
          const release = defer<void>()
          const entered = defer<void>()
          const postRelease = defer<void>()
          const aProof = defer<void>()
          let proofReturned = false
          try {
            const binding = controlBatch(s.mls)
            expect(binding).toBeDefined()
            const batch = appBatch(s.groupCrypto)
            if (batch === undefined) throw new Error('Missing app batch')
            const selected: Array<string> = []
            const entries: Array<string> = []
            let selectedSource = ''
            const schedule = batch.scheduler.schedule.bind(batch.scheduler)
            const anchor = requireValue(await s.ports.anchor.load()).anchor
            const topics = ['A', 'B'].map((name) =>
              protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: name }),
            )
            // Source IDs use topic IDs, which are opaque hashes.
            const names = new Map(topics.map((topic, index) => [topic, index === 0 ? 'A' : 'B']))
            selected.length = 0
            vi.spyOn(batch.scheduler, 'schedule').mockImplementation((work) =>
              schedule({
                ...work,
                run: async (budget) => {
                  selectedSource =
                    work.kind === 'control'
                      ? 'control'
                      : work.kind === 'accounting'
                        ? 'Read'
                        : ([...names].find(([topic]) => work.source.includes(topic))?.[1] ??
                          work.kind)
                  selected.push(selectedSource)
                  const source = selectedSource
                  const value = await work.run(budget)
                  if (source === 'A' && fallback) {
                    proofReturned = true
                    await postRelease.promise
                  }
                  return value
                },
              }),
            )
            for (const topicID of topics) {
              const payload = await s.group.sender.handle.encrypt({
                plaintext: encodeEventFrame({ prc: 'posted' }),
                aad: encodeAppAAD({ topicID, intent: 'log' }),
              })
              s.messages.set(topicID, [{ sequenceID: '01', payload }])
            }
            let stages = 0
            s.group.observeStage(async () => {
              if (++stages === 1) {
                entered.resolve()
                await release.promise
              }
            })
            const before = s.group.access().epoch()
            const topic = s.controlTopicID
            const commit = await s.group.prepareCommit()
            proofObserved = aProof.resolve
            const cap = requireValue(entryCapability(s.f.device.groups))
            const originalRun = cap.run.bind(cap)
            vi.spyOn(cap, 'run').mockImplementation((...args) => {
              entries.push(selectedSource)
              return originalRun(...args)
            })
            const originalRead = cap.read.bind(cap)
            const reads = vi.spyOn(cap, 'read').mockImplementation((...args) => {
              entries.push('Read')
              return originalRead(...args)
            })
            s.peer.retryAppDelivery()
            await entered.promise
            s.messages.set(topic, [
              {
                sequenceID: '10',
                payload: encodeHandshakeFrame({
                  kind: HANDSHAKE_KIND.commit,
                  payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
                }),
              },
            ])
            await s.hub.publish({
              topicID: topic,
              payload: new Uint8Array([255]),
              senderDID: s.group.sender.identity.id,
              retain: 'log',
            })
            for (let i = 0; i < 80; i++) await Promise.resolve()
            expect(s.controlReady).toHaveBeenCalledOnce()
            expect(reads).not.toHaveBeenCalled()
            release.resolve()
            if (fallback) {
              await aProof.promise
              for (let index = 0; index < 300; index++) await Promise.resolve()
              expect(proofReturned).toBe(true)
              await new Promise((resolve) => setTimeout(resolve, 0))
              expect(reads).not.toHaveBeenCalled()
              expect(entries).toEqual(['A'])
              postRelease.resolve()
            }
            await Promise.all(s.controlReady.mock.results.map((result) => result.value))
            await vi.waitFor(() => expect(s.group.access().epoch()).toBe(before + 1))
            await vi.waitFor(() => expect(stages).toBe(2))
            expect(selected.slice(0, 3)).toEqual(['A', 'control', 'B'])
            expect(entries.slice(0, 3)).toEqual(['A', 'control', 'B'])
            await requireValue(registryLiveSend.get(s.group.access())).accounting()
            const beforeLate = selected.filter((source) => source === 'Read').length
            for (const start of releases.splice(0)) start()
            await new Promise((resolve) => setTimeout(resolve, 0))
            expect(selected.filter((source) => source === 'Read').length).toBe(beforeLate)
            expect((await s.ports.control.load()).cursor).toMatchObject({
              epoch: before + 1,
              position: '10',
            })
          } finally {
            release.resolve()
            postRelease.resolve()
            for (const start of releases) start()
            registryLiveSend.get(s.group.access())?.cancel(new Error('Witness finished'))
            await s.close()
          }
        },
      )
    test('selected control performs all local prerequisites in its entry', async () => {
      const s = await setup(mode, () => {})
      const roots = [
        vi.spyOn(s.mls, 'readEpoch'),
        vi.spyOn(s.mls, 'readCommitHeader'),
        vi.spyOn(s.mls, 'isLedgerComplete'),
        vi.spyOn(s.mls, 'rosterEntries'),
        vi.spyOn(s.groupCrypto, 'openEntries'),
        vi.spyOn(s.ports.control, 'load'),
        vi.spyOn(s.ports.anchor, 'load'),
      ]
      for (const root of roots)
        root.mockImplementation(async () => {
          throw new Error('Root prerequisite admission during selected control')
        })
      try {
        const binding = controlBatch(s.mls)
        expect(binding).toBeDefined()
        if (binding === undefined) throw new Error('Missing selected control binding')
        const cap = entryCapability(s.f.device.groups)
        if (cap === null) throw new Error('Missing entry capability')
        const run = vi.spyOn(cap, 'run')
        const read = vi.spyOn(cap, 'read')
        let expired: (() => Promise<number>) | undefined
        let expiredControl: (() => unknown) | undefined
        const before = s.group.access().epoch()
        const result = await binding.run({
          source: 'local-control',
          prepare: async (scope) => {
            expired = scope.readEpoch
            expiredControl = scope.control
            expect(await scope.readEpoch()).toBe(before)
            expect(await scope.isLedgerComplete()).toBe(true)
            expect(await scope.rosterEntries()).toHaveLength(3)
            expect(scope.source.key).toEqual(s.key)
            expect(scope.control().cursor).toBeNull()
            scope.stageControl(
              { cursor: { position: asLogPosition('01'), epoch: before } },
              'local-control',
            )
            if (scope.anchor() !== null) scope.stageAnchor(requireValue(scope.anchor()))
            expect(read).not.toHaveBeenCalled()
            return 'prepared'
          },
        })
        expect(result.value).toBe('prepared')
        expect(result.control.cursor?.position).toBe('01')
        expect(run).toHaveBeenCalledTimes(1)
        for (const root of roots) expect(root).not.toHaveBeenCalled()
        await expect(expired?.()).rejects.toThrow('scope has ended')
        expect(() => expiredControl?.()).toThrow('scope has ended')
      } finally {
        for (const root of roots) root.mockRestore()
        await s.close()
      }
    })
    test('ahead claims schedule bounded catch-up and authenticated inspection before queued sends resume', async () => {
      const s = await setup(mode, async () => {})
      const capability = requireValue(entryCapability(s.f.device.groups))
      const timers: Array<{ delay: number; handle: ReturnType<typeof setTimeout>; run(): void }> =
        []
      const schedule = globalThis.setTimeout
      const timer = vi
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation((callback, delay, ...args) => {
          if (
            typeof callback === 'function' &&
            delay !== undefined &&
            delay >= 1000 &&
            delay <= 60_000
          ) {
            capability.assertRoot()
            const handle = schedule(callback, 60_000, ...args)
            timers.push({
              delay,
              handle,
              run: () => {
                clearTimeout(handle)
                callback(...args)
              },
            })
            return handle
          }
          return schedule(callback, delay, ...args)
        })
      const unrelated = setTimeout(() => {}, 1000)
      try {
        const epoch = await s.mls.readEpoch()
        const valid = await s.group.prepareCommit()
        let ahead: Uint8Array
        if (mode === 'double') {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(valid))
          if (parsed === null || typeof parsed !== 'object') throw new Error('Missing model commit')
          ahead = new TextEncoder().encode(JSON.stringify({ ...parsed, epoch: epoch + 3 }))
        } else {
          const parsed = decode(mlsMessageDecoder, valid)
          if (parsed?.wireformat !== wireformats.mls_private_message)
            throw new Error('Missing private commit')
          parsed.privateMessage.epoch += 3n
          ahead = encode(mlsMessageEncoder, parsed)
        }
        const topicID = s.controlTopicID
        const payload = encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit: ahead, sealedEntries: new Uint8Array() }),
        })
        const before = await s.ports.control.load()
        const state = await s.f.device.groups.loadState(s.key)
        const inspection = vi.spyOn(s.mls, 'createRecoveryRequest')
        s.messages.set(topicID, [{ sequenceID: '10', payload }])
        await s.hub.publish({
          topicID,
          senderDID: s.group.sender.identity.id,
          payload,
          retain: 'log',
        })
        await vi.waitFor(async () =>
          expect((await s.ports.control.load()).cursor?.incomplete).toBe(true),
        )
        const after = await s.ports.control.load()
        expect(after).toEqual({ ...before, cursor: { position: '10', epoch, incomplete: true } })
        const row = await s.f.device.groups.loadState(s.key)
        expect(row).toEqual({ ...state, version: row?.version })
        await s.peer.protocol('chat').dispatch('posted', { data: {} })
        expect(await s.ports.outbox.list()).toMatchObject([{ lastAttempt: null }])
        const fetches = () =>
          s.fetch.mock.calls.filter(([request]) => request.topicID === topicID).length
        // Read the handle armed by the code under test; unrelated timers have different handles.
        const firstIndex = timers.findIndex(
          (pending) => pending.handle === s.controlWalk.catchUpTimer(),
        )
        expect(
          firstIndex,
          'capture the control retry despite an unrelated 1000 ms timer',
        ).toBeGreaterThan(0)
        const first = timers.splice(firstIndex, 1)[0]
        expect(first?.delay).toBe(1000)
        if (first === undefined) throw new Error('Missing bounded catch-up')
        const count = fetches()
        first.run()
        await vi.waitFor(() => expect(fetches()).toBeGreaterThan(count))
        await vi.waitFor(() => expect(inspection).toHaveBeenCalled())
        expect(await s.ports.outbox.list()).toMatchObject([{ lastAttempt: null }])
        await vi.waitFor(() =>
          expect(
            timers.some(
              (pending) =>
                pending.handle === s.controlWalk.catchUpTimer() && pending.delay === 2000,
            ),
          ).toBe(true),
        )
        for (const delay of [2000, 4000, 8000, 16000, 32000, 60000]) {
          await vi.waitFor(() =>
            expect(
              timers.some(
                (pending) =>
                  pending.handle === s.controlWalk.catchUpTimer() && pending.delay === delay,
              ),
            ).toBe(true),
          )
          const index = timers.findIndex(
            (pending) => pending.handle === s.controlWalk.catchUpTimer() && pending.delay === delay,
          )
          const retry = requireValue(timers.splice(index, 1)[0])
          const before = fetches()
          retry.run()
          await vi.waitFor(() => expect(fetches()).toBeGreaterThan(before))
        }
        await vi.waitFor(() =>
          expect(
            timers.some(
              (pending) =>
                pending.handle === s.controlWalk.catchUpTimer() && pending.delay === 60000,
            ),
          ).toBe(true),
        )
        expect(timers.every((pending) => pending.delay >= 1000 && pending.delay <= 60_000)).toBe(
          true,
        )
        s.messages.set(topicID, [
          {
            sequenceID: '11',
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: encodeCommitFrame({ commit: valid, sealedEntries: new Uint8Array() }),
            }),
          },
        ])
        const next = timers.find(
          (pending) => pending.handle === s.controlWalk.catchUpTimer() && pending.delay === 60000,
        )
        if (next === undefined) throw new Error('Missing next catch-up')
        next.run()
        await vi.waitFor(async () =>
          expect((await s.ports.control.load()).cursor?.position).toBe('11'),
        )
        await vi.waitFor(async () => expect(await s.ports.outbox.list()).toEqual([]))
        expect((await s.ports.control.load()).controlHold).toBeNull()
        expect((await s.ports.control.load()).forkHalt).toBeNull()
      } finally {
        clearTimeout(unrelated)
        timer.mockRestore()
        await s.close()
      }
    })

    test('bound ingress flushes upgrade diagnostics after proof without another API call', async () => {
      const notice = vi.fn()
      const s = await setup(
        mode,
        async () => {},
        ['chat'],
        undefined,
        undefined,
        false,
        false,
        notice,
      )
      try {
        const topicID = s.controlTopicID
        const payload = encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: new Uint8Array(),
        })
        payload[2] = 255
        s.messages.set(topicID, [{ sequenceID: '10', payload }])
        await s.hub.publish({
          topicID,
          senderDID: s.group.sender.identity.id,
          payload,
          retain: 'log',
        })
        await vi.waitFor(async () =>
          expect((await s.ports.control.load()).cursor?.position).toBe('10'),
        )
        await vi.waitFor(() => expect(notice).toHaveBeenCalledTimes(1))
        expect(notice.mock.calls[0]?.[0]).toMatchObject({
          position: '10',
          kind: 'unknown-version',
          diagnostic: 'upgrade-required',
          confidence: 'claimed',
        })
      } finally {
        await s.close()
      }
    })

    test('bound startup buffers checked control without legacy walking', async () => {
      const s = await setup(mode, async () => {}, ['chat'], undefined, undefined, true, true)
      try {
        for (let i = 0; i < 50; i++) await Promise.resolve()
        expect(s.controlReady).toHaveBeenCalledOnce()
        expect((await s.ports.control.load()).cursor).toBeNull()
      } finally {
        await s.close()
      }
    })

    test('commit wakeup without fetched bytes advertises no control', async () => {
      const s = await setup(mode, async () => {}, ['chat'], undefined, undefined, true)
      try {
        const topicID = s.controlTopicID
        const before = s.fetch.mock.calls.length
        await s.hub.publish({
          topicID,
          senderDID: s.group.sender.identity.id,
          payload: new Uint8Array([1, 2, 3]),
          retain: 'log',
        })
        await vi.waitFor(() => expect(s.fetch.mock.calls.length).toBeGreaterThan(before))
        for (let i = 0; i < 50; i++) await Promise.resolve()
        expect(s.controlReady).not.toHaveBeenCalled()
        expect(s.selectedControl).not.toHaveBeenCalled()
      } finally {
        await s.close()
      }
    })

    for (const pendingFetch of [false, true])
      test(
        pendingFetch
          ? 'pending control fetch does not hide already-buffered work'
          : 'peer advertises buffered control before prerequisite reads',
        async () => {
          const entered = defer<void>()
          const release = defer<void>()
          const withheld = defer<void>()
          let fetchEntered = false
          const s = await setup(mode, async () => {}, ['A', 'B'], undefined, undefined, true)
          const binding = appBatch(s.groupCrypto)
          if (binding === undefined) throw new Error('Missing app binding')
          const scheduled = vi.spyOn(binding.scheduler, 'schedule')
          const topic = s.controlTopicID
          const anchor = (await s.ports.anchor.load())?.anchor
          if (anchor === undefined) throw new Error('Missing anchor')
          const topics = ['A', 'B'].map((name) =>
            protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: name }),
          )
          for (const topicID of topics) {
            const payload = await s.group.sender.handle.encrypt({
              plaintext: encodeEventFrame({ prc: 'posted' }),
              aad: encodeAppAAD({ topicID, intent: 'log' }),
            })
            s.messages.set(topicID, [{ sequenceID: '1', payload }])
          }
          let stages = 0
          s.group.observeStage(async () => {
            if (++stages === 1) {
              entered.resolve()
              await release.promise
            }
          })
          try {
            s.peer.retryAppDelivery()
            await entered.promise
            const capability = entryCapability(s.f.device.groups)
            if (capability === null) throw new Error('Missing entry capability')
            const reads = vi.spyOn(capability, 'read')
            const prerequisites = [
              vi.spyOn(s.mls, 'readEpoch'),
              vi.spyOn(s.mls, 'readCommitHeader'),
              vi.spyOn(s.mls, 'isLedgerComplete'),
              vi.spyOn(s.mls, 'rosterEntries'),
              vi.spyOn(s.ports.control, 'load'),
              vi.spyOn(s.ports.anchor, 'load'),
            ]
            // Push metadata is deliberately different from the checked fetched occurrence.
            const fetchCount = s.fetch.mock.calls.filter(
              ([request]) => request.topicID === topic,
            ).length
            s.messages.set(
              topic,
              pendingFetch
                ? Array.from({ length: 100 }, (_, index) => ({
                    sequenceID: String(index + 1).padStart(4, '0'),
                    payload: new Uint8Array([255]),
                  }))
                : [{ sequenceID: '10', payload: new Uint8Array([255]) }],
            )
            if (pendingFetch) {
              const fetch = s.fetch.getMockImplementation()
              if (fetch === undefined) throw new Error('Missing fetch implementation')
              s.fetch.mockImplementation(async (request) => {
                if (request.topicID === topic && request.after === '0100') {
                  fetchEntered = true
                  await withheld.promise
                }
                return fetch(request)
              })
            }
            await s.hub.publish({
              topicID: topic,
              senderDID: s.group.sender.identity.id,
              payload: new Uint8Array([0]),
              retain: 'log',
            })
            // Flush finite ingress microtasks; a blocked root read must fail an assertion, not time out.
            for (let i = 0; i < 50; i++) await Promise.resolve()
            for (const read of prerequisites) expect(read).not.toHaveBeenCalled()
            expect(reads).not.toHaveBeenCalled()
            expect(
              s.fetch.mock.calls.filter(([request]) => request.topicID === topic).length,
            ).toBeGreaterThan(fetchCount)
            expect(s.controlReady).toHaveBeenCalledTimes(1)
            expect(scheduled.mock.calls.filter(([w]) => w.kind === 'control')).toHaveLength(1)
            expect(scheduled.mock.calls.some(([w]) => w.source.includes(topics[1] as string))).toBe(
              true,
            )
            expect(s.selectedControl).not.toHaveBeenCalled()
            if (pendingFetch) {
              expect(fetchEntered).toBe(true)
              expect(s.controlReady).toHaveBeenCalledTimes(1)
              expect(s.selectedControl).not.toHaveBeenCalled()
              const stopping = s.peer.dispose()
              expect(s.controlReady.mock.calls[0]?.[0].signal?.aborted).toBe(true)
              // Disposal withdraws readiness, while independent storage work can still finish.
              release.resolve()
              await stopping
              await Promise.allSettled(scheduled.mock.results.map((result) => result.value))
              await s.peer.drained()
              const saved = await s.group.access().pending.list()
              expect(saved.length).toBeGreaterThan(0)
              await s.completion.complete(saved.map((record) => record.frame.id))
              expect(await s.group.access().pending.list()).toEqual([])
              expect(s.selectedControl).not.toHaveBeenCalled()
              withheld.resolve()
            } else {
              release.resolve()
              await vi.waitFor(() => expect(s.selectedControl).toHaveBeenCalledOnce())
            }
          } finally {
            release.resolve()
            withheld.resolve()
            await s.close()
          }
        },
      )

    test('held app owner bounds checked control intake and releases every occurrence in order', async () => {
      const intakeModule = (await import(
        new URL('../../rpc/lib/buffered-control.js', import.meta.url).href
      )) as typeof bufferedControlTypes
      let intake: BufferedControlIntake | undefined
      const createIntake = intakeModule.createBufferedControlIntake
      const capture = vi
        .spyOn(intakeModule, 'createBufferedControlIntake')
        .mockImplementation((params) => {
          intake = createIntake(params)
          return intake
        })
      const entered = defer<void>()
      const release = defer<void>()
      const s = await setup(mode, async () => {}, ['chat'], undefined, undefined, true)
      try {
        if (intake === undefined) throw new Error('Missing peer intake')
        const buffered = intake
        const frames = Array.from({ length: 2500 }, (_, index) => ({
          sequenceID: String(index + 1).padStart(6, '0'),
          payload: new Uint8Array([255]),
        }))
        let outstanding = 0
        let maximum = 0
        const offer = buffered.offer.bind(buffered)
        vi.spyOn(buffered, 'offer').mockImplementation((page) => {
          offer(page)
          outstanding += page.result.messages.length
          maximum = Math.max(maximum, outstanding)
        })
        const topicID = s.controlTopicID
        s.messages.set(s.topicID, [await s.seal('1')])
        let stages = 0
        s.group.observeStage(async () => {
          if (++stages === 1) {
            entered.resolve()
            await release.promise
          }
        })
        s.peer.retryAppDelivery()
        await entered.promise
        const before = s.fetch.mock.calls.filter(([request]) => request.topicID === topicID).length
        s.messages.set(topicID, frames)
        await s.hub.publish({
          topicID,
          senderDID: s.group.sender.identity.id,
          payload: new Uint8Array([0]),
          retain: 'log',
        })
        for (let i = 0; i < 100; i++) await Promise.resolve()
        expect(outstanding).toBe(200)
        expect(buffered.pageCount()).toBe(2)
        expect(s.fetch.mock.calls.filter(([request]) => request.topicID === topicID)).toHaveLength(
          before + 2,
        )
        expect(s.selectedControl).not.toHaveBeenCalled()
        release.resolve()
        await vi.waitFor(() => expect(s.selectedControl).toHaveBeenCalledOnce())
        // The readiness-only binding leaves acknowledgements to this recording consumer.
        const applied: Array<string> = []
        for (let turn = 0; turn < 40; turn++) {
          let current = buffered.next()
          while (current !== undefined) {
            const position = current.page.result.messages[current.index]?.sequenceID
            if (position === undefined) throw new Error('Missing occurrence')
            applied.push(position)
            outstanding--
            buffered.consumed({ generation: current.page.generation, topicID, position })
            current = buffered.next()
          }
          for (let i = 0; i < 100; i++) await Promise.resolve()
          expect(buffered.pageCount()).toBeLessThanOrEqual(2)
        }
        expect(applied).toEqual(frames.map((frame) => frame.sequenceID))
        expect(maximum).toBe(200)
        expect(outstanding).toBe(0)
      } finally {
        release.resolve()
        capture.mockRestore()
        await s.close()
      }
    })

    test('ordinary failed open releases before caller retry', async () => {
      const s = await setup(mode, async () => {})
      const started = defer<void>()
      const release = defer<void>()
      const outcome = defer<void>()
      try {
        const binding = appBatch(s.groupCrypto)
        if (binding === undefined) throw new Error('Missing app batch')
        const sealed = await s.seal('1')
        const input = {
          frame: {
            ...s.key,
            id: frameID(s.topicID, sealed.payload),
            topicID: s.topicID,
            position: '1',
            segment: 0,
            protocol: 'chat',
          },
          ciphertext: sealed.payload,
          expectedAAD: encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
        }
        const before = await s.f.inspectRows()
        s.f.onPhase('work', async () => {
          started.resolve()
          await release.promise
        })
        s.f.onPhase('outcome', () => {
          outcome.resolve()
        })
        s.f.armNextWorkFault('before-commit')
        const log: Array<string> = []
        const invoke = () =>
          binding.scheduler.schedule({
            source: 'ordinary-open',
            kind: 'open',
            run: (budget) => binding.openReady([input], budget),
          })
        let error: unknown
        const first = invoke().catch((failure: unknown) => {
          error = failure
        })
        await started.promise
        const b = binding.scheduler.schedule({
          source: 'B',
          kind: 'completion',
          run: async () => {
            log.push('B')
          },
        })
        release.resolve()
        await outcome.promise
        for (let i = 0; i < 1000; i++) await Promise.resolve()
        expect(log).toEqual(['B'])
        await first
        expect(error).toBeInstanceOf(Error)
        expect(await s.f.inspectRows()).toEqual(before)
        log.push('retry-advertised')
        await Promise.all([b, invoke()])
        expect(log).toEqual(['B', 'retry-advertised'])
      } finally {
        release.resolve()
        await s.close()
      }
    })

    for (const supplied of [false, true])
      test(`scheduled completion roots reject reentry before admission (${supplied})`, async () => {
        const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
          backgroundMaintenance: 'gated',
          ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
        })
        let check: () => Promise<void> = async () => {}
        const inspected = defer<void>()
        const release = defer<void>()
        let failure: unknown
        const s = await setup(
          mode,
          {
            mode: 'transactional',
            handle: async ({ tx }) => {
              try {
                await check()
              } catch (error) {
                failure = error
              }
              inspected.resolve()
              await release.promise
              await writeSideRow(tx, 'guarded-handler', new Uint8Array([1]))
            },
          },
          ['chat'],
          group,
        )
        const capability = entryCapability(s.f.device.groups)
        const binding = appBatch(s.groupCrypto)
        if (capability === null || binding === undefined)
          throw new Error('Missing registered entry')
        const target = {
          frame: {
            ...s.key,
            id: 'guard-target',
            topicID: 'guard-topic',
            position: '1',
            segment: 0,
            protocol: 'chat',
            procedure: 'posted',
          },
          payload: encodeEventFrame({ prc: 'posted', data: {} }),
          senderDID: s.f.identity.id,
          epoch: s.group.access().epoch(),
          idempotencyKey: appFrameIdempotencyKey({
            ...s.key,
            topicID: 'guard-topic',
            position: '1',
            protocol: 'chat',
            procedure: 'posted',
          }),
        }
        const entry = {
          seq: 99,
          protocol: 'chat',
          prc: 'posted',
          data: encodeEventFrame({ prc: 'posted', data: {} }),
          status: 'accepted' as const,
          lastAttempt: {
            incarnation: s.key.incarnation,
            epoch: s.group.access().epoch(),
            segment: 0,
            floor: null,
            attempts: 1,
            publishID: 'guard-attempt',
            topicID: 'guard-topic',
          },
        }
        const obligation = {
          sequenceID: '1',
          attemptID: 'guard-attempt',
          topicID: 'guard-topic',
          outcome: 'published' as const,
        }
        await capability.run(
          { groupID: s.key.groupID, mutationID: crypto.randomUUID() },
          async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
          async (stores) => {
            const rows = stores.incarnation(s.key.incarnation)
            await rows.pending.put([target])
            await rows.outbox.put([entry])
            await rows.meta.putSettlement(99, obligation)
          },
        )
        const targetBefore = await s.f.inspectRows()
        const pendingTargetKey = physicalRecordKey({
          ...s.key,
          namespace: 'pending',
          recordID: target.frame.id,
        })
        const settlementTargetKey = physicalRecordKey({
          ...s.key,
          namespace: 'meta',
          recordID: JSON.stringify(['settlement', 99]),
        })
        const coverage = bindAppCompletionCoverage(s.completion, orderedCoverage([target]).source)
        if (coverage === undefined) throw new Error('Missing coverage')
        const state = await s.f.device.groups.loadState(s.key)
        if (state === null || state.deleted) throw new Error('Missing state')
        const publication = createRegistryAppPublication(group.access())
        const control = registryControlBatch(group.access())
        if (control === undefined) throw new Error('Missing control binding')
        let collections = 0
        const guardedKey = {
          get groupID() {
            collections++
            return s.key.groupID
          },
          incarnation: s.key.incarnation,
        }
        const guardedOccurrence = {
          incarnation: s.key.incarnation,
          segment: 0,
          get topicID() {
            collections++
            return 'guard-topic'
          },
          position: '1',
        }
        const rootReads = vi.spyOn(capability, 'read')
        const calls = [
          () => s.completion.complete([target.frame.id]),
          () => s.completion.transact([target.frame.id], async () => {}),
          () => group.access().pending.complete(target.frame.id),
          () => coverage.advance(),
          () => s.ports.outbox.put(entry),
          () =>
            s.ports.outbox.recordSettlement(99, obligation, {
              identity: { ...s.key, epoch: state.epoch, authenticator: state.epochAuthenticator },
              stateVersion: state.version,
              attemptID: 'guard-attempt',
            }),
          () => s.ports.outbox.remove(99, guardedOccurrence),
          () => finaliseAppSettlements({ persistence: s.f.device.groups, key: guardedKey }),
          () => capability.finaliseCertifiedApp(s.key, 99),
          () => publication.prepare(entry, null),
          () => publication.snapshot('chat'),
          () => control.run({ source: 'guard-control', prepare: async () => {} }),
        ]
        const scheduled = vi.spyOn(binding.scheduler, 'schedule')
        check = async () => {
          const probe = async () => {
            const outcomes: Array<unknown> = Array.from({ length: calls.length })
            const count = scheduled.mock.calls.length
            const readCount = rootReads.mock.calls.length
            const collectionCount = collections
            calls.forEach((call, index) => {
              try {
                void Promise.resolve(call()).then(
                  () => {
                    outcomes[index] = 'admitted'
                  },
                  (error: unknown) => {
                    outcomes[index] = error
                  },
                )
              } catch (error) {
                outcomes[index] = error
              }
            })
            for (let i = 0; i < 50; i++) await Promise.resolve()
            for (const outcome of outcomes)
              expect(outcome).toMatchObject({ name: 'ReentrantOwnershipError' })
            expect(scheduled.mock.calls).toHaveLength(count)
            expect(rootReads.mock.calls).toHaveLength(readCount)
            expect(collections).toBe(collectionCount)
          }
          await probe()
          if (supplied) {
            await Promise.resolve()
            await probe()
          }
        }
        try {
          s.messages.set(s.topicID, [await s.seal('0001')])
          s.peer.retryAppDelivery()
          await inspected.promise
          expect(failure).toBeUndefined()
          const rows = await s.f.inspectRows()
          expect(rows['host-side']?.get('guarded-handler')).toBeUndefined()
          expect(rows.pending?.get(pendingTargetKey)).toEqual(
            targetBefore.pending?.get(pendingTargetKey),
          )
          expect(rows.meta?.get(settlementTargetKey)).toEqual(
            targetBefore.meta?.get(settlementTargetKey),
          )
          expect(rows.outbox).toEqual(targetBefore.outbox)
          expect(rows.cursor).toEqual(targetBefore.cursor)
          release.resolve()
          await vi.waitFor(async () =>
            expect((await s.f.inspectRows())['host-side']?.get('guarded-handler')).toEqual(
              new Uint8Array([1]),
            ),
          )
        } finally {
          release.resolve()
          await s.close()
        }
      })

    test('enqueue progresses before burst exhaustion', async () => {
      const s = await setup(mode, async () => {})
      const started = defer<void>()
      const release = defer<void>()
      const binding = appBatch(s.groupCrypto)
      if (binding === undefined) throw new Error('Missing batch binding')
      const dispatches: Array<{ kind: BatchKind; source: string }> = []
      const schedule = binding.scheduler.schedule.bind(binding.scheduler)
      vi.spyOn(binding.scheduler, 'schedule').mockImplementation((work) =>
        schedule({
          ...work,
          run: (budget) => {
            dispatches.push({ kind: work.kind, source: work.source })
            return work.run(budget)
          },
        }),
      )
      let stages = 0
      s.group.observeStage(async () => {
        if (++stages === 1) {
          started.resolve()
          await release.promise
        }
      })
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      try {
        const messages = []
        for (let i = 1; i <= 260; i++) messages.push(await s.seal(String(i).padStart(4, '0')))
        s.messages.set(s.topicID, messages)
        s.peer.retryAppDelivery()
        await started.promise
        const first = messages[0]
        if (first === undefined) throw new Error('Missing burst frame')
        const completed = s.completion.complete([frameID(s.topicID, first.payload)])
        const enqueue = s.peer.protocol('chat').dispatch('posted', { data: {} })
        await vi.waitFor(() =>
          expect(binding.scheduler.schedule).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'enqueue' }),
          ),
        )
        release.resolve()
        await enqueue
        await completed
        const enqueuedAt = dispatches.findIndex((work) => work.kind === 'enqueue')
        expect(enqueuedAt).toBeGreaterThanOrEqual(0)
        expect(
          dispatches.slice(0, enqueuedAt).filter((work) => work.kind === 'open').length,
        ).toBeLessThanOrEqual(2)
        expect(stages).toBeLessThan(260)
        await vi.waitFor(() =>
          expect(dispatches.some((work) => work.kind === 'completion')).toBe(true),
        )
        const completionAt = dispatches.findIndex((work) => work.kind === 'completion')
        expect(
          dispatches.slice(0, completionAt).filter((work) => work.kind === 'open').length,
        ).toBeLessThanOrEqual(2)
      } finally {
        release.resolve()
        clock.mockRestore()
        await s.close()
      }
    })

    test('queued transactional A failures cannot roll back transactional B', async () => {
      const failure = new Error('A always rejects')
      const callbacks: Array<string> = []
      const transactions = new Map<MemoryTransaction, Array<string>>()
      const s = await setup(
        mode,
        {
          mode: 'transactional',
          handle: async ({ frame, tx }) => {
            callbacks.push(frame.protocol)
            const transaction = transactions.get(tx) ?? []
            transaction.push(frame.protocol)
            transactions.set(tx, transaction)
            await writeSideRow(tx, frame.protocol, new Uint8Array([7]))
            if (frame.protocol === 'A') throw failure
          },
        },
        ['A', 'B'],
      )
      const started = defer<void>()
      const release = defer<void>()
      let stages = 0
      s.group.observeStage(async () => {
        if (++stages === 1) {
          started.resolve()
          await release.promise
        }
      })
      try {
        const anchor = (await s.ports.anchor.load())?.anchor
        if (anchor === undefined) throw new Error('Missing anchor')
        for (const name of ['A', 'B']) {
          const topicID = protocolTopic({
            secret: anchor.secret,
            epoch: anchor.epoch,
            protocol: name,
          })
          const payload = await s.group.sender.handle.encrypt({
            plaintext: encodeEventFrame({ prc: 'posted' }),
            aad: encodeAppAAD({ topicID, intent: 'log' }),
          })
          s.messages.set(topicID, [{ sequenceID: '1', payload }])
        }
        s.peer.retryAppDelivery()
        await started.promise
        release.resolve()
        await vi.waitFor(
          async () => {
            expect((await s.f.inspectRows())['host-side']?.get('B')).toEqual(new Uint8Array([7]))
            expect(callbacks.filter((name) => name === 'B')).toHaveLength(1)
            expect(callbacks.filter((name) => name === 'A').length).toBeGreaterThanOrEqual(3)
          },
          { timeout: 25_000, message: 'B commits once while A retries independently' },
        )
        expect(callbacks.indexOf('B')).toBeLessThanOrEqual(1)
        expect((await s.f.inspectRows())['host-side']?.get('A')).toBeUndefined()
        expect(
          (await s.group.access().pending.list()).map((record) => record.frame.protocol),
        ).toEqual(['A'])
        expect(callbacks.filter((name) => name === 'B')).toHaveLength(1)
        for (const protocols of transactions.values()) expect(new Set(protocols).size).toBe(1)
      } finally {
        release.resolve()
        await expect(s.close()).resolves.toBeUndefined()
      }
    })

    for (const cap of [64, 32])
      test(`assembled host preserves oversized completion prefixes and atomic refusal (${cap})`, async () => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
        const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
          backgroundMaintenance: 'gated',
          batch: { maxBatchFrames: cap },
        })
        const release = defer<void>()
        const s = await setup(mode, async () => release.promise, ['chat'], group)
        try {
          const messages: Array<{ sequenceID: string; payload: Uint8Array }> = []
          for (let i = 1; i <= 130; i++) messages.push(await s.seal(String(i).padStart(4, '0')))
          s.messages.set(s.topicID, messages)
          s.peer.retryAppDelivery()
          await vi.waitFor(
            async () => {
              const pending = await group.access().pending.list()
              expect(pending).toHaveLength(130)
              expect(pending.map((record) => record.frame.id)).toEqual(
                messages.map((message) => frameID(s.topicID, message.payload)),
              )
            },
            { timeout: 25_000, message: 'all exact retained frames persist before completion' },
          )
          const records = await group.access().pending.list()
          const first = records[0]
          if (first === undefined) throw new Error('Missing oversized completion frame')
          const before = await s.f.inspectRows()
          const callback = vi.fn(async () => {})
          await expect(
            s.completion.transact(
              (cap === 64 ? records : records.slice(0, 33)).map((r) => r.frame.id),
              callback,
            ),
          ).rejects.toBeInstanceOf(RangeError)
          expect(callback).not.toHaveBeenCalled()
          expect(await s.f.inspectRows()).toEqual(before)
          const capability = entryCapability(s.f.device.groups)
          if (capability === null) throw new Error('Missing entry capability')
          const sizes: Array<number> = []
          let previous = 130
          const unobserve = capability.observe(
            s.key.groupID,
            () => {},
            async () => {
              const count = (await group.access().pending.list()).length
              if (count !== previous) sizes.push(previous - count)
              previous = count
            },
          )
          await s.completion.complete([
            ...records.map((r) => r.frame.id),
            first.frame.id,
            'missing',
          ])
          await vi.waitFor(
            async () => {
              expect(sizes).toEqual(cap === 64 ? [64, 64, 2] : [32, 32, 32, 32, 2])
              expect(await group.access().pending.list()).toEqual([])
            },
            { timeout: 25_000, message: 'capped completion prefixes settle all pending records' },
          )
          unobserve()
          const atomicRecords = records.map((record) => {
            const frame = {
              ...record.frame,
              id: `atomic-${record.frame.id}`,
              topicID: `${record.frame.topicID}-atomic`,
            }
            return { ...record, frame, idempotencyKey: appFrameIdempotencyKey(frame) }
          })
          await capability.run(
            { groupID: s.key.groupID, mutationID: crypto.randomUUID() },
            async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
            async (stores) => {
              await stores.incarnation(s.key.incarnation).pending.put(atomicRecords)
            },
          )
          expect(await group.access().pending.list()).toHaveLength(130)
          await s.completion.transact(
            atomicRecords
              .slice(0, cap)
              .reverse()
              .map((r) => r.frame.id),
            async (_tx, saved) => {
              expect(saved).toEqual(atomicRecords.slice(0, cap))
            },
          )
          expect(await group.access().pending.list()).toHaveLength(130 - cap)
        } finally {
          release.resolve()
          clock.mockRestore()
          await s.close()
        }
      })

    test('real peer keeps registry batching and completion through host wrapping', async () => {
      const release = defer<void>()
      const staged = defer<void>()
      const stageRelease = defer<void>()
      const handler = vi.fn(async () => release.promise)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      const s = await setup(mode, handler)
      const binding = appBatch(s.groupCrypto)
      if (binding === undefined) throw new Error('Missing original batch binding')
      const open = vi.spyOn(binding, 'openReady')
      let stages = 0
      s.group.observeStage(async () => {
        if (++stages === 1) {
          staged.resolve()
          await stageRelease.promise
        }
      })
      try {
        const messages = []
        for (let i = 1; i <= 130; i++) messages.push(await s.seal(String(i).padStart(4, '0')))
        s.messages.set(s.topicID, messages)
        s.peer.retryAppDelivery()
        await staged.promise
        expect(s.unwrap).not.toHaveBeenCalled()
        let dropped: unknown
        void s.peer.dropAppFrame({ topicID: s.topicID, position: '0001' }).then(
          () => {
            dropped = 'dropped'
          },
          (error) => {
            dropped = error
          },
        )
        await vi.waitFor(() => expect(dropped).toMatchObject({ message: 'app frame is pending' }))
        expect(handler).not.toHaveBeenCalled()
        stageRelease.resolve()
        await vi.waitFor(
          async () => {
            expect(await s.group.access().pending.list()).toHaveLength(130)
            expect(open.mock.results).toHaveLength(3)
          },
          { timeout: 25_000, message: 'host wrapping preserves all three open batches' },
        )
        const results = await Promise.all(open.mock.results.map((result) => result.value))
        expect(results.map((result) => result.consumed)).toEqual([64, 64, 2])
        expect(s.unwrap).not.toHaveBeenCalled()
        release.resolve()
        await vi.waitFor(
          async () => {
            expect(await s.group.access().pending.list()).toHaveLength(0)
            expect(handler).toHaveBeenCalledTimes(130)
            expect(s.completed).toHaveBeenCalledTimes(130)
            expect(await s.ports.cursor.load(s.topicID)).toBe('0130')
          },
          { timeout: 25_000, message: 'host wrapping completes every record and its cursor' },
        )
      } finally {
        stageRelease.resolve()
        release.resolve()
        clock.mockRestore()
        await s.close()
      }
    })

    test('later completion retains live coverage until the earlier prefix closes', async () => {
      const release = defer<void>()
      const entered = defer<void>()
      const handler = vi.fn(async () => {
        entered.resolve()
        await release.promise
      })
      const s = await setup(mode, handler)
      try {
        const a = await s.seal('10')
        const bInput = await s.seal('2')
        const future = await s.group.sealFuture(
          encodeEventFrame({ prc: 'posted' }),
          1,
          encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
        )
        s.messages.set(s.topicID, [a, bInput, { sequenceID: '20', payload: future }])
        s.peer.retryAppDelivery()
        await entered.promise
        await vi.waitFor(async () => expect(await s.group.access().pending.list()).toHaveLength(2))
        const records = await s.group.access().pending.list()
        const b = records.find((record) => record.frame.position === '2')
        if (b === undefined) throw new Error('Missing B')
        await s.completion.complete([b.frame.id])
        expect(await s.ports.cursor.load(s.topicID)).toBeNull()
        expect(await s.group.access().pending.list()).toHaveLength(1)
        release.resolve()
        await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('2'))
        expect(handler).toHaveBeenCalledTimes(1)
        await s.group.reopen()
        expect(await s.group.fixture().device.groups.ports(s.key).cursor.load(s.topicID)).toBe('2')
        expect(await s.group.access().pending.list()).toEqual([])
        const reopened = await setup(mode, handler, ['chat'], s.group, s.messages)
        try {
          expect(
            reopened.fetch.mock.calls.some(
              ([request]) => request.topicID === s.topicID && request.after === '2',
            ),
          ).toBe(true)
          expect(handler).toHaveBeenCalledTimes(1)
          expect(await reopened.group.access().pending.list()).toEqual([])
        } finally {
          await reopened.peer.dispose()
          await reopened.peer.drained()
        }
      } finally {
        release.resolve()
        await s.close()
      }
    })

    test.each(['default', 'transactional'] as const)(
      'completion behind a held occurrence survives its row removal / %s',
      async (policy) => {
        for (const earlierPending of [false, true]) {
          let time = Date.now()
          const clock = vi.spyOn(Date, 'now').mockImplementation(() => time)
          const release = defer<void>()
          const handler = vi.fn(async () => release.promise)
          const effect = vi.fn(async (tx: MemoryTransaction) => {
            await writeSideRow(tx, 'held-suffix-effect', new Uint8Array([2]))
          })
          const s = await setup(mode, handler)
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          try {
            const first = earlierPending ? [await s.seal('1')] : []
            const b = await s.seal('2')
            const a = await s.group.sealFuture(
              encodeEventFrame({ prc: 'posted' }),
              1,
              encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
            )
            s.messages.set(s.topicID, [...first, { sequenceID: '10', payload: a }, b])
            s.peer.retryAppDelivery()
            await vi.waitFor(async () =>
              expect(await s.group.access().pending.list()).toHaveLength(earlierPending ? 2 : 1),
            )
            if (earlierPending) await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce())
            const ids = [frameID(s.topicID, b.payload)]
            if (policy === 'transactional') await s.completion.transact(ids, effect)
            else await s.completion.complete(ids)
            expect(await s.ports.cursor.load(s.topicID)).toBeNull()
            expect(await s.group.access().pending.list()).toHaveLength(earlierPending ? 1 : 0)
            expect(handler).toHaveBeenCalledTimes(earlierPending ? 1 : 0)
            release.resolve()
            if (earlierPending) {
              await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('1'))
              expect(await s.group.access().pending.list()).toEqual([])
            }
            time += 30_000
            await vi.advanceTimersByTimeAsync(30_000)
            await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('2'))
            expect(handler).toHaveBeenCalledTimes(earlierPending ? 1 : 0)
            expect(effect).toHaveBeenCalledTimes(policy === 'transactional' ? 1 : 0)
            expect(
              Object.values(await s.f.inspectRows()).flatMap((rows) =>
                rows.has('held-suffix-effect') ? [rows.get('held-suffix-effect')] : [],
              ),
            ).toEqual(policy === 'transactional' ? [new Uint8Array([2])] : [])
            vi.useRealTimers()
            await s.peer.dispose()
            await s.peer.drained()
            await s.group.reopen()
            const reopened = await setup(mode, handler, ['chat'], s.group, s.messages)
            try {
              expect(
                reopened.fetch.mock.calls.some(
                  ([request]) => request.topicID === s.topicID && request.after === '2',
                ),
              ).toBe(true)
              expect(await reopened.group.access().pending.list()).toEqual([])
              expect(handler).toHaveBeenCalledTimes(earlierPending ? 1 : 0)
              expect(effect).toHaveBeenCalledTimes(policy === 'transactional' ? 1 : 0)
            } finally {
              await reopened.peer.dispose()
              await reopened.peer.drained()
            }
          } finally {
            release.resolve()
            vi.useRealTimers()
            clock.mockRestore()
            await s.close()
          }
        }
      },
    )

    test('coverage capture cannot deadlock completion behind app mutex', async () => {
      const release = defer<void>()
      const entered = defer<void>()
      const s = await setup(mode, async () => {
        entered.resolve()
        await release.promise
      })
      try {
        s.messages.set(s.topicID, [await s.seal('10'), await s.seal('2')])
        s.peer.retryAppDelivery()
        await entered.promise
        await vi.waitFor(async () => expect(await s.group.access().pending.list()).toHaveLength(2))
        const b = (await s.group.access().pending.list()).find(
          (record) => record.frame.position === '2',
        )
        if (b === undefined) throw new Error('Missing B')
        s.f.onPhase('before-work', () => {
          s.peer.retryAppDelivery()
        })
        await s.completion.complete([b.frame.id])
        expect(await s.group.access().pending.list()).toHaveLength(1)
        expect(await s.ports.cursor.load(s.topicID)).toBeNull()
        release.resolve()
        await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('2'))
      } finally {
        release.resolve()
        await s.close()
      }
    })

    test('one peer discovers both ready protocols before awaiting a source', async () => {
      const s = await setup(mode, async () => {}, ['A', 'B'])
      const started = defer<void>()
      const release = defer<void>()
      try {
        const anchor = (await s.ports.anchor.load())?.anchor
        if (anchor === undefined) throw new Error('Missing anchor')
        const topics = ['A', 'B'].map((name) =>
          protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: name }),
        )
        for (const topic of topics) {
          const payload = await s.group.sender.handle.encrypt({
            plaintext: encodeEventFrame({ prc: 'posted' }),
            aad: encodeAppAAD({ topicID: topic, intent: 'log' }),
          })
          s.messages.set(topic, [{ sequenceID: '1', payload }])
        }
        let stages = 0
        s.group.observeStage(async () => {
          if (++stages === 1) {
            started.resolve()
            await release.promise
          }
        })
        const binding = appBatch(s.groupCrypto)
        if (binding === undefined) throw new Error('Missing binding')
        const advertised = vi.spyOn(binding.scheduler, 'schedule')
        const opened = vi.spyOn(binding, 'openReady')
        s.peer.retryAppDelivery()
        await started.promise
        expect(
          advertised.mock.calls.some(([work]) => work.source.includes(topics[1] as string)),
        ).toBe(true)
        const topicA = topics[0] as string
        const more = await s.group.sender.handle.encrypt({
          plaintext: encodeEventFrame({ prc: 'posted' }),
          aad: encodeAppAAD({ topicID: topicA, intent: 'log' }),
        })
        s.messages.get(topicA)?.push({ sequenceID: '2', payload: more })
        s.peer.retryAppDelivery()
        release.resolve()
        await vi.waitFor(() => expect(opened.mock.calls.length).toBeGreaterThanOrEqual(2))
        expect(opened.mock.calls.slice(0, 2).map(([inputs]) => inputs[0]?.frame.protocol)).toEqual([
          'A',
          'B',
        ])
      } finally {
        release.resolve()
        await s.close()
      }
    })

    test('future expiry alone requests rowless completion', async () => {
      let time = Date.now()
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => time)
      const s = await setup(mode, async () => {
        throw new Error('Future handler')
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const two = await s.group.sealFuture(
          encodeEventFrame({ prc: 'posted' }),
          2,
          encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
        )
        const three = await s.group.sealFuture(
          encodeEventFrame({ prc: 'posted' }),
          1,
          encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
        )
        s.messages.set(s.topicID, [
          { sequenceID: '10', payload: three },
          { sequenceID: '2', payload: two },
        ])
        s.peer.retryAppDelivery()
        await vi.advanceTimersByTimeAsync(0)
        await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('10'))
        time += 29_999
        await vi.advanceTimersByTimeAsync(29_999)
        expect(await s.ports.cursor.load(s.topicID)).toBe('10')
        time += 1
        await vi.advanceTimersByTimeAsync(1)
        await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('2'))
        expect(await s.group.access().pending.list()).toEqual([])
      } finally {
        vi.useRealTimers()
        clock.mockRestore()
        await s.close()
      }
    })

    test('dead prefix prunes poison in the cursor transaction', async () => {
      const release = defer<void>()
      const s = await setup(mode, async () => release.promise)
      try {
        const malformed = await s.group.sender.handle.encrypt({
          plaintext: new TextEncoder().encode('{}'),
          aad: encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
        })
        s.messages.set(s.topicID, [{ sequenceID: '10', payload: malformed }, await s.seal('2')])
        const binding = appBatch(s.groupCrypto)
        if (binding === undefined) throw new Error('Missing binding')
        const open = binding.openReady.bind(binding)
        const faultReady = defer<{
          rejected: Promise<void>
          finish(outcome: 'commit' | 'rollback'): Promise<void>
        }>()
        vi.spyOn(binding, 'openReady').mockImplementationOnce(async (...args) => {
          const result = await open(...args)
          faultReady.resolve(s.f.armNextWorkFault('pending'))
          return result
        })
        vi.useFakeTimers()
        s.peer.retryAppDelivery()
        await vi.advanceTimersByTimeAsync(0)
        const fault = await faultReady.promise
        await fault.rejected
        const capability = entryCapability(s.f.device.groups)
        if (capability === null) throw new Error('Missing entry')
        // Root reads cannot join unresolved ownership; inspect only after rollback.
        await fault.finish('rollback')
        expect(await s.ports.cursor.load(s.topicID)).toBeNull()
        expect(
          (
            await capability.read(s.key.groupID, (reads) =>
              reads.appFrame(s.key.incarnation, frameID(s.topicID, malformed)),
            )
          ).poison,
        ).not.toBeNull()
        // An explicit wake preserves the failed provider read's one-second backoff.
        s.peer.retryAppDelivery()
        await vi.advanceTimersByTimeAsync(999)
        expect(
          await s.ports.cursor.load(s.topicID),
          'explicit wake must preserve the full provider backoff',
        ).toBeNull()
        await vi.advanceTimersByTimeAsync(1)
        await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('10'))
        vi.useRealTimers()
        expect(
          (
            await capability.read(s.key.groupID, (reads) =>
              reads.appFrame(s.key.incarnation, frameID(s.topicID, malformed)),
            )
          ).poison,
        ).toBeNull()
      } finally {
        release.resolve()
        vi.useRealTimers()
        await s.close()
      }
    })

    test.each(['whole', 'yielded'] as const)(
      'rowless dead-only peer prefix commits its cursor and survives reopen: %s',
      async (quantum) => {
        const handler = vi.fn(async () => {})
        const s = await setup(mode, handler)
        try {
          const wrong = await s.group.sender.handle.encrypt({
            plaintext: encodeEventFrame({ prc: 'posted' }),
            aad: encodeAppAAD({ topicID: 'wrong-topic', intent: 'log' }),
          })
          s.messages.set(s.topicID, [
            { sequenceID: '10', payload: wrong },
            { sequenceID: '2', payload: new Uint8Array([255]) },
            { sequenceID: '20', payload: new Uint8Array([0]) },
            { sequenceID: '3', payload: new Uint8Array() },
          ])
          const before = await s.f.inspectRows()
          const binding = appBatch(s.groupCrypto)
          if (binding === undefined) throw new Error('Missing binding')
          const open = binding.openReady.bind(binding)
          const scheduled = vi.spyOn(binding.scheduler, 'schedule')
          const ready = defer<{
            mutationID: Promise<string>
            disarm(): void
          } | null>()
          const consumed: Array<Array<string>> = []
          const opened = vi
            .spyOn(binding, 'openReady')
            .mockImplementation(async (frames, budget) => {
              let taken = 0
              // Fix the scheduling quantum, including a forced yield, independently of machine load.
              const limit = quantum === 'yielded' && consumed.length === 0 ? 1 : budget.maxFrames
              const result = await open(frames, { ...budget, take: () => taken++ < limit })
              consumed.push(frames.slice(0, result.consumed).map(({ frame }) => frame.position))
              if (consumed.length === 1)
                ready.resolve(quantum === 'whole' ? s.f.armNextWorkFault('before-commit') : null)
              return result
            })
          vi.useFakeTimers()
          s.peer.retryAppDelivery()
          await vi.advanceTimersByTimeAsync(0)
          const fault = await ready.promise
          if (fault !== null) {
            await fault.mutationID
            await Promise.allSettled(scheduled.mock.results.map((result) => result.value))
          } else
            await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('3'))
          expect(consumed).toEqual(
            quantum === 'yielded' ? [['10'], ['2', '20', '3']] : [['10', '2', '20', '3']],
          )
          expect(opened).toHaveBeenCalledTimes(quantum === 'yielded' ? 2 : 1)
          if (fault !== null) {
            expect(await s.f.inspectRows()).toEqual(before)
            expect(await s.ports.cursor.load(s.topicID)).toBeNull()
            fault.disarm()
          } else expect(await s.ports.cursor.load(s.topicID)).toBe('3')
          expect(handler).not.toHaveBeenCalled()
          // Retry wakes cannot bypass provider backoff, including a rowless completion failure.
          s.peer.retryAppDelivery()
          await vi.advanceTimersByTimeAsync(999)
          if (fault !== null)
            expect(
              await s.ports.cursor.load(s.topicID),
              'rowless retry must preserve the full provider backoff',
            ).toBeNull()
          await vi.advanceTimersByTimeAsync(1)
          await vi.waitFor(async () => expect(await s.ports.cursor.load(s.topicID)).toBe('3'))
          vi.useRealTimers()
          expect(
            opened,
            'cursor retry never reopens the classified dead prefix',
          ).toHaveBeenCalledTimes(quantum === 'yielded' ? 2 : 1)
          expect(await s.ports.cursor.load(s.topicID)).toBe('3')
          expect(handler).not.toHaveBeenCalled()
          expect(s.completed).not.toHaveBeenCalled()
          expect(await s.group.access().pending.list()).toEqual([])
          await s.group.reopen()
          expect(await s.group.fixture().device.groups.ports(s.key).cursor.load(s.topicID)).toBe(
            '3',
          )
          const reopened = await setup(mode, handler, ['chat'], s.group, s.messages)
          try {
            expect(
              reopened.fetch.mock.calls.some(
                ([request]) => request.topicID === s.topicID && request.after === '3',
              ),
            ).toBe(true)
            expect(handler).not.toHaveBeenCalled()
            expect(await reopened.group.access().pending.list()).toEqual([])
          } finally {
            await reopened.peer.dispose()
            await reopened.peer.drained()
          }
        } finally {
          vi.useRealTimers()
          await s.close()
        }
      },
    )
  })

test.each(['real-mls', 'double'] as const)(
  'a real nested group stop remains a failure of the outer live candidate (%s)',
  async (mode) => {
    const lanes = await import('../../rpc/lib/app-lane.js')
    const create = lanes.createAppLane
    const stopped = defer<unknown>()
    const entered = defer<void>()
    const release = defer<void>()
    let innerLane: appLaneTypes.AppLane | undefined
    const capture = vi.spyOn(lanes, 'createAppLane').mockImplementation((params) => {
      const lane = create(params)
      innerLane = lane
      const deliver = lane.deliverSaved
      lane.deliverSaved = async (record) => {
        try {
          return await deliver(record)
        } catch (error) {
          stopped.resolve(error)
          throw error
        }
      }
      return lane
    })
    const inner = await setup(mode, {
      mode: 'transactional',
      handle: async ({ tx }) => {
        await writeSideRow(tx, 'nested-stop-rolled-back', new Uint8Array([1]))
        entered.resolve()
        await release.promise
      },
    })
    capture.mockRestore()
    let innerDisposal: Promise<void> | undefined
    const outer = await setup(mode, async () => {
      inner.messages.set(inner.topicID, [await inner.seal('1')])
      inner.peer.retryAppDelivery()
      await entered.promise
      const record = innerLane?.pendingRecords()[0]
      if (!record || !innerLane) throw new Error('Missing nested admitted record')
      innerDisposal = inner.peer.dispose()
      await expect.poll(() => innerLane?.eligible(record)).toBe(false)
      release.resolve()
      throw await stopped.promise
    })
    try {
      const binding = openedDeliveryBinding(requireValue(outer.groupCrypto.pending))
      const innerBinding = openedDeliveryBinding(requireValue(inner.groupCrypto.pending))
      if (!binding?.delivery || !innerBinding?.delivery) throw new Error('Missing nested owners')
      outer.messages.set(outer.topicID, [await outer.seal('1')])
      outer.peer.retryAppDelivery()
      const stop = await stopped.promise
      expect(stop).toBeInstanceOf(DeliveryAttemptStopped)
      if (!(stop instanceof DeliveryAttemptStopped))
        throw new Error('Missing actual completion stop')
      expect(stop.key).toEqual(inner.key)
      expect(stop.generation).toBe(innerBinding.generation)
      expect(stop.ids).toEqual(
        (await inner.group.access().pending.list()).map((record) => record.frame.id),
      )
      await expect.poll(() => binding.delivery?.owner.failure()?.error).toBe(stop)
      const record = (await outer.group.access().pending.list())[0]
      if (!record) throw new Error('Missing outer retained row')
      expect(
        stop.names(record.frame, requireValue(binding.generation)),
        'the nested stop cannot name the outer entry',
      ).toBe(false)
      expect(binding.delivery.owner.status(record.frame.id)?.lifecycle).toMatchObject({
        kind: 'active',
        execution: 'backoff',
        failure: { error: stop },
      })
      await expect(outer.peer.drainOpened()).rejects.toBe(stop)
      expect(innerBinding.delivery.owner.failure()).toBeNull()
      expect(
        Object.values(await inner.f.inspectRows()).some((rows) =>
          rows.has('nested-stop-rolled-back'),
        ),
      ).toBe(false)
    } finally {
      release.resolve()
      capture.mockRestore()
      await innerDisposal
      // The foreign failure remains observable through teardown; the row is deliberately retained.
      await outer.close().catch(() => {})
      await inner.close()
    }
  },
)

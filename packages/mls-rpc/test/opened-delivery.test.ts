import { randomIdentity } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import {
  APP_TOPIC_LABEL,
  asLogPosition,
  bindDurableClock,
  createGroupPeer,
  createOpenedAppHandler,
  durableClockOf,
  encodeAppAAD,
  type GroupCrypto,
  type GroupHandlerMetadata,
  type GroupPeerParams,
  type GroupProtocolDefinition,
  type LogHub,
  type MailboxHub,
  normaliseOpenedAppHandler,
  type OpenedAppHandler,
  OpenedDeliveryReentryError,
  openedDeliveryBinding,
  protocolTopic,
  type PendingAppFrame as RpcPendingAppFrame,
} from '@kumiai/rpc'
import { createMemorySourceWire, createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import type { createAppLane as CreateAppLane } from '../../rpc/lib/app-lane.js'
import { createDeliveryWalk } from '../../rpc/lib/delivery-walk.js'
import type { createHubMux as CreateHubMux } from '../../rpc/lib/hub-mux.js'
import {
  bindEntryCapability,
  coordinatorBinding,
  entryCapability,
} from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import {
  drainStoredOpened,
  joinStoredOpened,
  prepareStoredOpened,
  registryOpenedDeliveryContext,
} from '../src/opened-delivery.js'
import { GroupStateConflictError, RegistryRetireHookError } from '../src/persistence-errors.js'
import type {
  GroupKey,
  GroupStores,
  MemoryTransaction,
  PendingAppFrame,
} from '../src/persistence-types.js'
import {
  registryDeliveryAdapter,
  registryDeliveryForEntry,
  registryDeliverySlot,
  replaceRegistryDeliveryForEntry,
} from '../src/record-delivery-adapter.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { retireToSuccessor } from '../src/successor.js'
import { preparedTransition } from './fixtures/closing.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRealGroup } from './fixtures/real-group.js'
import { createRegistryFixture, registryFixtureForceOwnerMarker } from './fixtures/registry.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'
import { createFixtureRegistry } from './fixtures/registry-restoration.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { writeSideRow } from './fixtures/storage-persistence.js'

const protocols = {
  chat: {
    posted: {
      type: 'event',
      retain: 'log',
      data: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
  },
} as const

async function setup(
  mode: 'real-mls' | 'double',
  supplied: boolean,
  contextBinding: 'registry' | 'peer factory' = 'registry',
) {
  const context = createAsyncLocalOwnershipContext()
  const groupID = crypto.randomUUID()
  const fixture = await createRegistryFixture({
    mode,
    setup: 'seeded',
    groupID,
    backgroundMaintenance: 'gated',
    openedDeliveryContext: contextBinding === 'registry' ? context : null,
    deliverOpened: contextBinding === 'registry' ? async () => {} : undefined,
    ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
  })
  const key = { groupID, incarnation: 1 }
  const capability = entryCapability(fixture.device.groups)
  if (capability === null) throw new Error('Missing coordinator')
  const record = (id: string, protocol = 'chat', segment = 4, position = 'Z'): PendingAppFrame => ({
    frame: {
      ...key,
      id,
      protocol,
      procedure: 'posted',
      topicID: `${protocol}-${segment}`,
      segment,
      position,
    },
    payload: encodeEventFrame({ prc: 'posted', data: { text: id } }),
    senderDID: randomIdentity().id,
    epoch: 7,
    idempotencyKey: `original-${id}`,
  })
  const plant = async (records: Array<PendingAppFrame>) =>
    capability.run(
      { groupID: key.groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
      async (stores) => {
        await stores.incarnation(1).pending.put(records)
        await stores.incarnation(1).cursor.save('chat-4', 'A')
      },
    )
  const pending = () => capability.read(key.groupID, (reads) => reads.pendingFrames(1))
  const drain = (
    deliver: OpenedAppHandler<MemoryTransaction> | ((record: PendingAppFrame) => Promise<void>),
  ) =>
    drainStoredOpened({
      persistence: fixture.device.groups,
      key,
      deliver,
      openedDeliveryContext: context,
    })
  return { fixture, key, capability, context, record, plant, pending, drain }
}

test.each(['real-mls', 'double'] as const)(
  'durable registry dispatch requires context while empty drainage does not (%s)',
  async (mode) => {
    const groupID = crypto.randomUUID()
    const fixture = await createRegistryFixture({
      mode,
      groupID,
      setup: 'empty',
      backgroundMaintenance: 'gated',
    })
    const params = {
      persistence: fixture.device,
      providerID: fixture.device.providerID,
      packages: fixture.packages,
      recovery: fixture.environment,
      restore: async () => {
        throw new Error('Unexpected restore')
      },
      restoreCandidate: async () => {
        throw new Error('Unexpected candidate restore')
      },
    }
    expect(() => createFixtureRegistry({ ...params, deliverOpened: async () => {} })).toThrow(
      TypeError,
    )
    expect(() =>
      createFixtureRegistry({
        ...params,
        openedHandler: () => {
          throw new Error('Unexpected resolution')
        },
      }),
    ).toThrow(TypeError)
    const registry = createFixtureRegistry(params)
    await expect(
      Promise.resolve().then(() => registry.drainOpened({ groupID, incarnation: 1 })),
    ).resolves.toBeUndefined()
    await registry.dispose()
    await fixture.close()
  },
)

test('restored live plaintext obtains a reported prefix before callback admission', async () => {
  const env = await setup('double', false)
  await env.plant([env.record('restored')])
  const seen: Array<string> = []
  const running = await startLeaseRotationPeer({
    mode: 'double',
    fixture: env.fixture,
    key: env.key,
    outbox: env.fixture.device.groups.ports(env.key).outbox,
    handler: async () => {
      seen.push('restored')
    },
  })
  try {
    await running.owner.ready
    const peer = running.owner.peer()
    if (peer === null) throw new Error('Missing peer')
    await peer.replay()
    await vi.waitFor(() => expect(seen).toEqual(['restored']))
    expect(await env.pending()).toEqual([])
  } finally {
    await env.drain(async () => {})
    running.owner.dispose()
    await running.owner.drained()
    await env.fixture.close()
  }
})

describe.each(['real-mls', 'double'] as const)('stored opened delivery (%s)', (mode) => {
  describe.each([true, false])('ownership context %s', (supplied) => {
    test('reconstruction drains stored plaintext without reopening frames', async () => {
      const env = await setup(mode, supplied)
      const records = [env.record('first'), env.record('second', 'chat', 5)]
      await env.plant(records)
      const reconstructed = await env.fixture.reopen()
      const access = vi.spyOn(reconstructed.registry, 'access')
      const restores = reconstructed.restores()
      const delivered: Array<PendingAppFrame> = []
      await drainStoredOpened({
        persistence: reconstructed.device.groups,
        key: env.key,
        openedDeliveryContext: env.context,
        deliver: async (record) => {
          delivered.push(record)
        },
      })
      expect(delivered).toEqual(records)
      expect(reconstructed.restores()).toBe(restores)
      expect(access).not.toHaveBeenCalled()
      const capability = entryCapability(reconstructed.device.groups)
      if (capability === null) throw new Error('Missing coordinator')
      expect(await capability.read(env.key.groupID, (reads) => reads.pendingFrames(1))).toEqual([])
      await reconstructed.close()
    })

    test.each(['at-least-once', 'transactional'] as const)(
      'saved plaintext completion survives terminal and unreadable MLS state (%s)',
      async (policy) => {
        const env = await setup(mode, supplied)
        const record = env.record('terminal-restart')
        const probe = env.record('terminal-codec-probe')
        await env.plant([record, probe])
        await env.capability.run(
          { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
          async (reads, closing) => {
            const previous = await reads.state(1)
            if (previous === null || previous.deleted) throw new Error('Missing source')
            const state = { ...previous, terminal: true, version: previous.version + 1 }
            return closing.freeze({
              source: env.key,
              reason: 'terminal',
              prepared: { expected: await reads.lifetime(), value: state },
              domain: { states: [state], lifetime: null },
            })
          },
          async (stores, state) => {
            await stores.incarnation(1).state.save(state)
          },
        )
        await env.fixture.corruptState(env.key, 'unreadable')
        const reopened = await env.fixture.reopen()
        try {
          const completion = createHandlerCompletion({
            persistence: reopened.device.groups,
            key: env.key,
          })
          expect(
            createHandlerCompletion({ persistence: reopened.device.groups, key: env.key }),
          ).toBe(completion)
          await expect(
            completion.complete([probe.frame.id]),
            'saved plaintext codecs and completion need no source admission',
          ).resolves.toBeUndefined()
          const complete = vi.spyOn(completion, 'complete')
          const transact = vi.spyOn(completion, 'transact')
          const effects: Array<string> = []
          const handler = createOpenedAppHandler({
            completion,
            openedDeliveryContext: env.context,
            localDID: 'bob',
            protocols,
            handlers: {
              chat: {
                posted: {
                  mode: policy,
                  handle: async (event: GroupHandlerMetadata & { tx?: MemoryTransaction }) => {
                    expect(event.idempotencyKey).toBe(record.idempotencyKey)
                    expect(event.epoch).toBe(record.epoch)
                    if (event.tx !== undefined)
                      await writeSideRow(event.tx, record.idempotencyKey, new Uint8Array([1]))
                    if (event.idempotencyKey === undefined) throw new Error('Missing saved key')
                    effects.push(event.idempotencyKey)
                  },
                },
              },
            },
          })
          const restores = reopened.restores()
          const access = vi.spyOn(reopened.registry, 'access')
          const deliver = () =>
            drainStoredOpened({
              persistence: reopened.device.groups,
              key: env.key,
              openedDeliveryContext: env.context,
              deliver: handler,
            })
          await deliver()
          expect(effects).toEqual([record.idempotencyKey])
          expect(complete).toHaveBeenCalledTimes(policy === 'at-least-once' ? 1 : 0)
          expect(transact).toHaveBeenCalledTimes(policy === 'transactional' ? 1 : 0)
          await deliver()
          expect(effects, 'terminal restart drains once through canonical completion').toEqual([
            record.idempotencyKey,
          ])
          const entry = entryCapability(reopened.device.groups)
          if (entry === null) throw new Error('Missing completion entry')
          expect(await entry.read(env.key.groupID, (reads) => reads.pendingFrames(1))).toEqual([])
          expect(await entry.read(env.key.groupID, (reads) => reads.appCursor(1, 'chat-4'))).toBe(
            'A',
          )
          expect(reopened.restores(), 'sealed pending codec needs no MLS restorer').toBe(restores)
          expect(access).not.toHaveBeenCalled()
        } finally {
          await reopened.close()
        }
      },
    )

    test('detaching a source removes its handler fallback', async () => {
      const env = await setup(mode, supplied, 'peer factory')
      await env.plant([env.record('detached')])
      const access = await env.fixture.registry.access(env.key.groupID)
      const binding = openedDeliveryBinding(access.pending)
      if (binding === undefined) throw new Error('Missing opened binding')
      const delivered: Array<string> = []
      const report = vi.spyOn(console, 'error').mockImplementation(() => {})
      const source = (name: string) => ({
        prepare: async () => ({ remaining: 0 }),
        handoff: async () => {},
        completed: async () => {},
        deliver: async () => {
          delivered.push(name)
        },
      })
      const detach = binding.attach(env.context, source('detached'))
      detach()
      let settled = false
      const drain = env.fixture.registry.drainOpened(env.key).then(
        () => {
          settled = true
          return null
        },
        (error: unknown) => error,
      )
      let removeReplacement: (() => void) | undefined
      try {
        await vi.waitFor(() =>
          expect(report).toHaveBeenCalledWith(
            '[@kumiai/mls-rpc] Stored app delivery waiting for an opened handler',
            { protocol: 'chat' },
          ),
        )
        expect(delivered).toEqual([])
        expect(settled).toBe(false)
        expect(await env.pending()).toHaveLength(1)
        removeReplacement = binding.attach(env.context, source('replacement'))
        await vi.waitFor(
          async () => {
            await env.fixture.registry.drainOpened(env.key)
            settled = true
          },
          { timeout: 2000 },
        )
        expect(await drain).toBeNull()
        expect(delivered).toEqual(['replacement'])
        expect(await env.pending()).toEqual([])
      } finally {
        removeReplacement ??= binding.attach(env.context, source('cleanup'))
        await drain
        removeReplacement()
        report.mockRestore()
        await env.fixture.close()
      }
    })

    test('failed old anchor blocks newer work in the same protocol only', async () => {
      const env = await setup(mode, supplied)
      await env.plant([
        env.record('A5', 'chat', 5),
        env.record('A4z', 'chat', 4, 'z'),
        env.record('B', 'other'),
        env.record('A4Z', 'chat', 4, 'Z'),
      ])
      const release = defer<void>()
      const seen: Array<string> = []
      const drain = env.drain(async (record) => {
        seen.push(record.frame.id)
        if (record.frame.id === 'A4Z') await release.promise
      })
      await vi.waitFor(() => expect(seen).toEqual(['A4Z', 'B']), {
        timeout: 25_000,
        message: 'old anchor blocks newer work while the other protocol progresses',
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(seen).toEqual(['A4Z', 'B'])
      release.resolve()
      await drain
      expect(seen).toEqual(['A4Z', 'B', 'A4z', 'A5'])
      await env.fixture.close()
    })

    test.each(['fake', 'real'] as const)(
      'rejected handler never completes its pending record with %s timers',
      async (timers) => {
        const env = await setup(mode, supplied)
        const saved = env.record('retry')
        await env.plant([saved])
        if (timers === 'fake') vi.useFakeTimers()
        try {
          let allowed = false
          let calls = 0
          const handler = async (record: PendingAppFrame) => {
            calls++
            expect(record).toEqual(saved)
            if (!allowed) throw new Error('handler refused')
          }
          const drain = env.drain(handler).then(
            () => null,
            (error: unknown) => error,
          )
          await vi.waitFor(() => expect(calls).toBe(1))
          expect(await drain).toMatchObject({ message: 'handler refused' })
          expect(await env.pending()).toEqual([saved])
          allowed = true
          if (timers === 'fake') await vi.advanceTimersByTimeAsync(100)
          await vi.waitFor(() => env.drain(handler))
          expect(calls).toBe(2)
          expect(await env.pending()).toEqual([])
        } finally {
          vi.useRealTimers()
          await env.fixture.close()
        }
      },
    )

    test('unknown protocol blocks without deleting or fetching', async () => {
      const env = await setup(mode, supplied)
      const saved = env.record('unknown', 'unknown')
      await env.plant([saved])
      const sealed = (await env.fixture.inspectRows()).pending
      let registered = false
      const handler = createOpenedAppHandler({
        completion: createHandlerCompletion({
          persistence: env.fixture.device.groups,
          key: env.key,
        }),
        openedDeliveryContext: env.context,
        localDID: 'bob',
        protocols,
        handlers: { chat: { posted: async () => {} } },
      })
      let settled = false
      const deliver = async (record: PendingAppFrame) => {
        if (!registered) await handler.deliver(record)
      }
      const drain = env.drain(deliver).then(
        () => {
          settled = true
          return null
        },
        (error: unknown) => error,
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(settled).toBe(false)
      expect(await drain).toMatchObject({ message: 'Unknown opened protocol: unknown' })
      expect(await env.pending()).toEqual([saved])
      expect((await env.fixture.inspectRows()).pending).toEqual(sealed)
      registered = true
      await vi.waitFor(() => env.drain(deliver))
      await env.fixture.close()
    })

    test('a different group can drain from an opened callback', async () => {
      const env = await setup(mode, supplied)
      const otherID = crypto.randomUUID()
      const key = await env.fixture.registry.seed(await env.fixture.makeHandle(0, otherID), {
        packageUse: null,
      })
      await env.plant([env.record('outer')])
      let calls = 0
      await env.drain(async () => {
        await drainStoredOpened({
          persistence: env.fixture.device.groups,
          key,
          openedDeliveryContext: env.context,
          deliver: async () => {
            calls++
          },
        })
      })
      expect(calls).toBe(0)
      await env.fixture.close()
    })

    test.each(['terminal', 'retired', 'corrupt'] as const)(
      'stored plaintext drains with an unavailable source (%s)',
      async (state) => {
        const env = await setup(mode, supplied)
        const record = env.record('unavailable')
        await env.plant([record])
        if (state === 'retired') {
          const lifetime = await env.fixture.device.groups.load(env.key.groupID)
          if (lifetime === null) throw new Error('Missing lifetime')
          const mutationID = crypto.randomUUID()
          await preparedTransition(
            env.fixture.device.groups,
            { groupID: env.key.groupID, mutationID, expected: lifetime },
            async (_reads) => {
              return {
                states: [],
                lifetime: {
                  ...lifetime,
                  revision: lifetime.revision + 1,
                  activeIncarnation: null,
                  mutationID,
                },
              }
            },
            async (stores) => {
              await stores.lifetime.save({
                ...lifetime,
                revision: lifetime.revision + 1,
                activeIncarnation: null,
                mutationID,
              })
            },
          )
        } else if (state === 'terminal') {
          await env.capability.run(
            { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
            async (reads, closing) => {
              const source = await reads.state(1)
              if (source === null || source.deleted) throw new Error('Missing source')
              const state = { ...source, version: source.version + 1, terminal: true }
              return closing.freeze({
                source: env.key,
                reason: 'terminal',
                prepared: { expected: await reads.lifetime(), value: state },
                domain: { states: [state], lifetime: null },
              })
            },
            async (stores, source) => {
              if (source === null || source.deleted) throw new Error('Missing source')
              await stores.incarnation(1).state.save(source)
            },
          )
        } else await env.fixture.corruptState(env.key, 'unreadable')
        const reopened = await env.fixture.reopen()
        const restored = reopened.restores()
        const delivered: Array<PendingAppFrame> = []
        await drainStoredOpened({
          persistence: reopened.device.groups,
          key: env.key,
          openedDeliveryContext: env.context,
          deliver: async (record) => {
            delivered.push(record)
          },
        })
        expect(delivered).toEqual([record])
        expect(reopened.restores()).toBe(restored)
        await reopened.close()
      },
    )

    test.each(['active', 'retired'] as const)(
      'retired completion cannot advance an unread frontier (%s)',
      async (state) => {
        const env = await setup(mode, supplied)
        await env.plant([env.record('later')])
        if (state === 'retired') {
          const lifetime = await env.fixture.device.groups.load(env.key.groupID)
          if (lifetime === null) throw new Error('Missing lifetime')
          const mutationID = crypto.randomUUID()
          await preparedTransition(
            env.fixture.device.groups,
            { groupID: env.key.groupID, mutationID, expected: lifetime },
            async (_reads) => {
              return {
                states: [],
                lifetime: {
                  ...lifetime,
                  activeIncarnation: null,
                  revision: lifetime.revision + 1,
                  mutationID,
                },
              }
            },
            async (stores) => {
              await stores.lifetime.save({
                ...lifetime,
                activeIncarnation: null,
                revision: lifetime.revision + 1,
                mutationID,
              })
            },
          )
        }
        let completed = false
        const draining = env.drain(async () => {})
        void draining.then(() => {
          completed = true
        })
        await vi.waitFor(() => expect(completed).toBe(true))
        await draining
        expect(
          await env.capability.read(env.key.groupID, (reads) => reads.appCursor(1, 'chat-4')),
        ).toBe('A')
        await env.fixture.close()
      },
    )

    test.each(['service', 'registry drain', 'registry disposal'] as const)(
      'handler cannot await its own %s after an await',
      async (entry) => {
        const env = await setup(mode, supplied)
        await env.plant([env.record('reentry')])
        let result: unknown
        const entered = defer<void>()
        const release = defer<void>()
        const drain = env.drain(async () => {
          await Promise.resolve()
          const nested =
            entry === 'service'
              ? env.drain(async () => {})
              : entry === 'registry drain'
                ? env.fixture.registry.drainOpened(env.key)
                : env.fixture.registry.dispose()
          void nested.catch((error: unknown) => {
            result = error
          })
          await new Promise((resolve) => setTimeout(resolve, 10))
          entered.resolve()
          await release.promise
        })
        await entered.promise
        try {
          expect(result).toBeInstanceOf(OpenedDeliveryReentryError)
        } finally {
          release.resolve()
        }
        await drain
        await env.fixture.close()
      },
    )

    test('default effect before completion crash preserves complete handler metadata', async () => {
      const env = await setup(mode, supplied)
      const saved = env.record('effect')
      await env.plant([saved])
      const effects: Array<unknown> = []
      const handler = (persistence: typeof env.fixture.device.groups) =>
        createOpenedAppHandler({
          localDID: env.fixture.identity.id,
          protocols,
          completion: createHandlerCompletion({ persistence, key: env.key }),
          openedDeliveryContext: env.context,
          handlers: {
            chat: {
              posted: async (event) => {
                effects.push(event)
              },
            },
          },
        })
      const stop = new AbortController()
      env.capability.failureSignal = stop.signal
      const run = env.capability.run.bind(env.capability)
      env.fixture.armNextWorkFault('before-commit')
      let stopped = false
      env.capability.run = async (...args) => {
        try {
          return await run(...args)
        } catch (error) {
          if (!stopped) {
            stopped = true
            stop.abort(new Error('process stopped before completion'))
          }
          throw error
        }
      }
      await expect(env.drain(handler(env.fixture.device.groups))).rejects.toThrow('process stopped')
      env.capability.run = run
      expect(await env.pending()).toEqual([saved])
      const reopened = await env.fixture.reopen()
      await drainStoredOpened({
        persistence: reopened.device.groups,
        key: env.key,
        openedDeliveryContext: env.context,
        deliver: handler(reopened.device.groups),
      })
      const metadata = {
        data: { text: 'effect' },
        message: { payload: { iss: saved.senderDID } },
        frame: saved.frame,
        epoch: saved.epoch,
        incarnation: saved.frame.incarnation,
        idempotencyKey: saved.idempotencyKey,
      }
      expect(effects).toEqual([metadata, metadata])
      await reopened.close()
    })

    test.each(['commit', 'rollback', 'conflict'] as const)(
      'completion ambiguity retains the drain until proof (%s)',
      async (outcome) => {
        const env = await setup(mode, supplied)
        await env.plant([env.record('proof')])
        const pendingBefore = (await env.fixture.inspectRows()).pending
        const proofEntered = defer<void>()
        const proofRelease = defer<void>()
        env.fixture.onPhase('proof', async () => {
          proofEntered.resolve()
          await proofRelease.promise
        })
        const fault = env.fixture.armNextWorkFault('pending')
        const delivered: Array<PendingAppFrame> = []
        let result: unknown = 'pending'
        const drain = env.drain(async (record) => {
          delivered.push(record)
        })
        void drain.then(
          () => {
            result = 'resolved'
          },
          (error: unknown) => {
            result = error
          },
        )
        await fault.rejected
        await proofEntered.promise
        let resolution: unknown = 'pending'
        const resolving = env.fixture.device.groups.resolve(env.key.groupID, await fault.mutationID)
        void resolving.then(
          (value) => {
            resolution = value
          },
          (error: unknown) => {
            resolution = error
          },
        )

        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(result).toBe('pending')
        expect(resolution).toBe('pending')
        expect(delivered).toHaveLength(1)
        await fault.finish(outcome === 'rollback' ? 'rollback' : 'commit')
        if (outcome === 'conflict')
          await registryFixtureForceOwnerMarker(
            env.fixture,
            { groupID: env.key.groupID },
            { mutationID: 'conflicting-owner', revision: 999 },
          )
        expect(result).toBe('pending')
        try {
          if (outcome === 'rollback')
            expect(
              (await env.fixture.inspectRows()).pending,
              'rolled-back completion preserves the canonical pending bytes before proof release',
            ).toEqual(pendingBefore)
        } finally {
          proofRelease.resolve()
        }
        if (outcome === 'conflict') {
          await expect(drain).rejects.toBeInstanceOf(GroupStateConflictError)
          expect(result).toBe(env.capability.failureSignal?.reason)
          await expect(resolving).rejects.toBe(env.capability.failureSignal?.reason)
        } else {
          if (outcome === 'rollback') {
            await expect(drain).rejects.toThrow('Memory commit outcome unknown')
            await vi.waitFor(() =>
              env.drain(async (record) => {
                delivered.push(record)
              }),
            )
          } else await drain
          expect(await resolving).toBe(outcome === 'commit' ? 'committed' : 'rolled-back')
          expect(await env.pending()).toEqual([])
          expect(delivered.every((record) => record.idempotencyKey === 'original-proof')).toBe(true)
        }
        await env.fixture.close().catch(() => {})
      },
    )

    test.each([
      'registry drain',
      'registry disposal',
      'registry peer disposal',
      'registry peer drained',
      'lifecycle retirement',
      'lifecycle switch',
      'lifecycle readmission',
      'lifecycle deletion',
      'lifecycle successor',
    ] as const)('live handler refuses its own %s after an await', async (entry) => {
      const env = await setup(mode, supplied)
      await env.plant([env.record('live-reentry')])
      const entered = defer<void>()
      const invoke = defer<void>()
      const checked = defer<void>()
      const release = defer<void>()
      const beginnings = vi.spyOn(registryRetirement(env.fixture.registry), 'beginRetirement')
      let result: unknown
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          entered.resolve()
          await invoke.promise
          try {
            let nested: Promise<unknown>
            if (entry === 'lifecycle retirement')
              nested = Promise.resolve().then(() => {
                registryRetirement(env.fixture.registry).beginRetirement(env.key)
              })
            else if (entry === 'lifecycle deletion') nested = env.fixture.registry.delete(env.key)
            else if (entry === 'lifecycle readmission')
              nested = env.fixture.registry.seed(await env.fixture.makeHandle(2), {
                replace: true,
                packageUse: null,
              })
            else if (entry === 'lifecycle successor')
              nested = retireToSuccessor({
                registry: env.fixture.registry,
                persistence: env.fixture.device.groups,
                source: env.key,
                successor: { groupID: 'other', incarnation: 1 },
              })
            else if (entry === 'lifecycle switch')
              nested = switchRecovery(env.fixture.registry, await env.fixture.makeHandle(2), {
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
                  destination: { control: { cursor: { position: asLogPosition('1'), epoch: 2 } } },
                },
              })
            else
              nested =
                entry === 'registry drain'
                  ? env.fixture.registry.drainOpened(env.key)
                  : entry === 'registry disposal'
                    ? env.fixture.registry.dispose()
                    : entry === 'registry peer disposal'
                      ? Promise.resolve(running.owner.dispose())
                      : running.owner.drained()
            void nested.catch((error: unknown) => {
              result = error
            })
          } catch (error) {
            result = error
          }
          await new Promise((resolve) => setTimeout(resolve, 10))
          checked.resolve()
          await release.promise
        },
      })
      await entered.promise
      invoke.resolve()
      await checked.promise
      try {
        expect(result).toBeInstanceOf(OpenedDeliveryReentryError)
        if (entry === 'lifecycle deletion') expect(beginnings).not.toHaveBeenCalled()
      } finally {
        release.resolve()
      }
      const peer = running.owner.peer()
      if (peer === null) throw new Error('Missing peer')
      await peer.drainOpened()
      expect(await env.pending()).toEqual([])
      expect(running.owner.status().kind).toBe('running')
      running.owner.dispose()
      await running.owner.drained()
      await env.fixture.close()
    })

    test('opened handler refuses manual recovery before authorisation', async () => {
      const env = await setup(mode, supplied)
      await env.plant([env.record('manual-authorisation')])
      const before = await env.capability.read(env.key.groupID, (reads) => reads.checkpoints())
      let result: unknown
      try {
        await env.drain(async () => {
          await Promise.resolve()
          try {
            await env.fixture.manualRecovery().authoriseManualRecovery(env.key, {
              mode: 'resync',
              targetID: 'selected-hub',
              commitTopicID: 'selected-commits',
              allowOpenFork: false,
            })
          } catch (error) {
            result = error
          }
        })
        expect(result).toBeInstanceOf(OpenedDeliveryReentryError)
        expect(await env.capability.read(env.key.groupID, (reads) => reads.checkpoints())).toEqual(
          before,
        )
      } finally {
        await env.fixture.close()
      }
    })

    test.each(['registry', 'peer factory'] as const)(
      'opened handler refuses overlapping manual recovery while stopPeer awaits it (%s)',
      async (contextBinding) => {
        const env = await setup(mode, supplied, contextBinding)
        expect(registryOpenedDeliveryContext(env.fixture.registry)).toBe(
          contextBinding === 'registry' ? env.context : undefined,
        )
        await env.plant([env.record('overlapping-recovery')])
        const entered = defer<void>()
        const invoke = defer<void>()
        const release = defer<void>()
        let result: unknown
        let recoverAgain: (() => Promise<unknown>) | undefined
        const running = await startLeaseRotationPeer({
          mode,
          fixture: env.fixture,
          key: env.key,
          outbox: env.fixture.device.groups.ports(env.key).outbox,
          openedDeliveryContext: contextBinding === 'peer factory' ? env.context : undefined,
          handler: async () => {
            entered.resolve()
            await invoke.promise
            if (recoverAgain === undefined) throw new Error('Missing repeated recovery')
            await Promise.race([
              recoverAgain().catch((error: unknown) => {
                result = error
              }),
              release.promise,
            ])
            await release.promise
          },
        })
        await running.owner.ready
        await entered.promise
        const peer = running.owner.peer()
        if (peer === null) throw new Error('Missing source peer')
        const stopping = defer<void>()
        const drained = peer.drained.bind(peer)
        const stop = vi.spyOn(peer, 'drained').mockImplementation(async () => {
          stopping.resolve()
          await drained()
        })
        const { FakeHub } = (await import(
          new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
        )) as { FakeHub: new () => LogHub & MailboxHub }
        let recovered = false
        const recovery = env.fixture.safety().recover(env.key, {
          mode: 'resync',
          target: {
            targetID: 'selected-hub',
            hub: new FakeHub(),
            commitTopicID: 'selected-commits',
          },
        })
        void recovery.then(
          () => {
            recovered = true
          },
          () => {},
        )
        try {
          await stopping.promise
          const records = await env.capability.read(env.key.groupID, (reads) => reads.checkpoints())
          const saved = records.find((record) => record.kind === 'manual-recovery')
          if (saved?.kind !== 'manual-recovery') throw new Error('Missing manual authorisation')
          recoverAgain = () => running.owner.runManualRecovery(saved.value)
          invoke.resolve()
          await vi.waitFor(() => expect(result).toBeInstanceOf(OpenedDeliveryReentryError))
          expect(recovered).toBe(false)
          expect(await env.pending()).toHaveLength(1)
          release.resolve()
          await expect(recovery).resolves.toEqual(env.key)
          expect(await env.pending()).toEqual([])
          expect(running.owner.status()).toEqual({ kind: 'running' })
        } finally {
          invoke.resolve()
          release.resolve()
          stop.mockRestore()
          running.owner.dispose()
          await recovery.catch(() => {})
          await running.owner.drained()
          await env.fixture.close()
        }
      },
    )

    test('external registry disposal waits for an admitted handler without using its live completion facade', async () => {
      const env = await setup(mode, supplied)
      await env.plant([env.record('external-disposal')])
      const access = await env.fixture.registry.access(env.key.groupID)
      const liveCompletion = vi.spyOn(access.pending, 'complete')
      const entered = defer<void>()
      const release = defer<void>()
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          entered.resolve()
          await release.promise
        },
      })
      await entered.promise
      let settled = false
      const disposal = env.fixture.registry.dispose()
      void disposal.then(() => {
        settled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(settled).toBe(false)
      release.resolve()
      await disposal
      expect(liveCompletion).not.toHaveBeenCalled()
      expect(await env.pending()).toEqual([])
      running.owner.dispose()
      await running.owner.drained()
      await env.fixture.close()
    })

    test('disposal does not release an opened drain waiter', async () => {
      const env = await setup(mode, supplied)
      await env.plant([env.record('disposal')])
      const entered = defer<void>()
      const release = defer<void>()
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          entered.resolve()
          await release.promise
        },
      })
      await entered.promise
      const peer = running.owner.peer()
      if (peer === null) throw new Error('Missing peer')
      let settled = false
      const drain = peer.drainOpened()
      void drain.then(() => {
        settled = true
      })
      await peer.dispose()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(settled).toBe(false)
      const proofEntered = defer<void>()
      const proofRelease = defer<void>()
      env.fixture.onPhase('proof', async () => {
        proofEntered.resolve()
        await proofRelease.promise
      })
      const fault = env.fixture.armNextWorkFault('pending')
      release.resolve()
      await fault.rejected
      await proofEntered.promise
      expect(settled).toBe(false)
      await fault.finish('commit')
      expect(settled).toBe(false)
      proofRelease.resolve()
      await drain
      await peer.drained()
      running.owner.dispose()
      await running.owner.drained()
      expect(await env.pending()).toEqual([])
      await env.fixture.close()
    })

    test.each(['at-least-once', 'transactional'] as const)(
      'disposed fallback refuses unadmitted records but keeps admitted completion (%s)',
      async (policy) => {
        const env = await setup(mode, supplied)
        const records = [env.record('first'), env.record('second', 'chat', 5)]
        const entered = defer<void>()
        const first = defer<void>()
        const second = defer<void>()
        let liveCalls = 0
        const running = await startLeaseRotationPeer({
          mode,
          fixture: env.fixture,
          key: env.key,
          outbox: env.fixture.device.groups.ports(env.key).outbox,
          handler: {
            mode: policy,
            handle: async () => {
              liveCalls++
              entered.resolve()
              await (liveCalls === 1 ? first.promise : second.promise)
            },
          },
        })
        await running.owner.ready
        await env.plant(records)
        const peer = running.owner.peer()
        if (peer === null) throw new Error('Missing peer')
        let opened = false
        const drain = peer.drainOpened().then(() => {
          opened = true
        })
        await entered.promise
        const disposing = peer.dispose()
        const drained = peer.drained()
        try {
          expect(opened).toBe(false)
          first.resolve()
          await disposing
          await vi.waitFor(async () => expect(await env.pending()).toEqual(records.slice(1)))
          await drained
          expect(liveCalls).toBe(1)
          expect(opened).toBe(false)
          const cold: Array<PendingAppFrame> = []
          await env.drain(async (record) => {
            cold.push(record)
          })
          expect(cold).toEqual(records.slice(1))
          expect(await env.pending()).toEqual([])
          await vi.waitFor(() => expect(opened).toBe(true), { timeout: 500 })
          await drain
          expect(liveCalls).toBe(1)
        } finally {
          first.resolve()
          await disposing
          second.resolve()
          await disposing
          await drained
          running.owner.dispose()
          await running.owner.drained()
          await env.fixture.close()
        }
      },
    )

    test.each(['dispose start', 'drained'] as const)(
      'disposed peers withdraw fallback while retaining their opened waiter: %s',
      async (stage) => {
        const env = await setup(mode, supplied, 'peer factory')
        const records = [env.record('first'), env.record('second', 'chat', 5)]
        await env.plant(records)
        const entered = defer<void>()
        const release = defer<void>()
        const oldCalls: Array<unknown> = []
        const replacementCalls: Array<unknown> = []
        const running = await startLeaseRotationPeer({
          mode,
          fixture: env.fixture,
          key: env.key,
          outbox: env.fixture.device.groups.ports(env.key).outbox,
          openedDeliveryContext: env.context,
          handler: async (event) => {
            oldCalls.push(event.data)
            entered.resolve()
            await release.promise
          },
        })
        await entered.promise
        const peer = running.owner.peer()
        if (peer === null) throw new Error('Missing peer')
        const access = await env.fixture.registry.access(env.key.groupID)
        const binding = openedDeliveryBinding(access.pending)
        if (binding === undefined) throw new Error('Missing opened binding')
        let opened = false
        const openedDrain = peer.drainOpened().then(() => {
          opened = true
        })
        let detachReplacement: (() => void) | undefined
        try {
          const disposal = peer.dispose()
          expect(opened).toBe(false)
          if (stage === 'drained') {
            await disposal
            release.resolve()
            await peer.drained()
            expect(oldCalls).toEqual([{ text: 'first' }])
            expect(await env.pending()).toEqual(records.slice(1))
            expect(opened).toBe(false)
          }
          detachReplacement = binding.attach(env.context, {
            prepare: async () => ({ remaining: 0 }),
            handoff: async () => {},
            completed: async () => {},
            deliver: createOpenedAppHandler({
              completion: createHandlerCompletion({
                persistence: env.fixture.device.groups,
                key: env.key,
              }),
              openedDeliveryContext: env.context,
              localDID: env.fixture.identity.id,
              protocols,
              handlers: {
                chat: {
                  posted: async (event) => {
                    replacementCalls.push(event.data)
                  },
                },
              },
            }).deliver,
          })
          const storedDrain = env.fixture.registry.drainOpened(env.key)
          release.resolve()
          await storedDrain
          await disposal
          await peer.drained()
          await openedDrain
          await env.fixture.registry.drainOpened(env.key)
          expect(oldCalls).toEqual([{ text: 'first' }])
          expect(replacementCalls).toEqual([{ text: 'second' }])
          expect(await env.pending()).toEqual([])
        } finally {
          release.resolve()
          detachReplacement?.()
          await env.drain(async () => {})
          await openedDrain
          running.owner.dispose()
          await running.owner.drained()
          await env.fixture.close()
        }
      },
    )

    test('suspended live delivery does not block another protocol during cold handoff', async () => {
      const env = await setup(mode, supplied)
      const records = [env.record('A4'), env.record('A5', 'chat', 5), env.record('B', 'other')]
      await env.plant(records)
      const entered = defer<void>()
      const release = defer<void>()
      let liveCalls = 0
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          liveCalls++
          entered.resolve()
          await release.promise
        },
      })
      await entered.promise
      const seen: Array<string> = []
      let settled = false
      const drain = env.drain(async (record) => {
        seen.push(record.frame.id)
      })
      void drain.then(() => {
        settled = true
      })
      try {
        await vi.waitFor(
          async () => {
            expect([...seen]).toEqual(['B'])
            expect(await env.pending()).toEqual(records.slice(0, 2))
          },
          { timeout: 500 },
        )
        expect(settled).toBe(false)
        expect(liveCalls).toBe(1)
      } finally {
        release.resolve()
        await drain
        running.owner.dispose()
        await running.owner.drained()
        await env.fixture.close()
      }
      expect(seen).toEqual(['B', 'A5'])
      expect(liveCalls).toBe(1)
    })

    test.each(['drain', 'delete', 'readmit', 'switch'] as const)(
      'late completion promise is awaited before lifecycle handoff: %s',
      async (entry) => {
        const { createAppLane } = (await import(
          new URL('../../rpc/lib/app-lane.js', import.meta.url).href
        )) as { createAppLane: typeof CreateAppLane }
        const { createHubMux } = (await import(
          new URL('../../rpc/lib/hub-mux.js', import.meta.url).href
        )) as { createHubMux: typeof CreateHubMux }
        const { DurableFakeHub } = (await import(
          new URL('../../rpc/test/fixtures/durable-fake-hub.ts', import.meta.url).href
        )) as { DurableFakeHub: new () => LogHub }
        const { createFakeCrypto } = (await import(
          new URL('../../rpc/test/fixtures/fake-crypto.ts', import.meta.url).href
        )) as {
          createFakeCrypto(params: {
            epoch: number
            localDID: string
            pending?: {
              persistOpened(state: Uint8Array, record: RpcPendingAppFrame): Promise<void>
              list(): Promise<Array<RpcPendingAppFrame>>
              complete(id: string): Promise<void>
            }
          }): GroupCrypto
        }
        const env = await setup(mode, supplied)
        const stop = new AbortController()
        const failureSignal = env.capability.failureSignal
        env.capability.failureSignal = AbortSignal.any([
          stop.signal,
          ...(failureSignal === undefined ? [] : [failureSignal]),
        ])
        const access = await env.fixture.registry.access(env.key.groupID)
        const binding = openedDeliveryBinding(access.pending)
        if (binding === undefined) throw new Error('Missing opened binding')
        const hub = new DurableFakeHub()
        const localDID = env.fixture.identity.id
        const mux = createHubMux({
          sourceWire: createMemorySourceWire(),
          hub,
          localDID,
          onReceiveEnded() {},
        })
        const entered = defer<void>()
        const releaseHandler = defer<void>()
        const reading = defer<void>()
        const releaseRead = defer<void>()
        const completing = defer<void>()
        const releaseCompletion = defer<void>()
        const receiver = createFakeCrypto({
          epoch: 1,
          localDID,
          pending: {
            async persistOpened(_state, record) {
              await env.plant([record])
            },
            list: env.pending,
            complete: (id) => binding.complete(id),
          },
        })
        const anchor = await receiver.exportSecret({ label: APP_TOPIC_LABEL })
        const topicID = protocolTopic({
          secret: anchor.secret,
          epoch: anchor.epoch,
          protocol: 'chat',
        })
        const cursor = env.fixture.device.groups.ports(env.key).cursor
        const completion = createHandlerCompletion({
          persistence: env.fixture.device.groups,
          key: env.key,
        })
        const complete = completion.complete.bind(completion)
        const lateCompletion = vi.spyOn(completion, 'complete').mockImplementation(async (ids) => {
          await complete(ids)
          completing.resolve()
          await releaseCompletion.promise
        })
        const lane = createAppLane({
          deliveryWalk: createDeliveryWalk(),
          groupKey: env.key,
          mux,
          crypto: receiver,
          localDID,
          protocols,
          eventHandlers: new Map(),
          retentionSeconds: 60,
          appliedEpoch: () => 1,
          anchor: () => anchor,
          groupID: () => env.key.groupID,
          appCursorStore: cursor,
          claimOpened: (record, fn) => binding.claim(record, fn),
          openedFailureSignal: binding.failureSignal,
          completion,
          openedHandler: normaliseOpenedAppHandler({
            completion,
            openedDeliveryContext: env.context,
            deliver: async () => {
              entered.resolve()
              await releaseHandler.promise
            },
          }),
        })
        const detach = binding.attach(env.context, {
          prepare: () => lane.prepareOpenedDrain(),
          handoff: () => lane.handoffOpened(),
          completed: (id) => lane.acknowledgeOpened(id),
          deliver: async () => {
            entered.resolve()
            await releaseHandler.promise
          },
        })
        let lifecycle: () => Promise<unknown> = () => env.fixture.registry.delete(env.key)
        if (entry === 'readmit') {
          const candidate = await env.fixture.makeHandle(2)
          lifecycle = async () =>
            env.fixture.registry.seed(candidate, {
              replace: true,
              packageUse: await env.fixture.packageUse(),
            })
        } else if (entry === 'switch') {
          const recovery = await env.fixture.confirmedRecovery(env.key, {
            confirm: true,
            format: 'legacy',
          })
          lifecycle = async () =>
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
        }
        const read = env.capability.read
        let drain: Promise<void> | undefined
        let settled = false
        let coldCalls = 0
        try {
          const senderDID = randomIdentity().id
          const sender = createFakeCrypto({ epoch: 1, localDID: senderDID })
          const payload = await sender.wrap({
            bytes: encodeEventFrame({ prc: 'posted', data: { text: 'retained' } }),
            aad: encodeAppAAD({ topicID, intent: 'log' }),
          })
          const published = await hub.publish({ topicID, senderDID, payload, retain: 'log' })
          await lane.deliver()
          await entered.promise
          let firstRead = true
          env.capability.read = async (...args) => {
            if (firstRead) {
              firstRead = false
              reading.resolve()
              await releaseRead.promise
            }
            return read(...args)
          }
          drain =
            entry === 'drain'
              ? env.drain(async () => {
                  coldCalls++
                })
              : lifecycle().then(() => {})
          void drain.then(
            () => {
              settled = true
            },
            () => {},
          )
          await reading.promise
          releaseHandler.resolve()
          await completing.promise
          expect(await env.pending()).toEqual([])
          releaseRead.resolve()
          await new Promise((resolve) => setTimeout(resolve, 100))
          expect({ settled, cursor: await cursor.load(topicID), coldCalls }).toEqual({
            settled: false,
            cursor: published.sequenceID,
            coldCalls: 0,
          })
          releaseCompletion.resolve()
          await drain
          expect(await cursor.load(topicID)).toBe(entry === 'delete' ? null : published.sequenceID)
          if (entry === 'readmit' || entry === 'switch')
            expect(
              await env.fixture.device.groups
                .ports({ ...env.key, incarnation: 2 })
                .cursor.load(topicID),
            ).toBeNull()
          expect(coldCalls).toBe(0)
        } finally {
          releaseHandler.resolve()
          releaseRead.resolve()
          releaseCompletion.resolve()
          env.capability.read = read
          lateCompletion.mockRestore()
          if (!settled) stop.abort(new Error('Lifecycle witness ended'))
          await drain?.catch(() => {})
          lane.dispose()
          await lane.idle().catch(() => {})
          detach()
          mux.dispose()
          env.capability.failureSignal = failureSignal
          await env.fixture.close().catch((error: unknown) => {
            if (error !== stop.signal.reason) throw error
          })
        }
      },
    )

    test('independent live protocol completes during the failed protocol backoff', async () => {
      const env = await setup(mode, supplied)
      await env.plant([env.record('A4'), env.record('A5', 'chat', 5), env.record('B', 'other')])
      const delivery = registryDeliveryForEntry({
        binding: coordinatorBinding(env.fixture.device.groups) as object,
        capability: env.capability,
        key: env.key,
      })
      const failed = defer<void>()
      const otherDelivered = defer<{
        retryAt: number | null | undefined
        execution: string | undefined
        at: number
        calls: number
      }>()
      const failure = new Error('live handler refused')
      const subscription = delivery.owner.subscribe((event) => {
        if (event.id === 'A4' && event.failure?.error === failure) failed.resolve()
      })
      let otherCompleted = false
      let calls = 0
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          calls++
          throw failure
        },
        otherHandler: async () => {
          await failed.promise
          const a4 = delivery.owner.snapshot().records.find(({ id }) => id === 'A4')
          otherCompleted = true
          otherDelivered.resolve({
            retryAt: a4?.lifecycle.kind === 'active' ? a4.lifecycle.nextRetryAt : undefined,
            execution: a4?.lifecycle.kind === 'active' ? a4.lifecycle.execution : undefined,
            at: Date.now(),
            calls,
          })
        },
      })
      try {
        await vi.waitFor(() =>
          expect(otherCompleted, 'an independent protocol completes while A is backing off').toBe(
            true,
          ),
        )
        const observed = await otherDelivered.promise
        expect(observed.execution).toBe('backoff')
        expect(observed.retryAt).toBeGreaterThan(observed.at)
        expect(observed.calls).toBe(1)
        await vi.waitFor(
          async () => {
            expect((await env.pending()).map(({ frame }) => frame.id)).toEqual(['A4', 'A5'])
          },
          { timeout: 25_000 },
        )
      } finally {
        failed.resolve()
        subscription.unsubscribe()
        running.owner.dispose()
        await expect(running.owner.drained()).resolves.toBeUndefined()
        await env.fixture.close()
      }
    })

    test('stored dispatcher survives settlement while the stored join awaits handoff', async () => {
      const env = await setup(mode, supplied)
      const old = env.record('settles-in-handoff')
      const cold = env.record('unregistered-cold-row')
      await env.plant([old])
      const binding = coordinatorBinding(env.fixture.device.groups)
      if (binding === null) throw new Error('Missing binding')
      const delivery = registryDeliveryForEntry({
        binding,
        capability: env.capability,
        key: env.key,
      })
      delivery.owner.register(old)
      const slot = registryDeliverySlot(binding, env.key)
      const observed = defer<{ retained: boolean; unregistered: boolean }>()
      const release = defer<void>()
      const source = {
        prepare: async () => ({ remaining: 0 }),
        handoff: async () => {
          const install = slot.installDispatcher
          await createHandlerCompletion({
            persistence: env.fixture.device.groups,
            key: env.key,
          }).complete([old.frame.id])
          await vi.waitFor(() => expect(delivery.owner.isSettled(old.frame.id)).toBe(true), {
            timeout: 25_000,
          })
          await env.plant([cold])
          observed.resolve({
            retained: install !== undefined && slot.installDispatcher === install,
            unregistered: delivery.owner.status(cold.frame.id) === undefined,
          })
          await release.promise
        },
        completed: async () => {},
        canDeliver: () => false,
        deliver: async () => {},
      }
      slot.sources.add(source)
      const deliver = vi.fn(async () => {})
      const joining = env.drain(deliver)
      void joining.catch(() => {})
      try {
        expect(await observed.promise).toEqual({ retained: true, unregistered: true })
        release.resolve()
        await joining
        expect(deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ frame: cold.frame }),
        )
        expect(await env.pending()).toEqual([])
        expect(slot.installDispatcher).toBeUndefined()
      } finally {
        release.resolve()
        slot.sources.delete(source)
        delivery.owner.fail(new Error('witness ended'))
        await joining.catch(() => {})
        await env.fixture.close()
      }
    })

    test('failed old anchor blocks newer work in the same protocol only after live handoff', async () => {
      const env = await setup(mode, supplied)
      const records = [env.record('A4'), env.record('A5', 'chat', 5), env.record('B', 'other')]
      await env.plant(records)
      const entered = defer<void>()
      const release = defer<void>()
      let refuse = true
      const failure = new Error('live handler refused')
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          entered.resolve()
          await release.promise
          if (refuse) throw failure
        },
      })
      await entered.promise
      const coldRelease = defer<void>()
      let a4Completed = false
      let a5BeforeA4Completed = false
      const seen: Array<string> = []
      // Each protocol advances independently after the live handoff.
      const deliver = async (record: RpcPendingAppFrame) => {
        seen.push(record.frame.id)
        if (record.frame.id === 'A5') a5BeforeA4Completed ||= !a4Completed
        if (record.frame.id === 'A4') {
          await coldRelease.promise
          a4Completed = true
        }
      }
      const drain = env.drain(deliver).then(
        () => null,
        (error: unknown) => error,
      )
      release.resolve()
      try {
        await vi.waitFor(
          async () => {
            expect(seen).toHaveLength(2)
            expect(new Set(seen)).toEqual(new Set(['B', 'A4']))
            expect(a4Completed).toBe(false)
            expect(await env.pending()).toEqual(records.slice(0, 2))
          },
          { timeout: 25_000, message: 'live handoff retains the blocked protocol prefix' },
        )
        // Live and stored health now observe the same failed owner, while retries keep running.
        expect(await drain).toBe(failure)
        await expect(env.drain(deliver)).rejects.toBe(failure)
        // Keep the controller-required 50ms hold window before releasing A4.
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(seen).toHaveLength(2)
        expect(new Set(seen)).toEqual(new Set(['B', 'A4']))
        expect(a4Completed).toBe(false)
        expect(await env.pending()).toEqual(records.slice(0, 2))
      } finally {
        refuse = false
        coldRelease.resolve()
      }
      await vi.waitFor(() => env.drain(deliver))
      expect(a5BeforeA4Completed, 'A5 delivered before A4 completed').toBe(false)
      expect(seen).toHaveLength(3)
      expect(new Set(seen)).toEqual(new Set(['B', 'A4', 'A5']))
      expect(seen.indexOf('A5')).toBeGreaterThan(seen.indexOf('A4'))
      expect(a4Completed).toBe(true)
      running.owner.dispose()
      await running.owner.drained()
      await env.fixture.close()
    })

    test('already running live delivery and cold drain never overlap a callback', async () => {
      const env = await setup(mode, supplied)
      await env.plant([env.record('live')])
      const entered = defer<void>()
      const release = defer<void>()
      let live = 0
      const running = await startLeaseRotationPeer({
        mode,
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {
          live++
          entered.resolve()
          await release.promise
          live--
        },
      })
      await entered.promise
      const access = await env.fixture.registry.access(env.key.groupID)
      const binding = openedDeliveryBinding(access.pending)
      if (binding === undefined) throw new Error('Missing delivery binding')
      let duplicate = 0
      const claimed = binding.claim(env.record('live'), async () => {
        duplicate++
      })
      let cold = 0
      let settled = false
      const drain = env.drain(async () => {
        expect(live).toBe(0)
        cold++
      })
      void drain.then(() => {
        settled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(settled).toBe(false)
      expect(cold).toBe(0)
      expect(duplicate).toBe(0)
      release.resolve()
      await drain
      expect(await claimed).toBe(false)
      expect(duplicate).toBe(0)
      expect(cold).toBe(0)
      expect(await env.pending()).toEqual([])
      running.owner.dispose()
      await running.owner.drained()
      await env.fixture.close()
    })
  })
})

for (const mode of ['real-mls', 'double'] as const) {
  for (const supplied of [false, true]) {
    describe(`handler lifecycle policies (${mode}, ownership ${supplied})`, () => {
      test('cold drain retains claim until canonical completion settles', async () => {
        const env = await setup(mode, supplied)
        const stop = new AbortController()
        env.capability.failureSignal = AbortSignal.any([
          stop.signal,
          ...(env.capability.failureSignal === undefined ? [] : [env.capability.failureSignal]),
        ])
        await env.plant([env.record('late-proof')])
        const completion = createHandlerCompletion({
          persistence: env.fixture.device.groups,
          key: env.key,
        })
        const original = completion.complete.bind(completion)
        const completing = defer<void>()
        const release = defer<void>()
        const complete = vi.spyOn(completion, 'complete').mockImplementation(async (ids) => {
          await original(ids)
          completing.resolve()
          await release.promise
        })
        let settled = false
        const drain = env
          .drain(async () => {})
          .then(() => {
            settled = true
          })
        void drain.catch(() => {})
        try {
          await completing.promise
          expect(await env.pending()).toEqual([])
          expect(settled).toBe(false)
          release.resolve()
          await drain
        } finally {
          release.resolve()
          stop.abort(new Error('Drain witness ended'))
          await drain.catch(() => {})
          complete.mockRestore()
          await env.fixture.close()
        }
      })

      test.each(['at-least-once', 'transactional'] as const)(
        'cold handoff calls canonical completion once per record (%s)',
        async (policy) => {
          const env = await setup(mode, supplied, 'peer factory')
          await env.plant([env.record('first'), env.record('second', 'chat', 5)])
          const completion = createHandlerCompletion({
            persistence: env.fixture.device.groups,
            key: env.key,
          })
          const complete = vi.spyOn(completion, 'complete')
          const transact = vi.spyOn(completion, 'transact')
          const entered = defer<void>()
          const release = defer<void>()
          const effects: Array<unknown> = []
          const running = await startLeaseRotationPeer({
            mode,
            fixture: env.fixture,
            key: env.key,
            outbox: env.fixture.device.groups.ports(env.key).outbox,
            openedDeliveryContext: env.context,
            handler: {
              mode: policy,
              handle: async (event: { data: unknown }) => {
                effects.push(event.data)
                if (effects.length === 1) {
                  entered.resolve()
                  await release.promise
                }
              },
            },
          })
          let drain: Promise<void> | undefined
          try {
            await entered.promise
            drain = env.fixture.registry.drainOpened(env.key)
            await new Promise((resolve) => setTimeout(resolve, 30))
            expect(effects).toEqual([{ text: 'first' }])
            release.resolve()
            await drain
            expect(effects).toEqual([{ text: 'first' }, { text: 'second' }])
            expect(complete.mock.calls).toEqual(
              policy === 'at-least-once' ? [[['first']], [['second']]] : [],
            )
            expect(transact.mock.calls.map(([ids]) => ids)).toEqual(
              policy === 'transactional' ? [['first'], ['second']] : [],
            )
            expect(await env.pending()).toEqual([])
          } finally {
            release.resolve()
            await drain
            running.owner.dispose()
            await running.owner.drained()
            complete.mockRestore()
            transact.mockRestore()
            await env.fixture.close()
          }
        },
      )

      test.each(['at-least-once', 'transactional'] as const)(
        'registry resolves cold dispatchers independently for two groups (%s)',
        async (policy) => {
          const context = createAsyncLocalOwnershipContext()
          const resolved: Array<ReturnType<typeof createHandlerCompletion>> = []
          const effects: Array<string> = []
          let fixture: Awaited<ReturnType<typeof createRegistryFixture>>
          fixture = await createRegistryFixture({
            mode,
            groupID: crypto.randomUUID(),
            setup: 'empty',
            backgroundMaintenance: 'gated',
            ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
            openedDeliveryContext: context,
            openedHandler: (binding) => {
              expect(binding.openedDeliveryContext).toBe(context)
              expect(binding.completion).toBe(
                createHandlerCompletion({ persistence: fixture.device.groups, key: binding.key }),
              )
              expect(binding.completion.key).toEqual(binding.key)
              resolved.push(binding.completion)
              return createOpenedAppHandler({
                ...binding,
                localDID: fixture.identity.id,
                protocols,
                handlers: {
                  chat: {
                    posted: {
                      mode: policy,
                      handle: async (event: { frame: { groupID: string } }) => {
                        effects.push(event.frame.groupID)
                      },
                    },
                  },
                },
              })
            },
          })
          try {
            const keys = await Promise.all(
              [crypto.randomUUID(), crypto.randomUUID()].map(async (groupID) =>
                fixture.registry.seed(await fixture.makeHandle(0, groupID), { packageUse: null }),
              ),
            )
            const capability = entryCapability(fixture.device.groups)
            if (capability === null) throw new Error('Missing capability')
            for (const key of keys) {
              await capability.run(
                { groupID: key.groupID, mutationID: crypto.randomUUID() },
                async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
                async (stores) => {
                  await stores.incarnation(key.incarnation).pending.put([
                    {
                      frame: {
                        ...key,
                        id: 'same-id',
                        protocol: 'chat',
                        procedure: 'posted',
                        segment: 0,
                        topicID: 'shared-topic',
                        position: '2',
                      },
                      senderDID: randomIdentity().id,
                      epoch: 0,
                      payload: encodeEventFrame({ prc: 'posted', data: { text: key.groupID } }),
                      idempotencyKey: key.groupID,
                    },
                  ])
                  await stores.incarnation(key.incarnation).cursor.save('shared-topic', '1')
                },
              )
            }
            const drains = await Promise.allSettled(
              keys.map((key) => fixture.registry.drainOpened(key)),
            )
            expect(drains.map((drain) => drain.status)).toEqual(['fulfilled', 'fulfilled'])
            expect(effects.sort()).toEqual(keys.map((key) => key.groupID).sort())
            expect(resolved).toHaveLength(2)
            expect(resolved[0]).not.toBe(resolved[1])
            for (const key of keys) {
              expect(
                await capability.read(key.groupID, (reads) => reads.pendingFrames(key.incarnation)),
              ).toEqual([])
              expect(
                await capability.read(key.groupID, (reads) =>
                  reads.appCursor(key.incarnation, 'shared-topic'),
                ),
              ).toBe('1')
            }
          } finally {
            await fixture.close()
          }
        },
      )

      test.each([
        ['at-least-once', 'attached fallback'],
        ['transactional', 'attached fallback'],
        ['at-least-once', 'resolver'],
        ['transactional', 'resolver'],
        ['at-least-once', 'raw override'],
      ] as const)(
        'attached fallback and registry override retain context after await (%s, %s)',
        async (policy, source) => {
          const context = createAsyncLocalOwnershipContext()
          const groupID = crypto.randomUUID()
          const key = { groupID, incarnation: 1 }
          const release = defer<void>()
          const entered = defer<void>()
          let diagnostic: unknown
          let nested: Promise<void> | undefined
          const invoke = vi.fn(async () => {
            await Promise.resolve()
            nested = fixture.registry.delete(key)
            void nested.catch((error: unknown) => {
              diagnostic = error
            })
            entered.resolve()
            await release.promise
          })
          const resolve: NonNullable<
            Parameters<typeof createRegistryFixture>[0]['openedHandler']
          > = (binding) =>
            createOpenedAppHandler({
              ...binding,
              localDID: fixture.identity.id,
              protocols,
              handlers: { chat: { posted: { mode: policy, handle: invoke } } },
            })
          const fixture = await createRegistryFixture({
            mode,
            groupID,
            setup: 'seeded',
            backgroundMaintenance: 'gated',
            ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
            openedDeliveryContext: context,
            ...(source === 'resolver'
              ? { openedHandler: resolve }
              : source === 'raw override'
                ? { deliverOpened: invoke }
                : {}),
          })
          const access = await fixture.registry.access(groupID)
          const completion = createHandlerCompletion({ persistence: fixture.device.groups, key })
          const binding = openedDeliveryBinding(access.pending)
          if (binding === undefined) throw new Error('Missing opened binding')
          const fallback = resolve({ key, completion, openedDeliveryContext: context })
          if (source !== 'attached fallback')
            vi.spyOn(fallback, 'deliver').mockRejectedValue(new Error('Override lost precedence'))
          const detach = binding.attach(context, {
            prepare: async () => ({ remaining: 0 }),
            handler: fallback,
            handoff: async () => {},
            completed: async () => {},
          })
          const capability = entryCapability(fixture.device.groups)
          if (capability === null) throw new Error('Missing capability')
          const other = await fixture.registry.seed(
            await fixture.makeHandle(0, crypto.randomUUID()),
            { packageUse: null },
          )
          await capability.run(
            { groupID, mutationID: crypto.randomUUID() },
            async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
            async (stores) =>
              stores.incarnation(1).pending.put([
                {
                  frame: {
                    ...key,
                    id: 'context',
                    protocol: 'chat',
                    procedure: 'posted',
                    segment: 0,
                    topicID: 'chat',
                    position: '1',
                  },
                  senderDID: randomIdentity().id,
                  epoch: 0,
                  payload: encodeEventFrame({ prc: 'posted', data: { text: 'context' } }),
                  idempotencyKey: 'context',
                },
              ]),
          )
          const drain = fixture.registry.drainOpened(key)
          try {
            await entered.promise
            await vi.waitFor(() => expect(diagnostic).toBeInstanceOf(OpenedDeliveryReentryError))
            expect(context.get()).toBeUndefined()
            await fixture.registry.drainOpened(other)
            release.resolve()
            await drain
            await nested?.catch(() => {})
            expect(invoke).toHaveBeenCalledOnce()
          } finally {
            release.resolve()
            await drain.catch(() => {})
            await nested?.catch(() => {})
            detach()
            await fixture.close()
          }
        },
      )

      test.each(['at-least-once', 'transactional'] as const)(
        'cold dispatcher after incarnation switch uses the requested key (%s)',
        async (policy) => {
          const context = createAsyncLocalOwnershipContext()
          const groupID = crypto.randomUUID()
          const resolved: Array<ReturnType<typeof createHandlerCompletion<MemoryTransaction>>> = []
          const effects: Array<number> = []
          let fixture: Awaited<ReturnType<typeof createRegistryFixture>>
          fixture = await createRegistryFixture({
            mode,
            groupID,
            setup: 'seeded',
            backgroundMaintenance: 'gated',
            openedDeliveryContext: context,
            ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
            openedHandler: (binding) => {
              expect(binding.completion).toBe(
                createHandlerCompletion({ persistence: fixture.device.groups, key: binding.key }),
              )
              expect(binding.completion.key).toEqual(binding.key)
              resolved.push(binding.completion)
              return createOpenedAppHandler({
                ...binding,
                localDID: fixture.identity.id,
                protocols,
                handlers: {
                  chat: {
                    posted: {
                      mode: policy,
                      handle: async (event: { incarnation: number }) => {
                        effects.push(event.incarnation)
                      },
                    },
                  },
                },
              })
            },
          })
          const capability = entryCapability(fixture.device.groups)
          if (capability === null) throw new Error('Missing capability')
          const oldKey = { groupID, incarnation: 1 }
          const plant = async (key: GroupKey) =>
            capability.run(
              { groupID, mutationID: crypto.randomUUID() },
              async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
              async (stores) => {
                await stores.incarnation(key.incarnation).pending.put([
                  {
                    frame: {
                      ...key,
                      id: 'reused-id',
                      protocol: 'chat',
                      procedure: 'posted',
                      segment: 0,
                      topicID: 'reused-topic',
                      position: '2',
                    },
                    senderDID: randomIdentity().id,
                    epoch: key.incarnation,
                    payload: encodeEventFrame({ prc: 'posted', data: { text: 'switched' } }),
                    idempotencyKey: `key-${key.incarnation}`,
                  },
                ])
                await stores.incarnation(key.incarnation).cursor.save('reused-topic', '1')
              },
            )
          try {
            await plant(oldKey)
            await fixture.registry.drainOpened(oldKey)
            const oldCompletion = createHandlerCompletion({
              persistence: fixture.device.groups,
              key: oldKey,
            })
            const recovery = await fixture.confirmedRecovery(oldKey, {
              confirm: true,
              format: 'legacy',
            })
            const newKey = await switchRecovery(fixture.registry, recovery.candidate, {
              source: await fixture.registry.recoverySource(groupID),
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
            await plant(newKey)
            const before = await fixture.inspectRows()
            await oldCompletion.complete(['reused-id'])
            expect(await fixture.inspectRows()).toEqual(before)
            expect(
              await capability.read(groupID, (reads) => reads.appCursor(1, 'reused-topic')),
            ).toBe('1')
            fixture = await fixture.reopen()
            await fixture.registry.drainOpened(oldKey)
            await fixture.registry.drainOpened(newKey)
            const current = entryCapability(fixture.device.groups)
            if (current === null) throw new Error('Missing reconstructed capability')
            expect(
              await current.read(groupID, (reads) => reads.pendingFrames(newKey.incarnation)),
            ).toEqual([])
            expect(
              await current.read(groupID, (reads) =>
                reads.appCursor(newKey.incarnation, 'reused-topic'),
              ),
            ).toBe('1')
            expect(effects).toEqual([1, 2])
            const services = [...new Set(resolved)]
            expect([...new Set(services.map((service) => JSON.stringify(service.key)))]).toEqual([
              JSON.stringify(oldKey),
              JSON.stringify(newKey),
            ])
            const currentCompletion = services.at(-1)
            expect(currentCompletion?.key).toEqual(newKey)
            for (const service of services.filter((service) => service.key.incarnation === 1))
              expect(service).not.toBe(currentCompletion)
          } finally {
            await fixture.close()
          }
        },
      )

      test.each(['wrong completion', 'wrong key', 'wrong context'] as const)(
        'registry rejects a resolver binding before invocation (%s)',
        async (invalid) => {
          const context = createAsyncLocalOwnershipContext()
          const deliver = vi.fn(async () => {})
          const groupID = crypto.randomUUID()
          const fixture = await createRegistryFixture({
            mode,
            groupID,
            setup: 'seeded',
            backgroundMaintenance: 'gated',
            openedDeliveryContext: context,
            ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
            openedHandler: (binding) => ({
              completion:
                invalid === 'wrong completion'
                  ? { ...binding.completion }
                  : invalid === 'wrong key'
                    ? { ...binding.completion, key: { ...binding.key, incarnation: 99 } }
                    : binding.completion,
              openedDeliveryContext:
                invalid === 'wrong context' ? createAsyncLocalOwnershipContext() : context,
              deliver,
            }),
          })
          try {
            const key = { groupID, incarnation: 1 }
            const completion = createHandlerCompletion({ persistence: fixture.device.groups, key })
            const complete = vi.spyOn(completion, 'complete')
            await expect(fixture.registry.drainOpened(key)).rejects.toBeInstanceOf(TypeError)
            expect(deliver).not.toHaveBeenCalled()
            expect(complete).not.toHaveBeenCalled()
            complete.mockRestore()
          } finally {
            await fixture.close()
          }
        },
      )
    })
  }
}

for (const fault of ['dispatch', 'source completion'] as const) {
  test(`blind I3 stored: ${fault} rejects join while durable retries recover`, async () => {
    const env = await setup('double', false, 'peer factory')
    const saved = env.record('blind-retry')
    await env.plant([saved])
    const access = await env.fixture.registry.access(env.key.groupID)
    const binding = openedDeliveryBinding(access.pending)
    if (binding === undefined) throw new Error('Missing opened binding')
    let blocked = true
    const failure = new Error(`persistent ${fault} failure`)
    const deliver = vi.fn(async () => {
      if (fault === 'dispatch' && blocked) throw failure
    })
    const completed = vi.fn(async () => {
      if (fault === 'source completion' && blocked) throw failure
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const notices = binding.delivery?.owner.subscribe((event) => {
      if (event.change === 'stalled' || event.change === 'updated')
        stalled(event.record, event.failure?.error)
      if (event.change === 'resumed') resumed(event.record)
    })
    const detach = binding.attach(env.context, {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      deliver,
      completed,
    })
    const joining = env.drain(deliver).then(
      () => null,
      (error: unknown) => error,
    )
    try {
      await vi.waitFor(() => expect(fault === 'dispatch' ? deliver : completed).toHaveBeenCalled())
      const outcome = await Promise.race([
        joining,
        new Promise((resolve) => setTimeout(() => resolve('unexplained pending join'), 50)),
      ])
      expect(outcome).toBe(failure)
      expect(stalled).toHaveBeenCalledWith(saved, failure)
      await expect(env.drain(deliver)).rejects.toBe(failure)
      expect(binding.delivery?.executor).toBe(
        registryDeliveryForEntry({
          binding: coordinatorBinding(env.fixture.device.groups) as object,
          capability: env.capability,
          key: env.key,
        }).executor,
      )
      if (fault === 'source completion') {
        expect(await env.pending()).toEqual([])
        expect(binding.delivery?.owner.status(saved.frame.id)?.lifecycle).toMatchObject({
          kind: 'active',
          phase: 'finishing',
          failure: { error: failure },
        })
        expect(resumed).not.toHaveBeenCalled()
      }
      blocked = false
      await vi.waitFor(
        async () => {
          await expect(env.drain(deliver)).resolves.toBeUndefined()
        },
        { timeout: 3000 },
      )
      expect(await env.pending()).toEqual([])
      expect(resumed).toHaveBeenCalledExactlyOnceWith(saved)
      if (fault === 'source completion') expect(deliver).toHaveBeenCalledTimes(1)
    } finally {
      blocked = false
      await joining
      const old = binding.delivery
      if (old?.owner.isFailed()) {
        const coordinator = coordinatorBinding(env.fixture.device.groups)
        if (coordinator)
          await replaceRegistryDeliveryForEntry({
            binding: coordinator,
            capability: env.capability,
            key: env.key,
            expected: registryDeliveryForEntry({
              binding: coordinator,
              capability: env.capability,
              key: env.key,
            }),
            context: env.context,
          })
      }
      await vi.waitFor(() => env.drain(deliver), { timeout: 3000 })
      detach()
      notices?.unsubscribe()
      await env.fixture.close()
    }
  })
}

test('r1 stored attribution: failures after resume never name the completed record', async () => {
  const env = await setup('double', false, 'peer factory')
  const first = env.record('r1-first', 'chat', 4, 'B')
  const second = env.record('r1-second', 'chat', 4, 'C')
  await env.plant([first, second])
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (binding === undefined) throw new Error('Missing opened binding')
  const readFailure = new Error('protocol read failed after resume')
  const recordFailure = new Error('second record dispatch failed')
  let failRead = false
  let recover = false
  const read = env.capability.read
  env.capability.read = async (...args) => {
    if (failRead) {
      failRead = false
      throw readFailure
    }
    return read(...args)
  }
  const stalled = vi.fn()
  const settled = vi.fn()
  const deliver = async (record: PendingAppFrame) => {
    if (record.frame.id === second.frame.id && !recover) throw recordFailure
  }
  const notices = binding.delivery?.owner.subscribe((event) => {
    if (event.change === 'stalled' || event.change === 'updated')
      stalled(event.record, event.failure?.error)
    if (event.change === 'settled') {
      settled(event.record)
      if (event.record.frame.id === first.frame.id) failRead = true
    }
  })
  const discovery = binding.delivery?.owner.subscribeDiscovery((event) => {
    if (event.record && event.failure) stalled(event.record, event.failure.error)
  })
  const detach = binding.attach(env.context, {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {},
    deliver,
    completed: async () => {},
  })
  const joining = env.drain(deliver).then(
    () => null,
    (error: unknown) => error,
  )
  try {
    expect(await joining).toBe(readFailure)
    await vi.waitFor(() => expect(stalled).toHaveBeenCalledWith(second, recordFailure))
    expect(stalled.mock.calls.every(([record]) => record.frame.id === second.frame.id)).toBe(true)
    expect(
      settled.mock.calls.filter(([record]) => record.frame.id === first.frame.id),
    ).toHaveLength(1)
    recover = true
    await vi.waitFor(() => env.drain(deliver), { timeout: 3000 })
    expect(await env.pending()).toEqual([])
  } finally {
    recover = true
    env.capability.read = read
    detach()
    notices?.unsubscribe()
    discovery?.unsubscribe()
    await vi.waitFor(() => env.drain(deliver), { timeout: 3000 })
    await env.fixture.close()
  }
})

test('r1 minor 3: a cancelled worker is replaced with a fresh generation and projection', async () => {
  const env = await setup('double', false, 'peer factory')
  await env.plant([env.record('cancelled-run')])
  const access = await env.fixture.registry.access(env.key.groupID)
  const oldBinding = openedDeliveryBinding(access.pending)
  if (!oldBinding?.delivery) throw new Error('Missing generation binding')
  const resumed = vi.fn()
  const observation = oldBinding.delivery.owner.subscribe((event) => {
    if (event.change === 'resumed') resumed(event)
  })
  const originalSignal = env.capability.failureSignal
  const stop = new AbortController()
  env.capability.failureSignal = stop.signal
  const failure = new Error('delivery unavailable before cancellation')
  let recover = false
  const deliver = async () => {
    if (!recover) throw failure
  }
  let detach = oldBinding.attach(env.context, {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {},
    deliver,
    completed: async () => {},
  })
  try {
    await expect(env.drain(deliver)).rejects.toBe(failure)
    stop.abort(new Error('worker cancelled'))
    // Bootstrap captured the original signal: cancellation terminates this owner explicitly.
    oldBinding.delivery.owner.fail(stop.signal.reason)
    expect(resumed, 'cancellation never reports recovery').not.toHaveBeenCalled()
    expect(oldBinding.delivery.owner.snapshot().records[0]?.lifecycle).toMatchObject({
      kind: 'active',
      failure: { error: failure },
    })
    env.capability.failureSignal = originalSignal
    const binding = coordinatorBinding(env.fixture.device.groups)
    if (binding === null) throw new Error('Missing binding')
    const expected = registryDeliveryForEntry({ binding, capability: env.capability, key: env.key })
    const replacement = await replaceRegistryDeliveryForEntry({
      binding,
      capability: env.capability,
      key: env.key,
      expected,
      context: env.context,
    })
    const fresh = openedDeliveryBinding(access.pending)
    if (!fresh?.completion) throw new Error('Missing replacement completion')
    expect(fresh).not.toBe(oldBinding)
    expect(fresh.generation).toBe(replacement.generation)
    expect(fresh.failureSignal).toBe(originalSignal)
    expect(oldBinding.delivery.owner.isFailed()).toBe(true)
    const handler = normaliseOpenedAppHandler({
      deliver,
      completion: fresh.completion,
      openedDeliveryContext: env.context,
    })
    detach()
    detach = fresh.attach(env.context, {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      handler,
      completed: async () => {},
    })
    recover = true
    await expect(
      drainStoredOpened({
        persistence: env.fixture.device.groups,
        key: env.key,
        deliver: handler,
        openedDeliveryContext: env.context,
      }),
    ).resolves.toBeUndefined()
    expect(await env.pending()).toEqual([])
  } finally {
    observation.unsubscribe()
    recover = true
    env.capability.failureSignal = originalSignal
    const coordinator = coordinatorBinding(env.fixture.device.groups)
    if (coordinator) {
      const current = registryDeliveryForEntry({
        binding: coordinator,
        capability: env.capability,
        key: env.key,
      })
      if (current.owner.isFailed())
        await replaceRegistryDeliveryForEntry({
          binding: coordinator,
          capability: env.capability,
          key: env.key,
          expected: current,
          context: env.context,
        })
    }
    detach()
    await vi.waitFor(() => env.drain(deliver))
    await env.fixture.close()
  }
})

test('an absent handler reports waiting and storage-only completion satisfies the same join', async () => {
  const env = await setup('double', true, 'peer factory')
  const record = env.record('waiting-for-handler')
  await env.plant([record])
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  let settled = false
  const work = joinStoredOpened({
    persistence: env.fixture.device.groups,
    key: env.key,
    openedDeliveryContext: env.context,
  }).then(() => {
    settled = true
  })
  void work.catch(() => {})
  try {
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        '[@kumiai/mls-rpc] Stored app delivery waiting for an opened handler',
        { protocol: 'chat' },
      ),
    )
    expect(settled).toBe(false)
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await expect(work).resolves.toBeUndefined()
    expect(settled).toBe(true)
  } finally {
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await work.catch(() => {})
    report.mockRestore()
    await env.fixture.close()
  }
})

test('carry M2 missing-handler transition clears an earlier stall for fresh joins', async () => {
  const env = await setup('double', false, 'peer factory')
  const record = env.record('stale-handler-error')
  await env.plant([record])
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (!binding) throw new Error('Missing binding')
  const failure = new Error('old handler failed')
  const resumed = vi.fn()
  const notices = binding.delivery?.owner.subscribe((event) => {
    if (event.change === 'resumed') resumed(event.record)
  })
  const detach = binding.attach(env.context, {
    prepare: async () => ({ remaining: 1 }),
    handoff: async () => {},
    completed: async () => {},
    deliver: async () => {
      throw failure
    },
  })
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  let second: Promise<void> | undefined
  try {
    await expect(env.fixture.registry.drainOpened(env.key)).rejects.toBe(failure)
    detach()
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        '[@kumiai/mls-rpc] Stored app delivery waiting for an opened handler',
        { protocol: 'chat' },
      ),
    )
    let settled = false
    let error: unknown
    second = env.fixture.registry.drainOpened(env.key).then(
      () => {
        settled = true
      },
      (e: unknown) => {
        error = e
      },
    )
    let observations = 0
    await vi.waitFor(() => {
      expect(error, 'waiting must replace the stale stall for new joins').toBeUndefined()
      expect(settled).toBe(false)
      expect(++observations).toBeGreaterThanOrEqual(3)
    })
    expect(resumed).not.toHaveBeenCalled()
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await second
    expect(settled).toBe(true)
    expect(resumed).toHaveBeenCalledExactlyOnceWith(record)
  } finally {
    detach()
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await second
    report.mockRestore()
    notices?.unsubscribe()
    await env.fixture.close()
  }
})

test('carry M4 a waiting run adopts a later joiner supplied handler', async () => {
  const env = await setup('double', false, 'peer factory')
  const record = env.record('adopt-handler')
  await env.plant([record])
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (!binding) throw new Error('Missing binding')
  binding.attach(env.context, {
    prepare: async () => ({ remaining: 1 }),
    handoff: async () => {},
    completed: async () => {},
    deliver: async () => {},
  })()
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const first = env.fixture.registry.drainOpened(env.key)
  let second: Promise<void> | undefined
  const deliver = vi.fn(async () => {})
  try {
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        '[@kumiai/mls-rpc] Stored app delivery waiting for an opened handler',
        { protocol: 'chat' },
      ),
    )
    second = env.drain(deliver)
    await vi.waitFor(
      () =>
        expect(deliver, 'a handler supplied by a joiner must be adopted').toHaveBeenCalledOnce(),
      { timeout: 1500 },
    )
    await Promise.all([first, second])
    expect(await env.pending()).toEqual([])
  } finally {
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await Promise.allSettled([first, second])
    report.mockRestore()
    await env.fixture.close()
  }
})

test('carry N2 waiting polls back off to fifteen seconds and reset on handler adoption', async () => {
  const env = await setup('double', false, 'peer factory')
  const record = env.record('waiting-backoff')
  await env.plant([record])
  vi.useFakeTimers()
  const timers = vi.spyOn(globalThis, 'setTimeout')
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const first = joinStoredOpened({
    persistence: env.fixture.device.groups,
    key: env.key,
    openedDeliveryContext: env.context,
  }).catch((error: unknown) => error)
  let second: Promise<unknown> | undefined
  try {
    await vi.waitFor(() => expect(report).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(60_000)
    const delays = timers.mock.calls.map((args) => args[1])
    expect(delays, 'waiting polls must back off rather than stay at 100ms').toEqual(
      expect.arrayContaining([100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000]),
    )
    const from = timers.mock.calls.length
    const failure = new Error('adopted handler failed once')
    let calls = 0
    second = env
      .drain(async () => {
        if (++calls === 1) throw failure
      })
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(
      timers.mock.calls.slice(from).map((args) => args[1]),
      'dispatcher adoption resets the retry delay',
    ).toContain(100)
    expect(await first).toBe(failure)
    expect(await second).toBe(failure)
  } finally {
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await vi.advanceTimersByTimeAsync(15_000)
    await Promise.allSettled([first, second])
    timers.mockRestore()
    report.mockRestore()
    vi.useRealTimers()
    await env.fixture.close()
  }
})

test('task4 registry bootstrap publishes one generation before live or stored dispatch', async () => {
  const env = await setup('double', true, 'peer factory')
  try {
    const access = await env.fixture.registry.access(env.key.groupID)
    const binding = openedDeliveryBinding(access.pending)
    expect(
      binding?.delivery,
      'registry startup must publish the ready owner/executor binding',
    ).toBeDefined()
    expect(binding?.generation).toBeGreaterThan(0)
    const service = registryDeliveryForEntry({
      binding: coordinatorBinding(env.fixture.device.groups) as object,
      capability: env.capability,
      key: env.key,
    })
    expect(binding?.delivery?.owner).toBe(service.owner)
    expect(binding?.delivery?.executor).toBe(service.executor)
    expect(binding?.failureSignal).toBe(service.failureSignal)
  } finally {
    await env.fixture.close()
  }
})

test('task4 bootstrap shares dispatch and finishing exclusion with a new live request', async () => {
  const env = await setup('double', true, 'peer factory')
  const first = env.record('bootstrap-first', 'chat', 4, 'B')
  const second = env.record('bootstrap-second', 'chat', 4, 'C')
  await env.plant([first, second])
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (!binding?.delivery) throw new Error('Missing shared service')
  const slot = registryDeliverySlot(
    coordinatorBinding(env.fixture.device.groups) as object,
    env.key,
  )
  const admissions = vi.spyOn(slot.lanes, 'set')
  const entered = defer<void>()
  const dispatch = defer<void>()
  const finishing = defer<void>()
  const finish = defer<void>()
  const live = vi.fn(async () => {})
  const completed = vi.fn(async (id: string) => {
    if (id === first.frame.id) {
      finishing.resolve()
      await finish.promise
    }
  })
  const detach = binding.attach(env.context, {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {},
    deliver: live,
    completed,
  })
  const cold = vi.fn(async (record: RpcPendingAppFrame) => {
    if (record.frame.id === first.frame.id) {
      entered.resolve()
      await dispatch.promise
    }
  })
  const drain = env.drain(cold)
  void drain.catch(() => {})
  let claim: Promise<boolean> | undefined
  const duplicate = vi.fn(async () => {})
  try {
    await vi.waitFor(() => {
      expect(
        admissions.mock.calls.filter(([protocol]) => protocol === 'chat'),
        'one unnested protocol admission at bootstrap',
      ).toHaveLength(1)
      expect(cold).toHaveBeenCalledTimes(1)
    })
    await entered.promise
    binding.delivery.owner.register(second)
    binding.delivery.executor.request('chat', () => [{ id: second.frame.id, eligible: () => true }])
    claim = binding.claim(first, duplicate)
    let observations = 0
    const held = async () => {
      observations = 0
      await vi.waitFor(
        () => {
          expect(cold).toHaveBeenCalledTimes(1)
          expect(live).not.toHaveBeenCalled()
          expect(duplicate).not.toHaveBeenCalled()
          expect(
            ++observations,
            'shared claim stays held across repeated observations',
          ).toBeGreaterThanOrEqual(3)
        },
        { interval: 5 },
      )
    }
    await held()
    dispatch.resolve()
    await finishing.promise
    expect(binding.delivery.owner.status(first.frame.id)?.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      execution: 'running',
    })
    await held()
    finish.resolve()
    await drain
    expect(await claim).toBe(false)
    expect(cold.mock.calls.map(([record]) => record.frame.id)).toEqual([
      first.frame.id,
      second.frame.id,
    ])
    expect(completed.mock.calls.map(([id]) => id)).toEqual([first.frame.id, second.frame.id])
    expect(await env.pending()).toEqual([])
  } finally {
    dispatch.resolve()
    finish.resolve()
    await drain.catch(() => {})
    await claim?.catch(() => {})
    detach()
    admissions.mockRestore()
    await env.fixture.close()
  }
})

test('a completed storage override releases the next live delivery to its source handler', async () => {
  const env = await setup('double', true, 'peer factory')
  const first = env.record('override-first', 'chat', 4, 'B')
  const second = env.record('live-after-override', 'chat', 4, 'C')
  const cold = vi.fn(async () => {})
  const live = vi.fn(async () => {})
  let detach: (() => void) | undefined
  try {
    await env.plant([first])
    await env.drain(cold)
    expect(cold).toHaveBeenCalledTimes(1)
    const access = await env.fixture.registry.access(env.key.groupID)
    const binding = openedDeliveryBinding(access.pending)
    if (!binding?.delivery) throw new Error('Missing delivery service')
    detach = binding.attach(env.context, {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      deliver: live,
      completed: async () => {},
    })
    await env.plant([second])
    binding.delivery.owner.register(second)
    binding.delivery.executor.request('chat', () => [{ id: second.frame.id, eligible: () => true }])
    await vi.waitFor(() =>
      expect(live, 'a completed override must release the live dispatcher').toHaveBeenCalledOnce(),
    )
    const scope = binding.delivery.owner.scope([second.frame.id], ['chat'])
    binding.delivery.owner.seal(scope)
    await binding.delivery.owner.join(scope)
    expect(cold).toHaveBeenCalledTimes(1)
    expect(await env.pending()).toEqual([])
  } finally {
    detach?.()
    await env.drain(async () => {})
    await env.fixture.close()
  }
})

test('stored selection reorders an earlier record discovered after a live registration', async () => {
  const env = await setup('double', true, 'peer factory')
  const earlier = env.record('earlier-discovered', 'chat', 4, 'B')
  const later = env.record('later-live', 'chat', 5, 'C')
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (!binding?.delivery) throw new Error('Missing delivery service')
  binding.delivery.owner.register(later)
  binding.delivery.owner.register(earlier)
  const seen: Array<string> = []
  try {
    await env.plant([later, earlier])
    await env.drain(async (record) => {
      seen.push(record.frame.id)
    })
    expect(seen, 'protocol order comes from frame order, not registration order').toEqual([
      earlier.frame.id,
      later.frame.id,
    ])
    expect(await env.pending()).toEqual([])
  } finally {
    await env.drain(async () => {})
    await env.fixture.close()
  }
})

test('a throwing projection attach removes its handler from the registry binding', async () => {
  const env = await setup('double', true, 'peer factory')
  const record = env.record('failed-attachment')
  await env.plant([record])
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (!binding) throw new Error('Missing delivery binding')
  const failure = new Error('projection capture refused')
  const refused = vi.fn(async () => {})
  expect(() =>
    binding.attach(env.context, {
      prepare: async () => ({ remaining: 1 }),
      handoff: async () => {},
      deliver: refused,
      completed: async () => {},
      coverage: {
        capture: () => {
          throw failure
        },
        current: () => false,
        committed: () => {},
      },
    }),
  ).toThrow(failure)
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})
  const joining = env.fixture.registry.drainOpened(env.key)
  void joining.catch(() => {})
  try {
    await vi.waitFor(() => {
      expect(refused, 'a failed attachment must never become a dispatcher').not.toHaveBeenCalled()
      expect(report).toHaveBeenCalledWith(
        '[@kumiai/mls-rpc] Stored app delivery waiting for an opened handler',
        { protocol: 'chat' },
      )
    })
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await joining
    expect(refused).not.toHaveBeenCalled()
    expect(await env.pending()).toEqual([])
  } finally {
    await createHandlerCompletion({
      persistence: env.fixture.device.groups,
      key: env.key,
    }).complete([record.frame.id])
    await joining.catch(() => {})
    report.mockRestore()
    await env.fixture.close()
  }
})

test.each(['pending', 'empty'] as const)(
  'initial %s snapshot failure preserves retry ownership until discovery recovers',
  async (kind) => {
    const env = await setup('double', true, 'peer factory')
    const access = await env.fixture.registry.access(env.key.groupID)
    const binding = openedDeliveryBinding(access.pending)
    if (!binding?.delivery) throw new Error('Missing delivery service')
    const record = env.record('after-discovery-failure', 'chat', 4, 'B')
    if (kind === 'pending') await env.plant([record])
    expect(binding.delivery.owner.activeIDs('chat')).toEqual([])
    const read = env.capability.read
    const failure = new Error('initial snapshot unavailable')
    let blocked = true
    env.capability.read = async (...args) => {
      if (blocked) throw failure
      return read(...args)
    }
    const deliver = vi.fn(async () => {})
    let detach: (() => void) | undefined
    try {
      await expect(env.drain(deliver)).rejects.toBe(failure)
      await expect(env.drain(deliver)).rejects.toBe(failure)
      expect(binding.delivery.owner.isFailed()).toBe(false)
      blocked = false
      if (kind === 'pending') {
        await vi.waitFor(() =>
          expect(
            deliver,
            'a failed initial inventory must retain its dispatcher',
          ).toHaveBeenCalledOnce(),
        )
        await vi.waitFor(() =>
          expect(binding.delivery?.owner.isSettled(record.frame.id)).toBe(true),
        )
      } else {
        await vi.waitFor(() =>
          expect(binding.delivery?.owner.snapshot().discovery).toEqual(
            expect.arrayContaining([expect.objectContaining({ failure: null })]),
          ),
        )
        const live = vi.fn(async () => {})
        detach = binding.attach(env.context, {
          prepare: async () => ({ remaining: 0 }),
          handoff: async () => {},
          deliver: live,
          completed: async () => {},
        })
        await env.plant([record])
        binding.delivery.owner.register(record)
        binding.delivery.executor.request('chat', () => [
          { id: record.frame.id, eligible: () => true },
        ])
        await vi.waitFor(() =>
          expect(
            live,
            'a coherent empty inventory must release the completed override',
          ).toHaveBeenCalledOnce(),
        )
        expect(deliver).not.toHaveBeenCalled()
      }
      await vi.waitFor(async () => expect(await env.pending()).toEqual([]))
    } finally {
      blocked = false
      env.capability.read = read
      detach?.()
      await vi.waitFor(() => env.drain(async () => {}), { timeout: 3000 })
      await env.fixture.close()
    }
  },
)

test.each(['restore', 'unregistered', 'claim-release'] as const)(
  'r1 eligible real peer source waits visibly: %s',
  async (route) => {
    const env = await setup('double', false, 'peer factory')
    const row = env.record('eligibility-row', route === 'unregistered' ? 'missing' : 'chat')
    await env.plant([row])
    const laneModule = (await import(
      new URL('../../rpc/lib/app-lane.js', import.meta.url).href
    )) as { createAppLane: typeof CreateAppLane }
    const create = laneModule.createAppLane
    const entered = defer<void>()
    const release = defer<void>()
    const restored = defer<void>()
    const handler = vi.fn(async () => {})
    const reports = vi.spyOn(console, 'error').mockImplementation(() => {})
    let cleanupUsedFakeTimers: boolean | undefined
    const close = env.fixture.close
    const closeSpy = vi.spyOn(env.fixture, 'close').mockImplementation(async () => {
      cleanupUsedFakeTimers = vi.isFakeTimers()
      closeSpy.mockRestore()
      vi.useRealTimers() // Keep a failed teardown observation from leaking timers into the next case.
      await close()
    })
    const capture = vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) => {
      const lane = create(params)
      const restore = lane.restore
      lane.restore = async (records) => {
        if (route !== 'unregistered') {
          entered.resolve()
          await release.promise
        }
        await restore(records)
        restored.resolve()
        if (route === 'unregistered') entered.resolve()
      }
      return lane
    })
    let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
    let joining: Promise<void> | undefined
    let restoreClaim: (() => void) | undefined
    const starting = startLeaseRotationPeer({
      mode: 'double',
      fixture: env.fixture,
      key: env.key,
      outbox: env.fixture.device.groups.ports(env.key).outbox,
      handler,
      openedDeliveryContext: env.context,
    })
    try {
      if (route !== 'unregistered') await entered.promise
      else {
        running = await starting
        await entered.promise
      }
      if (route === 'claim-release') {
        const binding = coordinatorBinding(env.fixture.device.groups)
        if (!binding) throw new Error('Missing coordinator')
        const delivery = registryDeliveryForEntry({
          binding,
          capability: env.capability,
          key: env.key,
        })
        const adapter = registryDeliveryAdapter(delivery)
        const claim = adapter.claim
        let released = false
        const hook = vi.spyOn(adapter, 'claim').mockImplementation(async (protocol, work) => {
          const result = await claim(protocol, work)
          if (protocol === row.frame.protocol && !released) {
            released = true
            expect(
              handler,
              'the first turn must have found the unrestored record ineligible',
            ).not.toHaveBeenCalled()
            // Complete restore after the claimed candidate pass and before the executor's wait decision.
            release.resolve()
            await restored.promise
          }
          return result
        })
        restoreClaim = () => hook.mockRestore()
      }
      if (route === 'restore') vi.useFakeTimers()
      let settled = false
      joining = joinStoredOpened({
        persistence: env.fixture.device.groups,
        key: env.key,
        openedDeliveryContext: env.context,
      }).then(() => {
        settled = true
      })
      if (route === 'claim-release') {
        await vi.waitFor(() =>
          expect(settled, 'restore during claim release must not lose its wake').toBe(true),
        )
      } else {
        await vi.waitFor(() =>
          expect(reports).toHaveBeenCalledWith(
            '[@kumiai/mls-rpc] Stored app delivery waiting for an opened handler',
            { protocol: row.frame.protocol },
          ),
        )
        expect(settled).toBe(false)
        expect(handler).not.toHaveBeenCalled()
        if (route === 'restore') {
          await vi.advanceTimersByTimeAsync(25500)
          release.resolve()
          await vi.waitFor(() =>
            expect(settled, 'eligibility change must wake the backed-off join').toBe(true),
          )
        } else
          await createHandlerCompletion({
            persistence: env.fixture.device.groups,
            key: env.key,
          }).complete([row.frame.id])
      }
      await joining
      running ??= await starting
      expect(await env.pending()).toEqual([])
      expect(handler).toHaveBeenCalledTimes(route === 'unregistered' ? 0 : 1)
    } finally {
      vi.useRealTimers()
      restoreClaim?.()
      release.resolve()
      running ??= await starting
      await createHandlerCompletion({ persistence: env.fixture.device.groups, key: env.key })
        .complete([row.frame.id])
        .catch(() => {})
      const binding = coordinatorBinding(env.fixture.device.groups)
      const cleanupError = new Error('witness ended')
      if (binding)
        registryDeliveryForEntry({ binding, capability: env.capability, key: env.key }).owner.fail(
          cleanupError,
        )
      await joining?.catch(() => {})
      running.owner.dispose()
      await expect(running.owner.drained()).resolves.toBeUndefined()
      capture.mockRestore()
      reports.mockRestore()
      await env.fixture.close()
    }
    expect(
      cleanupUsedFakeTimers,
      'cleanup must use real timers before awaiting fixture close',
    ).toBe(false)
  },
)

test.each(['empty', 'successor', 'completion-then-throw', 'failed-read'] as const)(
  'authoritative reconciliation clears an unindexed failed record after preparation: %s',
  async (route) => {
    const env = await setup('double', false, 'peer factory')
    const access = await env.fixture.registry.access(env.key.groupID)
    const binding = openedDeliveryBinding(access.pending)
    if (!binding?.delivery) throw new Error('Missing registry delivery')
    const owner = binding.delivery.owner
    const first = env.record('unindexed-first', 'chat', 4, 'B')
    const second = env.record('selected-second', 'chat', 4, 'C')
    const initialFailure = new Error('unindexed dispatch refused')
    const laterFailure = new Error('successor dispatch refused')
    const readFailure = new Error('intervening inventory read failed')
    let completing = false
    let readsBlocked = false
    const resumes: Array<string> = []
    const discoveries: Array<string> = []
    const notices = owner.subscribe((event) => {
      if (event.change === 'resumed') resumes.push(event.id)
    })
    const discovery = owner.subscribeDiscovery((event) => {
      if (event.failure && event.record) discoveries.push(event.record.frame.id)
    })
    const read = env.capability.read
    env.capability.read = (...args) => (readsBlocked ? Promise.reject(readFailure) : read(...args))
    const deliver = async (record: PendingAppFrame) => {
      if (record.frame.id === second.frame.id) throw laterFailure
      if (completing) {
        await env.capability.run(
          { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
          async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
          async (stores) =>
            stores.incarnation(env.key.incarnation).pending.complete([first.frame.id]),
        )
      }
      throw initialFailure
    }
    const prepare = vi.fn(async () => ({ remaining: 0 }))
    const detach = binding.attach(env.context, {
      prepare,
      handoff: async () => {},
      completed: async () => {},
      deliver,
      owns: () => false,
    })
    let running: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
    try {
      // Preparation has finished before the row exists; this source never indexes it.
      await prepareStoredOpened(coordinatorBinding(env.fixture.device.groups) as object, env.key)
      expect(prepare).toHaveBeenCalledOnce()
      await env.plant([first])
      await expect(env.drain(deliver)).rejects.toBe(initialFailure)
      expect(owner.status(first.frame.id)?.lifecycle).toMatchObject({
        failure: { error: initialFailure },
      })
      expect(resumes).toEqual([])
      if (route === 'completion-then-throw') completing = true
      else {
        await env.capability.run(
          { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
          async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
          async (stores) =>
            stores.incarnation(env.key.incarnation).pending.complete([first.frame.id]),
        )
        if (route === 'successor') await env.plant([second])
      }
      if (route === 'failed-read') {
        readsBlocked = true
        binding.delivery.executor.retryNow('chat')
        await expect
          .poll(
            () =>
              owner.snapshot().discovery.find((entry) => entry.protocol === 'chat')?.failure?.error,
          )
          .toBe(readFailure)
        expect(owner.status(first.frame.id)?.lifecycle).toMatchObject({
          kind: 'active',
          failure: { error: initialFailure },
        })
        expect(resumes, 'a failed read cannot reconcile an absent record').toEqual([])
        readsBlocked = false
      }
      binding.delivery.executor.retryNow('chat')
      await expect.poll(() => owner.isSettled(first.frame.id)).toBe(true)
      expect(resumes.filter((id) => id === first.frame.id)).toEqual([first.frame.id])
      if (route !== 'failed-read') expect(discoveries).not.toContain(first.frame.id)
      if (route === 'successor') {
        await expect.poll(() => owner.failure('chat')?.error).toBe(laterFailure)
        await expect(env.drain(deliver)).rejects.toBe(laterFailure)
        expect(owner.status(second.frame.id)?.lifecycle).toMatchObject({
          kind: 'active',
          failure: { error: laterFailure },
        })
        expect(resumes).not.toContain(second.frame.id)
        await createHandlerCompletion({
          persistence: env.fixture.device.groups,
          key: env.key,
        }).complete([second.frame.id])
      }
      await vi.waitFor(() => env.drain(async () => {}), { timeout: 3000 })
      detach()
      running = await startLeaseRotationPeer({
        mode: 'double',
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        handler: async () => {},
        openedDeliveryContext: env.context,
      })
      await running.owner.ready
      const peer = running.owner.peer()
      if (!peer) throw new Error('Missing reconstructed peer')
      await expect(
        peer.drainOpened(),
        'a fresh live drain must see reconciled health',
      ).resolves.toBeUndefined()
    } finally {
      readsBlocked = false
      env.capability.read = read
      detach()
      notices.unsubscribe()
      discovery.unsubscribe()
      if (running) {
        await running.owner.dispose()
        await running.owner.drained()
      }
      await vi.waitFor(() => env.drain(async () => {}), { timeout: 3000 })
      await env.fixture.close()
    }
  },
)

test('a successful first record resumes once before discovery and successor failures', async () => {
  const env = await setup('double', false, 'peer factory')
  const first = env.record('first-resumed', 'chat', 4, 'B')
  const second = env.record('second-failed', 'chat', 4, 'C')
  await env.plant([first, second])
  const access = await env.fixture.registry.access(env.key.groupID)
  const binding = openedDeliveryBinding(access.pending)
  if (!binding?.delivery) throw new Error('Missing binding')
  const firstFailure = new Error('first dispatch refused')
  const readFailure = new Error('read before successor selection failed')
  const secondFailure = new Error('second dispatch refused')
  let firstBlocked = true
  let readBlocked = false
  let recovered = false
  const resumes: Array<string> = []
  const discovered: Array<string> = []
  const observation = binding.delivery.owner.subscribe((event) => {
    if (event.change === 'resumed') resumes.push(event.id)
    if (event.change === 'settled' && event.id === first.frame.id) readBlocked = true
  })
  const discovery = binding.delivery.owner.subscribeDiscovery((event) => {
    if (event.failure && event.record) discovered.push(event.record.frame.id)
  })
  const read = env.capability.read
  env.capability.read = (...args) => (readBlocked ? Promise.reject(readFailure) : read(...args))
  const deliver = async (record: PendingAppFrame) => {
    if (record.frame.id === first.frame.id && firstBlocked) throw firstFailure
    if (record.frame.id === second.frame.id && !recovered) throw secondFailure
  }
  try {
    await expect(env.drain(deliver)).rejects.toBe(firstFailure)
    firstBlocked = false
    binding.delivery.executor.retryNow('chat')
    await expect
      .poll(
        () =>
          binding.delivery?.owner.snapshot().discovery.find((entry) => entry.protocol === 'chat')
            ?.failure?.error,
      )
      .toBe(readFailure)
    expect(resumes).toEqual([first.frame.id])
    expect(discovered).toEqual([second.frame.id])
    readBlocked = false
    await expect.poll(() => binding.delivery?.owner.failure('chat')?.error).toBe(secondFailure)
    expect(binding.delivery.owner.status(second.frame.id)?.lifecycle).toMatchObject({
      kind: 'active',
      failure: { error: secondFailure },
    })
    expect(
      binding.delivery.owner.snapshot().discovery.find((entry) => entry.protocol === 'chat')
        ?.failure,
    ).toBeNull()
    expect(resumes).toEqual([first.frame.id])
    const coordinator = coordinatorBinding(env.fixture.device.groups)
    if (!coordinator) throw new Error('Missing coordinator')
    const adapter = registryDeliveryAdapter(
      registryDeliveryForEntry({ binding: coordinator, capability: env.capability, key: env.key }),
    )
    const recoveredRead = await adapter.snapshot(
      'chat',
      binding.delivery.owner.activeIDs('chat'),
      binding.delivery.owner.version(),
    )
    binding.delivery.owner.reconcile(recoveredRead)
    expect(
      binding.delivery.owner.failure('chat')?.error,
      'successful read recovery must retain the selected record failure',
    ).toBe(secondFailure)
    await expect(env.drain(deliver)).rejects.toBe(secondFailure)
    recovered = true
    await vi.waitFor(() => env.drain(deliver), { timeout: 3000 })
    expect(resumes).toEqual([first.frame.id, second.frame.id])
  } finally {
    firstBlocked = false
    readBlocked = false
    recovered = true
    env.capability.read = read
    observation.unsubscribe()
    discovery.unsubscribe()
    await vi.waitFor(() => env.drain(async () => {}), { timeout: 3000 })
    await env.fixture.close()
  }
})

test('overlapping stored joins release the second dispatcher after its failed handoff', async () => {
  const env = await setup('double', true, 'peer factory')
  const record = env.record('overlap')
  await env.plant([record])
  const binding = coordinatorBinding(env.fixture.device.groups)
  if (!binding) throw new Error('Missing binding')
  const slot = registryDeliverySlot(binding, env.key)
  const entered = defer<void>()
  const release = defer<void>()
  const error = new Error('second handoff failed')
  let handoffs = 0
  const source = {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {
      if (++handoffs === 2) throw error
    },
    completed: async () => {},
    deliver: async () => {},
    canDeliver: () => false,
  }
  slot.sources.add(source)
  const first = env.drain(async () => {
    entered.resolve()
    await release.promise
  })
  void first.catch(() => {})
  try {
    await entered.promise
    await expect(env.drain(async () => {})).rejects.toBe(error)
    release.resolve()
    await first
    expect(
      slot.installDispatcher,
      'the last stored join must release the replacement installer',
    ).toBeUndefined()
    const next = env.record('later-live')
    await env.plant([next])
    const access = await env.fixture.registry.access(env.key.groupID)
    const facade = openedDeliveryBinding(access.pending)
    if (!facade) throw new Error('Missing facade')
    const live = vi.fn(async () => {})
    const detach = facade.attach(env.context, {
      ...source,
      handoff: async () => {},
      canDeliver: () => true,
      deliver: live,
    })
    try {
      facade.delivery.owner.register(next)
      facade.delivery.executor.request('chat', () => [{ id: next.frame.id, eligible: () => true }])
      await expect.poll(() => live.mock.calls.length).toBe(1)
      await facade.delivery.owner.join(facade.delivery.executor.admitted())
    } finally {
      await detach()
    }
  } finally {
    release.resolve()
    slot.sources.delete(source)
    await first.catch(() => {})
    await env.fixture.close()
  }
})

test('peer disposal retains completion coverage through a held cursor save', async () => {
  const groupID = crypto.randomUUID()
  const context = createAsyncLocalOwnershipContext()
  const group = await createRealGroup(1, groupID)
  const local = group.members[0]
  if (!local) throw new Error('Missing receiver')
  const key = { groupID, incarnation: 1 }
  const fixture = await createRegistryFixture({
    mode: 'double',
    groupID,
    identity: local.identity,
    setup: 'empty',
    backgroundMaintenance: 'gated',
    options: { resolveLedgerEntries: local.slot.resolve },
    openedDeliveryContext: context,
    ownershipContext: createAsyncLocalOwnershipContext(),
  })
  const options = fixture.environment.options ?? {}
  await fixture.registry.seed(
    await registryHandle({ mode: 'double', handle: local.handle, options }),
    { packageUse: await fixture.packageUse() },
  )
  const sender = await registryHandle({
    mode: 'double',
    handle: group.committer.handle,
    options: { ...options, resolveLedgerEntries: group.committer.slot.resolve },
  })
  const running = await startLeaseRotationPeer({
    mode: 'double',
    fixture,
    key,
    outbox: fixture.device.groups.ports(key).outbox,
    openedDeliveryContext: context,
  })
  await running.owner.ready
  const peer = running.owner.peer()
  if (!peer) throw new Error('Missing peer')
  const secret = await running.crypto.exportSecret({ label: APP_TOPIC_LABEL })
  const topicID = protocolTopic({ ...secret, protocol: 'chat' })
  const capability = entryCapability(fixture.device.groups)
  if (!capability) throw new Error('Missing capability')
  const entered = defer<void>()
  const release = defer<void>()
  const completionOutcome = defer<void>()
  void completionOutcome.promise.catch(() => {})
  let cursorRequest: object | undefined
  const run = capability.run
  capability.run = (request, prepare, work, effects) => {
    const root = run(request, prepare, work, (stores, prepared, result) => {
      const wrapped: GroupStores<MemoryTransaction> = {
        ...stores,
        incarnation(incarnation) {
          const rows = stores.incarnation(incarnation)
          return {
            ...rows,
            cursor: {
              ...rows.cursor,
              async save(topic, position) {
                await rows.cursor.save(topic, position)
                if (topic === topicID) {
                  cursorRequest = request
                  entered.resolve()
                  await release.promise
                }
              },
            },
          }
        },
      }
      return effects?.(wrapped, prepared, result) ?? Promise.resolve()
    })
    void root.then(
      () => {
        if (request === cursorRequest) completionOutcome.resolve()
      },
      (error: unknown) => {
        if (request === cursorRequest) completionOutcome.reject(error)
      },
    )
    return root
  }
  let teardown: Promise<void> | undefined
  try {
    const payload = await sender.encrypt({
      plaintext: encodeEventFrame({ prc: 'posted', data: {} }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const published = await running.hub.publish({
      topicID,
      senderDID: group.committer.identity.id,
      payload,
      retain: 'log',
    })
    peer.retryAppDelivery(topicID)
    await entered.promise
    await peer.dispose()
    let closed = false
    teardown = peer.drained().then(() => {
      closed = true
    })
    void teardown.catch(() => {})
    await Promise.resolve()
    expect(closed, 'held cursor save must retain peer completion ownership').toBe(false)
    release.resolve()
    await expect(
      completionOutcome.promise,
      'the admitted cursor-save root must commit without a coverage conflict',
    ).resolves.toBeUndefined()
    await expect(
      teardown,
      'disposal must not withdraw admitted completion coverage',
    ).resolves.toBeUndefined()
    expect(await capability.read(groupID, (reads) => reads.pendingFrames(1))).toEqual([])
    expect(await fixture.device.groups.ports(key).cursor.load(topicID)).toBe(published.sequenceID)
    await expect(peer.drained()).resolves.toBeUndefined()
  } finally {
    release.resolve()
    capability.run = run
    await teardown?.catch(() => {})
    running.owner.dispose()
    await running.owner.drained().catch(() => {})
    await fixture.close()
  }
})

test('peer teardown transfers failed finishing debt and closes before capability recovery', async () => {
  const env = await setup('double', true, 'peer factory')
  const record = env.record('transferred-finish')
  const laneModule = await import('../../rpc/lib/app-lane.js')
  const hostModule = await import('../../rpc/lib/host-boundary.js')
  const create = laneModule.createAppLane
  const gate = defer<void>()
  const entered = defer<void>()
  const error = new Error('peer finishing projection unavailable')
  const completed = vi.fn(async () => {
    if (completed.mock.calls.length > 1) {
      entered.resolve()
      await gate.promise
    }
    throw error
  })
  const capture = vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) => {
    const lane = create(params)
    lane.acknowledgeOpened = completed
    return lane
  })
  const boundaries: Array<ReturnType<typeof hostModule.createHostBoundary>> = []
  const createBoundary = hostModule.createHostBoundary
  const captureBoundary = vi.spyOn(hostModule, 'createHostBoundary').mockImplementation(() => {
    const boundary = createBoundary()
    vi.spyOn(boundary, 'close')
    boundaries.push(boundary)
    return boundary
  })
  const running = await startLeaseRotationPeer({
    mode: 'double',
    fixture: env.fixture,
    key: env.key,
    outbox: env.fixture.device.groups.ports(env.key).outbox,
    openedDeliveryContext: env.context,
  })
  await running.owner.ready
  await env.plant([record])
  const peer = running.owner.peer()
  if (!peer) throw new Error('Missing peer')
  const access = await env.fixture.registry.access(env.key.groupID)
  const facade = openedDeliveryBinding(access.pending)
  if (!facade) throw new Error('Missing binding')
  const reads = vi.spyOn(env.capability, 'read')
  let teardown: Promise<void> | undefined
  try {
    await expect(peer.drainOpened()).rejects.toBe(error)
    await entered.promise
    await expect(peer.drainOpened()).rejects.toBe(error)
    await peer.dispose()
    await peer.dispose()
    const settlement = boundaries[1]
    if (!settlement) throw new Error('Missing settlement boundary')
    teardown = peer.drained()
    void teardown.catch(() => {})
    expect(peer.drained()).toBe(teardown)
    await Promise.resolve()
    expect(
      settlement.close,
      'a protected finishing callback holds peer closure',
    ).not.toHaveBeenCalled()
    gate.resolve()
    await expect(teardown).resolves.toBeUndefined()
    await expect(peer.drained()).resolves.toBeUndefined()
    expect(settlement.close).toHaveBeenCalledOnce()
    const binding = coordinatorBinding(env.fixture.device.groups)
    if (!binding) throw new Error('Missing coordinator')
    expect(
      registryDeliverySlot(binding, env.key).sources.size,
      'transfer must detach the peer',
    ).toBe(0)
    expect(
      facade.delivery.owner.finishDebt(record.frame.id)?.id,
      'registry retains unfinished debt at peer closure',
    ).toBe(record.frame.id)
    reads.mockClear()
    await vi.waitFor(() => {
      expect(
        completed,
        'transferred debt must never retry the peer callback',
      ).toHaveBeenCalledTimes(2)
      expect(facade.delivery.owner.isSettled(record.frame.id)).toBe(true)
    })
    expect(
      reads,
      'registry debt finishes through the entry capability after close',
    ).toHaveBeenCalled()
    expect(completed, 'transferred debt must never retry the peer callback').toHaveBeenCalledTimes(
      2,
    )
    expect(await env.pending()).toEqual([])
    await expect(
      peer.drainOpened(),
      'a fresh sealed observation sees recovered health',
    ).resolves.toBeUndefined()
  } finally {
    gate.resolve()
    await teardown?.catch(() => {})
    facade.delivery.owner.fail(new Error('witness ended'))
    capture.mockRestore()
    captureBoundary.mockRestore()
    reads.mockRestore()
    running.owner.dispose()
    await running.owner.drained()
    await env.fixture.close()
  }
})

test('a peer terminal drain uses the distinct healthy capability on a rebound pending facade', async () => {
  const env = await setup('double', true, 'peer factory')
  const hostModule = await import('../../rpc/lib/host-boundary.js')
  const wrap = hostModule.wrapPeerHost
  let captured: GroupPeerParams<Record<string, GroupProtocolDefinition>> | undefined
  const capture = vi.spyOn(hostModule, 'wrapPeerHost').mockImplementation((boundary, input) => {
    captured = input as GroupPeerParams<Record<string, GroupProtocolDefinition>>
    return wrap(boundary, input)
  })
  const delivered = vi.fn(async () => {})
  const running = await startLeaseRotationPeer({
    mode: 'double',
    fixture: env.fixture,
    key: env.key,
    outbox: env.fixture.device.groups.ports(env.key).outbox,
    openedDeliveryContext: env.context,
    handler: delivered,
  })
  await running.owner.ready
  const initialPeer = running.owner.peer()
  if (!initialPeer || !captured) throw new Error('Missing peer construction')
  await initialPeer.dispose()
  await initialPeer.drained()
  capture.mockRestore()
  const peerParams = captured
  const binding = coordinatorBinding(env.fixture.device.groups)
  if (!binding || !peerParams.crypto.pending) throw new Error('Missing coordinator')
  const initial = registryDeliveryForEntry({ binding, key: env.key, capability: env.capability })
  initial.owner.fail(new Error('initial delivery generation retired'))
  const stop = new AbortController()
  const capabilityA = { ...env.capability, failureSignal: stop.signal }
  const deliveryA = await replaceRegistryDeliveryForEntry({
    binding,
    key: env.key,
    capability: capabilityA,
    expected: initial,
    context: env.context,
  })
  const old = openedDeliveryBinding(peerParams.crypto.pending)
  if (!old) throw new Error('Missing A binding')
  const readA = vi.spyOn(capabilityA, 'read')
  const rootA = vi.spyOn(capabilityA, 'run')
  stop.abort(new Error('A permanently unavailable'))
  const capabilityB = { ...env.capability, failureSignal: new AbortController().signal }
  const readB = vi.spyOn(capabilityB, 'read')
  const rootB = vi.spyOn(capabilityB, 'run')
  bindEntryCapability({
    persistence: env.fixture.device.groups,
    coordinatorBinding: binding,
    capability: capabilityB,
  })
  const replacement = await replaceRegistryDeliveryForEntry({
    binding,
    key: env.key,
    capability: capabilityB,
    expected: deliveryA,
    context: env.context,
  })
  const fresh = openedDeliveryBinding(peerParams.crypto.pending)
  if (!fresh?.completion) throw new Error('Missing B completion')
  expect(fresh).not.toBe(old)
  expect(fresh.generation).toBe(replacement.generation)
  expect(fresh.failureSignal).toBe(capabilityB.failureSignal)
  expect(old.failureSignal?.aborted).toBe(true)
  expect(old.delivery.owner.isFailed()).toBe(true)
  readA.mockClear()
  rootA.mockClear()
  // Reused source callbacks keep their declared writer clock.
  const clock = Reflect.get(peerParams.crypto, durableClockOf)
  for (const callback of [peerParams.prepareBuild, peerParams.adopt])
    if (callback !== undefined) bindDurableClock(clock, callback)
  const peer = createGroupPeer({
    ...peerParams,
    hub: running.hub,
    suspendControl: true,
    completion: fresh.completion,
  })
  try {
    const row = env.record('rebound-peer', 'chat', 4, 'B')
    await capabilityB.run(
      { groupID: env.key.groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
      async (stores) => stores.incarnation(1).pending.put([row]),
    )
    await peer.drainOpened()
    expect(delivered).toHaveBeenCalledOnce()
    expect(readB).toHaveBeenCalled()
    expect(rootB).toHaveBeenCalled()
    expect(readA, 'rebound terminal drainage cannot read through A').not.toHaveBeenCalled()
    expect(rootA, 'rebound terminal drainage cannot write through A').not.toHaveBeenCalled()
    expect(fresh.delivery.owner.failure()).toBeNull()
  } finally {
    await peer.dispose()
    await peer.drained()
    readA.mockRestore()
    rootA.mockRestore()
    readB.mockRestore()
    rootB.mockRestore()
    running.owner.dispose()
    await running.owner.drained()
    await env.fixture.close()
  }
})

test('an overlapping stored join retains its dispatcher until successful handoff registers its scope', async () => {
  const env = await setup('double', true, 'peer factory')
  const record = env.record('first-session')
  await env.plant([record])
  const binding = coordinatorBinding(env.fixture.device.groups)
  if (!binding) throw new Error('Missing coordinator')
  const slot = registryDeliverySlot(binding, env.key)
  const entered = defer<void>()
  const releaseFirst = defer<void>()
  const handoffEntered = defer<void>()
  const releaseHandoff = defer<void>()
  let handoffs = 0
  const source = {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {
      if (++handoffs === 2) {
        handoffEntered.resolve()
        await releaseHandoff.promise
      }
    },
    completed: async () => {},
    deliver: async () => {},
    canDeliver: () => false,
  }
  slot.sources.add(source)
  const first = env.drain(async () => {
    entered.resolve()
    await releaseFirst.promise
  })
  void first.catch(() => {})
  let second: Promise<void> | undefined
  try {
    await entered.promise
    const cold = vi.fn(async () => {})
    second = env.drain(cold)
    void second.catch(() => {})
    await handoffEntered.promise
    const installer = slot.installDispatcher
    releaseFirst.resolve()
    await first
    expect(
      slot.installDispatcher,
      'a pending handoff must retain the newly installed dispatcher',
    ).toBe(installer)
    expect(installer).toBeDefined()
    const next = env.record('second-session')
    await env.plant([next])
    releaseHandoff.resolve()
    await second
    expect(cold).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ frame: next.frame }))
    expect(slot.installDispatcher).toBeUndefined()
  } finally {
    releaseFirst.resolve()
    releaseHandoff.resolve()
    slot.sources.delete(source)
    const delivery = registryDeliveryForEntry({ binding, capability: env.capability, key: env.key })
    delivery.owner.fail(new Error('witness ended'))
    await first.catch(() => {})
    await second?.catch(() => {})
    await env.fixture.close()
  }
})

test.each(['backoff', 'in-flight'] as const)(
  'registry peer stop releases %s ownership and permits a later start while registry health persists',
  async (phase) => {
    const env = await setup('double', true, 'peer factory')
    const record = env.record('stop-backoff')
    const error = new Error('record handler unavailable')
    const entered = defer<void>()
    const release = defer<void>()
    const laneModule = await import('../../rpc/lib/app-lane.js')
    const createLane = laneModule.createAppLane
    const lanes: Array<ReturnType<typeof createLane>> = []
    const captureLane = vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) => {
      const lane = createLane(params)
      lanes.push(lane)
      return lane
    })
    let stored: Promise<void> | undefined
    let available = false
    const handler = vi.fn(async () => {
      if (!available) {
        entered.resolve()
        if (phase === 'in-flight') await release.promise
        throw error
      }
    })
    const running = await startLeaseRotationPeer({
      mode: 'double',
      fixture: env.fixture,
      key: env.key,
      outbox: env.fixture.device.groups.ports(env.key).outbox,
      openedDeliveryContext: env.context,
      handler,
    })
    let restarted: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
    let attempt: ReturnType<ReturnType<typeof registryRetirement>['beginRetirement']> | undefined
    try {
      await running.owner.ready
      await env.plant([record])
      const peer = running.owner.peer()
      if (peer === null) throw new Error('Missing source peer')
      const access = await env.fixture.registry.access(env.key.groupID)
      const facade = openedDeliveryBinding(access.pending)
      if (facade === undefined) throw new Error('Missing binding')
      await peer.replay()
      await entered.promise
      if (phase === 'backoff')
        await vi.waitFor(() =>
          expect(facade.delivery.owner.status(record.frame.id)?.lifecycle).toMatchObject({
            execution: 'backoff',
            failure: { error },
          }),
        )
      const health = facade.delivery.owner.scope([record.frame.id], ['chat'])
      facade.delivery.owner.seal(health)
      if (phase === 'backoff') await expect(facade.delivery.owner.join(health)).rejects.toBe(error)
      // Retain a registry dispatcher while teardown releases the live source.
      stored = env.drain(handler)
      void stored.catch(() => {})
      if (phase === 'backoff') await expect(stored).rejects.toBe(error)
      const drained = vi.spyOn(peer, 'drained')
      attempt = registryRetirement(env.fixture.registry).beginRetirement(env.key)
      const lane = lanes[0]
      if (lane === undefined) throw new Error('Missing lane')
      const join = vi.spyOn(lane, 'joinOpenedOwnership')
      const stopping = attempt.drain({ opened: false })
      void stopping.catch(() => {})
      let stopped = false
      void stopping.then(
        () => {
          stopped = true
        },
        () => {
          stopped = true
        },
      )
      await vi.waitFor(() => expect(join).toHaveBeenCalled())
      if (phase === 'in-flight')
        expect(stopped, 'a running handler must retain teardown ownership').toBe(false)
      release.resolve()
      await expect(stored).rejects.toBe(error)
      await expect(
        stopping,
        'registry stop must not inherit shared record health',
      ).resolves.toBeUndefined()
      expect(running.owner.peer(), 'stopped peer must leave current').toBeNull()
      expect(drained).toHaveBeenCalledOnce()
      await expect(
        peer.drained(),
        'bound record failure must not reject peer teardown',
      ).resolves.toBeUndefined()
      await expect(facade.delivery.owner.join(health)).rejects.toBe(error)
      expect(facade.delivery.owner.status(record.frame.id)?.lifecycle).toMatchObject({
        kind: 'active',
        failure: { error },
      })
      attempt.settle('rolled-back')
      // Registry disposal enumerates peers directly, without consulting cached stop promises.
      const disposedAgain = vi.spyOn(peer, 'dispose')
      running.owner.dispose()
      await expect(running.owner.drained()).resolves.toBeUndefined()
      expect(
        disposedAgain,
        'registry disposal must not enumerate a stopped peer',
      ).not.toHaveBeenCalled()
      available = true
      restarted = await startLeaseRotationPeer({
        mode: 'double',
        fixture: env.fixture,
        key: env.key,
        outbox: env.fixture.device.groups.ports(env.key).outbox,
        openedDeliveryContext: env.context,
      })
      await restarted.owner.ready
      const replacement = restarted.owner.peer()
      expect(replacement).not.toBeNull()
      expect(replacement).not.toBe(peer)
      await replacement?.replay()
      await vi.waitFor(() => expect(facade.delivery.owner.isSettled(record.frame.id)).toBe(true))
      await expect(facade.delivery.owner.join(health)).resolves.toBeUndefined()
      expect(await env.pending()).toEqual([])
    } finally {
      release.resolve()
      await stored?.catch(() => {})
      attempt?.settle('rolled-back')
      running.owner.dispose()
      await running.owner.drained().catch(() => {})
      restarted?.owner.dispose()
      await restarted?.owner.drained()
      captureLane.mockRestore()
      await env.fixture.close()
    }
  },
)

test('registry peer stop clears bookkeeping and reports a peer-owned close failure', async () => {
  const env = await setup('double', true, 'peer factory')
  const hostModule = await import('../../rpc/lib/host-boundary.js')
  const createBoundary = hostModule.createHostBoundary
  const closeFailure = new Error('peer settlement close failed')
  const close = vi.fn()
  let boundaryIndex = 0
  const capture = vi.spyOn(hostModule, 'createHostBoundary').mockImplementation(() => {
    const boundary = createBoundary()
    if (boundaryIndex++ === 1) {
      const original = boundary.close.bind(boundary)
      vi.spyOn(boundary, 'close').mockImplementation(() => {
        original()
        close()
        throw closeFailure
      })
    }
    return boundary
  })
  const running = await startLeaseRotationPeer({
    mode: 'double',
    fixture: env.fixture,
    key: env.key,
    outbox: env.fixture.device.groups.ports(env.key).outbox,
    openedDeliveryContext: env.context,
  })
  let attempt: ReturnType<ReturnType<typeof registryRetirement>['beginRetirement']> | undefined
  try {
    await running.owner.ready
    const peer = running.owner.peer()
    if (peer === null) throw new Error('Missing source peer')
    attempt = registryRetirement(env.fixture.registry).beginRetirement(env.key)
    const outcome: unknown = await attempt.drain({ opened: false }).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(RegistryRetireHookError)
    if (!(outcome instanceof RegistryRetireHookError)) throw new Error('Missing retirement error')
    expect(outcome.cause).toBeInstanceOf(AggregateError)
    if (!(outcome.cause instanceof AggregateError))
      throw new Error('Missing captured teardown errors')
    expect(outcome.cause.errors).toEqual([closeFailure])
    await expect(peer.drained()).rejects.toBe(closeFailure)
    expect(running.owner.peer(), 'failed teardown must still clear current').toBeNull()
    expect(close).toHaveBeenCalledOnce()
    // Registry disposal enumerates peers directly, without consulting cached stop promises.
    const disposedAgain = vi.spyOn(peer, 'dispose')
    running.owner.dispose()
    await expect(
      running.owner.drained(),
      'registry health retains the removed peer failure',
    ).rejects.toBe(closeFailure)
    expect(
      disposedAgain,
      'registry disposal must not enumerate a failed stopped peer',
    ).not.toHaveBeenCalled()
  } finally {
    attempt?.settle('rolled-back')
    running.owner.dispose()
    await running.owner.drained().catch(() => {})
    capture.mockRestore()
    await env.fixture.close()
  }
})

test('removal capture snapshots cleanup factories before an asynchronous resource replacement', async () => {
  const { bindRemovalLifecycle } = await import('@kumiai/rpc')
  const oldRelease = vi.fn()
  const newRelease = vi.fn()
  let resource = oldRelease
  const cancel = vi.fn()
  const lifecycle = bindRemovalLifecycle(
    { admit: () => null, validate: () => false },
    {
      captureCancel: () => () => {
        cancel()
      },
      prepare: async () => ({ remaining: 0 }),
      close() {},
      settled() {},
      retry() {},
    },
  )
  lifecycle.onCaptureAbandon(() => resource)
  const report = {
    key: { groupID: 'captured-cleanup', incarnation: 1 },
    lifecycleGeneration: 1,
    transition: 'A',
    path: 'received' as const,
    fromEpoch: 1,
    toEpoch: 1,
    removal: true,
    evicted: [1],
  }
  try {
    const cleanup = lifecycle.captureAbandon(report)
    await Promise.resolve()
    resource = newRelease
    cleanup()
    cleanup()
    expect(oldRelease).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(newRelease).not.toHaveBeenCalled()
  } finally {
    lifecycle.dispose()
  }
})

test('the public removal lifecycle binder keeps its two-argument signature', async () => {
  const api = await import('@kumiai/rpc')
  expect(api.bindRemovalLifecycle).toHaveLength(2)
  expect(api).not.toHaveProperty('bindPeerRemovalLifecycle')
})

test.each(['real-mls', 'double'] as const)(
  'give-up storage refuses adopted decisions and acknowledgement preserves exemptions (%s)',
  async (mode) => {
    const env = await setup(mode, false)
    try {
      const access = await env.fixture.registry.access(env.key.groupID)
      const pending =
        mode === 'real-mls'
          ? access.pending
          : createPendingDrainDouble({
              key: env.key,
              appliedTransitions: async () =>
                (await env.fixture.device.groups.ports(env.key).control.load()).applied.map(
                  (row) => row.digest,
                ),
            })
      const exemption = {
        id: 'give-up-durable',
        key: env.key,
        transition: 'pending-transition',
        scope: { kind: 'source' as const, key: env.key },
        cause: 'skip' as const,
        at: 17,
      }
      await pending.abandon({ exemption })
      expect(await pending.listAppDrainNotices()).toEqual([{ id: exemption.id, exemption }])
      await pending.ackAppDrainNotice(exemption.id)
      expect(await pending.listAppDrainNotices()).toEqual([])
      expect(await pending.exemptions(env.key), 'ack deletes notice debt only').toEqual([exemption])
      await env.fixture.installRows({
        key: env.key,
        control: {
          putApplied: [
            {
              epoch: 1,
              digest: 'adopted-transition',
              payloadDigest: 'payload',
              sequenceID: '001',
              opID: null,
              removed: false,
            },
          ],
        },
      })
      await expect(
        pending.abandon({
          exemption: {
            ...exemption,
            id: 'late-give-up',
            transition: 'adopted-transition',
          },
        }),
      ).rejects.toThrow('already adopted')
      expect(await pending.listAppDrainNotices()).toEqual([])
      expect(await pending.exemptions(env.key)).toEqual([exemption])
    } finally {
      await env.fixture.close()
    }
  },
)

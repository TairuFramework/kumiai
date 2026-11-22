import { encodeEventFrame } from '@kumiai/broadcast'
import { encodeClientState } from '@kumiai/mls'
import type {
  EvictionReport,
  GroupPeer,
  GroupPeerParams,
  GroupProtocolDefinition,
  LogHub,
} from '@kumiai/rpc'
import { bindDurableClock, durableClockOf, encodeAppAAD, frameID, protocolTopic } from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { createRegistryAppPublication } from '../src/app-publication.js'
import { prepareCheckpointInstallation } from '../src/checkpoint-capture.js'
import { observeSourceClosure } from '../src/closing-preparation.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto } from '../src/crypto.js'
import { coordinatorBinding, entryCapability } from '../src/entry-capability.js'
import { createLedgerEntrySlot, createRegistryGroupMLS } from '../src/index.js'
import { admissionExecutionOf } from '../src/registry/admission-configuration.js'
import * as drainSourceModule from '../src/registry/drain-source.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import { preparedTransition } from './fixtures/closing.js'
import { destination, setupLiveSwitch, source } from './fixtures/live-switch.js'
import { openedDeliveryContext } from './fixtures/ownership-context.js'
import { createPeerDouble } from './fixtures/peerDouble.js'
import { registryFixtureRepairState } from './fixtures/registry.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'
import { createVersionedGroupPeer } from './fixtures/versioned-peer.js'

const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub & { published: Array<{ topicID: string; payload: Uint8Array }> } }
type Peer = GroupPeer<Record<string, GroupProtocolDefinition>>
const chat = { posted: { type: 'event', retain: 'log', data: { type: 'object' } } } as const

async function cold(
  options: {
    gate?: Promise<void>
    factoryReady?: Promise<void>
    replayGate?: Promise<void>
    noTopics?: boolean
  } = {},
) {
  const s = await setupLiveSwitch(false, undefined, true, { mode: 'real-mls', context: 'supplied' })
  const hub = new FakeHub()
  const access = await s.f.registry.access(source.groupID)
  const cryptoPort = createGroupCrypto({ access })
  const exported = await cryptoPort.exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({
    secret: exported.secret,
    epoch: exported.epoch,
    protocol: 'chat',
  })
  const delivered: Array<unknown> = []
  const calls: Array<EvictionReport> = []
  const builds: Array<{ cold: boolean; suspended: boolean }> = []
  let sourcePeer: Peer | undefined
  let replaying = false
  const begin = vi.spyOn(registryRetirement(s.f.registry), 'beginRetirement')
  let ownBytes: Uint8Array | undefined
  const publish = async (self = false) => {
    const plaintext = encodeEventFrame({ prc: 'posted', data: { text: self ? 'self' : 'remote' } })
    const aad = encodeAppAAD({ topicID, intent: 'log' })
    const payload = self
      ? await s.own.encrypt({ plaintext, aad })
      : await s.responder.encrypt({ plaintext, aad })
    if (self) {
      ownBytes = payload
      const state = await s.f.device.groups.loadState(source)
      if (state === null || state.deleted) throw new Error('Missing source state')
      await s.f.installRows({
        key: source,
        state: { ...state, version: state.version + 1, state: encodeClientState(s.own.state) },
      })
    }
    const published = await hub.publish({
      senderDID: self ? s.responderIdentity.id : s.f.identity.id,
      topicID,
      payload,
      retain: 'log',
    })
    return { ...published, payload }
  }
  let confirmed = false
  const confirm = async () => {
    if (!confirmed)
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
    confirmed = true
  }
  const start = async () => {
    await confirm()
    return await s.start({
      resolveTarget: async (id) => ({ id, hub, commitTopicID: `commits/${source.groupID}` }),
      createPeer: async (key, peerOptions) => {
        if (key.incarnation === 1)
          builds.push({
            cold: peerOptions.coldSource !== undefined,
            suspended: peerOptions.suspendControl === true,
          })
        if (key.incarnation === 1) await options.factoryReady
        const ports = s.f.device.groups.ports(key)
        const peerParams: GroupPeerParams<{ chat: typeof chat }> = {
          ...peerOptions,
          hub,
          openedDeliveryContext,
          crypto: createGroupCrypto({ access: await s.f.registry.access(key.groupID) }),
          control: ports.control,
          anchorStore: ports.anchor,
          appCursorStore: ports.cursor,
          appOutbox: ports.outbox,
          appPublication: createRegistryAppPublication(await s.f.registry.access(key.groupID)),
          appOutboxLimit: 16,
          localDID: s.f.identity.id,
          prepareBuild: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
            throw new Error('Frozen source cannot build')
          }),
          validation: createControlValidationPort({
            access: await s.f.registry.access(key.groupID),
            identity: s.f.identity,
            options: s.f.environment.options,
            restoreCandidate: async () => {
              throw new Error('Frozen source cannot restore')
            },
          }),
          readEvidence: () => s.f.device.groups.readEvidence(key),
          adopt: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
            throw new Error('Frozen source cannot adopt')
          }),
          deliverWelcome: async () => {},
          protocols: { chat },
          handlers: {
            chat: {
              posted: async (context) => {
                delivered.push(context.data)
              },
            },
          },
        }
        const peer = options.noTopics
          ? createVersionedGroupPeer({ ...peerParams, protocols: {}, handlers: {} })
          : createVersionedGroupPeer(peerParams)
        if (key.incarnation === 1) {
          sourcePeer = peer
          vi.spyOn(peer, 'dispose')
          if (options.replayGate !== undefined) {
            const replay = peer.replay.bind(peer)
            peer.replay = async () => {
              replaying = true
              await options.replayGate
              return await replay()
            }
          }
          const drain = peer.drainSource.bind(peer)
          peer.drainSource = async (report) => {
            calls.push(report)
            if (calls.length === 1) expect(begin).not.toHaveBeenCalled()
            await options.gate
            return await drain(report)
          }
        }
        return peer
      },
    })
  }
  return {
    ...s,
    hub,
    topicID,
    delivered,
    calls,
    builds,
    begin,
    publish,
    confirm,
    cryptoPort,
    ownBytes: () => ownBytes,
    start,
    peer: () => sourcePeer,
    replaying: () => replaying,
  }
}

async function close(
  s: Awaited<ReturnType<typeof cold>>,
  owner: Awaited<ReturnType<typeof s.start>>,
) {
  owner.dispose()
  await owner.drained().catch(() => {})
  s.begin.mockRestore()
  await s.f.close()
}

test('cold switch drains the source before retirement', async () => {
  const gate = defer<void>()
  const s = await cold({ gate: gate.promise })
  await s.publish()
  const owner = await s.start()
  try {
    await vi.waitFor(() =>
      expect(s.calls.length > 0 || owner.installedKey().incarnation === 2).toBe(true),
    )
    expect(s.calls).toHaveLength(1)
    expect(s.builds).toEqual([{ cold: true, suspended: true }])
    expect(owner.installedKey()).toEqual(source)
    expect(s.begin).not.toHaveBeenCalled()
    gate.resolve()
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    expect(s.delivered).toEqual([{ text: 'remote' }])
  } finally {
    gate.resolve()
    await close(s, owner)
  }
})

test('cold switch whose only handlers come through createPeer completes retirement', async () => {
  const s = await cold()
  await s.publish()
  const owner = await s.start()
  try {
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    expect(owner.status()).toEqual({ kind: 'running' })
    expect(owner.installedKey()).toEqual(destination)
    expect(s.delivered).toEqual([{ text: 'remote' }])
  } finally {
    await close(s, owner)
  }
})

test('ready resolves before the cold switch completes', async () => {
  const gate = defer<void>()
  const s = await cold({ gate: gate.promise })
  const owner = await s.start()
  let ready = false
  void owner.ready.then(() => {
    ready = true
  })
  try {
    await vi.waitFor(() => expect(ready || owner.installedKey().incarnation === 2).toBe(true))
    expect(ready).toBe(true)
    expect(owner.installedKey()).toEqual(source)
    await vi.waitFor(() => expect(s.calls).toHaveLength(1))
  } finally {
    gate.resolve()
    await close(s, owner)
  }
})

test('zero new control enqueues while suspended', async () => {
  const gate = defer<void>()
  const s = await cold({ gate: gate.promise })
  const owner = await s.start()
  try {
    await vi.waitFor(() =>
      expect(s.peer() !== undefined || owner.installedKey().incarnation === 2).toBe(true),
    )
    expect(s.builds).toEqual([{ cold: true, suspended: true }])
    const peer = s.peer()
    expect(peer).toBeDefined()
    if (peer === undefined) throw new Error('Missing cold source')
    await expect(
      peer.enqueue({
        id: crypto.randomUUID(),
        kind: 'rotation',
        body: new Uint8Array(),
        revokes: false,
      }),
    ).rejects.toMatchObject({ name: 'GroupQuiescedError' })
    expect((await s.f.device.groups.ports(source).control.load()).operations).toEqual([])
  } finally {
    gate.resolve()
    await close(s, owner)
  }
})

test('cold source drain crash reruns', async () => {
  const gate = defer<void>()
  const s = await cold({ gate: gate.promise })
  await s.publish()
  const first = await s.start()
  try {
    await vi.waitFor(() =>
      expect(s.calls.length > 0 || first.installedKey().incarnation === 2).toBe(true),
    )
    expect(first.installedKey()).toEqual(source)
    first.dispose()
    gate.resolve()
    await first.drained()
    s.begin.mockClear()
    const restarted = await s.start()
    try {
      await vi.waitFor(() => expect(restarted.installedKey()).toEqual(destination), {
        timeout: 10000,
      })
      expect(s.calls.length).toBeGreaterThanOrEqual(2)
      expect(s.builds).toHaveLength(2)
      expect(s.delivered).toEqual([{ text: 'remote' }])
    } finally {
      restarted.dispose()
      await restarted.drained()
    }
  } finally {
    gate.resolve()
    await close(s, first)
  }
})

test('cold drain proves its own retained frames using applied MLS sender data', async () => {
  const s = await cold()
  await s.publish(true)
  await s.publish()
  const owner = await s.start()
  try {
    await vi.waitFor(() =>
      expect(owner.installedKey().incarnation === 2 || owner.appDrain()?.attempts).toBeTruthy(),
    )
    expect(s.builds).toEqual([{ cold: true, suspended: true }])
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    expect(s.delivered).toEqual([{ text: 'remote' }])
  } finally {
    await close(s, owner)
  }
})

test('a durable write between cold-switch admission and submission refuses at phase 1 with zero closure actions, then adopts on retry', async () => {
  const s = await cold()
  await s.publish()
  const failures: Array<boolean> = []
  const originalSwitch = s.f.registry.switchIncarnation.bind(s.f.registry)
  vi.spyOn(s.f.registry, 'switchIncarnation').mockImplementation(async (...args) => {
    try {
      return await originalSwitch(...args)
    } catch (error) {
      failures.push(admissionExecutionOf(args[1]).fenceRefused?.() ?? false)
      throw error
    }
  })
  const executor = registrySourceExecutor(s.f.registry).executor
  const acquire = executor.quiesce.bind(executor)
  const closure = vi.fn()
  const binding = coordinatorBinding(s.f.device.groups)
  if (binding === null) throw new Error('Missing binding')
  const stop = observeSourceClosure(binding, closure)
  let attempts = 0
  const retry = defer<void>()
  let retryEntered = false
  const coordinator = registryRecoveryCoordinator(s.f.registry)
  const resolve = coordinator.resolveRecoverySwitch.bind(coordinator)
  const holdRetry = vi
    .spyOn(coordinator, 'resolveRecoverySwitch')
    .mockImplementation(async (...args) => {
      if (failures.length > 0) {
        retryEntered = true
        await retry.promise
      }
      return resolve(...args)
    })
  const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    attempts++
    const lease = await acquire(...args)
    if (attempts === 1) await s.f.mutateMetadata(source, (metadata) => metadata)
    return lease
  })
  const owner = await s.start()
  try {
    await vi.waitFor(
      () => {
        expect(
          owner.appDrain()?.lastError !== undefined || owner.installedKey().incarnation === 2,
        ).toBe(true)
        expect(s.builds).toEqual([{ cold: true, suspended: true }])
        expect(failures).toEqual([true])
        const topics = owner.appDrain()?.topics
        expect(topics?.length).toBeGreaterThan(0)
        expect(topics?.every((topic) => topic.reason === 'fence-retry')).toBe(true)
        // Park before a fresh drain report can replace the completed refusal diagnostics.
        expect(retryEntered).toBe(true)
      },
      { timeout: 10000 },
    )
    const peer = s.peer()
    if (peer === undefined) throw new Error('Missing cold peer')
    expect(peer.status().kind).not.toBe('disposed')
    expect(peer.dispose).not.toHaveBeenCalled()
    const hiddenDetail = vi.spyOn(peer, 'appDrain').mockReturnValue(null)
    try {
      expect(owner.appDrain()?.topics.length).toBeGreaterThan(0)
    } finally {
      hiddenDetail.mockRestore()
    }
    expect(() => registryRetirement(s.f.registry).assertAvailable(source.groupID)).not.toThrow()
    expect(s.begin.mock.calls.every(([, options]) => options?.reversible === true)).toBe(true)
    expect(closure).not.toHaveBeenCalled()
    expect(owner.installedKey()).toEqual(source)
    retry.resolve()
    await vi.waitFor(
      () => {
        expect(owner.installedKey()).toEqual(destination)
        expect(closure).toHaveBeenCalledTimes(1)
        expect(new Set(s.calls.map((report) => report.transition)).size).toBe(1)
      },
      { timeout: 10000 },
    )
  } finally {
    retry.resolve()
    quiesce.mockRestore()
    holdRetry.mockRestore()
    stop()
    await close(s, owner)
  }
})

test('unreadable source reports source-unreadable and never opens', async () => {
  const s = await setupLiveSwitch()
  await s.f.corruptState(source)
  const factory = vi.fn(async () => {
    throw new Error('Unreadable source must never open')
  })
  const owner = await s.start({ createPeer: factory })
  try {
    await owner.ready
    expect(owner.status()).toMatchObject({
      kind: 'pending-app-drain',
      lastError: { name: 'AppDrainSourceUnreadableError' },
    })
    expect(owner.appDrain()).not.toHaveProperty('reason')
    expect(factory).not.toHaveBeenCalled()
    await expect(owner.skipAppDrain()).rejects.toMatchObject({ name: 'AppDrainUnknownExtentError' })
  } finally {
    owner.dispose()
    await owner.drained()
    await s.f.close()
  }
})

test('unreadable source wakes when ordinary source access becomes readable again', async () => {
  const s = await cold()
  const state = await s.f.device.groups.loadState(source)
  if (state === null) throw new Error('Missing state')
  await s.confirm()
  await s.f.corruptState(source, 'client-state')
  const owner = await s.start()
  try {
    await owner.ready
    expect(s.builds).toEqual([])
    await registryFixtureRepairState(s.f, source, state)
    await s.f.mutateMetadata(source, (metadata) => metadata)
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    expect(s.builds).toEqual([{ cold: true, suspended: true }])
    expect(await owner.listAppDrainNotices()).toEqual([])
  } finally {
    await close(s, owner)
  }
})

test.each([false, true])(
  'applied MLS sender authentication classifies a retained own frame without attempting past-generation decryption, historical=%s',
  async (historical) => {
    const s = await cold()
    const published = await s.publish(true)
    try {
      const ciphertext = s.ownBytes()
      if (ciphertext === undefined) throw new Error('Missing own ciphertext')
      const access = await s.f.registry.access(source.groupID)
      if (historical) {
        const next = await s.f.acceptedOrdinary(access)
        expect(await access.adopt(next.candidate, next.expected, next.write)).toBe('installed')
      }
      const results = await access.openBatch([
        {
          frame: {
            ...source,
            id: frameID(s.topicID, ciphertext),
            topicID: s.topicID,
            protocol: 'chat',
            segment: 1,
            position: published.sequenceID,
          },
          ciphertext,
          expectedAAD: encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
        },
      ])
      expect(results).toMatchObject([{ kind: 'refused', reason: 'duplicate', keyConsumed: false }])
    } finally {
      s.begin.mockRestore()
      await s.f.close()
    }
  },
)

test.each(['id', 'identity'] as const)(
  'cold source refuses a moved stored confirmation before the peer factory: %s',
  async (field) => {
    const s = await setupLiveSwitch()
    const owner = await s.start({
      createMLS: async (key) => {
        const mls = await createRegistryGroupMLS({
          registry: s.f.registry,
          key,
          recovery: s.f.environment,
          target: s.recovery.record.target,
          identity: s.f.identity,
          entrySlot: createLedgerEntrySlot(),
        })
        await s.f.installRows({
          key: source,
          control: {
            putRejoin: {
              ...s.recovery.record,
              ...(field === 'id'
                ? { id: crypto.randomUUID() }
                : {
                    candidateIdentity: {
                      ...s.recovery.record.candidateIdentity,
                      authenticator: new Uint8Array(32),
                    },
                  }),
            },
          },
        })
        return mls
      },
    })
    try {
      await owner.ready.catch(() => {})
      await vi.waitFor(() => expect(owner.status().kind).toBe('failed'))
      expect(s.created, 'never build a peer over a different confirmation').toEqual([])
      expect(owner.status()).toMatchObject({
        kind: 'failed',
        error: { message: 'Cold source confirmation moved' },
      })
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  },
)

test.each([false, true])(
  'cold switch retains an owed outbox attempt without a certificate, no topics=%s',
  async (noTopics) => {
    const s = await cold({ noTopics })
    const outbox = s.f.device.groups.ports(source).outbox
    await outbox.put({
      seq: 1,
      protocol: 'chat',
      prc: 'posted',
      data: encodeEventFrame({ prc: 'posted', data: { text: 'owed' } }),
      status: 'accepted',
      lastAttempt: null,
    })
    const certify = vi
      .spyOn(outbox, 'recordSettlement')
      .mockRejectedValue(new Error('Crash before durable certificate'))
    const first = await startLeaseRotationPeer({
      mode: 'real-mls',
      fixture: s.f,
      key: source,
      outbox,
      hub: s.hub,
      openedDeliveryContext,
    })
    let owner: Awaited<ReturnType<typeof s.start>> | undefined
    try {
      await first.owner.ready
      await vi.waitFor(() => expect(certify).toHaveBeenCalled())
      expect(first.frames().length).toBeGreaterThan(0)
      expect(await outbox.loadSettlement(1)).toBeNull()
      expect((await outbox.list())[0]?.lastAttempt).not.toBeNull()
      first.owner.dispose()
      await first.owner.drained()
      certify.mockRestore()
      owner = await s.start()
      await owner.ready
      const coldOwner = owner
      await vi.waitFor(() =>
        expect(
          coldOwner.installedKey().incarnation === 2 ||
            (noTopics && (coldOwner.appDrain()?.attempts ?? 0) > 0) ||
            coldOwner.appDrain()?.lastError !== undefined ||
            coldOwner.appDrain()?.topics.some((topic) => topic.reason === 'source-unreadable'),
        ).toBe(true),
      )
      expect(owner.installedKey(), 'hub bytes never certify an owed attempt').toEqual(source)
      if (noTopics) {
        expect(owner.appDrain()?.topics).toEqual([])
        expect(owner.appDrain()?.lastError).toMatchObject({ name: 'AppDrainSourceUnreadableError' })
      }
      expect(await outbox.loadSettlement(1)).toBeNull()
      expect(await outbox.list()).toHaveLength(1)
      await expect(owner.skipAppDrain()).rejects.toMatchObject({
        name: 'AppDrainUnknownExtentError',
      })
      await owner.skipAppDrain({ unknownExtent: true })
      await vi.waitFor(() => expect(coldOwner.installedKey()).toEqual(destination), {
        timeout: 10000,
      })
      expect(await owner.listAppDrainNotices()).toContainEqual(
        expect.objectContaining({
          exemption: expect.objectContaining({
            cause: 'skip',
            scope: { kind: 'source', key: source },
          }),
        }),
      )
    } finally {
      certify.mockRestore()
      first.owner.dispose()
      await first.owner.drained()
      if (owner !== undefined) await close(s, owner)
      else {
        s.begin.mockRestore()
        await s.f.close()
      }
    }
  },
)

test.each([false, true])(
  'quarantined source refuses give-up and control writes, missing ID=%s',
  async (missingID) => {
    const s = await setupLiveSwitch()
    if (missingID)
      await s.f.installRows({
        key: source,
        control: { putRejoin: { ...s.recovery.record, switchMutationID: null } },
      })
    const lifetime = await s.f.device.groups.load(source.groupID)
    if (lifetime === null) throw new Error('Missing lifetime')
    const mutationID = crypto.randomUUID()
    await s.f.device.groups.transition(
      { groupID: source.groupID, mutationID, expected: lifetime },
      async (stores) => {
        await stores.lifetime.save({
          ...lifetime,
          revision: lifetime.revision + 1,
          mutationID,
          restorePending: true,
        })
      },
    )
    const factory = vi.fn(async () => {
      throw new Error('Quarantined source must never open')
    })
    const before = await s.f.device.groups.ports(source).control.load()
    const beforeRows = await s.f.inspectRows()
    const owner = await s.start({ createPeer: factory })
    try {
      await owner.ready.catch(() => {})
      expect(owner.status()).toMatchObject({
        kind: 'failed',
        error: { name: 'GroupUnavailableError', reason: 'restore-pending' },
      })
      expect(factory).not.toHaveBeenCalled()
      await expect(owner.skipAppDrain({ unknownExtent: true })).rejects.toMatchObject({
        name: 'GroupUnavailableError',
        reason: 'restore-pending',
      })
      expect(await s.f.device.groups.ports(source).control.load()).toEqual(before)
      expect(await s.f.inspectRows()).toEqual(beforeRows)
      expect(await owner.listAppDrainNotices()).toEqual([])
      expect(
        await s.f.registry.recoverySource(source.groupID).catch((error: unknown) => error),
      ).toMatchObject({ reason: 'restore-pending' })
      const entry = entryCapability(s.f.device.groups)
      if (entry === null) throw new Error('Missing entry')
      expect(await entry.read(source.groupID, (reads) => reads.appDrainExemptions(1))).toEqual([])
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  },
)

test('cold restart with a stored opened record converges through its factory handlers', async () => {
  const s = await cold()
  const message = await s.publish()
  const access = await s.f.registry.access(source.groupID)
  expect(
    await access.openBatch([
      {
        frame: {
          ...source,
          id: frameID(s.topicID, message.payload),
          topicID: s.topicID,
          protocol: 'chat',
          segment: 1,
          position: message.sequenceID,
        },
        ciphertext: message.payload,
        expectedAAD: encodeAppAAD({ topicID: s.topicID, intent: 'log' }),
      },
    ]),
  ).toMatchObject([{ kind: 'opened' }])
  expect(await access.pending.list()).toHaveLength(1)
  const owner = await s.start()
  try {
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    expect(s.delivered).toEqual([{ text: 'remote' }])
    expect(s.builds).toEqual([{ cold: true, suspended: true }])
  } finally {
    await close(s, owner)
  }
})

test('a second coordinator cold build preserves the earlier source build cleanup', async () => {
  const s = await setupLiveSwitch(false)
  const peer = createPeerDouble()
  const dispose = vi.spyOn(peer, 'dispose')
  const first = await s.start({ createPeer: async () => peer })
  let second: Awaited<ReturnType<typeof s.start>> | undefined
  try {
    await first.ready
    await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
    second = await s.start()
    const owner = second
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1))
    expect(s.created.map(({ key }) => key)).toEqual([source, destination])
  } finally {
    first.dispose()
    second?.dispose()
    await first.drained()
    await second?.drained()
    await s.f.close()
  }
})

test('device restore quarantine fails before constructing a source', async () => {
  const s = await setupLiveSwitch()
  const restored = await s.f.reopen()
  await restored.registry.declareRestoredFromBackup()
  const factory = vi.fn(async () => {
    throw new Error('Device quarantine must never open a peer')
  })
  const owner = await s.start({ registry: restored.registry, createPeer: factory })
  try {
    await owner.ready.catch(() => {})
    expect(owner.status()).toMatchObject({
      kind: 'failed',
      error: { name: 'GroupUnavailableError', reason: 'restore-pending' },
    })
    expect(factory).not.toHaveBeenCalled()
    await expect(owner.skipAppDrain({ unknownExtent: true })).rejects.toMatchObject({
      name: 'GroupUnavailableError',
      reason: 'restore-pending',
    })
    expect(await owner.listAppDrainNotices()).toEqual([])
  } finally {
    owner.dispose()
    await owner.drained().catch(() => {})
    await restored.close()
    await s.f.close()
  }
})

test('the cold source factory can await registry readiness', async () => {
  const ready = defer<void>()
  const s = await cold({ factoryReady: ready.promise })
  const owner = await s.start()
  let initialised = false
  void owner.ready.then(() => {
    initialised = true
    ready.resolve()
  })
  try {
    await vi.waitFor(() => expect(s.builds).toHaveLength(1))
    expect(initialised, 'factory creation follows registry readiness').toBe(true)
    expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' })
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
  } finally {
    ready.resolve()
    await close(s, owner)
  }
})

test('cold source initialisation keeps pending drainage visible until its proof', async () => {
  const gate = defer<void>()
  const s = await cold({ replayGate: gate.promise })
  const owner = await s.start()
  try {
    await vi.waitFor(() => expect(s.replaying()).toBe(true))
    expect(owner.installedKey()).toEqual(source)
    expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' })
    await owner.skipAppDrain({ unknownExtent: true })
    expect(await owner.listAppDrainNotices()).toContainEqual(
      expect.objectContaining({
        exemption: expect.objectContaining({
          cause: 'skip',
          scope: { kind: 'source', key: source },
        }),
      }),
    )
    gate.resolve()
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
  } finally {
    gate.resolve()
    await close(s, owner)
  }
})

test.each(['id', 'identity'] as const)(
  'moved confirmation refuses before createMLS: %s',
  async (field) => {
    const s = await setupLiveSwitch()
    const retirement = registryRetirement(s.f.registry)
    const capture = retirement.capture.bind(retirement)
    let changing: Promise<void> | undefined
    vi.spyOn(retirement, 'capture').mockImplementation((key, value) => {
      if (key.incarnation === 1 && changing === undefined)
        changing = s.f.installRows({
          key: source,
          control: {
            putRejoin: {
              ...s.recovery.record,
              ...(field === 'id'
                ? { id: crypto.randomUUID() }
                : {
                    candidateIdentity: {
                      ...s.recovery.record.candidateIdentity,
                      authenticator: new Uint8Array(32),
                    },
                  }),
            },
          },
        })
      return capture(key, value)
    })
    const createMLS = vi.fn(async (key: typeof source) =>
      createRegistryGroupMLS({
        registry: s.f.registry,
        key,
        recovery: s.f.environment,
        target: s.recovery.record.target,
        identity: s.f.identity,
        entrySlot: createLedgerEntrySlot(),
      }),
    )
    const owner = await s.start({ createMLS })
    try {
      await owner.ready.catch(() => {})
      await vi.waitFor(() => expect(owner.status().kind).toBe('failed'))
      await changing
      expect(createMLS).not.toHaveBeenCalled()
      expect(s.created).toEqual([])
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      vi.restoreAllMocks()
      await s.f.close()
    }
  },
)

test('cached ordinary access cannot restart a drain over undecodable source bytes', async () => {
  const s = await cold()
  const cached = await s.f.registry.access(source.groupID)
  await s.confirm()
  await s.f.corruptState(source, 'client-state')
  const access = vi.spyOn(s.f.registry, 'access').mockResolvedValue(cached)
  const switching = vi.spyOn(s.f.registry, 'switchIncarnation')
  const owner = await s.start()
  try {
    await owner.ready
    await vi.waitFor(() =>
      expect((owner.appDrain()?.attempts ?? 0) >= 2 || switching.mock.calls.length > 1).toBe(true),
    )
    expect(switching).toHaveBeenCalledTimes(1)
    expect(access).not.toHaveBeenCalled()
    expect(s.builds).toEqual([])
  } finally {
    owner.dispose()
    await owner.drained()
    access.mockRestore()
    switching.mockRestore()
    await close(s, owner)
  }
})

test('disposing an unreadable wait never starts another readability probe', async () => {
  const s = await setupLiveSwitch()
  await s.f.corruptState(source, 'client-state')
  const probe = vi.spyOn(drainSourceModule, 'readDrainSource')
  const owner = await s.start()
  try {
    await owner.ready
    await vi.waitFor(() => expect(owner.appDrain()?.nextRetryAt).toEqual(expect.any(Number)))
    const before = probe.mock.calls.length
    owner.dispose()
    await owner.drained()
    expect(probe.mock.calls.length).toBe(before)
  } finally {
    owner.dispose()
    await owner.drained()
    probe.mockRestore()
    await s.f.close()
  }
})

test('a completed D2 provider boundary allows a new cold switch after quarantine', async () => {
  const s = await setupLiveSwitch()
  const life = await s.f.device.groups.load(source.groupID)
  if (life === null) throw new Error('Missing source lifetime')
  const quarantine = crypto.randomUUID()
  await s.f.device.groups.transition(
    { groupID: source.groupID, mutationID: quarantine, expected: life },
    async (stores) => {
      await stores.lifetime.save({
        ...life,
        revision: life.revision + 1,
        mutationID: quarantine,
        restorePending: true,
      })
    },
  )
  const held = await s.start()
  try {
    await held.ready.catch(() => {})
    expect(held.status()).toMatchObject({ kind: 'failed', error: { reason: 'restore-pending' } })
    held.dispose()
    await held.drained().catch(() => {})
    const current = await s.f.device.groups.load(source.groupID)
    if (current === null) throw new Error('Missing quarantined source')
    const completed = crypto.randomUUID()
    // Model the provider's committed D2 installation with a fresh incarnation and identity.
    const before = await s.f.device.groups.loadState(source)
    const priorTrust = await s.f.device.groups.loadTrust(source.groupID)
    if (before === null || priorTrust === null) throw new Error('Missing D2 source')
    const candidate = s.recovery.candidate
    const state = {
      ...destination,
      version: 1,
      deleted: false as const,
      terminal: false,
      epoch: Number(candidate.epoch),
      epochAuthenticator: candidate.state.keySchedule.epochAuthenticator,
      state: encodeClientState(candidate.state),
      credential: candidate.credential,
      ledger: candidate.ledgerTokens,
      senderHWM: 0,
    }
    const tombstone = { ...source, version: before.version + 1, deleted: true as const }
    const life = {
      ...current,
      latestIncarnation: 2,
      activeIncarnation: 2,
      revision: current.revision + 1,
      mutationID: completed,
      restorePending: false,
    }
    const trust = await recoveryTrustFor(candidate, destination, priorTrust)
    const checkpoint = await prepareCheckpointInstallation({
      key: destination,
      handle: candidate,
      mutationID: completed,
      stateVersion: state.version,
      previousFact: null,
    })
    await preparedTransition(
      s.f.device.groups,
      { groupID: source.groupID, mutationID: completed, expected: current },
      { lifetime: life, states: [tombstone, state] },
      async (stores) => {
        await stores.incarnation(1).state.save(tombstone)
        await stores.incarnation(1).control.apply({ deleteRejoin: true }, completed)
        await stores.lifetime.save(life)
        await stores.incarnation(2).state.save(state)
        await stores.trust.save(trust)
        await stores.checkpoints.put(checkpoint)
        await stores.checkpoints.put({
          kind: 'publication',
          id: `publication:${checkpoint.id}`,
          key: destination,
          factID: checkpoint.id,
          frame: null,
          publishID: null,
          accepted: false,
          nextHeartbeatAt: null,
        })
      },
    )
    expect((await s.f.device.groups.load(source.groupID))?.restorePending).toBe(false)
    await s.f.confirmedRecovery(destination, { format: 'captured', confirm: true })
    const resumed = await s.start({ key: destination })
    try {
      await vi.waitFor(() =>
        expect(resumed.installedKey()).toEqual({ ...destination, incarnation: 3 }),
      )
      expect(resumed.status()).toEqual({ kind: 'running' })
    } finally {
      resumed.dispose()
      await resumed.drained()
    }
  } finally {
    held.dispose()
    await held.drained().catch(() => {})
    await s.f.close()
  }
})

test('ordinary startup readiness waits for peer creation', async () => {
  const s = await setupLiveSwitch(false)
  const entered = defer<void>()
  const release = defer<void>()
  const owner = await s.start({
    createPeer: async () => {
      entered.resolve()
      await release.promise
      return createPeerDouble()
    },
  })
  let ready = false
  void owner.ready.then(() => {
    ready = true
  })
  try {
    await entered.promise
    expect(ready).toBe(false)
    release.resolve()
    await owner.ready
    expect(owner.peer()).not.toBeNull()
    expect(owner.installedKey()).toEqual(source)
  } finally {
    release.resolve()
    owner.dispose()
    await owner.drained()
    await s.f.close()
  }
})

test('source give-up rejects quarantine declared after the outer check', async () => {
  const s = await setupLiveSwitch()
  await s.f.corruptState(source, 'client-state')
  const coordinator = registryRecoveryCoordinator(s.f.registry)
  const original = coordinator.skipSourceDrain.bind(coordinator)
  const entered = defer<void>()
  const release = defer<void>()
  const held = vi.spyOn(coordinator, 'skipSourceDrain').mockImplementation(async (...args) => {
    entered.resolve()
    await release.promise
    return await original(...args)
  })
  const owner = await s.start()
  try {
    await owner.ready
    expect(owner.status().kind).toBe('pending-app-drain')
    const skipping = owner.skipAppDrain({ unknownExtent: true }).then(
      () => ({ kind: 'fulfilled' as const }),
      (error: unknown) => ({ kind: 'rejected' as const, error }),
    )
    // Entering this method proves that skipAppDrain's outer lifetime check passed.
    await entered.promise
    const lifetime = await s.f.device.groups.load(source.groupID)
    if (lifetime === null) throw new Error('Missing source lifetime')
    expect(lifetime.restorePending).toBe(false)
    const mutationID = crypto.randomUUID()
    await s.f.device.groups.transition(
      { groupID: source.groupID, mutationID, expected: lifetime },
      async (stores) => {
        await stores.lifetime.save({
          ...lifetime,
          revision: lifetime.revision + 1,
          mutationID,
          restorePending: true,
        })
      },
    )
    release.resolve()
    expect(await skipping).toMatchObject({
      kind: 'rejected',
      error: { name: 'GroupUnavailableError', reason: 'restore-pending' },
    })
    const entry = entryCapability(s.f.device.groups)
    if (entry === null) throw new Error('Missing entry')
    expect(await entry.read(source.groupID, (reads) => reads.appDrainExemptions(1))).toEqual([])
    expect(await owner.listAppDrainNotices()).toEqual([])
  } finally {
    release.resolve()
    held.mockRestore()
    owner.dispose()
    await owner.drained().catch(() => {})
    await s.f.close()
  }
})

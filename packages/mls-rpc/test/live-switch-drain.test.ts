import { encodeEventFrame } from '@kumiai/broadcast'
import type {
  ConfirmedRecoveryHandoff,
  EvictionReport,
  GroupPeer,
  GroupProtocolDefinition,
  LogHub,
} from '@kumiai/rpc'
import {
  bindDurableClock,
  durableClockOf,
  encodeAppAAD,
  giveUpAppDrain,
  protocolTopic,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { createRegistryAppPublication } from '../src/app-publication.js'
import { observeSourceClosure } from '../src/closing-preparation.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto } from '../src/crypto.js'
import { coordinatorBinding, entryCapability } from '../src/entry-capability.js'
import { registryRetainedIngress } from '../src/opened-delivery.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { destination, groupID, setupLiveSwitch, source } from './fixtures/live-switch.js'
import { openedDeliveryContext } from './fixtures/ownership-context.js'
import { createPeerDouble } from './fixtures/peerDouble.js'
import { createVersionedGroupPeer } from './fixtures/versioned-peer.js'

const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }
const chat = { 'chat/posted': { type: 'event', retain: 'log', data: { type: 'object' } } } as const

type Peer = GroupPeer<Record<string, GroupProtocolDefinition>>
async function live() {
  const s = await setupLiveSwitch(false, undefined, true, { mode: 'real-mls', context: 'supplied' })
  const hub = new FakeHub()
  const delivered: Array<unknown> = []
  const manualBuilds: Array<string> = []
  let peer: Peer | undefined
  let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
  const owner = await s.start({
    resolveTarget: async (id) => ({ id, hub, commitTopicID: `commits/${groupID}` }),
    createPeer: async (key, options) => {
      handoff = options.onConfirmedRecovery
      if (options.manualRecovery !== undefined)
        manualBuilds.push(options.manualRecovery.authorisationID)
      const access = await s.f.registry.access(key.groupID)
      const ports = s.f.device.groups.ports(key)
      const created = createVersionedGroupPeer({
        ...options,
        hub,
        openedDeliveryContext,
        crypto: createGroupCrypto({ access }),
        control: ports.control,
        anchorStore: ports.anchor,
        appCursorStore: ports.cursor,
        appOutbox: ports.outbox,
        appPublication: createRegistryAppPublication(access),
        appOutboxLimit: 16,
        localDID: s.f.identity.id,
        protocols: { chat },
        handlers: {
          chat: {
            'chat/posted': (data: unknown) => {
              delivered.push(data)
            },
          },
        },
        validation: createControlValidationPort({
          access,
          identity: s.f.identity,
          options: s.f.environment.options,
          restoreCandidate: async () => {
            throw new Error('No own candidate expected')
          },
        }),
        readEvidence: () => s.f.device.groups.readEvidence(key),
        prepareBuild: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
          throw new Error('No build expected')
        }),
        adopt: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
          throw new Error('No adoption expected')
        }),
        deliverWelcome: async () => {},
      })
      if (key.incarnation === 1) peer = created
      return created
    },
  })
  await owner.ready
  const installed = peer
  if (installed === undefined) throw new Error('Missing source peer')
  await installed.replay()
  const begin = vi.spyOn(registryRetirement(s.f.registry), 'beginRetirement')
  const confirm = async () => {
    await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
    if (handoff === undefined) throw new Error('Missing handoff')
    handoff({ record: s.recovery.record, completion: Promise.resolve() })
  }
  const close = async () => {
    owner.dispose()
    await owner.drained()
    begin.mockRestore()
    await s.f.close()
  }
  return { ...s, owner, peer: installed, hub, delivered, manualBuilds, begin, confirm, close }
}

test('live switch drains the source before retirement', async () => {
  const s = await live()
  const gate = defer<void>()
  const drain = Reflect.get(s.peer, 'drainSource')
  const calls: Array<EvictionReport> = []
  Reflect.set(s.peer, 'drainSource', async (report: EvictionReport) => {
    entryCapability(s.f.device.groups)?.assertRoot()
    calls.push(report)
    expect(s.begin, 'source drain runs before retirement').not.toHaveBeenCalled()
    expect(registrySourceExecutor(s.f.registry).executor.quiescing(source)).toBeNull()
    await gate.promise
    return typeof drain === 'function' ? drain(report) : undefined
  })
  try {
    await s.confirm()
    await vi.waitFor(() =>
      expect(calls.length > 0 || s.owner.installedKey().incarnation === 2).toBe(true),
    )
    expect(calls, 'confirmed switch delegates the live drain').toHaveLength(1)
    expect(calls[0]).toMatchObject({
      key: source,
      transition: s.recovery.record.switchMutationID,
      path: 'replacement',
      evicted: [0, 1],
    })
    expect(s.owner.installedKey()).toEqual(source)
    gate.resolve()
    await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination))
  } finally {
    gate.resolve()
    await s.close()
  }
})

test('successful switch reports running on destination', async () => {
  const s = await live()
  try {
    await s.confirm()
    await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination))
    expect(s.owner.status()).toEqual({ kind: 'running' })
  } finally {
    await s.close()
  }
})

test('status is pending-app-drain while source-draining', async () => {
  const s = await live()
  const fetch = vi
    .spyOn(s.hub, 'fetchTopic')
    .mockRejectedValue(new Error('retained log unavailable'))
  try {
    await s.confirm()
    await vi.waitFor(() =>
      expect(s.owner.appDrain() !== null || s.owner.installedKey().incarnation === 2).toBe(true),
    )
    expect(s.owner.status()).toMatchObject({ kind: 'pending-app-drain', key: source })
    expect(s.owner.installedKey()).toEqual(source)
    expect(s.begin).not.toHaveBeenCalled()
    fetch.mockRestore()
    s.peer.retryAppDelivery()
    await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination))
  } finally {
    fetch.mockRestore()
    await s.close()
  }
})

test.each(['outbox', 'enqueue', 'exemption', 'continuous'] as const)(
  'live source durable fence refuses phase 1 and retains identity: %s',
  async (route) => {
    const s = await live()
    const ids: Array<string> = []
    const executor = registrySourceExecutor(s.f.registry).executor
    const acquire = executor.quiesce.bind(executor)
    let writes = route === 'continuous' ? 3 : 1
    const sourceStops = vi.spyOn(s.peer, 'dispose')
    const closures = vi.fn()
    const binding = coordinatorBinding(s.f.device.groups)
    if (binding === null) throw new Error('Missing coordinator binding')
    const stopClosure = observeSourceClosure(binding, closures)
    const terminal = vi.spyOn(s.peer, 'drainOpened')
    const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
      const lease = await acquire(...args)
      ids.push(args[1])
      if (writes-- > 0) {
        if (route === 'enqueue') {
          await s.peer.enqueue({
            id: crypto.randomUUID(),
            kind: 'rotation',
            body: new Uint8Array(),
            revokes: false,
          })
        } else {
          const ports = s.f.device.groups.ports(source)
          await ports.outbox.put({
            seq: ids.length,
            protocol: 'chat',
            prc: 'chat/posted',
            data: new Uint8Array([1]),
            status: 'accepted',
            lastAttempt: null,
          })
        }
      }
      return lease
    })
    const fetch =
      route === 'exemption'
        ? vi.spyOn(s.hub, 'fetchTopic').mockRejectedValue(new Error('unavailable'))
        : undefined
    try {
      await s.confirm()
      if (route === 'exemption') {
        await vi.waitFor(() => expect(s.owner.appDrain()).not.toBeNull())
        await s.owner.skipAppDrain({ unknownExtent: true })
        fetch?.mockRestore()
      }
      await vi.waitFor(() =>
        expect(
          s.owner.appDrain()?.lastError !== undefined || s.owner.installedKey().incarnation === 2,
        ).toBe(true),
      )
      expect(s.owner.installedKey(), 'durable write refuses before adoption').toEqual(source)
      expect(s.owner.appDrain()).toMatchObject({
        kind: 'pending-app-drain',
        transition: s.recovery.record.switchMutationID,
      })
      if (route === 'continuous')
        expect(s.owner.appDrain()?.topics).toContainEqual(
          expect.objectContaining({ reason: 'fence-retry' }),
        )
      expect(sourceStops, 'phase 1 refusal performs zero peer stops').not.toHaveBeenCalled()
      expect(terminal, 'phase 1 refusal performs zero terminal drains').not.toHaveBeenCalled()
      expect(closures, 'phase 1 refusal performs zero closure actions').not.toHaveBeenCalled()
      expect(registryRetainedIngress(s.f.registry, source).entries()).toEqual([])
      await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination), {
        timeout: 10000,
      })
      expect(new Set(ids).size, 'identity kept across retry').toBe(1)
      expect(ids.length).toBeGreaterThan(1)
      expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
        id: s.recovery.record.id,
        stage: 'adopted',
        switchMutationID: ids[0],
      })
      expect(s.owner.status()).toEqual({ kind: 'running' })
    } finally {
      stopClosure()
      fetch?.mockRestore()
      quiesce.mockRestore()
      terminal.mockRestore()
      sourceStops.mockRestore()
      await s.close()
    }
  },
)

test('RegistryPeer skip with no installed peer goes to the switch coordinator', async () => {
  const s = await setupLiveSwitch(false)
  const coordinator = registryRecoveryCoordinator(s.f.registry)
  const skip = vi.spyOn(coordinator, 'skipSourceDrain')
  const entered = defer<void>()
  const release = defer<void>()
  const owner = await s.start({
    createPeer: async () => {
      entered.resolve()
      await release.promise
      return createPeerDouble()
    },
  })
  try {
    await entered.promise
    expect(owner.peer()).toBeNull()
    await owner.skipAppDrain({ unknownExtent: true })
    expect(skip).toHaveBeenCalledExactlyOnceWith(null, { unknownExtent: true })
  } finally {
    release.resolve()
    await owner.ready
    owner.dispose()
    await owner.drained()
    skip.mockRestore()
    await s.f.close()
  }
})

test('unreadable source waits for unknownExtent skip without an installed peer', async () => {
  const s = await setupLiveSwitch()
  await s.f.corruptState(source)
  const owner = await s.start()
  void owner.ready.catch(() => {})
  try {
    await vi.waitFor(() =>
      expect(owner.appDrain() !== null || owner.status().kind === 'failed').toBe(true),
    )
    expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' })
    let initialised = false
    void owner.ready.then(() => {
      initialised = true
    })
    await vi.waitFor(() =>
      expect(initialised, 'ready resolves independently of source drainage').toBe(true),
    )
    expect(owner.peer()).toBeNull()
    await expect(owner.skipAppDrain()).rejects.toMatchObject({ name: 'AppDrainUnknownExtentError' })
    await owner.skipAppDrain({ unknownExtent: true })
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
    expect(await owner.listAppDrainNotices()).toContainEqual(
      expect.objectContaining({
        exemption: expect.objectContaining({
          cause: 'skip',
          scope: { kind: 'source', key: source },
        }),
      }),
    )
  } finally {
    owner.dispose()
    await owner.drained().catch(() => {})
    await s.f.close()
  }
})

test('late arrival during preparation aborts in phase 1 and retries under the same id', async () => {
  const s = await live()
  const cryptoPort = createGroupCrypto({ access: await s.f.registry.access(groupID) })
  const secret = await cryptoPort.exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({ secret: secret.secret, epoch: secret.epoch, protocol: 'chat' })
  const payload = await s.responder.encrypt({
    plaintext: encodeEventFrame({ prc: 'chat/posted', data: { text: 'late source frame' } }),
    aad: encodeAppAAD({ topicID, intent: 'log' }),
  })
  const terminal = vi.spyOn(s.peer, 'drainOpened')
  const stops = vi.spyOn(s.peer, 'dispose')
  const ids: Array<string> = []
  const executor = registrySourceExecutor(s.f.registry).executor
  const acquire = executor.quiesce.bind(executor)
  const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    ids.push(args[1])
    return acquire(...args)
  })
  let arrival = true
  const unbind = registryRetirement(s.f.registry).onPrepared(source, async () => {
    if (!arrival) return
    arrival = false
    registryRetainedIngress(s.f.registry, source).add({
      topicID,
      logPosition: '000000000001',
      bytes: payload,
    })
  })
  try {
    await s.confirm()
    await vi.waitFor(() => expect(s.owner.appDrain()?.lastError).toBeDefined())
    expect(s.owner.installedKey()).toEqual(source)
    expect(terminal).not.toHaveBeenCalled()
    expect(stops).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination), { timeout: 10000 })
    expect(s.delivered).toContainEqual(
      expect.objectContaining({ data: { text: 'late source frame' } }),
    )
    expect(new Set(ids).size).toBe(1)
    expect(ids.length).toBeGreaterThan(1)
  } finally {
    unbind()
    quiesce.mockRestore()
    terminal.mockRestore()
    stops.mockRestore()
    await s.close()
  }
})

test('manual activation escapes without awaiting the source drain', async () => {
  const s = await live()
  const fetch = vi
    .spyOn(s.hub, 'fetchTopic')
    .mockRejectedValue(new Error('source backlog unavailable'))
  try {
    await s.confirm()
    await vi.waitFor(() => expect(s.owner.appDrain()).not.toBeNull())
    const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
      mode: 'resync',
      targetID: 'registry-recovery-hub',
      commitTopicID: `commits/${groupID}`,
      allowOpenFork: false,
    })
    const running = s.owner.runManualRecovery(saved)
    void running.catch(() => {})
    await vi.waitFor(() => expect(s.manualBuilds).toContain(saved.id))
    expect(await s.owner.listAppDrainNotices()).toContainEqual(
      expect.objectContaining({ exemption: expect.objectContaining({ cause: 'manual-recovery' }) }),
    )
    expect(s.owner.installedKey()).toEqual(source)
  } finally {
    fetch.mockRestore()
    await s.close()
  }
})

test.each(['disposed', 'fenced'] as const)(
  'source drain reports an aborted outcome when %s',
  async (reason) => {
    const s = await live()
    const fetch = vi.spyOn(s.hub, 'fetchTopic').mockRejectedValue(new Error('unavailable'))
    const report: EvictionReport = {
      key: source,
      lifecycleGeneration: 0,
      transition: 'abort-source-drain',
      path: 'replacement',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [0, 1],
    }
    const draining = s.peer.drainSource(report)
    try {
      await vi.waitFor(() => expect(s.peer.appDrain()).not.toBeNull())
      if (reason === 'disposed') await s.peer.dispose()
      else await giveUpAppDrain(s.peer, 'manual-recovery')
      await expect(draining).resolves.toEqual({ kind: 'aborted', reason })
    } finally {
      fetch.mockRestore()
      await s.close()
    }
  },
)

test('an installed peer cannot prove an unreadable source through an empty inventory', async () => {
  const s = await setupLiveSwitch(false)
  await s.f.corruptState(source, 'client-state')
  const owner = await s.start()
  await owner.ready
  const peer = owner.peer()
  if (peer === null) throw new Error('Missing recovery-only source peer')
  const drain = vi.spyOn(peer, 'drainSource')
  try {
    await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
    s.handoff()({ record: s.recovery.record, completion: Promise.resolve() })
    await vi.waitFor(() =>
      expect(owner.appDrain() !== null || owner.installedKey().incarnation === 2).toBe(true),
    )
    expect(owner.installedKey(), 'unreadable source requires explicit host give-up').toEqual(source)
    expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' })
    expect(drain).not.toHaveBeenCalled()
    await expect(owner.skipAppDrain()).rejects.toMatchObject({ name: 'AppDrainUnknownExtentError' })
    await owner.skipAppDrain({ unknownExtent: true })
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
    expect(await owner.listAppDrainNotices()).toContainEqual(
      expect.objectContaining({
        exemption: expect.objectContaining({
          cause: 'skip',
          scope: { kind: 'source', key: source },
        }),
      }),
    )
  } finally {
    drain.mockRestore()
    owner.dispose()
    await owner.drained()
    await s.f.close()
  }
})

test('unknown-source exemption admission fences a write concurrent with its decision read', async () => {
  const s = await setupLiveSwitch()
  await s.f.corruptState(source, 'client-state')
  const coordinator = registryRecoveryCoordinator(s.f.registry)
  const read = coordinator.sourceDrainExemption.bind(coordinator)
  let wrote = false
  const decisions = vi
    .spyOn(coordinator, 'sourceDrainExemption')
    .mockImplementation(async (report) => {
      const row = await read(report)
      if (row !== undefined && !wrote) {
        wrote = true
        const entry = entryCapability(s.f.device.groups)
        if (entry === null) throw new Error('Missing source entry')
        const before = entry.writeVersion(groupID)
        const lifetime = await s.f.device.groups.load(groupID)
        if (lifetime === null) throw new Error('Missing source lifetime')
        await s.f.device.groups.transition(
          { groupID, mutationID: crypto.randomUUID(), expected: lifetime },
          async (stores) => {
            await stores
              .incarnation(source.incarnation)
              .outbox.put([
                {
                  seq: 1,
                  protocol: 'chat',
                  prc: 'chat/posted',
                  data: new Uint8Array([1]),
                  status: 'accepted',
                  lastAttempt: null,
                },
              ])
          },
        )
        expect(entry.writeVersion(groupID), 'foreign write actually commits').toBeGreaterThan(
          before,
        )
      }
      return row
    })
  const retryGate = defer<void>()
  const executor = registrySourceExecutor(s.f.registry).executor
  const acquire = executor.quiesce.bind(executor)
  let attempts = 0
  const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    if (++attempts > 1) await retryGate.promise
    return acquire(...args)
  })
  const owner = await s.start()
  try {
    await owner.ready
    await owner.skipAppDrain({ unknownExtent: true })
    await vi.waitFor(() =>
      expect(attempts > 1 || owner.installedKey().incarnation === 2).toBe(true),
    )
    expect(wrote).toBe(true)
    expect(owner.installedKey(), 'the decision read cannot advance over a foreign write').toEqual(
      source,
    )
    expect(attempts, 'the refused admission prepares again').toBe(2)
    retryGate.resolve()
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
    expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
      id: s.recovery.record.id,
      switchMutationID: s.recovery.record.switchMutationID,
      stage: 'adopted',
    })
  } finally {
    retryGate.resolve()
    quiesce.mockRestore()
    decisions.mockRestore()
    owner.dispose()
    await owner.drained()
    await s.f.close()
  }
})

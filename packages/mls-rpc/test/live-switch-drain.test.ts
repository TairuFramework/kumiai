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
  removalLifecycle,
  sourceDrainAdmission,
} from '@kumiai/rpc'
import { defer, ScheduledTimeout } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { createRegistryAppPublication } from '../src/app-publication.js'
import { observeSourceClosure } from '../src/closing-preparation.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto } from '../src/crypto.js'
import { coordinatorBinding, type EntryReads, entryCapability } from '../src/entry-capability.js'
import { registryRetainedIngress } from '../src/opened-delivery.js'
import { admissionExecutionOf } from '../src/registry/admission-configuration.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { registryPeerAppDrainGiveUp } from '../src/registry-peer-build.js'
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
  const retirement = registryRetirement(s.f.registry)
  const capture = retirement.capture.bind(retirement)
  const sourceCaptures: Array<Parameters<typeof retirement.capture>[1]> = []
  const capturing = vi.spyOn(retirement, 'capture').mockImplementation((key, value) => {
    const captured = {
      ...value,
      stopOpening: vi.fn(value.stopOpening),
      ...(value.close === undefined ? {} : { close: vi.fn(value.close) }),
    }
    if (key.incarnation === 1) sourceCaptures.push(captured)
    return capture(key, captured)
  })
  const delivered: Array<unknown> = []
  const manualBuilds: Array<string> = []
  let peer: Peer | undefined
  let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
  let notifyRevoked: ((error: Error) => void) | undefined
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
        sourceWire: {
          ...options.sourceWire,
          onRevoked(listener) {
            if (key.incarnation === 1) notifyRevoked = listener
            return options.sourceWire.onRevoked(listener)
          },
        },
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
    capturing.mockRestore()
    await s.f.close()
  }
  return {
    ...s,
    owner,
    peer: installed,
    hub,
    delivered,
    manualBuilds,
    begin,
    confirm,
    close,
    sourceCaptures,
    revoke() {
      if (notifyRevoked === undefined) throw new Error('Missing source listener')
      notifyRevoked(new Error('Source fenced'))
    },
  }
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
    const removal = removalLifecycle(sourceDrainAdmission(s.peer))
    if (removal === undefined) throw new Error('Missing source lifecycle')
    const captureAbandon = removal.captureAbandon.bind(removal)
    const sourceDrains = vi.spyOn(s.peer, 'drainSource')
    const cancellations: Array<{
      report: EvictionReport
      cancel: ReturnType<typeof vi.fn>
      beforeDrain: boolean
    }> = []
    vi.spyOn(removal, 'captureAbandon').mockImplementation((report) => {
      const cancel = vi.fn(captureAbandon(report))
      cancellations.push({ report, cancel, beforeDrain: sourceDrains.mock.calls.length === 0 })
      return cancel
    })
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
      await vi.waitFor(
        () => {
          const captured = cancellations.find(
            ({ report, beforeDrain }) =>
              beforeDrain && report.transition === s.recovery.record.switchMutationID,
          )
          expect(
            captured?.cancel,
            'registry accept finally cancels its source retry',
          ).toHaveBeenCalledTimes(1)
        },
        { timeout: 10_000 },
      )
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
      const captured = cancellations.filter(
        ({ report, beforeDrain }) =>
          beforeDrain && report.transition === s.recovery.record.switchMutationID,
      )
      expect(captured.length).toBeGreaterThan(0)
      // Identify the registry capture by its position before the first source drain.
      const registryCapture = captured.find(({ beforeDrain }) => beforeDrain)
      expect(
        registryCapture?.cancel,
        'registry accept finally cancels its source retry',
      ).toHaveBeenCalledTimes(1)
      expect(sourceStops, 'phase 1 refusal performs zero peer stops').not.toHaveBeenCalled()
      expect(terminal, 'phase 1 refusal performs zero terminal drains').not.toHaveBeenCalled()
      expect(closures, 'phase 1 refusal performs zero closure actions').not.toHaveBeenCalled()
      for (const capture of s.sourceCaptures) {
        expect(
          capture.stopOpening,
          'retirement stopOpening stays untouched on phase 1 refusal',
        ).not.toHaveBeenCalled()
        expect(
          capture.close,
          'retirement close stays untouched on phase 1 refusal',
        ).not.toHaveBeenCalled()
      }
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
      for (const capture of s.sourceCaptures) {
        expect(capture.close).toHaveBeenCalledTimes(1)
        await vi.waitFor(() => expect(capture.stopOpening).toHaveBeenCalledTimes(1))
      }
    } finally {
      stopClosure()
      fetch?.mockRestore()
      quiesce.mockRestore()
      terminal.mockRestore()
      sourceStops.mockRestore()
      sourceDrains.mockRestore()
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
    await expect(owner.skipAppDrain({ unknownExtent: true })).rejects.toMatchObject({
      name: 'GroupStateConflictError',
      message: 'No app drain pending',
    })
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
    expect(owner.status()).toMatchObject({
      kind: 'pending-app-drain',
      lastError: { name: 'AppDrainSourceUnreadableError' },
    })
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
    for (const capture of s.sourceCaptures) {
      expect(
        capture.stopOpening,
        'late arrival cannot stop retirement opening before the fence',
      ).not.toHaveBeenCalled()
      expect(
        capture.close,
        'late arrival cannot close retirement before the fence',
      ).not.toHaveBeenCalled()
    }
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
            await stores.incarnation(source.incarnation).outbox.put([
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

test.each([undefined, { unknownExtent: true as const }])(
  'coordinator rejects a skip with no pending switch: %j',
  async (options) => {
    const s = await setupLiveSwitch(false)
    try {
      await expect(
        registryRecoveryCoordinator(s.f.registry).skipSourceDrain(null, options),
      ).rejects.toMatchObject({ name: 'GroupStateConflictError', message: 'No app drain pending' })
    } finally {
      await s.f.close()
    }
  },
)

test('registry source-drain detail is copied before returning it to a host', async () => {
  const s = await live()
  const gate = defer<void>()
  const entered = defer<void>()
  const drain = s.peer.drainSource.bind(s.peer)
  const selected = vi.spyOn(s.peer, 'drainSource').mockImplementation(async (report) => {
    entered.resolve()
    await gate.promise
    return drain(report)
  })
  try {
    await s.confirm()
    await entered.promise
    const detail = s.owner.appDrain()
    if (detail === null) throw new Error('Missing selected source detail')
    detail.evicted.push(999)
    expect(
      s.owner.appDrain()?.evicted,
      'host mutation cannot change the selected drain',
    ).not.toContain(999)
  } finally {
    gate.resolve()
    selected.mockRestore()
    await s.close()
  }
})

test.each(['metadata', 'durable'] as const)(
  'readable restart without an installed peer keeps its source fence: %s',
  async (route) => {
    const s = await setupLiveSwitch()
    const executor = registrySourceExecutor(s.f.registry).executor
    const acquire = executor.quiesce.bind(executor)
    const retry = defer<void>()
    const failures: Array<{ phase1: boolean; preparations: number; id: string }> = []
    const begin = vi.spyOn(registryRetirement(s.f.registry), 'beginRetirement')
    const originalSwitch = s.f.registry.switchIncarnation.bind(s.f.registry)
    const switching = vi
      .spyOn(s.f.registry, 'switchIncarnation')
      .mockImplementation(async (...args) => {
        const execution = admissionExecutionOf(args[1])
        try {
          return await originalSwitch(...args)
        } catch (error) {
          failures.push({
            phase1: execution.fenceRefused?.() ?? false,
            preparations: begin.mock.calls.length,
            id: args[1].write.mutationID,
          })
          throw error
        }
      })
    const writeDurable = async () => {
      const entry = entryCapability(s.f.device.groups)
      if (entry === null) throw new Error('Missing entry')
      const version = entry.writeVersion(groupID)
      const before = await s.f.device.groups.loadState(source)
      await s.f.mutateMetadata(source, (metadata) => metadata)
      expect(
        entry.writeVersion(groupID),
        'a metadata rewrite is a committed durable write',
      ).toBeGreaterThan(version)
      expect(await s.f.device.groups.loadState(source)).toEqual(before)
    }
    let attempts = 0
    const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
      if (++attempts > 1) await retry.promise
      const lease = await acquire(...args)
      if (attempts === 1) {
        if (route === 'metadata') {
          const state = await s.f.device.groups.loadState(source)
          if (state === null || state.deleted) throw new Error('Missing state')
          await s.f.mutateMetadata(source, (metadata) => ({
            ...(metadata as object),
            version: state.version + 1,
          }))
        } else await writeDurable()
      }
      return lease
    })
    const owner = await s.start()
    void owner.ready.catch(() => {})
    try {
      await vi.waitFor(() =>
        expect(failures.length > 0 || owner.installedKey().incarnation === 2).toBe(true),
      )
      expect(
        s.created.filter(({ key }) => key.incarnation === 2),
        'no destination peer before the refused attempt',
      ).toEqual([])
      expect(s.created[0]?.options).toMatchObject({
        coldSource: { confirmed: s.recovery.record },
        suspendControl: true,
      })
      expect(owner.installedKey(), 'a readable restart cannot absorb a foreign write').toEqual(
        source,
      )
      expect(failures[0]).toMatchObject({
        phase1: true,
        preparations: 1,
        id: s.recovery.record.switchMutationID,
      })
      retry.resolve()
      await owner.ready
      await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
    } finally {
      retry.resolve()
      quiesce.mockRestore()
      switching.mockRestore()
      begin.mockRestore()
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  },
)

test.each(['key', 'trust'] as const)(
  'post-drain source refresh rejects changed %s before quiesce',
  async (change) => {
    const s = await live()
    const entry = entryCapability(s.f.device.groups)
    if (entry === null) throw new Error('Missing entry')
    const read = entry.read.bind(entry)
    const drain = s.peer.drainSource.bind(s.peer)
    let armed = false
    const changed = vi
      .spyOn(entry, 'read')
      .mockImplementation(
        async <T>(id: string, fn: (reads: EntryReads) => Promise<T>): Promise<T> => {
          const value = await read(id, fn)
          if (
            armed &&
            value !== null &&
            typeof value === 'object' &&
            'trustDigest' in value &&
            'stateVersion' in value
          ) {
            armed = false
            return Object.assign(
              {},
              value,
              change === 'key'
                ? { key: { ...source, incarnation: 2 } }
                : { trustDigest: 'foreign-trust' },
            )
          }
          return value
        },
      )
    const selected = vi.spyOn(s.peer, 'drainSource').mockImplementation(async (report) => {
      const outcome = await drain(report)
      armed = true
      return outcome
    })
    const executor = registrySourceExecutor(s.f.registry).executor
    const acquire = executor.quiesce.bind(executor)
    const gate = defer<void>()
    const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
      await gate.promise
      return acquire(...args)
    })
    const failures: Array<{ error: unknown; quiesces: number }> = []
    const original = s.f.registry.switchIncarnation.bind(s.f.registry)
    const switching = vi
      .spyOn(s.f.registry, 'switchIncarnation')
      .mockImplementation(async (...args) => {
        try {
          return await original(...args)
        } catch (error) {
          failures.push({ error, quiesces: quiesce.mock.calls.length })
          throw error
        }
      })
    try {
      await s.confirm()
      await vi.waitFor(() => expect(!armed).toBe(true))
      // A pre-quiesce refusal must settle even while every quiesce call is parked.
      await vi.waitFor(() => expect(failures).not.toHaveLength(0))
      expect(failures[0]).toMatchObject({
        error: { name: 'RegistrySourceMovedError' },
        quiesces: 0,
      })
      expect(s.begin).not.toHaveBeenCalled()
      expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
        id: s.recovery.record.id,
        switchMutationID: s.recovery.record.switchMutationID,
        stage: 'confirmed',
      })
      selected.mockRestore()
      changed.mockRestore()
      gate.resolve()
      await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination), {
        timeout: 10_000,
      })
    } finally {
      gate.resolve()
      selected.mockRestore()
      changed.mockRestore()
      switching.mockRestore()
      quiesce.mockRestore()
      await s.close()
    }
  },
)

test('coordinator retry detail follows the actual attempt count and resume backoff', async () => {
  const s = await setupLiveSwitch()
  await s.f.corruptState(source, 'client-state')
  const executor = registrySourceExecutor(s.f.registry).executor
  const acquire = executor.quiesce.bind(executor)
  let remaining = 2
  const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    const lease = await acquire(...args)
    if (remaining-- > 0) {
      const lifetime = await s.f.device.groups.load(groupID)
      if (lifetime === null) throw new Error('Missing lifetime')
      await s.f.device.groups.transition(
        { groupID, mutationID: crypto.randomUUID(), expected: lifetime },
        async (stores) => {
          await stores.incarnation(1).outbox.put([
            {
              seq: 2 - remaining,
              protocol: 'chat',
              prc: 'chat/posted',
              data: new Uint8Array([1]),
              status: 'accepted',
              lastAttempt: null,
            },
          ])
        },
      )
    }
    return lease
  })
  const owner = await s.start()
  await owner.ready
  const now = Date.now()
  const time = vi.spyOn(Date, 'now').mockReturnValue(now)
  const retryGate = defer<void>()
  const snapshots: Array<{ delay: number; detail: ReturnType<typeof owner.appDrain> }> = []
  const schedule = globalThis.setTimeout
  const timers = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args) => {
      const detail = owner.appDrain()
      if (
        (delay === 100 || delay === 200) &&
        detail?.lastError instanceof Error &&
        detail.lastError.name === 'EvictionRefused' &&
        detail.attempts > 0 &&
        detail.nextRetryAt === now + delay
      ) {
        snapshots.push({ delay, detail })
        if (snapshots.length === 2)
          return schedule(() => {
            void retryGate.promise.then(() => callback(...args))
          }, delay)
      }
      return schedule(callback, delay, ...args)
    })
  try {
    await owner.skipAppDrain({ unknownExtent: true })
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(2))
    expect(snapshots.slice(0, 2)).toMatchObject([
      { delay: 100, detail: { attempts: 1, nextRetryAt: now + 100 } },
      { delay: 200, detail: { attempts: 2, nextRetryAt: now + 200 } },
    ])
    await expect(owner.skipAppDrain({ unknownExtent: true })).rejects.toMatchObject({
      name: 'GroupStateConflictError',
      message: 'No app drain pending',
    })
  } finally {
    owner.dispose()
    retryGate.resolve()
    timers.mockRestore()
    time.mockRestore()
    quiesce.mockRestore()
    await owner.drained()
    await s.f.close()
  }
})

test.each(['revoked', 'removal-submitted'] as const)(
  'idle source drain wakes immediately when %s',
  async (event) => {
    const s = await live()
    const fetch = defer<{ messages: []; head: null; oldest: null; gap: false }>()
    const fetched = defer<void>()
    const fetching = vi.spyOn(s.hub, 'fetchTopic').mockImplementation(async () => {
      fetched.resolve()
      return fetch.promise
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const report: EvictionReport = {
      key: source,
      lifecycleGeneration: 0,
      transition: 'idle-fence',
      path: 'replacement',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [0, 1],
    }
    let result: unknown
    const draining = s.peer.drainSource(report).then((value) => {
      result = value
      return value
    })
    try {
      await fetched.promise
      if (event === 'revoked') s.revoke()
      else {
        const lifecycle = removalLifecycle(sourceDrainAdmission(s.peer))
        if (lifecycle === undefined) throw new Error('Missing removal lifecycle')
        lifecycle.close()
      }
      await vi.waitFor(() => expect(result).toEqual({ kind: 'aborted', reason: 'fenced' }), {
        timeout: 100,
      })
      await expect(s.peer.drainSource(report)).resolves.toEqual({
        kind: 'aborted',
        reason: 'fenced',
      })
    } finally {
      vi.useRealTimers()
      fetch.resolve({ messages: [], head: null, oldest: null, gap: false })
      fetching.mockRestore()
      await s.close()
      await draining
    }
  },
)

test('identity kept across retry', async () => {
  const s = await live()
  const executor = registrySourceExecutor(s.f.registry).executor
  const acquire = executor.quiesce.bind(executor)
  const ids: Array<string> = []
  const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    const lease = await acquire(...args)
    ids.push(args[1])
    if (ids.length === 1)
      await s.f.device.groups.ports(source).outbox.put({
        seq: 1,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([1]),
        status: 'accepted',
        lastAttempt: null,
      })
    return lease
  })
  try {
    await s.confirm()
    await vi.waitFor(() => expect(s.owner.installedKey()).toEqual(destination))
    expect(ids.length, 'the live fence actually forces retry').toBeGreaterThan(1)
    expect(new Set(ids)).toEqual(new Set([s.recovery.record.switchMutationID]))
    expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
      id: s.recovery.record.id,
      switchMutationID: s.recovery.record.switchMutationID,
      stage: 'adopted',
    })
  } finally {
    quiesce.mockRestore()
    await s.close()
  }
})

test('registry finally releases the real proven source operation retry and checkpoint hold', async () => {
  // Spy on the built module instance loaded by the real peer in @kumiai/rpc.
  const coordinatorModule = (await import(
    new URL('../../rpc/lib/drain-coordinator.js', import.meta.url).href
  )) as typeof import('../../rpc/lib/drain-coordinator.js')
  const create = coordinatorModule.createDrainCoordinator
  let coordinator: ReturnType<typeof create> | undefined
  let holds = 0
  const creating = vi
    .spyOn(coordinatorModule, 'createDrainCoordinator')
    .mockImplementation((params) => {
      const hold = params.holdCheckpoints
      const created = create({
        ...params,
        holdCheckpoints: () => {
          holds++
          const release = hold?.()
          return () => {
            holds--
            release?.()
          }
        },
      })
      coordinator ??= created
      return created
    })
  const s = await live()
  creating.mockRestore()
  if (coordinator === undefined) throw new Error('Missing real source coordinator')
  const owned = coordinator
  const lifecycle = removalLifecycle(sourceDrainAdmission(s.peer))
  if (lifecycle === undefined) throw new Error('Missing source lifecycle')
  const capture = lifecycle.captureAbandon.bind(lifecycle)
  const drain = s.peer.drainSource.bind(s.peer)
  let started = false
  let registryCancel: (() => void) | undefined
  let handle: ReturnType<typeof owned.operation> | undefined
  let cancelled = false
  const retryGate = defer<void>()
  const capturing = vi.spyOn(lifecycle, 'captureAbandon').mockImplementation((report) => {
    const cancel = capture(report)
    if (!started) {
      registryCancel = vi.fn(() => {
        cancel()
        cancelled = true
      })
      handle = owned.findOperation(report)
      return registryCancel
    }
    return cancel
  })
  const draining = vi.spyOn(s.peer, 'drainSource').mockImplementation(async (report) => {
    started = true
    const outcome = await drain(report)
    expect(outcome.kind).toBe('proven')
    expect(owned.findOperation(report), 'drain reuses the registry capture handle').toBe(handle)
    return outcome
  })
  const retry = lifecycle.retry.bind(lifecycle)
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = globalThis.setTimeout
  let armingSource = false
  const timers = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args) => {
      const result = schedule(callback, delay, ...args)
      if (armingSource) timer = result
      return result
    })
  const arm = ScheduledTimeout.in.bind(ScheduledTimeout)
  const arming = vi.spyOn(ScheduledTimeout, 'in').mockImplementation((...args) => {
    armingSource =
      handle !== undefined &&
      owned.detail()?.nextRetryAt != null &&
      owned.handles().includes(handle)
    try {
      return arm(...args)
    } finally {
      armingSource = false
    }
  })
  const cleared = vi.spyOn(globalThis, 'clearTimeout')
  let retrySnapshot:
    | {
        handles: ReturnType<typeof owned.handles>
        detail: ReturnType<typeof owned.detail>
        holds: number
      }
    | undefined
  const retrying = vi.spyOn(lifecycle, 'retry').mockImplementation((report, error) => {
    retry(report, error)
    retrySnapshot = { handles: owned.handles(), detail: owned.detail(), holds }
  })
  const executor = registrySourceExecutor(s.f.registry).executor
  const acquire = executor.quiesce.bind(executor)
  let attempts = 0
  const quiesce = vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    if (++attempts > 1) await retryGate.promise
    const lease = await acquire(...args)
    if (attempts === 1)
      await s.f.device.groups.ports(source).outbox.put({
        seq: 1,
        protocol: 'chat',
        prc: 'chat/posted',
        data: new Uint8Array([1]),
        status: 'accepted',
        lastAttempt: null,
      })
    return lease
  })
  try {
    await s.confirm()
    await vi.waitFor(() => expect(cancelled).toBe(true), { timeout: 10_000 })
    expect(registryCancel).toHaveBeenCalledTimes(1)
    expect(handle).toBeDefined()
    expect(draining).toHaveResolvedWith(expect.objectContaining({ kind: 'proven' }))
    expect(retrying).toHaveBeenCalledTimes(1)
    expect(
      retrySnapshot?.handles,
      'the captured coordinator owns the source retry handle',
    ).toContain(handle)
    expect(retrySnapshot?.detail?.nextRetryAt).toEqual(expect.any(Number))
    expect(retrySnapshot?.holds, 'token and retry both hold checkpoints before finally').toBe(2)
    expect(owned.handles(), 'accept finally removes the source operation').not.toContain(handle)
    expect(timer).toBeDefined()
    expect(cleared, 'accept finally clears the retry timer').toHaveBeenCalledWith(timer)
    expect(holds, 'accept finally releases checkpoint protection').toBe(0)
    expect(owned.detail()).toBeNull()
  } finally {
    retryGate.resolve()
    capturing.mockRestore()
    draining.mockRestore()
    retrying.mockRestore()
    timers.mockRestore()
    arming.mockRestore()
    cleared.mockRestore()
    quiesce.mockRestore()
    await s.close()
  }
})

test('registry warm accept captures inert abandonment after source disposal', async () => {
  const s = await live()
  const lifecycle = removalLifecycle(sourceDrainAdmission(s.peer))
  if (lifecycle === undefined) throw new Error('Missing source lifecycle')
  const capture = lifecycle.captureAbandon.bind(lifecycle)
  let attempted = false
  let failure: { error: unknown } | undefined
  let dispose: Promise<void> | undefined
  const draining = vi.spyOn(s.peer, 'drainSource')
  const capturing = vi.spyOn(lifecycle, 'captureAbandon').mockImplementation((report) => {
    dispose ??= s.peer.dispose()
    attempted = true
    try {
      const cancel = capture(report)
      cancel()
      cancel()
      return cancel
    } catch (error) {
      failure = { error }
      throw error
    }
  })
  try {
    await s.confirm()
    await vi.waitFor(() => expect(attempted).toBe(true), { timeout: 10_000 })
    expect(failure, 'disposed capture stays inert in registry accept').toBeUndefined()
    await vi.waitFor(() =>
      expect(draining).toHaveResolvedWith({ kind: 'aborted', reason: 'disposed' }),
    )
    const report = draining.mock.calls.at(-1)?.[0]
    if (report === undefined) throw new Error('Missing captured drain report')
    expect(lifecycle.operation(report)).toBeUndefined()
    await dispose
  } finally {
    capturing.mockRestore()
    draining.mockRestore()
    await s.close()
  }
})

test.each(['control-first', 'source-first'] as const)(
  'registry successor give-up preserves pending control A and releases source B (%s)',
  async (order) => {
    const module = (await import(
      new URL('../../rpc/lib/drain-coordinator.js', import.meta.url).href
    )) as typeof import('../../rpc/lib/drain-coordinator.js')
    const create = module.createDrainCoordinator
    let coordinator: ReturnType<typeof create> | undefined
    let holds = 0
    const creating = vi.spyOn(module, 'createDrainCoordinator').mockImplementation((params) => {
      const created = create({
        ...params,
        holdCheckpoints: () => {
          holds++
          const release = params.holdCheckpoints?.()
          return () => {
            holds--
            release?.()
          }
        },
      })
      coordinator ??= created
      return created
    })
    const s = await live()
    creating.mockRestore()
    if (coordinator === undefined) throw new Error('Missing source coordinator')
    const owned = coordinator
    const fetch = vi.spyOn(s.hub, 'fetchTopic').mockRejectedValue(new Error('backlog offline'))
    const report: EvictionReport = {
      key: source,
      lifecycleGeneration: 0,
      transition: 'source-give-up-B',
      path: 'replacement',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [0, 1],
    }
    const control = { ...report, transition: 'pending-control-A' }
    const lifecycle = removalLifecycle(sourceDrainAdmission(s.peer))
    if (lifecycle === undefined) throw new Error('Missing source lifecycle')
    const startControl = () => {
      expect(sourceDrainAdmission(s.peer)?.admit(control)).toBeNull()
      lifecycle.retry(control, new Error('Control A retry'))
    }
    let draining: ReturnType<typeof s.peer.drainSource> | undefined
    try {
      if (order === 'control-first') startControl()
      draining = s.peer.drainSource(report)
      await vi.waitFor(() => expect(s.peer.appDrain()?.transition).toBe(report.transition))
      lifecycle.retry(report, new Error('Source B retry'))
      if (order === 'source-first') startControl()
      await vi.waitFor(() => expect(holds).toBe(2))
      const a = owned.candidate('control')
      expect(s.peer.appDrain()?.transition).toBe(
        order === 'control-first' ? report.transition : control.transition,
      )
      const giveUp = registryPeerAppDrainGiveUp.get(s.f.registry)?.get(groupID)
      if (giveUp === undefined) throw new Error('Missing registry successor caller')
      const finish = await giveUp(source, 'successor')
      finish(false)
      expect((await s.owner.listAppDrainNotices()).map((row) => row.exemption.transition)).toEqual([
        report.transition,
      ])
      await expect(draining).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
      expect(holds, 'source B releases its lease while A retains its lease').toBe(1)
      expect(owned.candidate('control')).toBe(a)
      expect(s.peer.appDrain()?.transition).toBe(control.transition)
      expect(s.owner.appDrain()?.transition).toBe(control.transition)
    } finally {
      const b = owned.candidate('source')
      if (b !== undefined) owned.cancel(b)
      await draining
      fetch.mockRestore()
      await s.close()
    }
  },
)

import type { GroupKey, SourceWireGate } from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { expect, test } from 'vitest'

import { issueSourceWireGate } from '../src/registry/source-executor.js'
import { sourceExecutorFixture } from './fixtures/source-executor.js'

type Lease = { key: GroupKey; transition: string; owner: object; release(): void }
type Quiescing = {
  quiesce?: (key: GroupKey, transition: string, options: { owner: object }) => Promise<Lease>
  quiescing?: (key: GroupKey) => { transition: string } | null
}
async function fixture() {
  const f = await sourceExecutorFixture()
  const binding = await f.control.admit(f.seed.key, 'source')
  const executor = f.executor as typeof f.executor & Quiescing
  const gate = issueSourceWireGate(executor, binding)
  expect(executor.quiesce).toBeTypeOf('function')
  return { ...f, executor, binding, gate }
}

test('release restores admission and the wire; authority, receive, fetch, checkpoint and settlement remain allowed', async () => {
  const f = await fixture()
  const lease = await f.executor.quiesce?.(f.seed.key, 'removal', { owner: {} })
  expect(f.executor.quiescing?.(f.seed.key)).toEqual({ transition: 'removal' })
  expect(() => f.gate.assertInvocation()).toThrow(
    expect.objectContaining({ name: 'GroupQuiescedError' }),
  )
  for (const kind of ['authority', 'receive', 'fetch', 'checkpoint', 'settlement'] as const)
    expect(() =>
      (f.gate.assertInvocation as (use: { kind: string }) => void)({ kind }),
    ).not.toThrow()
  await expect(
    f.executor.execute({ binding: f.binding, command: 'source.inspect', input: undefined }),
  ).rejects.toMatchObject({ name: 'GroupQuiescedError' })
  lease?.release()
  lease?.release()
  expect(f.executor.quiescing?.(f.seed.key)).toBeNull()
  expect(() => f.gate.assertInvocation()).not.toThrow()
  await expect(
    f.executor.execute({ binding: f.binding, command: 'source.inspect', input: undefined }),
  ).resolves.toMatchObject({ binding: f.binding })
})

test('in-flight protected source work completes before quiesce resolves', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  f.lifecycle.beforeUse.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
  })
  let finished = false
  const execution = f.executor
    .execute({ binding: f.binding, command: 'source.inspect', input: undefined })
    .then(() => {
      finished = true
    })
  await entered.promise
  const quiesced = f.executor.quiesce?.(f.seed.key, 'switch', { owner: {} }).then((lease) => {
    expect(finished).toBe(true)
    return lease
  })
  expect(() => f.gate.assertInvocation()).not.toThrow()
  release.resolve()
  await execution
  const lease = await quiesced
  expect(() => f.gate.assertInvocation()).toThrow(
    expect.objectContaining({ name: 'GroupQuiescedError' }),
  )
  lease?.release()
})

test('assertRequest of an unknown request is ordinary', async () => {
  const f = await fixture()
  const lease = await f.executor.quiesce?.(f.seed.key, 'switch', { owner: {} })
  const gate = f.gate as SourceWireGate & { assertRequest?: (request: object) => void }
  expect(gate.assertRequest).toBeTypeOf('function')
  expect(() => gate.assertRequest?.({})).toThrow(
    expect.objectContaining({ name: 'GroupQuiescedError' }),
  )
  lease?.release()
})

test('the lease owner is not joined; nested lease commands succeed and a competing transition is refused', async () => {
  const f = await fixture()
  const { setAdmissionExecution } = await import('../src/registry/admission-configuration.js')
  const entered = defer<void>()
  const release = defer<void>()
  const owner: { lease?: Lease } = {}
  f.lifecycle.beforeUse.mockImplementationOnce(async () => {
    const lease = await f.executor.quiesce(f.seed.key, 'selected', { owner })
    owner.lease = lease
    const nested = { binding: f.binding, command: 'source.inspect' as const, input: undefined }
    setAdmissionExecution(nested, owner)
    await f.executor.execute(nested)
    await expect(f.executor.quiesce(f.seed.key, 'competitor', { owner: {} })).rejects.toMatchObject(
      { name: 'GroupQuiescedError' },
    )
    entered.resolve()
    await release.promise
    lease.release()
  })
  const request = { binding: f.binding, command: 'source.inspect' as const, input: undefined }
  setAdmissionExecution(request, owner)
  const pending = f.executor.execute(request)
  try {
    await entered.promise
    expect(f.executor.quiescing(f.seed.key)).toEqual({ transition: 'selected' })
  } finally {
    release.resolve()
  }
  await pending
})

test('deferred host calling assertRequest succeeds for a checkpoint request and fails for an ordinary or unknown request', async () => {
  const f = await fixture()
  const { recordWireUse } = await import('@kumiai/rpc')
  const checkpoint = {}
  const ordinary = {}
  recordWireUse(checkpoint, { kind: 'checkpoint' })
  const lease = await f.executor.quiesce(f.seed.key, 'switch', { owner: {} })
  expect(() => f.gate.assertRequest(checkpoint)).not.toThrow()
  expect(() => f.gate.assertRequest(ordinary)).toThrow(
    expect.objectContaining({ name: 'GroupQuiescedError' }),
  )
  lease.release()
})

const { testSourceWireQuiesceConformance, createMemorySourceWireAuthority } = await import(
  '@kumiai/rpc-conformance'
)
testSourceWireQuiesceConformance({
  name: 'registry executor',
  async create() {
    const f = await fixture()
    return {
      gate: f.gate,
      quiesce: async () =>
        (await f.executor.quiesce(f.seed.key, 'conformance', { owner: {} })).release,
      close: async () => {},
    }
  },
})
testSourceWireQuiesceConformance({
  name: 'memory wire double',
  async create() {
    const authority = createMemorySourceWireAuthority({ groupID: 'wire-double', incarnation: 1 })
    return { gate: authority.gate, quiesce: async () => authority.quiesce(), close: async () => {} }
  },
})

test('continuation queued before quiesce is refused, then retried after release', async () => {
  const f = await fixture()
  const { retryQuiescedContinuation } = await import('../src/registry/continuation.js')
  const start = defer<void>()
  const refused = defer<void>()
  let tries = 0
  const work = retryQuiescedContinuation(f.executor, f.seed.key, async () => {
    await start.promise
    tries++
    try {
      return await f.executor.execute({
        binding: f.binding,
        command: 'source.inspect',
        input: undefined,
      })
    } catch (error) {
      refused.resolve()
      throw error
    }
  })
  const lease = await f.executor.quiesce(f.seed.key, 'selected', { owner: {} })
  start.resolve()
  await refused.promise
  expect(tries).toBe(1)
  lease.release()
  await expect(work).resolves.toMatchObject({ binding: f.binding })
  expect(tries).toBe(2)
})

test('send prepared before quiesce, published after: publication is refused and the outbox stays accepted, then publishes after release', async () => {
  const f = await fixture()
  const ports = f.persistence.groups.ports(f.seed.key)
  const entry = {
    seq: 1,
    protocol: 'chat',
    prc: 'posted',
    data: new Uint8Array([1]),
    status: 'accepted' as const,
    lastAttempt: null,
  }
  await ports.outbox.put(entry)
  const { createHubMux } = await import(new URL('../../rpc/lib/hub-mux.js', import.meta.url).href)
  const { FakeHub } = await import(
    new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
  )
  const mux = createHubMux({
    hub: new FakeHub(),
    localDID: 'sender',
    sourceWire: f.gate,
    onReceiveEnded() {},
  })
  const lease = await f.executor.quiesce(f.seed.key, 'selected', { owner: {} })
  try {
    await expect(
      mux.publish({ topicID: 'prepared-topic', payload: entry.data }),
    ).rejects.toMatchObject({ name: 'GroupQuiescedError' })
    expect(await ports.outbox.list()).toEqual([entry])
    lease.release()
    await expect(
      mux.publish({ topicID: 'prepared-topic', payload: entry.data }),
    ).resolves.toHaveProperty('sequenceID')
  } finally {
    lease.release()
    await mux.dispose()
  }
})

test('external revocation during quiesce preserves terminal refusal', async () => {
  const f = await fixture()
  const { PeerRemovedError } = await import('@kumiai/rpc')
  const lease = await f.executor.quiesce(f.seed.key, 'selected', { owner: {} })
  const terminal = new PeerRemovedError()
  f.control.invalidate(f.seed.key, terminal)
  expect(() => f.gate.assertInvocation()).toThrow(terminal)
  lease.release()
})

test.each(['real-mls', 'double'] as const)(
  'quiesceSource admits only processCommit carrying the current lease (%s)',
  async (mode) => {
    const { createRegistryCryptoGroup } = await import('./fixtures/registry-crypto.js')
    const { createRegistryGroupMLS } = await import('../src/registry-group-mls.js')
    const { createLedgerEntrySlot } = await import('../src/mls.js')
    const { testAdmission } = await import('./fixtures/admission.js')
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    try {
      const f = group.fixture()
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'hub', topicID: 'quiesce-control' },
      })
      const commit = await group.prepareCommit()
      const lease = await mls.quiesceSource?.('selected')
      if (lease === undefined) throw new Error('Missing registry quiesce port')
      try {
        await expect(
          mls.processCommit({ commit, context: {}, admission: testAdmission }),
        ).rejects.toMatchObject({ name: 'GroupQuiescedError' })
        await expect(
          mls.processCommit({
            commit,
            context: {},
            admission: testAdmission,
            lease: { ...lease, transition: 'competing' },
          }),
        ).rejects.toMatchObject({ name: 'GroupQuiescedError' })
        await expect(
          mls.processCommit({ commit, context: {}, admission: testAdmission, lease }),
        ).resolves.toMatchObject({ applied: true, advanced: true })
      } finally {
        lease.release()
      }
    } finally {
      await group.close()
    }
  },
)

test('while quiesced, drain fetch, checkpoint publication, owed settlement and receive continue', async () => {
  const f = await fixture()
  const { createHubMux } = await import(new URL('../../rpc/lib/hub-mux.js', import.meta.url).href)
  const { FakeHub } = await import(
    new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
  )
  const hub = new FakeHub()
  const publish = hub.publish.bind(hub)
  hub.publish = (request: object) => {
    f.gate.assertRequest(request)
    return publish(request)
  }
  const mux = createHubMux({ hub, localDID: 'receiver', sourceWire: f.gate, onReceiveEnded() {} })
  const received = defer<Uint8Array>()
  const stop = mux.onInbound('drain-topic', (message: { payload: Uint8Array }, ack: () => void) => {
    ack()
    received.resolve(message.payload)
  })
  const lease = await f.executor.quiesce(f.seed.key, 'selected', { owner: {} })
  try {
    await expect(mux.fetchTopic({ topicID: 'drain-topic' })).resolves.toHaveProperty('messages')
    for (const kind of ['checkpoint', 'settlement'] as const)
      await expect(
        mux.publish({ topicID: 'drain-topic', payload: new Uint8Array([1]), use: { kind } }),
      ).resolves.toHaveProperty('sequenceID')
    // The raw hub push reaches the still-running receive lane.
    await publish({ senderDID: 'sender', topicID: 'drain-topic', payload: new Uint8Array([2]) })
    await expect(received.promise).resolves.toEqual(new Uint8Array([2]))
  } finally {
    lease.release()
    stop()
    await mux.dispose()
  }
})

test.each(['real-mls', 'double'] as const)(
  'drain staging commits opened plaintext while quiesced (%s)',
  async (mode) => {
    const { encodeEventFrame } = await import('@kumiai/broadcast')
    const { createRegistryCryptoGroup } = await import('./fixtures/registry-crypto.js')
    const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    try {
      const receiver = group.receiver()
      const sender = group.members[1]?.crypto
      if (sender === undefined) throw new Error('Missing sender')
      const { encodeAppAAD, frameID } = await import('@kumiai/rpc')
      const aad = encodeAppAAD({ topicID: 'drain-topic', intent: 'log' })
      const bytes = await sender.wrap({ bytes: encodeEventFrame({ prc: 'posted', data: {} }), aad })
      const executor = registrySourceExecutor(group.fixture().registry).executor
      const lease = await executor.quiesce(group.key, 'selected', { owner: {} })
      try {
        const plaintext = await receiver.unwrap({
          bytes,
          expectedAAD: aad,
          frame: {
            ...group.key,
            id: frameID('drain-topic', bytes),
            protocol: 'chat',
            topicID: 'drain-topic',
            segment: group.access().epoch(),
            position: '1',
          },
        })
        expect(plaintext.payload).toEqual(encodeEventFrame({ prc: 'posted', data: {} }))
        expect(await receiver.pending?.list()).toMatchObject([
          { frame: { id: frameID('drain-topic', bytes) } },
        ])
      } finally {
        lease.release()
      }
    } finally {
      await group.close()
    }
  },
)

test('prepared log delivery keeps its accepted outbox entry across quiesce and publishes after release', async () => {
  const { APP_TOPIC_LABEL } = await import('@kumiai/rpc')
  const { encodeEventFrame } = await import('@kumiai/broadcast')
  const { createAppOutboxAcceptance, createLogDelivery } = await import('@kumiai/rpc/testing')
  const { createRegistryAppPublication } = await import('../src/app-publication.js')
  const { createRegistryCryptoGroup } = await import('./fixtures/registry-crypto.js')
  const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
  const { createHubMux } = await import(new URL('../../rpc/lib/hub-mux.js', import.meta.url).href)
  const { FakeHub } = await import(
    new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
  )
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
  })
  const f = group.fixture()
  const gate = await f.registry.sourceWire(group.key)
  const ports = f.device.groups.ports(group.key)
  const epoch = group.access().epoch()
  await ports.anchor.save({
    anchor: {
      epoch,
      secret: (await group.receiver().exportSecret({ label: APP_TOPIC_LABEL })).secret,
    },
  })
  const queue = createAppOutboxAcceptance({
    outbox: ports.outbox,
    limit: 16,
    admission: () => ({ epoch, admissible: true }),
  })
  await queue.enqueue({
    protocol: 'chat',
    prc: 'posted',
    data: encodeEventFrame({ prc: 'posted', data: {} }),
  })
  const publication = createRegistryAppPublication(group.access())
  const prepared = defer<void>()
  const resume = defer<void>()
  const refused = defer<void>()
  const published = defer<void>()
  const mux = createHubMux({
    hub: new FakeHub(),
    localDID: f.identity.id,
    sourceWire: gate,
    onReceiveEnded() {},
  })
  const delivery = createLogDelivery({
    queue,
    ready: queue.ready,
    floor: () => ({ epoch, position: null, covered: true }),
    held: () => false,
    probe: async () => ({ messages: [], head: null, oldest: null, gap: false }),
    pull: async () => {},
    heal: async () => {},
    prepare: async (entry, floor) => {
      const frame = await publication.prepare(entry, floor)
      prepared.resolve()
      await resume.promise
      return frame
    },
    snapshot: publication.snapshot,
    loadSettlement: ports.outbox.loadSettlement,
    publish: async (frame) => {
      try {
        const result = await mux.publish({ ...frame, retain: 'log' })
        published.resolve()
        return result
      } catch (error) {
        expect(error).toMatchObject({ name: 'GroupQuiescedError' })
        refused.resolve()
        throw error
      }
    },
    recordSettlement: ports.outbox.recordSettlement,
    remove: ports.outbox.remove,
    clear: ports.outbox.clear,
    cleared() {},
    deliveredWindowMs: 0,
    deliveredLimit: 0,
  })
  let lease: Lease | undefined
  try {
    delivery.trigger()
    await prepared.promise
    lease = await registrySourceExecutor(f.registry).executor.quiesce(group.key, 'selected', {
      owner: {},
    })
    resume.resolve()
    await refused.promise
    expect(await ports.outbox.list()).toMatchObject([
      { status: 'accepted', lastAttempt: { epoch } },
    ])
    lease.release()
    delivery.trigger()
    await published.promise
  } finally {
    resume.resolve()
    lease?.release()
    delivery.close()
    await delivery.drained()
    queue.close()
    await mux.dispose()
    await group.close()
  }
})

test('a switch acquires its lease inside recovery.switch.prepare without joining itself', async () => {
  const { createRegistryFixture } = await import('./fixtures/registry.js')
  const { switchRecovery } = await import('./fixtures/managed-recovery.js')
  const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
  const groupID = crypto.randomUUID()
  const f = await createRegistryFixture({
    mode: 'double',
    setup: 'seeded',
    groupID,
    backgroundMaintenance: 'gated',
  })
  try {
    const key = { groupID, incarnation: 1 }
    const recovery = await f.confirmedRecovery(key, { confirm: true, format: 'legacy' })
    const executor = registrySourceExecutor(f.registry).executor
    const original = executor.quiesce
    const { vi } = await import('vitest')
    const acquire = vi
      .spyOn(executor, 'quiesce')
      .mockImplementation(async (source, transition, options) => {
        const lease = await original(source, transition, options)
        expect(lease.owner).toBe(options.owner)
        await expect(original(source, 'competing', { owner: {} })).rejects.toMatchObject({
          name: 'GroupQuiescedError',
        })
        return lease
      })
    const mutationID = crypto.randomUUID()
    const result = await switchRecovery(f.registry, recovery.candidate, {
      source: recovery.source,
      rejoinID: recovery.record.id,
      proof: recovery.proof,
      write: {
        mutationID,
        source: { rejoinID: recovery.record.id },
        destination: {
          control: {
            cursor: { position: recovery.proof.position, epoch: Number(recovery.candidate.epoch) },
          },
        },
      },
    })
    expect(result).toEqual({ groupID, incarnation: 2 })
    expect(acquire).toHaveBeenCalledOnce()
    expect(acquire).toHaveBeenCalledWith(key, mutationID, { owner: expect.any(Object) })
    expect(executor.quiescing(key)).toBeNull()
  } finally {
    await f.close()
  }
})

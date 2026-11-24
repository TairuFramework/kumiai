import {
  createBroadcastResponder,
  createBroadcastTransport,
  createMemoryBus,
  encodeEventFrame,
  encodeFrame,
  suppressible,
} from '@kumiai/broadcast'
import {
  type AdmissionContext,
  asLogPosition,
  commitTopic,
  encodeAppAAD,
  encodeCommitFrame,
  encodeHandshakeFrame,
  frameID,
  type GroupTransaction,
  HANDSHAKE_KIND,
  OpenedDeliveryReentryError,
  PeerRemovedError,
  protocolTopic,
  removalLifecycle,
  runOpenedDelivery,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import { consumeOwnOccurrence } from '../../rpc/lib/control/slot.js'
import type { DeliveryWalk } from '../../rpc/lib/delivery-walk.js'
import type * as CoordinatorModule from '../../rpc/lib/drain-coordinator.js'
import { observeSourceClosure } from '../src/closing-preparation.js'
import { createControlAdoptionPort } from '../src/control-adoption.js'
import { createControlValidationPort } from '../src/control-validation.js'
import {
  type ClosingPreparation,
  coordinatorBinding,
  entryCapability,
} from '../src/entry-capability.js'
import { memoryFaults } from '../src/memory-faults.js'
import { GroupStateConflictError } from '../src/persistence-errors.js'
import type { PendingCommitFault } from '../src/persistence-types.js'
import { issueSourceWireGate, registrySourceExecutor } from '../src/registry/source-executor.js'
import { registryPeerExpectedClosure } from '../src/registry-peer-build.js'
import { ownAdmissionFixture } from './fixtures/own-admission.js'
import {
  createAsyncLocalOwnershipContext,
  openedDeliveryContext,
} from './fixtures/ownership-context.js'
import { portableRemoval } from './fixtures/portable-removal.js'
import { registryFixtureSourceDiagnostics } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'
import { sourceExecutorFixture } from './fixtures/source-executor.js'

const coordinators = vi.hoisted(() => [] as Array<CoordinatorModule.DrainCoordinator>)
vi.mock('../../rpc/lib/drain-coordinator.js', async (original) => {
  const module = await original<typeof CoordinatorModule>()
  return {
    ...module,
    createDrainCoordinator: (params: Parameters<typeof module.createDrainCoordinator>[0]) => {
      const coordinator = module.createDrainCoordinator(params)
      coordinators.push(coordinator)
      return coordinator
    },
  }
})

const walks = vi.hoisted(() => [] as Array<DeliveryWalk>)
vi.mock('../../rpc/lib/delivery-walk.js', async (original) => {
  const module = await original<typeof import('../../rpc/lib/delivery-walk.js')>()
  return {
    ...module,
    createDeliveryWalk() {
      const walk = module.createDeliveryWalk()
      walks.push(walk)
      return walk
    },
  }
})

for (const supplied of [false, true]) {
  describe(`submission closure (ownership=${supplied})`, () => {
    test('a refusing later validation runs no closure and writes no terminal state', async () => {
      const f = await sourceExecutorFixture({
        ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
      })
      const binding = await f.control.admit(f.seed.key, 'source')
      const gate = issueSourceWireGate(f.executor, binding)
      const revoked = vi.fn()
      const stop = gate.onRevoked(revoked)
      const before = f.db.snapshot()
      const refusal = new Error('later root validation refused')
      let preparation: ClosingPreparation | undefined
      const run = (refuse: boolean, mutationID: string) =>
        f.entry.run(
          { groupID: f.seed.key.groupID, mutationID },
          async (reads, closing) => {
            preparation = closing
            const record = await reads.state(1)
            if (record === null || record.deleted) throw new Error('Missing source')
            const state = { ...record, terminal: true, version: record.version + 1 }
            return closing.freeze({
              source: f.seed.key,
              reason: 'terminal',
              prepared: { expected: await reads.lifetime(), value: state },
              domain: { states: [state], lifetime: null },
            })
          },
          async (stores, state) => {
            stores.tx.onSubmit({
              validate() {
                if (refuse) throw refusal
              },
            })
            await stores.incarnation(1).state.save(state)
          },
        )
      try {
        await expect(run(true, 'refused-removal')).rejects.toBe(refusal)
        expect(revoked, 'phase-1 abort revokes nothing').not.toHaveBeenCalled()
        expect(f.db.snapshot(), 'phase-1 abort commits no rows').toEqual(before)
        expect(() => gate.assertInvocation()).not.toThrow()
        if (preparation === undefined) throw new Error('Missing closing preparation')
        preparation.discard('refused-removal')
        await f.save('progress')
        await expect(run(false, 'fresh-removal')).resolves.toBeUndefined()
        expect(revoked).toHaveBeenCalledTimes(1)
        expect(() => gate.assertInvocation()).toThrow(PeerRemovedError)
      } finally {
        stop()
      }
    })

    test('revocation happens in submission phase 2 before backend commit', async () => {
      const f = await sourceExecutorFixture({
        ownershipContext: supplied ? createAsyncLocalOwnershipContext() : undefined,
      })
      const binding = await f.control.admit(f.seed.key, 'source')
      const gate = issueSourceWireGate(f.executor, binding)
      const calls: Array<string> = []
      const closed = defer<void>()
      const coordinator = coordinatorBinding(f.persistence.groups)
      if (coordinator === null) throw new Error('Missing coordinator')
      const stop = observeSourceClosure(coordinator, () => {
        calls.push('closed')
        closed.resolve()
      })
      const before = f.db.snapshot()
      const fault = memoryFaults(f.db).rejectCommitPending()
      const result = f.entry.run(
        { groupID: f.seed.key.groupID, mutationID: 'phase-two-removal' },
        async (reads, closing) => {
          const record = await reads.state(1)
          if (record === null || record.deleted) throw new Error('Missing source')
          const state = { ...record, terminal: true, version: record.version + 1 }
          return closing.freeze({
            source: f.seed.key,
            reason: 'terminal',
            prepared: { expected: await reads.lifetime(), value: state },
            domain: { states: [state], lifetime: null },
          })
        },
        async (stores, state) => {
          calls.push('work')
          expect.soft(() => gate.assertInvocation(), 'no closure inside work').not.toThrow()
          stores.tx.onSubmit({
            validate() {
              calls.push('validated')
            },
          })
          await stores.incarnation(1).state.save(state)
        },
      )
      void result.catch(() => {})
      try {
        await fault.rejected
        await fault.barrierWaiting
        await closed.promise
        expect.soft(calls).toEqual(['work', 'validated', 'closed'])
        expect(() => gate.assertInvocation()).toThrow(PeerRemovedError)
        expect(f.db.snapshot(), 'backend has not committed').toEqual(before)
        await fault.finish('commit')
        await result
        expect(await f.persistence.groups.loadState(f.seed.key)).toMatchObject({ terminal: true })
      } finally {
        await fault.finish('commit')
        await result.catch(() => {})
        stop()
      }
    })
  })
}

// The preparation callback must be able to enter a new root for handler completion.
test('removal preparation leaves entry ownership before quiesce and completion', async () => {
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    ownershipContext: createAsyncLocalOwnershipContext(),
  })
  const f = group.fixture()
  const running = await startLeaseRotationPeer({
    mode: 'real-mls',
    fixture: f,
    key: group.key,
    outbox: f.device.groups.ports(group.key).outbox,
    openedDeliveryContext,
  })
  const release = defer<void>()
  const prepare = f.registry.prepareStoredOpened.bind(f.registry)
  const entry = entryCapability(f.device.groups)
  if (entry === null) throw new Error('Missing entry')
  const callback = vi.spyOn(f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
    expect(() => entry.assertRoot(), 'preparation never retains entry ownership').not.toThrow()
    expect(registrySourceExecutor(f.registry).executor.quiescing(key)).not.toBeNull()
    await release.promise
    await entry.read(key.groupID, async () => {})
    return prepare(key)
  })
  try {
    await running.owner.ready
    const topicID = commitTopic(await running.mls().exportRecoverySecret())
    const commit = await group.prepareCommit(0)
    await running.hub.publish({
      topicID,
      senderDID: group.group.committer.identity.id,
      retain: 'log',
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
      }),
    })
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1))
    expect(running.owner.status()).not.toMatchObject({ kind: 'source-revoked' })
    release.resolve()
    await vi.waitFor(() => expect(running.owner.peer()?.status()).toEqual({ kind: 'removed' }))
  } finally {
    release.resolve()
    callback.mockRestore()
    running.owner.dispose()
    await running.owner.drained()
    await group.close()
  }
})

async function registryRemoval(handler?: Parameters<typeof startLeaseRotationPeer>[0]['handler']) {
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    ownershipContext: createAsyncLocalOwnershipContext(),
  })
  const f = group.fixture()
  const running = await startLeaseRotationPeer({
    mode: 'real-mls',
    fixture: f,
    key: group.key,
    outbox: f.device.groups.ports(group.key).outbox,
    openedDeliveryContext,
    handler,
  })
  await running.owner.ready
  const peer = running.owner.peer()
  const coordinator = coordinators.at(-1)
  if (peer === null || coordinator === undefined) throw new Error('Missing live source')
  const wire = await f.registry.sourceWire(group.key)
  const revoked = vi.fn()
  wire.onRevoked(revoked)
  const secret = await group.receiver().exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({ ...secret, protocol: 'chat' })
  return {
    group,
    f,
    running,
    peer,
    coordinator,
    wire,
    revoked,
    topicID,
    async sealCurrent() {
      const aad = encodeAppAAD({ topicID, intent: 'log' })
      const bytes = await group.sender.handle.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: {} }),
        aad,
      })
      return {
        bytes,
        aad,
        frame: {
          ...group.key,
          id: frameID(topicID, bytes),
          topicID,
          protocol: 'chat',
          segment: secret.epoch,
          position: '1',
        },
      }
    },
    async publish() {
      const topicID = commitTopic(await running.mls().exportRecoverySecret())
      const commit = await group.prepareCommit(0)
      await running.hub.publish({
        topicID,
        senderDID: group.group.committer.identity.id,
        retain: 'log',
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
        }),
      })
    },
    async close() {
      running.owner.dispose()
      await running.owner.drained()
      await group.close()
    },
  }
}

for (const route of ['outbox', 'enqueue', 'welcome', 'exemption'] as const) {
  test(`registry removal fences a durable ${route} write after admission and quiesce`, async () => {
    const f = await registryRemoval()
    const context = f.coordinator.context()
    const validate = context.validate.bind(context)
    const refused = defer<void>()
    const retry = defer<void>()
    const checks: Array<boolean> = []
    let candidate: GroupTransaction | undefined
    let refusedTransaction: GroupTransaction | undefined
    const quiesce = vi.spyOn(registrySourceExecutor(f.f.registry).executor, 'quiesce')
    const outcomes: Array<string> = []
    const entry = entryCapability(f.f.device.groups)
    if (entry === null) throw new Error('Missing entry')
    const run = entry.run.bind(entry)
    vi.spyOn(entry, 'run').mockImplementation((options, prepare, work) =>
      run(options, prepare, async (stores, prepared) => {
        candidate = stores.tx
        stores.tx.onRollback(() => outcomes.push('rolled-back'))
        return work(stores, prepared)
      }),
    )
    vi.spyOn(context, 'validate').mockImplementation((token, submission) => {
      const valid = validate(token, submission)
      checks.push(valid)
      if (!valid) {
        refusedTransaction = candidate
        refused.resolve()
      }
      return valid
    })
    if (route === 'exemption') {
      const admit = context.admit.bind(context)
      vi.spyOn(context, 'admit').mockImplementation((report) => {
        const token = admit(report)
        if (token?.basis === 'coverage') {
          context.settled?.(token)
          return null
        }
        return token
      })
    }
    const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
    let passes = 0
    vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
      expect(registrySourceExecutor(f.f.registry).executor.quiescing(key)).not.toBeNull()
      const result = await prepare(key)
      if (++passes === 1) {
        const ports = f.f.device.groups.ports(key)
        if (route === 'enqueue')
          await f.peer.enqueue({
            id: crypto.randomUUID(),
            kind: 'rotation',
            body: new Uint8Array(),
            revokes: false,
          })
        else if (route === 'welcome')
          await ports.control.apply(
            {
              putWelcomes: [
                {
                  opID: 'welcome-retry',
                  welcome: new Uint8Array([1]),
                  recipients: [f.group.sender.identity.id],
                },
              ],
            },
            crypto.randomUUID(),
          )
        else
          await ports.outbox.put({
            seq: 0,
            protocol: 'chat',
            prc: 'posted',
            data: encodeEventFrame({ prc: 'posted', data: {} }),
            status: 'accepted',
            lastAttempt: null,
          })
      } else await retry.promise
      return result
    })
    try {
      await f.publish()
      if (route === 'exemption') {
        await vi.waitFor(() => expect(f.peer.appDrain()).not.toBeNull())
        await f.peer.skipAppDrain({ unknownExtent: true })
      }
      await vi.waitFor(() => expect(checks).toContain(false))
      expect(f.peer.appDrain()?.lastError).toMatchObject({ message: 'durable-changed' })
      expect(f.revoked).not.toHaveBeenCalled()
      expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
      expect(f.running.owner.status().kind).not.toBe('switching')
      expect(f.running.owner.status().kind).not.toBe('source-revoked')
      expect(await f.f.device.groups.loadState(f.group.key)).toMatchObject({ terminal: false })
      expect(
        (await f.f.device.groups.ports(f.group.key).control.load()).applied.some(
          (row) => row.removed,
        ),
      ).toBe(false)
      expect(refusedTransaction?.writeOutcome(f.group.key.groupID)).toEqual({ kind: 'rolled-back' })
      expect(quiesce, 'phase-1 abort keeps its original quiesce lease').toHaveBeenCalledTimes(1)
      expect(() => f.wire.assertInvocation({ kind: 'authority' })).not.toThrow()
      retry.resolve()
      await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }), {
        timeout: 10_000,
      })
      expect(outcomes).toContain('rolled-back')
      expect(checks).toContain(true)
      expect(quiesce, 'the completed retry reused its lease').toHaveBeenCalledTimes(1)
      expect(f.revoked).toHaveBeenCalledTimes(1)
    } finally {
      retry.resolve()
      vi.restoreAllMocks()
      await f.close()
    }
  })
}

test('preparation with remaining work never submits, keeps the lease and reports a visible retry', async () => {
  const f = await registryRemoval()
  const release = defer<void>()
  const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
  let passes = 0
  vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
    if (++passes === 1) return { remaining: 1 }
    await release.promise
    return prepare(key)
  })
  try {
    await f.publish()
    await vi.waitFor(() =>
      expect(f.peer.appDrain()?.topics.some((topic) => topic.reason === 'fence-retry')).toBe(true),
    )
    expect(f.revoked).not.toHaveBeenCalled()
    expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).not.toBeNull()
    expect(await f.f.device.groups.loadState(f.group.key)).toMatchObject({ terminal: false })
    release.resolve()
    await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
  } finally {
    release.resolve()
    vi.restoreAllMocks()
    await f.close()
  }
})

test('external revocation while quiesced is terminal and never marked expected', async () => {
  const f = await registryRemoval()
  const release = defer<void>()
  const entered = defer<void>()
  const resumed = defer<void>()
  const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
  vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
    entered.resolve()
    await release.promise
    try {
      return await prepare(key)
    } finally {
      resumed.resolve()
    }
  })
  try {
    await f.publish()
    await entered.promise
    const error = new Error('External source revocation')
    registrySourceExecutor(f.f.registry).control.invalidate(f.group.key, error)
    expect(f.running.owner.status()).toEqual({ kind: 'source-revoked', error })
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
    await vi.waitFor(() =>
      expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).toBeNull(),
    )
    release.resolve()
    await resumed.promise
    await vi.waitFor(() =>
      expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).toBeNull(),
    )
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
    expect(await f.f.device.groups.loadState(f.group.key)).toMatchObject({ terminal: false })
  } finally {
    release.resolve()
    vi.restoreAllMocks()
    await f.close()
  }
})

test('a refusing later root validation runs no portable close', async () => {
  const f = await portableRemoval()
  const coordinator = coordinators.at(-1)
  if (coordinator === undefined) throw new Error('Missing coordinator')
  const context = coordinator.context()
  const lifecycle = removalLifecycle(context)
  if (lifecycle === undefined) throw new Error('Missing lifecycle')
  const close = vi.spyOn(lifecycle, 'close')
  const refusal = new Error('Later host validation refused')
  try {
    const first = await f.adopt(context)
    if (first.prerequisite === undefined) throw new Error('Expected initial drain')
    const covered = defer<void>()
    const stop = coordinator.onSettled(() => covered.resolve())
    coordinator.yielded(coordinator.selectCandidate('control', first.prerequisite.report))
    await covered.promise
    stop()
    f.hooks.laterValidate = () => {
      throw refusal
    }
    const before = await f.fixture.inspectRows()
    await expect(f.adopt(context)).rejects.toBe(refusal)
    expect(close, 'every root validation precedes portable closure').not.toHaveBeenCalled()
    expect(await f.fixture.inspectRows()).toEqual(before)
  } finally {
    vi.restoreAllMocks()
    await f.close()
  }
})

async function cover(
  coordinator: CoordinatorModule.DrainCoordinator,
  report: Parameters<CoordinatorModule.DrainCoordinator['operation']>[0],
) {
  const covered = defer<void>()
  const stop = coordinator.onSettled(() => covered.resolve())
  coordinator.yielded(coordinator.selectCandidate('control', report))
  try {
    await covered.promise
  } finally {
    stop()
  }
}

for (const route of [
  'outbox',
  'enqueue',
  'welcome',
  'exemption',
  'unwrap',
  'completion',
  'publication',
  'checkpoint',
  'mls',
  'build',
  'adopt',
] as const) {
  test(`portable removal fences a durable ${route} write at the real root`, async () => {
    const f = await portableRemoval()
    const coordinator = coordinators.at(-1)
    if (coordinator === undefined) throw new Error('Missing coordinator')
    const context = coordinator.context()
    const lifecycle = removalLifecycle(context)
    if (lifecycle === undefined) throw new Error('Missing lifecycle')
    const closed = vi.spyOn(lifecycle, 'close')
    const settled = vi.spyOn(lifecycle, 'settled')
    const validate = context.validate.bind(context)
    const checks: Array<boolean> = []
    vi.spyOn(context, 'validate').mockImplementation((token, submission) => {
      const valid = validate(token, submission)
      checks.push(valid)
      return valid
    })
    let enqueuing: Promise<void> | undefined
    const accepted = defer<void>()
    const accept = defer<void>()
    try {
      if (route === 'completion') await f.plant('complete-before-eviction')
      const operation = route === 'build' || route === 'adopt' ? await f.queueOwn() : undefined
      if (route === 'adopt' && operation !== undefined) {
        const slot = await f.saveOwn(operation)
        await f.ports.control.apply(
          { commitOnce: { ...slot, acceptedAs: asLogPosition('1') } },
          crypto.randomUUID(),
        )
      }
      const entry = {
        seq: 0,
        protocol: 'chat',
        prc: 'posted',
        data: encodeEventFrame({ prc: 'posted', data: {} }),
        status: 'accepted' as const,
        lastAttempt: null,
      }
      if (route === 'publication') await f.ports.outbox.put(entry)
      const first = await f.adopt(context)
      if (first.prerequisite === undefined) throw new Error('Expected initial drain')
      if (route === 'exemption') await f.runtime.peer.skipAppDrain({ unknownExtent: true })
      else await cover(coordinator, first.prerequisite.report)
      if (route === 'enqueue') {
        const entering = defer<void>()
        const apply = f.ports.control.apply.bind(f.ports.control)
        vi.spyOn(f.ports.control, 'apply').mockImplementationOnce(async (...args) => {
          entering.resolve()
          await accept.promise
          await apply(...args)
          accepted.resolve()
        })
        enqueuing = f.runtime.peer.enqueue({
          id: crypto.randomUUID(),
          kind: 'rotation',
          body: new Uint8Array(),
          revokes: false,
        })
        await entering.promise
      }
      let inserted = false
      f.hooks.beforePersist = async () => {
        if (inserted) return
        inserted = true
        if (route === 'enqueue') {
          accept.resolve()
          await accepted.promise
        } else if (route === 'welcome')
          await f.ports.control.apply(
            {
              putWelcomes: [
                {
                  opID: 'welcome-retry',
                  welcome: new Uint8Array([1]),
                  recipients: [f.group.sender.identity.id],
                },
              ],
            },
            crypto.randomUUID(),
          )
        else if (route === 'mls') await f.foreignMLS()
        else if (route === 'build' && operation !== undefined) await f.saveOwn(operation)
        else if (route === 'adopt') await f.adoptOwn()
        else if (route === 'unwrap') await f.unwrap()
        else if (route === 'completion') await f.completion.complete(['complete-before-eviction'])
        else if (route === 'publication') await f.publication.prepare(entry, null)
        else if (route === 'checkpoint') await f.checkpoints.updateRecords({ remove: [] })
        else await f.ports.outbox.put(entry)
        await f.refresh()
      }
      const refused = await f.adopt(context)
      await enqueuing
      expect(refused).toMatchObject({ applied: false, prerequisite: { kind: 'app-drain' } })
      expect(checks).toContain(false)
      expect(coordinator.detail()?.lastError).toMatchObject({ message: 'durable-changed' })
      expect(closed).not.toHaveBeenCalled()
      expect(settled).not.toHaveBeenCalled()
      expect(f.transactions.at(-1)?.writeOutcome(f.key.groupID)).toEqual({ kind: 'rolled-back' })
      expect(await f.fixture.device.groups.loadState(f.key)).toMatchObject({ terminal: false })
      if (refused.prerequisite === undefined) throw new Error('Missing refused report')
      await cover(coordinator, refused.prerequisite.report)
      let adopted = await f.adopt(context)
      for (let attempt = 0; attempt < 8 && adopted.prerequisite !== undefined; attempt++) {
        await cover(coordinator, adopted.prerequisite.report)
        adopted = await f.adopt(context)
      }
      expect(adopted).toMatchObject({ applied: true })
      expect(closed).toHaveBeenCalledTimes(1)
      expect(await f.fixture.device.groups.loadState(f.key)).toMatchObject({ terminal: true })
      if (route === 'unwrap') await vi.waitFor(() => expect(f.seen).toHaveLength(1))
    } finally {
      accept.resolve()
      await enqueuing?.catch(() => {})
      vi.restoreAllMocks()
      await f.close()
    }
  })
}

for (const outcome of ['commit', 'rollback'] as const) {
  test(`portable submitted removal releases held plaintext after proven ${outcome} without restart`, async () => {
    const f = await portableRemoval()
    const coordinator = coordinators.at(-1)
    if (coordinator === undefined) throw new Error('Missing coordinator')
    const context = coordinator.context()
    const faultReady = defer<Pick<PendingCommitFault, 'rejected' | 'finish'>>()
    let fault: Pick<PendingCommitFault, 'rejected' | 'finish'> | undefined
    let adopting: Promise<unknown> | undefined
    try {
      const record = await f.plant()
      const first = await f.adopt(context)
      if (first.prerequisite === undefined) throw new Error('Expected drain')
      await cover(coordinator, first.prerequisite.report)
      f.hooks.beforePersist = async (write) => {
        if (write === undefined) throw new Error('Missing adoption write')
        faultReady.resolve(f.fixture.armWorkFault(write.mutationID, 'pending'))
      }
      adopting = f.adopt(context).catch((error: unknown) => error)
      fault = await faultReady.promise
      await fault.rejected
      expect(f.seen).toEqual([])
      await fault.finish(outcome)
      const result = await adopting
      if (outcome === 'commit') expect(result).toMatchObject({ applied: true })
      else expect(result).toMatchObject({ name: 'StorageOutcomeUnknownError' })
      await vi.waitFor(() => expect(f.seen).toEqual([record.idempotencyKey]))
    } finally {
      await fault?.finish(outcome)
      await adopting
      vi.restoreAllMocks()
      await f.close()
    }
  })
}

test('self-removal is the first transition with a frame at the current epoch', async () => {
  const seen: Array<string> = []
  const f = await registryRemoval(async (event) => {
    seen.push(event.frame?.id ?? '')
  })
  try {
    const app = await f.sealCurrent()
    await f.running.hub.publish({
      topicID: f.topicID,
      senderDID: f.group.sender.identity.id,
      retain: 'log',
      payload: app.bytes,
    })
    await f.publish()
    await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
    expect(seen).toEqual([app.frame.id])
    expect(await f.f.device.groups.ports(f.group.key).control.load()).toMatchObject({
      applied: [expect.objectContaining({ removed: true })],
    })
  } finally {
    await f.close()
  }
})

test('fence abort on received self-removal revokes nothing and retries after staging the late frame', async () => {
  const seen: Array<string> = []
  const f = await registryRemoval(async (event) => {
    seen.push(event.frame?.id ?? '')
  })
  const retry = defer<void>()
  const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
  let passes = 0
  try {
    const app = await f.sealCurrent()
    vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
      const result = await prepare(key)
      if (++passes === 1) {
        await f.group
          .receiver()
          .unwrap({ bytes: app.bytes, expectedAAD: app.aad, frame: app.frame })
      } else await retry.promise
      return result
    })
    await f.publish()
    await vi.waitFor(() =>
      expect(f.peer.appDrain()?.lastError).toMatchObject({ message: 'durable-changed' }),
    )
    expect(f.revoked).not.toHaveBeenCalled()
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
    expect(await f.f.device.groups.loadState(f.group.key)).toMatchObject({ terminal: false })
    expect((await f.f.device.groups.ports(f.group.key).control.load()).applied).toEqual([])
    expect(await f.group.receiver().pending?.list()).toHaveLength(1)
    retry.resolve()
    await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
    await vi.waitFor(() => expect(seen).toEqual([app.frame.id]))
  } finally {
    retry.resolve()
    vi.restoreAllMocks()
    await f.close()
  }
})

test('own removal refused then adopted with a fresh mutation id', async () => {
  const f = await ownAdmissionFixture('simple', true)
  const adoption = createControlAdoptionPort({
    access: f.access,
    control: f.store.control,
    restoreCandidate: f.restoreCandidate,
  })
  const validate = vi.fn(() => false)
  const admission: AdmissionContext = {
    admit: (report) => ({
      ...report,
      basis: 'coverage',
      version: 0,
      observationHealth: 0,
      durable: { writeVersion: f.clock.current(), retainedIngress: 0 },
    }),
    validate,
  }
  const adopted = vi.spyOn(adoption, 'adopt')
  const frame = {
    position: f.proof.position,
    payload: f.slot.payload,
    senderDID: f.member.identity.id,
  }
  const deps = {
    admission,
    control: f.store.control,
    adoption,
    validation: createControlValidationPort({
      access: f.access,
      identity: f.member.identity,
      options: { resolveLedgerEntries: f.member.slot.resolve },
      restoreCandidate: f.restoreCandidate,
    }),
    now: () => 1,
    newID: () => crypto.randomUUID(),
    emit() {},
  }
  try {
    const before = await f.snapshot()
    expect(await consumeOwnOccurrence(deps, frame)).toMatchObject({
      applied: false,
      prerequisite: { kind: 'app-drain', report: { path: 'own' } },
    })
    expect(await f.snapshot()).toEqual(before)
    validate.mockReturnValue(true)
    expect(await consumeOwnOccurrence(deps, frame)).toBe('installed')
    expect(adopted).toHaveBeenCalledTimes(2)
    expect(adopted.mock.calls[0]?.[2].mutationID).not.toBe(adopted.mock.calls[1]?.[2].mutationID)
    expect((await f.store.control.load()).commitOnce).toBeNull()
  } finally {
    vi.restoreAllMocks()
    f.dispose()
  }
})

for (const writes of [false, true]) {
  test(`jitter-released handler is not a safety failure (durable write=${writes})`, async () => {
    const seen: Array<string> = []
    const atClosure: Array<Array<string>> = []
    const f = await registryRemoval(async (event) => {
      seen.push(event.frame?.id ?? '')
    })
    const app = await f.sealCurrent()
    app.frame.position = '000000000001'
    const walk = walks.at(-1)
    if (walk === undefined) throw new Error('Missing walk')
    const eligible = walk.eligible.bind(walk)
    let preparing = false
    vi.spyOn(walk, 'eligible').mockImplementation((record) => preparing && eligible(record))
    const binding = coordinatorBinding(f.f.device.groups)
    if (binding === null) throw new Error('Missing binding')
    const unwatch = observeSourceClosure(binding, () => {
      atClosure.push([...seen])
    })
    const bus = createMemoryBus()
    const jittering = defer<void>()
    const release = defer<void>()
    const handled = defer<void>()
    const aad = encodeAppAAD({ topicID: f.topicID, intent: 'ephemeral' })
    const handler = vi.fn(async () => {
      expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).not.toBeNull()
      if (writes)
        await f.f.device.groups.ports(f.group.key).control.apply(
          {
            putWelcomes: [
              {
                opID: 'jitter-host-write',
                welcome: new Uint8Array([1]),
                recipients: [f.group.sender.identity.id],
              },
            ],
          },
          crypto.randomUUID(),
        )
      handled.resolve()
      return {}
    })
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({
        topicID: f.topicID,
        bus,
        unwrap: async (bytes) => {
          const result = await f.group.receiver().unwrap({ bytes, expectedAAD: aad })
          return { payload: result.payload, senderDID: result.senderDID, epoch: result.epoch }
        },
      }),
      from: f.f.identity.id,
      requestHandlers: { probe: suppressible({ handler }) },
      sleep: async () => {
        jittering.resolve()
        await release.promise
      },
    })
    const checks: Array<boolean> = []
    const context = f.coordinator.context()
    const validate = context.validate.bind(context)
    vi.spyOn(context, 'validate').mockImplementation((...args) => {
      const valid = validate(...args)
      checks.push(valid)
      return valid
    })
    const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
    vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
      release.resolve()
      await handled.promise
      preparing = true
      return prepare(key)
    })
    try {
      const bytes = await f.group.sender.handle.encrypt({
        aad,
        plaintext: encodeFrame({
          payload: {
            typ: 'ctrl',
            prc: 'probe',
            data: { kind: 'req', rid: crypto.randomUUID(), prm: {} },
          },
        }),
      })
      bus.publish({ topicID: f.topicID, payload: bytes })
      await jittering.promise
      expect(handler).not.toHaveBeenCalled()
      await f.group.receiver().unwrap({ bytes: app.bytes, expectedAAD: app.aad, frame: app.frame })
      await f.running.hub.publish({
        topicID: f.topicID,
        senderDID: f.group.sender.identity.id,
        retain: 'log',
        payload: app.bytes,
      })
      await f.publish()
      await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
      expect(handler).toHaveBeenCalledTimes(1)
      expect(checks.includes(false)).toBe(writes)
      expect(checks).toContain(true)
      expect(atClosure, 'no undrained frame is evicted').toEqual([[app.frame.id]])
      expect(await f.group.receiver().pending?.list()).toEqual([])
    } finally {
      release.resolve()
      handled.resolve()
      unwatch()
      await responder.dispose()
      vi.restoreAllMocks()
      await f.close()
    }
  })
}

for (const basis of ['coverage', 'exemption'] as const) {
  for (const foreign of [false, true]) {
    test(`preparation own writes retain the ${basis} fence (foreign interleaving=${foreign})`, async () => {
      const f = await portableRemoval()
      const coordinator = coordinators.at(-1)
      if (coordinator === undefined) throw new Error('Missing coordinator')
      const context = coordinator.context()
      const lifecycle = removalLifecycle(context)
      if (lifecycle === undefined) throw new Error('Missing lifecycle')
      try {
        const first = await f.adopt(context)
        if (first.prerequisite === undefined) throw new Error('Expected drain')
        if (basis === 'exemption') await f.runtime.peer.skipAppDrain({ unknownExtent: true })
        else await cover(coordinator, first.prerequisite.report)
        const walk = walks.at(-1)
        if (walk === undefined) throw new Error('Missing walk')
        const eligible = walk.eligible.bind(walk)
        let preparing = false
        vi.spyOn(walk, 'eligible').mockImplementation((record) => preparing && eligible(record))
        await f.plant('own-one')
        await f.plant('own-two')
        await f.hub.publish({
          topicID: f.topicID,
          senderDID: f.group.sender.identity.id,
          retain: 'log',
          payload: f.bytes,
        })
        await f.runtime.peer.replay()
        if (basis === 'coverage') await cover(coordinator, first.prerequisite.report)
        if (basis === 'exemption') await coordinator.refreshExemptions()
        const admitted = context.admit(first.prerequisite.report)
        if (admitted === null) throw new Error('Missing staged admission')
        expect(admitted.basis).toBe(basis)
        const before = admitted.durable.writeVersion
        let writes = 0
        f.hooks.afterComplete = async () => {
          if (++writes === 1 && foreign)
            await f.ports.outbox.put({
              seq: 0,
              protocol: 'chat',
              prc: 'posted',
              data: encodeEventFrame({ prc: 'posted', data: {} }),
              status: 'accepted',
              lastAttempt: null,
            })
        }
        preparing = true
        expect(await lifecycle.prepare(admitted)).toEqual({ remaining: 0 })
        expect(f.seen).toEqual(expect.arrayContaining(['own-one', 'own-two']))
        expect(admitted.durable.writeVersion).toBeGreaterThan(before)
        expect(context.validate(admitted, { startVersion: () => f.clock.current() })).toBe(!foreign)
        if (foreign)
          expect(coordinator.detail()?.lastError).toMatchObject({ message: 'durable-changed' })
        context.settled?.(admitted)
      } finally {
        vi.restoreAllMocks()
        await f.close()
      }
    })
  }
}

for (const reason of ['terminal', 'switch', 'readmission', 'delete', 'successor'] as const) {
  for (const outcome of ['commit', 'rollback'] as const) {
    test(`registry ${reason} closure releases held plaintext after ${outcome} without restart`, async () => {
      const seen: Array<string> = []
      const f = await registryRemoval(async (event) => {
        seen.push(event.frame?.id ?? '')
      })
      let fault: Pick<PendingCommitFault, 'rejected' | 'finish'> | undefined
      let closing: Promise<unknown> | undefined
      try {
        const app = await f.sealCurrent()
        await f.group
          .receiver()
          .unwrap({ bytes: app.bytes, expectedAAD: app.aad, frame: app.frame })
        const entry = entryCapability(f.f.device.groups)
        if (entry === null) throw new Error('Missing entry')
        const mutationID = crypto.randomUUID()
        fault = f.f.armWorkFault(mutationID, 'pending')
        closing = entry
          .run(
            { groupID: f.group.key.groupID, mutationID },
            async (reads, closing) => {
              const previous = await reads.state(1)
              const lifetime = await reads.lifetime()
              if (previous === null || previous.deleted || lifetime === null)
                throw new Error('Missing source')
              const state =
                reason === 'terminal'
                  ? { ...previous, terminal: true, version: previous.version + 1 }
                  : { ...f.group.key, deleted: true as const, version: previous.version + 1 }
              const next =
                reason === 'terminal'
                  ? null
                  : {
                      ...lifetime,
                      activeIncarnation: null,
                      revision: lifetime.revision + 1,
                      mutationID,
                    }
              return closing.freeze({
                source: f.group.key,
                reason,
                prepared: { expected: lifetime, value: { state, next } },
                domain: { states: [state], lifetime: next },
              })
            },
            async (stores, value) => {
              expect(f.revoked).not.toHaveBeenCalled()
              await stores.incarnation(1).state.save(value.state)
              if (value.next !== null) await stores.lifetime.save(value.next)
            },
          )
          .catch((error: unknown) => error)
        await fault.rejected
        expect(f.revoked).toHaveBeenCalledTimes(1)
        expect(seen).toEqual([])
        await fault.finish(outcome)
        await closing
        await vi.waitFor(() => expect(seen).toEqual([app.frame.id]))
      } finally {
        await fault?.finish(outcome)
        await closing
        await f.close()
      }
    })
  }
}

test('fatal preparation latch surfaces the stall instead of looping', async () => {
  const f = await registryRemoval()
  const fatal = new GroupStateConflictError('Fatal preparation worker')
  const prepare = vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async () => {
    registryFixtureSourceDiagnostics(f.f).failStop(fatal)
    return { remaining: 1 }
  })
  try {
    await f.publish()
    await vi.waitFor(() =>
      expect(f.running.owner.status()).toMatchObject({ kind: 'source-revoked', error: fatal }),
    )
    expect(f.revoked).toHaveBeenCalledExactlyOnceWith(fatal)
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
    await expect(f.peer.replay()).rejects.toBe(fatal)
    expect(prepare).toHaveBeenCalledTimes(1)
    await vi.waitFor(() =>
      expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).toBeNull(),
    )
  } finally {
    vi.restoreAllMocks()
    await f.close().catch((error: unknown) => {
      expect(error).toBe(fatal)
    })
  }
})

test('a non-Error phase-1 refusal keeps the lease and retries from select', async () => {
  const f = await registryRemoval()
  const executor = registrySourceExecutor(f.f.registry).executor
  const quiesce = vi.spyOn(executor, 'quiesce')
  const context = f.coordinator.context()
  const validate = context.validate.bind(context)
  const refusal = Symbol('phase-1 refusal')
  const lifecycle = removalLifecycle(context)
  if (lifecycle === undefined) throw new Error('Missing lifecycle')
  const retry = lifecycle.retry.bind(lifecycle)
  let reported: unknown
  vi.spyOn(lifecycle, 'retry').mockImplementation((...args) => {
    retry(...args)
    reported = f.peer.appDrain()?.lastError
  })
  vi.spyOn(context, 'validate')
    .mockImplementationOnce(() => {
      throw refusal
    })
    .mockImplementation(validate)
  const secondPreparation = defer<void>()
  const release = defer<void>()
  const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
  let passes = 0
  vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
    if (++passes === 2) {
      secondPreparation.resolve()
      await release.promise
    }
    return prepare(key)
  })
  try {
    await f.publish()
    await secondPreparation.promise
    expect(quiesce, 'every phase-1 refusal retains its existing lease').toHaveBeenCalledTimes(1)
    expect(reported).toBe(refusal)
    expect(f.revoked).not.toHaveBeenCalled()
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
    release.resolve()
    await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
  } finally {
    release.resolve()
    vi.restoreAllMocks()
    await f.close()
  }
})

test('refused disposal from an opened handler preserves the removal lifecycle', async () => {
  const f = await registryRemoval()
  const lifecycle = removalLifecycle(f.coordinator.context())
  if (lifecycle === undefined) throw new Error('Missing lifecycle')
  const disposed = vi.fn()
  lifecycle.onDispose(disposed)
  try {
    await runOpenedDelivery(openedDeliveryContext, { key: f.group.key }, async () => {
      await expect(f.peer.dispose()).rejects.toBeInstanceOf(OpenedDeliveryReentryError)
    })
    expect(disposed, 'refused reentry cannot release removal resources').not.toHaveBeenCalled()
    expect(removalLifecycle(f.coordinator.context())).toBe(lifecycle)
    await f.publish()
    await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
  } finally {
    await f.close()
  }
})

test('an external quiesce rejection retries through a leased preparation before submission', async () => {
  const f = await registryRemoval()
  const executor = registrySourceExecutor(f.f.registry).executor
  const quiesce = executor.quiesce.bind(executor)
  const failed = defer<void>()
  const cleaned = defer<void>()
  const events: Array<string> = []
  let other: Awaited<ReturnType<typeof quiesce>> | undefined
  let first = true
  const context = f.coordinator.context()
  const settled = context.settled?.bind(context)
  if (settled === undefined) throw new Error('Missing settlement')
  vi.spyOn(context, 'settled').mockImplementation((token) => {
    settled(token)
    if (other !== undefined) cleaned.resolve()
  })
  vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    if (first) {
      first = false
      other = await quiesce(f.group.key, 'host-quiesce', { owner: {} })
      try {
        return await quiesce(...args)
      } catch (error) {
        events.push('quiesce-refused')
        failed.resolve()
        throw error
      }
    }
    events.push('quiesce')
    return quiesce(...args)
  })
  const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
  vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
    expect(executor.quiescing(key)).not.toBeNull()
    events.push('prepare')
    return prepare(key)
  })
  const binding = coordinatorBinding(f.f.device.groups)
  if (binding === null) throw new Error('Missing binding')
  const unwatch = observeSourceClosure(binding, () => {
    events.push('submit')
  })
  try {
    await f.publish()
    await failed.promise
    await cleaned.promise
    expect(events).toEqual(['quiesce-refused'])
    const entry = entryCapability(f.f.device.groups)
    if (entry === null || other === undefined) throw new Error('Missing quiesce')
    const version = entry.writeVersion(f.group.key.groupID)
    events.push('host-release')
    other.release()
    expect(entry.writeVersion(f.group.key.groupID), 'host release writes nothing').toBe(version)
    await vi.waitFor(() => expect(f.peer.status()).toEqual({ kind: 'removed' }))
    expect(events.slice(0, 3)).toEqual(['quiesce-refused', 'host-release', 'quiesce'])
    expect(events.slice(3, -1).length).toBeGreaterThan(0)
    expect(events.slice(3, -1).every((event) => event === 'prepare')).toBe(true)
    expect(events.at(-1)).toBe('submit')
    await vi.waitFor(() => expect(executor.quiescing(f.group.key)).toBeNull())
  } finally {
    other?.release()
    unwatch()
    vi.restoreAllMocks()
    await f.close()
  }
})

test('coordinator supersession releases a transition while preparation is pending', async () => {
  const f = await registryRemoval()
  const entered = defer<void>()
  const release = defer<void>()
  const prepare = f.f.registry.prepareStoredOpened.bind(f.f.registry)
  const context = f.coordinator.context()
  const admit = context.admit.bind(context)
  let report: Parameters<typeof admit>[0] | undefined
  vi.spyOn(context, 'admit').mockImplementation((candidate) => {
    report = candidate
    return admit(candidate)
  })
  vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async (key) => {
    entered.resolve()
    await release.promise
    return prepare(key)
  })
  try {
    await f.publish()
    await entered.promise
    if (report === undefined) throw new Error('Missing report')
    const token = context.admit({
      ...report,
      transition: 'different-selection',
      removal: false,
      evicted: [],
    })
    if (token !== null) context.settled?.(token)
    expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).toBeNull()
    expect(f.revoked).not.toHaveBeenCalled()
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
  } finally {
    release.resolve()
    vi.restoreAllMocks()
    await f.close()
  }
})

test('an opened-worker fatal latch releases the retained lease without source revocation', async () => {
  const opened = await import('../../rpc/lib/opened-delivery.js')
  const binding = opened.openedDeliveryBinding
  const failure = new AbortController()
  vi.spyOn(opened, 'openedDeliveryBinding').mockImplementation((pending) => {
    const result = binding(pending)
    return result === undefined ? undefined : { ...result, failureSignal: failure.signal }
  })
  const f = await registryRemoval()
  const fatal = new Error('Opened worker failed')
  vi.spyOn(f.f.registry, 'prepareStoredOpened').mockImplementation(async () => {
    failure.abort(fatal)
    return { remaining: 1 }
  })
  try {
    await f.publish()
    await vi.waitFor(() => expect(f.peer.appDrain()?.lastError).toBe(fatal))
    await expect(f.peer.replay()).rejects.toBe(fatal)
    expect(f.revoked).not.toHaveBeenCalled()
    expect(registryPeerExpectedClosure.get(f.peer)?.()).toBeNull()
    await vi.waitFor(() =>
      expect(registrySourceExecutor(f.f.registry).executor.quiescing(f.group.key)).toBeNull(),
    )
  } finally {
    vi.restoreAllMocks()
    await f.close().catch((error: unknown) => {
      expect(error).toBe(fatal)
    })
  }
})

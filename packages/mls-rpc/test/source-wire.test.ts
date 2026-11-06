import type { LogHub, SourceWireGate } from '@kumiai/rpc'
import { PeerRemovedError } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { retirementDomain } from '../src/closing-preparation.js'
import { DisplacedGroupHandleError } from '../src/persistence-errors.js'
import { issueSourceWireGate } from '../src/registry/source-executor.js'
import { memoryFaults } from '../src/testing.js'
import { sourceExecutorFixture } from './fixtures/source-executor.js'
import { createControlCrashHarness } from './fixtures/storage-persistence.js'
import { makeStorageSeed, writeInstallationCheckpoint } from './fixtures/storage-seed.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function terminal(f: Awaited<ReturnType<typeof sourceExecutorFixture>>) {
  return f.entry.run(
    { groupID: f.seed.key.groupID, mutationID: crypto.randomUUID() },
    async (reads, closing) => {
      const record = await reads.state(1)
      if (record === null || record.deleted) throw new Error('Missing state')
      const state = { ...record, terminal: true, version: record.version + 1 }
      return closing.freeze({
        source: f.seed.key,
        reason: 'terminal',
        prepared: { expected: await reads.lifetime(), value: state },
        domain: { states: [state], lifetime: null },
      })
    },
    async (stores, state) => {
      await stores.incarnation(1).state.save(state)
    },
  )
}

type WireMux = {
  publish(params: { topicID: string; payload: Uint8Array }): Promise<{ sequenceID: string }>
  fetchTopic(params: { topicID: string }): Promise<unknown>
  retainTopic(topicID: string): void
  dispose(): Promise<void>
}
const { createHubMux } = (await import(
  new URL('../../rpc/src/hub-mux.ts', import.meta.url).href
)) as {
  createHubMux(params: { hub: LogHub; localDID: string; sourceWire: SourceWireGate }): WireMux
}
const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }

describe('managed source wire gates', () => {
  test('deferred wire refuses before terminal proof', async () => {
    const f = await sourceExecutorFixture()
    const binding = await f.control.admit(f.seed.key, 'source')
    const gate = issueSourceWireGate(f.executor, binding)
    const revoked: Array<Error> = []
    gate.onRevoked((error) => {
      revoked.push(error)
    })
    gate.assertInvocation()
    const hub = new FakeHub()
    const ready = deferred()
    const subscribe = hub.subscribe.bind(hub)
    vi.spyOn(hub, 'subscribe').mockImplementation(async (...args) => {
      await ready.promise
      return subscribe(...args)
    })
    const mux = createHubMux({ hub, localDID: 'local', sourceWire: gate })
    await mux.publish({ topicID: 'topic', payload: new Uint8Array([1]) })
    const publish = vi.spyOn(hub, 'publish')
    const fetch = vi.spyOn(hub, 'fetchTopic')
    mux.retainTopic('topic')
    const queued = mux.fetchTopic({ topicID: 'topic' }).catch((error: unknown) => error)
    const proofEntered = deferred()
    const proofRelease = deferred()
    const barrier = f.db.completionBarrier.bind(f.db)
    const proof = vi.spyOn(f.db, 'completionBarrier').mockImplementation(async (scope) => {
      await barrier(scope)
      if (scope.groupID === f.seed.key.groupID) {
        proofEntered.resolve()
        await proofRelease.promise
      }
    })
    memoryFaults(f.db).commitThenReject()
    const closing = terminal(f)
    try {
      await proofEntered.promise
      ready.resolve()
      const fetched = await queued
      const published = await mux
        .publish({ topicID: 'topic', payload: new Uint8Array() })
        .catch((error: unknown) => error)
      expect(fetch, 'terminal closure fences actual fetch before proof').toHaveBeenCalledTimes(0)
      expect(publish, 'terminal closure fences actual publish before proof').toHaveBeenCalledTimes(
        0,
      )
      expect(fetched).toBeInstanceOf(PeerRemovedError)
      expect(published).toBeInstanceOf(PeerRemovedError)
      expect(() => gate.assertInvocation()).toThrow(PeerRemovedError)
      expect(revoked).toHaveLength(1)
      expect(revoked[0]).toBeInstanceOf(PeerRemovedError)
    } finally {
      ready.resolve()
      proofRelease.resolve()
      await closing
      proof.mockRestore()
      await mux.dispose()
    }
  })

  test('old wire gate stays revoked after rollback and readmission', async () => {
    const f = await sourceExecutorFixture()
    const binding = await f.control.admit(f.seed.key, 'source')
    const old = issueSourceWireGate(f.executor, binding)
    old.assertInvocation()
    const hub = new FakeHub()
    const publish = vi.spyOn(hub, 'publish')
    const fetch = vi.spyOn(hub, 'fetchTopic')
    const subscription = deferred()
    const subscribe = hub.subscribe.bind(hub)
    vi.spyOn(hub, 'subscribe').mockImplementation(async (...args) => {
      await subscription.promise
      return subscribe(...args)
    })
    const stale = createHubMux({ hub, localDID: 'local', sourceWire: old })
    const payload = new Uint8Array([7])
    await stale.publish({ topicID: 'topic', payload })
    expect(publish, 'live payload transport calibration').toHaveBeenCalledTimes(1)
    stale.retainTopic('topic')
    const queued = stale.fetchTopic({ topicID: 'topic' }).catch((error: unknown) => error)
    // The closing coordinator invalidates before submission; proven rollback permits admission.
    const fault = memoryFaults(f.db).rejectCommitPending()
    const removal = terminal(f).catch((error: unknown) => error)
    await fault.rejected
    await fault.barrierWaiting
    await fault.finish('rollback')
    expect(await removal).toBeInstanceOf(Error)
    const freshBinding = await f.control.admit(f.seed.key, 'source')
    const fresh = issueSourceWireGate(f.executor, freshBinding)
    fresh.assertInvocation()
    const current = createHubMux({ hub, localDID: 'local', sourceWire: fresh })
    try {
      publish.mockClear()
      await current.publish({ topicID: 'topic', payload: new Uint8Array([8]) })
      expect(publish, 'fresh transport succeeds after proven rollback').toHaveBeenCalledTimes(1)
      publish.mockClear()
      subscription.resolve()
      const queuedResult = await queued
      const payloadResult = await stale
        .publish({ topicID: 'topic', payload })
        .catch((error: unknown) => error)
      expect
        .soft(fetch, 'queued old task never invokes transport after rollback')
        .toHaveBeenCalledTimes(0)
      expect
        .soft(publish, 'retained old payload never invokes transport after rollback')
        .toHaveBeenCalledTimes(0)
      expect(queuedResult).toBeInstanceOf(PeerRemovedError)
      expect(payloadResult).toBeInstanceOf(PeerRemovedError)
      expect(() => old.assertInvocation()).toThrow(PeerRemovedError)
      expect(() => issueSourceWireGate(f.executor, binding)).toThrow(DisplacedGroupHandleError)
    } finally {
      subscription.resolve()
      await stale.dispose()
      await current.dispose()
    }
    expect(Object.isFrozen(fresh)).toBe(true)
    expect(Object.isFrozen(fresh.binding.key)).toBe(true)
    await f.save('replacement')
    const destination = issueSourceWireGate(
      f.executor,
      await f.control.admit({ ...f.seed.key, incarnation: 2 }, 'destination'),
    )
    destination.assertInvocation()
    expect(() => old.assertInvocation()).toThrow(PeerRemovedError)
    expect(() => fresh.assertInvocation()).toThrow(DisplacedGroupHandleError)
    f.lifecycle.assertCurrent.mockImplementation(() => {
      throw new Error('Registry disposed')
    })
    expect(() => old.assertInvocation(), 'old terminal refusal survives later teardown').toThrow(
      PeerRemovedError,
    )
  })

  test.each(['switch', 'readmission'] as const)(
    'old wire gate stays revoked after %s',
    async (reason) => {
      const f = await sourceExecutorFixture()
      const old = issueSourceWireGate(f.executor, await f.control.admit(f.seed.key, 'source'))
      const destination = await makeStorageSeed({
        id: f.seed.key.groupID,
        incarnation: 2,
        epoch: 3,
        mode: 'double',
        identity: f.environment.identity,
      })
      destination.trust.spentEpochAuthenticators.push(...f.seed.trust.spentEpochAuthenticators)
      await f.entry.run(
        { groupID: f.seed.key.groupID, mutationID: reason },
        async (reads, closing) => {
          const previous = await reads.lifetime()
          if (previous === null) throw new Error('Missing source')
          const lifetime = {
            ...destination.lifetime,
            revision: previous.revision + 1,
            mutationID: reason,
          }
          return closing.freeze({
            source: f.seed.key,
            reason,
            prepared: {
              expected: previous,
              value: { lifetime, state: destination.state, trust: destination.trust },
            },
            domain: await retirementDomain(reads, lifetime, [destination.state]),
          })
        },
        async (stores, value) => {
          await stores.lifetime.save(value.lifetime)
          await stores.incarnation(2).state.save(value.state)
          await stores.trust.save(value.trust)
          await writeInstallationCheckpoint(stores, {
            key: destination.key,
            confirmedTranscriptHash: destination.confirmedTranscriptHash,
            stateVersion: 1,
            mutationID: reason,
          })
        },
      )
      const fresh = issueSourceWireGate(
        f.executor,
        await f.control.admit(destination.key, 'destination'),
      )
      const hub = new FakeHub()
      const current = createHubMux({ hub, localDID: 'local', sourceWire: fresh })
      const stale = createHubMux({ hub, localDID: 'local', sourceWire: old })
      const payload = new Uint8Array([1])
      try {
        await current.publish({ topicID: 'topic', payload })
        const publish = vi.spyOn(hub, 'publish')
        const refusal = await stale
          .publish({ topicID: 'topic', payload })
          .catch((error: unknown) => error)
        expect(publish).toHaveBeenCalledTimes(0)
        expect(refusal).toBeInstanceOf(DisplacedGroupHandleError)
      } finally {
        await current.dispose()
        await stale.dispose()
      }
    },
  )

  test('wire delay does not hold group ownership', async () => {
    const f = await sourceExecutorFixture()
    const binding = await f.control.admit(f.seed.key, 'source')
    const gate = issueSourceWireGate(f.executor, binding)
    const response = deferred()
    let settled = false
    const hub = new FakeHub()
    vi.spyOn(hub, 'publish').mockImplementation(async () => {
      await response.promise
      settled = true
      return { sequenceID: 'submitted' }
    })
    const mux = createHubMux({ hub, localDID: 'local', sourceWire: gate })
    const transport = mux.publish({ topicID: 'topic', payload: new Uint8Array() })
    const progressed: Array<string> = []
    const work = f.save('progress').then(async () => {
      progressed.push('group')
      await f.entry.read(f.seed.key.groupID, (reads) => reads.pendingFrames(1))
      progressed.push('completion')
    })
    try {
      await work
      expect(progressed, 'ready group and completion work bypass a parked wire response').toEqual([
        'group',
        'completion',
      ])
      expect(settled).toBe(false)
      gate.assertInvocation()
    } finally {
      response.resolve()
      await Promise.all([transport, work])
      await mux.dispose()
    }
  })
})

test.each(['real-mls', 'double'] as const)(
  'managed control fixture retains its original gate (%s)',
  async (mode) => {
    const h = await createControlCrashHarness(mode, undefined, undefined, false, true)
    const registry = h.registry
    if (registry === undefined) throw new Error('Missing managed registry')
    const hub = new FakeHub()
    const publish = vi.spyOn(hub, 'publish')
    const mux = createHubMux({ hub, localDID: 'local', sourceWire: h.sourceWire })
    try {
      await mux.publish({ topicID: 'topic', payload: new Uint8Array([1]) })
      expect(publish).toHaveBeenCalledTimes(1)
      publish.mockClear()
      await registry.dispose()
      const result = await mux
        .publish({ topicID: 'topic', payload: new Uint8Array([2]) })
        .catch((error: unknown) => error)
      expect(
        publish,
        'managed fixture gate fences transport after registry closure',
      ).toHaveBeenCalledTimes(0)
      expect(result).toBeInstanceOf(Error)
    } finally {
      await mux.dispose()
      await h.close()
    }
  },
)

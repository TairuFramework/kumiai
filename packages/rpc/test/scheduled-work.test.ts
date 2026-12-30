import { createMemoryRecoveryJournal, drainUntil } from '@kumiai/rpc-testing'
import { defineErrors } from '@sozai/error'
import { createRuntime, getScheduler, type Runtime } from '@sozai/runtime'
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest'

import { createAppOutboxAcceptance } from '../src/app-outbox.js'
import { createLogDelivery } from '../src/log-delivery.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { type MakeMLSPeerOptions, makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const StorageErrors = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' })
const recoverySecret = new Uint8Array(32).fill(0x71)

type ScheduledPeer = { bob: TestPeer; runtime: Runtime }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  return () => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

function createBob(options: MakeMLSPeerOptions, hub = new DurableFakeHub()): ScheduledPeer {
  const runtime = createRuntime()
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: { ...options, runtime },
  })
  onTestFinished(() => bob.peer.dispose())
  return { bob, runtime }
}

async function expectPendingUntilDispose({ bob, runtime }: ScheduledPeer, name: string) {
  const isPending = () =>
    getScheduler(runtime)
      .pending()
      .some((task) => task.name === name && task.scope.includes('group-peer'))
  await drainUntil({ done: isPending, description: name })
  await bob.peer.dispose()
  expect(getScheduler(runtime).pending()).toEqual([])
}

test('a failed start waits in the scheduler of the peer', async () => {
  const recoveryJournal = createMemoryRecoveryJournal()
  vi.spyOn(recoveryJournal, 'getIntent').mockRejectedValue(StorageErrors.create('CONNECTION_DOWN'))
  await expectPendingUntilDispose(createBob({ recoveryJournal }), 'group-start-retry')
})

test('an outbox that cannot be read waits in the scheduler of the peer', async () => {
  const appOutbox = createMemoryAppOutbox()
  vi.spyOn(appOutbox, 'list').mockRejectedValue(new Error('listing unavailable'))
  await expectPendingUntilDispose(createBob({ appOutbox }), 'app-outbox-load')
})

test('pending frames that cannot be read wait in the scheduler of the peer', async () => {
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    pending: {
      list: async () => {
        throw new Error('pending frames unavailable')
      },
      persistOpened: async () => {},
      complete: async () => {},
    },
  })
  await expectPendingUntilDispose(createBob({ crypto }), 'pending-frames-restore')
})

test('a failed recovery waits in the scheduler of the peer', async () => {
  const hub = new DurableFakeHub()
  const scheduled = createBob(
    { recovery: { timeoutMs: 0, deadlineMs: 0, getDelayMs: () => 0 } },
    hub,
  )
  await scheduled.bob.peer.replay()
  hub.detach('bob')
  await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
  await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 2 })
  hub.trim(commitTopic(recoverySecret), '999999999999')
  await scheduled.bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'retry' } })
  await expectPendingUntilDispose(scheduled, 'recovery-retry')
})

test('log delivery reports a failed pass with its error', async () => {
  const outbox = createMemoryAppOutbox()
  const queue = createAppOutboxAcceptance({
    outbox,
    limit: 1,
    admission: () => ({ epoch: 1, admissible: true }),
    scheduler: getScheduler(createRuntime()),
  })
  const unexpected = async () => {
    throw new Error('Unexpected call')
  }
  const failure = new Error('not ready')
  const delivery = createLogDelivery({
    queue,
    ready: async () => {
      throw failure
    },
    floor: () => ({ epoch: 1, position: null, covered: true }),
    held: () => false,
    probe: unexpected,
    pull: unexpected,
    heal: unexpected,
    seal: unexpected,
    put: unexpected,
    publish: unexpected,
    remove: unexpected,
    clear: unexpected,
    cleared: () => {},
    deliveredWindowMs: 1000,
    deliveredLimit: 1,
  })
  const failures: Array<unknown> = []
  delivery.events.on('passFailed', ({ error }) => {
    failures.push(error)
  })
  delivery.trigger()
  await vi.advanceTimersByTimeAsync(0)
  expect(failures).toEqual([failure])
  delivery.close()
  queue.close()
})

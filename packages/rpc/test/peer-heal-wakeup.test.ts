import { setImmediate } from 'node:timers/promises'
import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { makeMLSPeer } from './fixtures/peer.js'

const recovery = { timeoutMs: 60, getDelayMs: () => 5, deadlineMs: 250 }
const members = ['alice', 'bob', 'carol']

const isRecoveryRequest = (payload: Uint8Array): boolean => {
  try {
    return decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.recoveryRequest
  } catch {
    return false
  }
}

async function strandOnce(rs: Uint8Array, fault: 'throws' | 'dropped') {
  controlRecoveryClock(-1)
  const hub = new FakeHub()
  await publishCommit({ hub, senderDID: 'zoe', recoverySecret: rs, epoch: 1 })
  await publishCommit({ hub, senderDID: 'zoe', recoverySecret: rs, epoch: 2 })
  const { sequenceID: s3 } = await publishCommit({
    hub,
    senderDID: 'zoe',
    recoverySecret: rs,
    epoch: 3,
  })
  hub.trim(commitTopic(rs), s3)
  const carol = makeMLSPeer({
    hub,
    localDID: 'carol',
    recoverySecret: rs,
    options: { epoch: 3, members, recovery },
  })
  await carol.peer.resync()

  let requests = 0
  const publish = hub.publish.bind(hub)
  vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    if (
      params.senderDID === 'bob' &&
      params.topicID === rendezvousTopic(rs) &&
      isRecoveryRequest(params.payload)
    ) {
      requests += 1
      if (requests === 1) {
        if (fault === 'throws') throw new Error('hub unavailable (transient)')
        return { sequenceID: 'dropped' }
      }
    }
    return await publish(params)
  })

  const events: Array<RecoveryEvent> = []
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: rs,
    options: {
      epoch: 1,
      members,
      recovery,
      onRecovery: (event) => {
        events.push(event)
      },
    },
  })
  await drainUntil({
    done: () => events.some((event) => event.phase === 'started'),
    description: 'first heal start',
  })
  while (!events.some((event) => event.phase === 'failed')) {
    await vi.advanceTimersByTimeAsync(5)
    await setImmediate()
  }

  for (let elapsed = 0; elapsed < 600_000; elapsed += 1_000) {
    await vi.advanceTimersByTimeAsync(1_000)
    await setImmediate()
  }
  return { bob, carol, events, requests: () => requests }
}

describe('heal wakeup after a failed automatic heal', { concurrent: false }, () => {
  test('a dropped request (no-responder) is retried and the peer heals', async () => {
    const { bob, carol, events, requests } = await strandOnce(
      new Uint8Array(32).fill(0xd1),
      'dropped',
    )
    expect(events[1]).toMatchObject({ phase: 'failed', reason: 'no-responder' })
    expect(requests()).toBeGreaterThan(1)
    expect(bob.mls.epoch()).toBe(carol.mls.epoch())
    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('a request whose publish throws once is retried and the peer heals', async () => {
    const { bob, carol, events, requests } = await strandOnce(
      new Uint8Array(32).fill(0xd2),
      'throws',
    )
    expect(events[1]).toMatchObject({ phase: 'failed', reason: 'error' })
    expect(requests()).toBeGreaterThan(1)
    expect(bob.mls.epoch()).toBe(carol.mls.epoch())
    await bob.peer.dispose()
    await carol.peer.dispose()
  })
})

import { drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { encodeMemoryCommit, memoryEntryID } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, makeMLSPeer, type TestPeer } from './fixtures/peer.js'

type WaitForHealParams = {
  bob: TestPeer
  hub: FakeHub
  events: Array<RecoveryEvent>
  withResponder: boolean
}

async function waitForHeal(params: WaitForHealParams): Promise<void> {
  const { bob, hub, events, withResponder } = params
  if (!withResponder) {
    await drainUntil({
      done: () =>
        hub.published.some((message) => {
          if (message.senderDID !== 'bob') return false
          try {
            return decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryRequest
          } catch {
            return false
          }
        }),
      description: 'Bob recovery request publication',
    })
    await vi.advanceTimersByTimeAsync(recovery.timeoutMs)
  }
  await drainUntil({
    done: () => events.some((event) => event.phase === (withResponder ? 'succeeded' : 'failed')),
    description: `recovery ${withResponder ? 'success' : 'failure'} event`,
  })
  await bob.peer.resync()
}

const recovery = { timeoutMs: 60, getDelayMs: () => 5, deadlineMs: 250 }

const members = ['alice', 'bob', 'carol', 'dave']

async function wakeLane(hub: FakeHub, rs: Uint8Array): Promise<void> {
  await hub.publish({ senderDID: 'zoe', topicID: commitTopic(rs), payload: new Uint8Array([0]) })
}

async function reenactFrom(member: TestPeer, reenact: Array<string>): Promise<void> {
  if (reenact.length > 0)
    await member.peer.commit({ build: buildLedgerCommit({ member, tokens: reenact }) })
}

type Armed = { bob: TestPeer; responder?: TestPeer; staleEpoch: number }
type ArmParams = {
  hub: FakeHub
  rs: Uint8Array
  withResponder: boolean
}

type Arm = (params: ArmParams) => Promise<Armed>

const armOwnUnmerged: Arm = async ({ hub, rs, withResponder }) => {
  await publishCommit({ hub, senderDID: 'bob', recoverySecret: rs, epoch: 1 })
  let responder: TestPeer | undefined
  if (withResponder) {
    responder = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await responder.peer.resync()
  }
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
  await waitForHeal({ bob, hub, events, withResponder })
  return { bob, responder, staleEpoch: 1 }
}

const armAhead: Arm = async ({ hub, rs, withResponder }) => {
  await publishCommit({ hub, senderDID: 'zoe', recoverySecret: rs, epoch: 1 })
  await publishCommit({ hub, senderDID: 'zoe', recoverySecret: rs, epoch: 2 })
  const { sequenceID: s3 } = await publishCommit({
    hub,
    senderDID: 'zoe',
    recoverySecret: rs,
    epoch: 3,
  })
  hub.trim(commitTopic(rs), s3)
  let responder: TestPeer | undefined
  if (withResponder) {
    responder = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: { epoch: 3, members, recovery },
    })
    await responder.peer.resync()
  }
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
  await waitForHeal({ bob, hub, events, withResponder })
  return { bob, responder, staleEpoch: 1 }
}

const armForkLosing: Arm = async ({ hub, rs, withResponder }) => {
  hub.acceptAtAnyHead()
  const winner = 'role:carol=admin'
  const loser = 'role:bob=admin'
  const { sequenceID: winnerSeq } = await publishCommit({
    hub,
    senderDID: 'xavier',
    recoverySecret: rs,
    epoch: 1,
    entries: [winner],
    expectedHead: null,
  })
  const { sequenceID: loserSeq } = await publishCommit({
    hub,
    senderDID: 'yolanda',
    recoverySecret: rs,
    epoch: 1,
    entries: [loser],
    expectedHead: null,
  })
  expect(winnerSeq < loserSeq).toBe(true)
  hub.hideFrom('bob', winnerSeq)
  let responder: TestPeer | undefined
  if (withResponder) {
    hub.hideFrom('carol', loserSeq)
    responder = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await responder.peer.resync()
  }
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
  await bob.peer.resync()
  hub.revealTo('bob', winnerSeq)
  await wakeLane(hub, rs)
  await waitForHeal({ bob, hub, events, withResponder })
  return { bob, responder, staleEpoch: 2 }
}

const triggers: Array<{ name: string; arm: Arm }> = [
  { name: 'its own un-merged commit', arm: armOwnUnmerged },
  { name: 'a frame framed ahead of it', arm: armAhead },
  { name: 'the losing side of a fork', arm: armForkLosing },
]

const commitFrames = (hub: FakeHub, rs: Uint8Array): number =>
  hub.published.filter((m) => m.topicID === commitTopic(rs)).length

describe('heal strand', { concurrent: false }, () => {
  beforeEach(() => {
    const immediateTimeout = globalThis.setTimeout
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldClearNativeTimers: true,
    })
    const timedTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      return delay != null && delay <= recovery.getDelayMs()
        ? immediateTimeout(callback, delay, ...args)
        : timedTimeout(callback, delay, ...args)
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  describe('a heal trigger under a failed heal', () => {
    for (const trigger of triggers) {
      test(`${trigger.name}: no responder — commit() refuses, and nothing lands`, async () => {
        const hub = new FakeHub()
        const rs = new Uint8Array(32).fill(0x61)
        const { bob, staleEpoch } = await trigger.arm({ hub, rs, withResponder: false })

        const headBefore = hub.head(commitTopic(rs))
        const framesBefore = commitFrames(hub, rs)

        await expect(
          bob.peer.commit({
            build: buildLedgerCommit({ member: bob, tokens: ['role:zoe=admin'] }),
          }),
        ).rejects.toThrow(RecoveryRequiredError)

        expect(commitFrames(hub, rs)).toBe(framesBefore)
        expect(hub.head(commitTopic(rs))).toBe(headBefore)
        expect(bob.mls.epoch()).toBe(staleEpoch)
        expect(bob.journal.slot()).toBeNull()

        await bob.peer.dispose()
      })

      test(`${trigger.name}: a responder answers — the peer heals, then commits`, async () => {
        const hub = new FakeHub()
        const rs = new Uint8Array(32).fill(0x62)
        const { bob, responder, staleEpoch } = await trigger.arm({ hub, rs, withResponder: true })

        expect(responder).toBeDefined()
        const carol = responder as TestPeer
        expect(bob.mls.epoch()).toBeGreaterThan(staleEpoch)
        expect(bob.mls.epoch()).toBe(carol.mls.epoch())

        const { reenact = [] } = await bob.peer.replay()
        await reenactFrom(bob, reenact)
        await carol.peer.resync()
        await bob.peer.commit({
          build: buildLedgerCommit({ member: bob, tokens: ['role:zoe=admin'] }),
        })
        await carol.peer.resync()
        expect(bob.mls.fold().get('role:zoe')).toBe('admin')

        await bob.peer.dispose()
        await carol.peer.dispose()
      })
    }
  })

  describe('poison is not evidence of being stranded', () => {
    test('a peer that has only stepped over poison still commits', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x63)

      const orphan = memoryEntryID('a body nobody can supply')
      await publishCommit({
        hub,
        senderDID: 'mallory',
        recoverySecret: rs,
        epoch: 1,
        commit: encodeMemoryCommit({ epoch: 1, committerDID: 'mallory', entryIDs: [orphan] }),
      })
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: {
          epoch: 1,
          members,
          recovery,
        },
      })
      await bob.peer.resync()

      await bob.peer.commit({
        build: buildLedgerCommit({ member: bob, tokens: ['role:zoe=admin'] }),
      })
      await bob.peer.resync()
      expect(bob.mls.epoch()).toBe(2)
      expect(bob.mls.fold().get('role:zoe')).toBe('admin')

      await bob.peer.dispose()
    })
  })
})

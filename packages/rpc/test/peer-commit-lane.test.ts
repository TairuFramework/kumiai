import type { HubFetchTopicParams, HubFetchTopicResult, MailboxHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createGroupPeer } from '../src/peer.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, chat, makeMLSPeer, type Protocols } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

function recoveryRequests(hub: FakeHub, recoverySecret: Uint8Array): Array<unknown> {
  const topic = rendezvousTopic(recoverySecret)
  return hub.published.filter((m) => {
    if (m.topicID !== topic) return false
    try {
      return decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryRequest
    } catch {
      return false
    }
  })
}

describe('the commit lane is pull-driven', () => {
  test('a commit frame with transition metadata reaches processCommit with its arrival topic', async () => {
    const transition = {
      rotation: new Uint8Array([1, 2]),
      handover: new Uint8Array([3, 4]),
      delegation: new Uint8Array([5, 6]),
    }
    class TransitionHub extends FakeHub {
      async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
        const result = await super.fetchTopic(params)
        return {
          ...result,
          messages: result.messages.map((message) => ({ ...message, transition })),
        }
      }
    }
    const hub = new TransitionHub()
    const recoverySecret = new Uint8Array(32).fill(0x16)
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    try {
      await expect.poll(() => bob.mls.seen()).toBe(1)
      expect(bob.mls.lastTransition()).toEqual({
        ...transition,
        topicID: commitTopic(recoverySecret),
      })
      expect(bob.mls.lastSender()).toBe('alice')
      expect(bob.mls.commits()).toBe(0)
      expect(bob.mls.epoch()).toBe(1)
    } finally {
      await bob.peer.dispose()
    }
  })

  test('regression guard: a frame without metadata reaches processCommit without transition', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x17)
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    try {
      await expect.poll(() => bob.mls.seen()).toBe(1)
      expect(bob.mls.lastTransition()).toBeUndefined()
      expect(bob.mls.lastSender()).toBe('alice')
      expect(bob.mls.commits()).toBe(1)
      expect(bob.mls.epoch()).toBe(2)
    } finally {
      await bob.peer.dispose()
    }
  })

  test('a member that subscribes after commits have landed converges by pulling them', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x11)

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 2 })

    const dave = makeMLSPeer({ hub, localDID: 'dave', recoverySecret, options: { epoch: 1 } })
    await flush()

    expect(dave.mls.epoch()).toBe(3)
    expect(dave.mls.commits()).toBe(2)

    expect(dave.peer.anchorEpoch()).toBe(1)
    expect(
      hub.subscriberCount(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
          epoch: 1,
          protocol: 'chat',
        }),
      ),
    ).toBe(1)
    expect(
      hub.subscriberCount(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 3, label: APP_TOPIC_LABEL }),
          epoch: 3,
          protocol: 'chat',
        }),
      ),
    ).toBe(0)

    expect(recoveryRequests(hub, recoverySecret)).toHaveLength(0)

    await dave.peer.dispose()
  })

  test('a peer that has processed nothing seeds from the log, not from the head', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x12)
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    const { sequenceID } = await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 2,
    })

    expect(hub.head(commitTopic(recoverySecret))).toBe(sequenceID)

    const dave = makeMLSPeer({ hub, localDID: 'dave', recoverySecret, options: { epoch: 1 } })
    await flush()
    expect(dave.mls.commits()).toBe(2)

    await dave.peer.dispose()
  })

  test('two peers online: one commit, one apply each', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x13)
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    const carol = makeMLSPeer({ hub, localDID: 'carol', recoverySecret })
    await flush()

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(bob.mls.commits()).toBe(1)
    expect(bob.mls.epoch()).toBe(2)
    expect(carol.mls.commits()).toBe(1)
    expect(carol.mls.epoch()).toBe(2)

    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('a committer does not apply its own commit again when it reads the log back', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x14)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    await flush()

    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    expect(alice.mls.commits()).toBe(0)

    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 2 })
    await flush()

    expect(alice.mls.commits()).toBe(1)
    expect(bob.mls.commits()).toBe(2)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a frame the peer cannot use is dropped, and the cursor steps over it', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x15)
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    await flush()

    await hub.publish({
      senderDID: 'mallory',
      topicID: commitTopic(recoverySecret),
      payload: new Uint8Array([0xff, 0xff, 0xff, 0xff]),
      retain: 'log',
    })
    await hub.publish({
      senderDID: 'mallory',
      topicID: commitTopic(recoverySecret),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryRequest,
        payload: new Uint8Array([1]),
      }),
      retain: 'log',
    })
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.commits()).toBe(1)

    await bob.peer.dispose()
  })

  test('a hub with no log cannot be wired into a peer at all', () => {
    const hub = new FakeHub()
    const mailboxOnly: MailboxHub = {
      publish: (params) => hub.publish(params),
      subscribe: ({ subscriberDID: did, topicID }) =>
        hub.subscribe({ subscriberDID: did, topicID }),
      unsubscribe: ({ subscriberDID: did, topicID }) =>
        hub.unsubscribe({ subscriberDID: did, topicID }),
      receive: ({ subscriberDID: did }) => hub.receive({ subscriberDID: did }),
    }
    // MailboxHub ever became assignable here, @ts-expect-error would fail the build.
    const wire = (): void => {
      createGroupPeer<Protocols>({
        logSource: 'loopback:test',
        // @ts-expect-error a MailboxHub is not a LogHub: the commit lane reads a log
        hub: mailboxOnly,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob' }),
        localDID: 'bob',
        protocols: { chat },
        handlers: { chat: {} } as never,
      })
    }
    expect(wire).toBeTypeOf('function')
  })
})

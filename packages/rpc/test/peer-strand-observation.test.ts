import { describe, expect, test, vi } from 'vitest'

import { COMMIT_FRAME_VERSION, encodeCommitFrame } from '../src/commit-frame.js'
import {
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_MAGIC,
  HANDSHAKE_VERSION,
} from '../src/handshake.js'
import type { RecoveryEvent, StrandObservation } from '../src/peer.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit, publishedCommitDigest } from './fixtures/commits.js'
import { assertCommitPoison } from './fixtures/control-hold.js'
import { FakeHub } from './fixtures/fake-hub.js'
import {
  createMemoryGroupMLS,
  decodeMemoryCommit,
  memoryAuthenticator,
} from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

const recovery = { timeoutMs: 10, deadlineMs: 30, getDelayMs: () => 0 }
const members = ['alice', 'bob', 'carol']
const secret = (byte: number) => new Uint8Array(32).fill(byte)

async function publishUnreadable(
  hub: FakeHub,
  rs: Uint8Array,
  layer: 'handshake' | 'commit-frame',
): Promise<string> {
  const payload = encodeCommitFrame({
    commit: new Uint8Array([1]),
    sealedEntries: new Uint8Array(),
  })
  if (layer === 'commit-frame') payload[0] = COMMIT_FRAME_VERSION + 1
  const frame = encodeHandshakeFrame({ kind: HANDSHAKE_KIND.commit, payload })
  if (layer === 'handshake') {
    frame[HANDSHAKE_MAGIC.length] = HANDSHAKE_VERSION + 1
    frame[HANDSHAKE_MAGIC.length + 1] = 0xee
  }
  return (
    await hub.publish({ senderDID: 'zoe', topicID: commitTopic(rs), payload: frame, retain: 'log' })
  ).sequenceID
}

describe('commit strand observations', () => {
  test('an unauthenticated source-epoch sender is skipped without stranding the ordinary lane', async () => {
    const hub = new FakeHub()
    const rs = secret(0xa3)
    const mls = createMemoryGroupMLS({ localDID: 'bob', recoverySecret: rs, members, epoch: 1 })
    mls.readCommitHeader = async () => ({ epoch: 1 })
    mls.processCommit = async () => ({
      applied: false,
      advanced: false,
      epochBefore: 1,
      epochAfter: 1,
      refusal: 'invalid',
    })
    const frame = await publishCommit({
      authenticator: memoryAuthenticator(mls),
      hub,
      senderDID: 'carol',
      recoverySecret: rs,
      epoch: 1,
    })
    const onStrand = vi.fn()
    const bob = makeMLSPeer(hub, 'bob', rs, { mls, members, onStrand })
    try {
      await vi.waitFor(async () =>
        expect((await bob.control.load()).cursor?.position).toBe(frame.sequenceID),
      )
      expect((await bob.control.load()).cursor?.stranded).toBeUndefined()
      expect(onStrand).not.toHaveBeenCalled()
      expect(bob.mls.epoch()).toBe(1)
    } finally {
      await bob.peer.dispose()
    }
  })
  test.each(['header', 'processing'] as const)(
    'ordinary unavailable validation strands as an unprocessable gap: %s',
    async (seam) => {
      const hub = new FakeHub()
      const rs = secret(seam === 'header' ? 0xa1 : 0xa2)
      const mls = createMemoryGroupMLS({
        localDID: 'bob',
        groupID: commitTopic(rs),
        recoverySecret: rs,
        members,
        epoch: 1,
      })
      if (seam === 'header')
        mls.readCommitHeader = async () => {
          const error = new Error('retained key unavailable')
          error.name = 'CommitValidationUnavailableError'
          throw error
        }
      else
        mls.processCommit = async () => ({
          applied: false,
          advanced: false,
          epochBefore: 1,
          epochAfter: 1,
          validation: 'unavailable',
        })
      const frame = await publishCommit({
        authenticator: memoryAuthenticator(mls),
        hub,
        senderDID: 'carol',
        recoverySecret: rs,
        epoch: 1,
      })
      const observations: Array<StrandObservation> = []
      const bob = makeMLSPeer(hub, 'bob', rs, {
        mls,
        members,
        recovery,
        onStrand: (value) => {
          observations.push(value)
        },
      })
      await vi.waitFor(() => expect(observations).toHaveLength(1))
      expect(observations[0]).toMatchObject({
        kind: 'unprocessable-gap',
        position: frame.sequenceID,
        localEpoch: 1,
      })
      expect(bob.mls.epoch()).toBe(1)
      expect((await bob.control.load()).strand).toEqual({ reason: 'unprocessable-gap' })
      expect((await bob.control.load()).cursor?.position ?? null).toBeNull()
      await bob.peer.dispose()
    },
  )

  test.each(['losing', 'winning'] as const)(
    '%s past divergence reports claimed confidence',
    async (branch) => {
      const hub = new FakeHub()
      hub.acceptAtAnyHead()
      const rs = secret(branch === 'losing' ? 0x97 : 0x98)
      const winner = await publishCommit({
        authenticator: memoryAuthenticator(
          createMemoryGroupMLS({ recoverySecret: rs, epoch: 1, members, localDID: 'bob' }),
        ),
        hub,
        senderDID: 'carol',
        recoverySecret: rs,
        epoch: 1,
        entries: ['role:carol=admin'],
      })
      const loser = await publishCommit({
        authenticator: memoryAuthenticator(
          createMemoryGroupMLS({ recoverySecret: rs, epoch: 1, members, localDID: 'bob' }),
        ),
        hub,
        senderDID: 'alice',
        recoverySecret: rs,
        epoch: 1,
        entries: ['role:alice=admin'],
      })
      const hidden = branch === 'losing' ? winner : loser
      hub.hideFrom('bob', hidden.sequenceID)
      const observations: Array<StrandObservation> = []
      const bob = makeMLSPeer(hub, 'bob', rs, {
        members,
        recovery,
        onStrand: (o) => {
          observations.push(o)
        },
      })
      await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
      hub.revealTo('bob', hidden.sequenceID)
      await hub.publish({
        senderDID: 'zoe',
        topicID: commitTopic(rs),
        payload: new Uint8Array([0]),
      })
      await vi.waitFor(() => expect(observations).toHaveLength(1))
      expect(observations[0]).toEqual({
        groupID: commitTopic(rs),
        position: hidden.sequenceID,
        commitDigest: publishedCommitDigest(hub, hidden.sequenceID),
        localEpoch: 2,
        claimedEpoch: 1,
        kind: 'past-epoch-divergence',
        confidence: 'claimed',
      })
      expect((await bob.control.load()).forkHalt).toBeNull()
      expect(bob.controlWalk.safetyHold()).toBeNull()
      expect((await bob.control.load()).strand).toBeNull()
      await bob.peer.replay()
      expect((await bob.control.load()).cursor?.position).toBe(loser.sequenceID)
      await bob.peer.dispose()
    },
  )

  test('own unmerged copy reports a claimed diagnostic once across pulls', async () => {
    const hub = new FakeHub()
    const rs = secret(0x91)
    const { sequenceID } = await publishCommit({
      authenticator: memoryAuthenticator(
        createMemoryGroupMLS({ recoverySecret: rs, epoch: 1, members, localDID: 'bob' }),
      ),
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
    })
    const observations: Array<StrandObservation> = []
    const recoveries: Array<RecoveryEvent> = []
    const bob = makeMLSPeer(hub, 'bob', rs, {
      members,
      recovery,
      onStrand: (o) => {
        observations.push(o)
      },
      onRecovery: (event) => {
        recoveries.push(event)
      },
    })
    await vi.waitFor(() => expect(observations).toHaveLength(1))
    expect(observations[0]).toEqual({
      groupID: commitTopic(rs),
      position: sequenceID,
      commitDigest: publishedCommitDigest(hub, sequenceID),
      localEpoch: 1,
      claimedEpoch: 1,
      kind: 'own-unmerged',
      confidence: 'claimed',
    })
    for (let wake = 0; wake < 2; wake++) {
      await hub.publish({
        senderDID: 'zoe',
        topicID: commitTopic(rs),
        payload: new Uint8Array([0]),
      })
      await bob.peer.replay()
    }
    expect(recoveries).toEqual([])
    expect(observations).toHaveLength(1)
    await assertCommitPoison(bob, hub, rs, 'bob', sequenceID)
    await bob.peer.dispose()
  })

  test('own content without a valid content signature is skipped without recovery', async () => {
    const hub = new FakeHub()
    const rs = secret(0x9a)
    const reader = createMemoryGroupMLS({ recoverySecret: rs, epoch: 1, members, localDID: 'bob' })
    const commit = reader.buildCommit()
    expect(await reader.readCommitHeader(commit)).toEqual({ epoch: 1, committerDID: 'bob' })
    const original = decodeMemoryCommit(commit)
    if (original == null) throw new Error('missing memory commit')
    // Local authorship requires a valid content signature, as in the real MLS port.
    const changed = new TextEncoder().encode(JSON.stringify({ ...original, invalidContent: true }))
    expect(await reader.readCommitHeader(changed)).toEqual({ epoch: 1 })
    expect(await reader.processCommit({ commit: changed, context: {} })).toMatchObject({
      advanced: false,
    })

    const { sequenceID } = await publishCommit({
      authenticator: memoryAuthenticator(reader),
      hub,
      senderDID: 'zoe',
      recoverySecret: rs,
      epoch: 1,
      commit: changed,
    })
    const observations: Array<StrandObservation> = []
    const recoveries: Array<RecoveryEvent> = []
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      const bob = makeMLSPeer(hub, 'bob', rs, {
        mls: reader,
        members,
        recovery,
        onStrand: (observation) => {
          observations.push(observation)
        },
        onRecovery: (event) => {
          recoveries.push(event)
        },
      })
      await vi.waitFor(async () =>
        expect((await bob.control.load()).cursor?.position).toBe(sequenceID),
      )
      expect(observations).toEqual([])
      expect(recoveries).toEqual([])
      expect((await bob.control.load()).controlHold).toBeNull()
      expect(bob.mls.epoch()).toBe(1)
      await bob.peer.dispose()
    } finally {
      now.mockRestore()
    }
  })

  test('many ahead frames across pulls report one claimed observation', async () => {
    const hub = new FakeHub()
    const rs = secret(0x92)
    const first = await publishCommit({
      authenticator: memoryAuthenticator(
        createMemoryGroupMLS({ recoverySecret: rs, epoch: 3, members, localDID: 'bob' }),
      ),
      hub,
      senderDID: 'zoe',
      recoverySecret: rs,
      epoch: 3,
    })
    const second = await publishCommit({
      authenticator: memoryAuthenticator(
        createMemoryGroupMLS({ recoverySecret: rs, epoch: 4, members, localDID: 'bob' }),
      ),
      hub,
      senderDID: 'zoe',
      recoverySecret: rs,
      epoch: 4,
    })
    const observations: Array<StrandObservation> = []
    const recoveries: Array<RecoveryEvent> = []
    const bob = makeMLSPeer(hub, 'bob', rs, {
      members,
      recovery,
      onStrand: (o) => {
        observations.push(o)
      },
      onRecovery: (event) => {
        recoveries.push(event)
      },
    })
    await vi.waitFor(() => expect(observations).toHaveLength(1))
    expect(observations[0]).toEqual({
      groupID: commitTopic(rs),
      position: first.sequenceID,
      commitDigest: publishedCommitDigest(hub, first.sequenceID),
      localEpoch: 1,
      claimedEpoch: 3,
      kind: 'ahead',
      confidence: 'claimed',
    })
    await vi.waitFor(() =>
      expect(recoveries.filter((event) => event.phase === 'failed')).toHaveLength(1),
    )
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'zoe',
      recoverySecret: rs,
      epoch: 5,
    })
    await vi.waitFor(() =>
      expect(recoveries.filter((event) => event.phase === 'failed')).toHaveLength(2),
    )
    expect(observations).toHaveLength(1)
    expect(second.sequenceID).not.toBe(first.sequenceID)
    await bob.peer.dispose()
  })

  test.each(['handshake', 'commit-frame'] as const)(
    '%s future version has no readable epoch or digest',
    async (layer) => {
      const hub = new FakeHub()
      const rs = secret(layer === 'handshake' ? 0x93 : 0x94)
      const position = await publishUnreadable(hub, rs, layer)
      const observations: Array<StrandObservation> = []
      const bob = makeMLSPeer(hub, 'bob', rs, {
        members,
        recovery,
        onStrand: (o) => {
          observations.push(o)
        },
      })
      await vi.waitFor(() => expect(observations).toHaveLength(1))
      expect(observations[0]).toEqual({
        groupID: commitTopic(rs),
        position,
        commitDigest: null,
        localEpoch: 1,
        claimedEpoch: null,
        kind: 'unknown-version',
        diagnostic: 'upgrade-required',
        confidence: 'claimed',
      })
      const second = await publishUnreadable(hub, rs, layer)
      await bob.peer.replay()
      expect(observations).toHaveLength(2)
      expect(observations[1]?.position).toBe(second)
      await assertCommitPoison(bob, hub, rs, 'bob', second)
    },
  )

  test('later own evidence upgrades an open ahead episode once', async () => {
    const hub = new FakeHub()
    const rs = secret(0x95)
    await publishCommit({
      authenticator: memoryAuthenticator(
        createMemoryGroupMLS({ recoverySecret: rs, epoch: 3, members, localDID: 'bob' }),
      ),
      hub,
      senderDID: 'zoe',
      recoverySecret: rs,
      epoch: 3,
    })
    const observations: Array<StrandObservation> = []
    const bob = makeMLSPeer(hub, 'bob', rs, {
      members,
      recovery,
      onStrand: (o) => {
        observations.push(o)
      },
    })
    await vi.waitFor(() => expect(observations).toHaveLength(1))
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
    })
    await hub.publish({ senderDID: 'zoe', topicID: commitTopic(rs), payload: new Uint8Array([0]) })
    await vi.waitFor(() => expect(observations).toHaveLength(2))
    expect(observations.map((o) => o.kind)).toEqual(['ahead', 'own-unmerged'])
    await bob.peer.replay()
    expect(observations).toHaveLength(2)
    await bob.peer.dispose()
  })

  test('current unknown kind and malformed commit are silent', async () => {
    const hub = new FakeHub()
    const rs = secret(0x96)
    const unknown = new Uint8Array([...HANDSHAKE_MAGIC, HANDSHAKE_VERSION, 0xee, 9])
    await hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(rs),
      payload: unknown,
      retain: 'log',
    })
    await hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(rs),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: new Uint8Array([COMMIT_FRAME_VERSION]),
      }),
      retain: 'log',
    })
    const observations: Array<StrandObservation> = []
    const bob = makeMLSPeer(hub, 'bob', rs, {
      members,
      recovery,
      onStrand: (o) => {
        observations.push(o)
      },
    })
    await bob.peer.replay()
    expect(observations).toEqual([])
    await bob.peer.dispose()
  })

  test('applied commits and replayed history never open an episode', async () => {
    const hub = new FakeHub()
    const rs = secret(0x99)
    const first = await publishCommit({
      authenticator: memoryAuthenticator(
        createMemoryGroupMLS({ recoverySecret: rs, epoch: 1, members, localDID: 'bob' }),
      ),
      hub,
      senderDID: 'carol',
      recoverySecret: rs,
      epoch: 1,
    })
    const original = hub.published.find((message) => message.sequenceID === first.sequenceID)
    if (original == null) throw new Error('missing published commit')
    await hub.publish({
      senderDID: 'carol',
      topicID: commitTopic(rs),
      payload: original.payload,
      retain: 'log',
    })
    const observations: Array<StrandObservation> = []
    const bob = makeMLSPeer(hub, 'bob', rs, {
      members,
      recovery,
      onStrand: (o) => {
        observations.push(o)
      },
    })
    await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
    await bob.peer.replay()
    expect(observations).toEqual([])
    await bob.peer.dispose()
  })
})

test('a later local failure strands after an ahead claim recorded only incomplete coverage', async () => {
  const hub = new FakeHub()
  const rs = secret(0xb9)
  const bob = makeMLSPeer(hub, 'bob', rs, { members, recovery })
  try {
    await bob.peer.replay()
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'zoe',
      recoverySecret: rs,
      epoch: 3,
    })
    await vi.waitFor(async () => expect((await bob.control.load()).cursor?.incomplete).toBe(true))
    expect((await bob.control.load()).strand).toBeNull()
    bob.mls.readCommitHeader = async () => {
      throw Object.assign(new Error('missing key'), { name: 'CommitValidationUnavailableError' })
    }
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'carol',
      recoverySecret: rs,
      epoch: 1,
    })
    await vi.waitFor(async () =>
      expect((await bob.control.load()).strand?.reason).toBe('unprocessable-gap'),
    )
  } finally {
    await bob.peer.dispose()
    await bob.peer.drained()
  }
})

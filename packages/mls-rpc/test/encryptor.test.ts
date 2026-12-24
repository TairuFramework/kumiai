import {
  DuplicateFrameError,
  encodeEnvelope,
  type HubPublishParams,
  RetiredFrameError,
} from '@kumiai/hub-tunnel'
import {
  commitInvite,
  controlCapabilities,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  readMessageEpoch,
} from '@kumiai/mls'
import { buildRealCommit, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { toB64 } from '@sozai/codec'
import { beforeAll, describe, expect, test, vi } from 'vitest'

import { MLSEncryptor } from '../src/index.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import {
  type EncryptorGroup,
  encryptorGroup,
  endFrame,
  messageFrame,
  readmit,
} from './fixtures/encryptor-group.js'
import { EncryptorTestRegistry } from './fixtures/encryptor-registry.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createRegistryCryptoGroup } from './fixtures/registry-world.js'

const STALE = 'MLS stale or nameless frame is not an outstanding reply'

class FailingHub extends FakeHub {
  #error: Error

  constructor(error: Error) {
    super()
    this.#error = error
  }

  override async publish(_params: HubPublishParams): Promise<{ sequenceID: string }> {
    throw this.#error
  }
}

async function aliceDialer(groupID: string) {
  const parties = await encryptorGroup(groupID)
  const registry = new EncryptorTestRegistry()
  registry.track(parties.alice.handle)
  const dialer = new MLSEncryptor({
    registry,
    groupID,
    peerDID: parties.bob.identity.id,
    role: 'dialer',
  })
  const bobSeal = (plaintext: Uint8Array) => parties.bob.handle.encrypt({ plaintext })
  return { ...parties, registry, dialer, bobSeal }
}

async function rotatedDialerWithEpochEvents() {
  const fixture = await createRegistryCryptoGroup('roster-observation')
  const group = fixture.group.real
  const bob = group.members[0]
  if (bob == null) throw new Error('missing peer')
  const groupID = group.committer.handle.groupID
  const registry = new EncryptorTestRegistry()
  registry.track(group.committer.handle)
  let epochChanged:
    | ((groupID: string, epoch: number, members?: ReadonlySet<string>) => void)
    | undefined
  vi.spyOn(registry, 'onEpochChanged').mockImplementation((listener) => {
    epochChanged = listener
    return () => {
      epochChanged = undefined
    }
  })
  const dialer = new MLSEncryptor({ registry, groupID, peerDID: bob.identity.id, role: 'dialer' })
  const dispose = vi.fn(async () => {})
  const unwatch = dialer.watchPeerRemoval(dispose)
  await dialer.encrypt(
    messageFrame({
      sessionID: 'removed-dialer',
      seq: 0,
      payload: { typ: 'request', rid: 'pending-rid', prc: 'records/sync' },
    }),
  )
  const reply = await bob.handle.encrypt({
    plaintext: messageFrame({
      sessionID: 'removed-dialer',
      seq: 1,
      payload: { typ: 'result', rid: 'pending-rid', val: {} },
    }),
  })
  const startEpoch = Number(group.committer.handle.epoch)
  const nextMember = await randomDeviceIdentity()
  const nextBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: nextMember,
      capabilities: controlCapabilities(),
    }),
  )
  const { invite } = await createInvite({
    group: group.committer.handle,
    identity: group.committer.identity,
    recipientDID: nextMember.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) group.bodies.set(ledgerEntryDigest(token), token)
  group.committer.handle = (
    await commitInvite({
      identity: group.committer.identity,
      now: Date.now,
      group: group.committer.handle,
      keyPackage: nextBundle.publicPackage,
      invite,
    })
  ).newGroup
  vi.spyOn(registry, 'withReceiveHandle').mockImplementation(async (_groupID, fn) => {
    const outcome = await fn(group.committer.handle)
    return ('finish' in outcome ? outcome.finish() : outcome).result
  })
  for (const member of fixture.group.members) await member.registry.dispose()
  return {
    dialer,
    dispose,
    unwatch,
    reply,
    startEpoch,
    notify: (epoch: number, members?: ReadonlySet<string>) =>
      epochChanged?.(groupID, epoch, members),
  }
}

describe('MLSEncryptor', () => {
  let shared: EncryptorGroup
  let aliceRegistry: EncryptorTestRegistry
  let bobRegistry: EncryptorTestRegistry

  const framed = (bytes: Uint8Array, seq = 0) =>
    messageFrame({
      sessionID: 'encryptor-unit',
      seq,
      payload: {
        typ: 'request',
        rid: `request-${seq}`,
        prc: 'records/sync',
        data: toB64(bytes),
      },
    })
  const pair = () => ({
    alice: new MLSEncryptor({
      registry: aliceRegistry,
      groupID: shared.group.committer.handle.groupID,
      peerDID: shared.bob.identity.id,
      role: 'listener',
    }),
    bob: new MLSEncryptor({
      registry: bobRegistry,
      groupID: shared.group.committer.handle.groupID,
      peerDID: shared.alice.identity.id,
      role: 'listener',
    }),
  })

  beforeAll(async () => {
    shared = await encryptorGroup('encryptor-shared')
    aliceRegistry = new EncryptorTestRegistry()
    aliceRegistry.track(shared.alice.handle)
    bobRegistry = new EncryptorTestRegistry()
    bobRegistry.track(shared.bob.handle)
  }, 30_000)

  test('Alice encrypts, Bob decrypts', async () => {
    const { alice, bob } = pair()
    const plaintext = framed(new TextEncoder().encode('hello from alice'))
    const ciphertext = await alice.encrypt(plaintext)
    expect(ciphertext.length).toBeGreaterThan(0)
    expect(await bob.decrypt(ciphertext)).toEqual(plaintext)
  })

  test('Bob encrypts, Alice decrypts', async () => {
    const { alice, bob } = pair()
    const plaintext = framed(new TextEncoder().encode('hello from bob'))
    expect(await alice.decrypt(await bob.encrypt(plaintext))).toEqual(plaintext)
  })

  test('round-trip with non-trivial random plaintext (1KB)', async () => {
    const { alice, bob } = pair()
    const plaintext = framed(crypto.getRandomValues(new Uint8Array(1024)))
    expect(await bob.decrypt(await alice.encrypt(plaintext))).toEqual(plaintext)
  })

  test('nameable MLS sender must match the scoped hub publisher', async () => {
    const { alice } = pair()
    const bobListener = new MLSEncryptor({
      registry: bobRegistry,
      groupID: shared.group.committer.handle.groupID,
      peerDID: 'did:test:someone-else',
      role: 'listener',
    })
    const frame = messageFrame({
      sessionID: 'publisher-mismatch',
      seq: 0,
      payload: {
        typ: 'request',
        rid: 'rid',
        prc: 'records/sync',
      },
    })
    await expect(bobListener.decrypt(await alice.encrypt(frame))).rejects.toThrow(
      'MLS sender does not match hub publisher',
    )
  })

  test('a burst of frames opens in one receive batch and shares a frame decrypted twice', async () => {
    const { alice, bob } = pair()
    const frames = await Promise.all(
      ['one', 'two', 'three'].map((text, index) =>
        alice.encrypt(framed(new TextEncoder().encode(text), index)),
      ),
    )
    const before = bobRegistry.receives.length
    const opened = await Promise.all([
      bob.decrypt(frames[0] as Uint8Array),
      bob.decrypt(frames[1] as Uint8Array),
      bob.decrypt(frames[0] as Uint8Array),
      bob.decrypt(frames[2] as Uint8Array),
    ])
    expect(opened[0]).toEqual(opened[2])
    expect(new Set(opened.map((bytes) => toB64(bytes))).size).toBe(3)
    expect(bobRegistry.receives.slice(before)).toEqual([3])
  })

  test('a burst larger than one batch opens in batches of 64', async () => {
    const { alice, bob } = pair()
    const frames: Array<Uint8Array> = []
    for (let seq = 0; seq < 65; seq++) {
      frames.push(await alice.encrypt(framed(new Uint8Array([seq]), seq)))
    }
    const before = bobRegistry.receives.length
    await Promise.all(frames.map((frame) => bob.decrypt(frame)))
    expect(bobRegistry.receives.slice(before)).toEqual([64, 1])
  })
})

describe('MLSEncryptor across epochs', () => {
  test('a frame from a removed peer closes the encryptor and never opens', async () => {
    const { group, alice, bob } = await encryptorGroup('removed-request')
    const groupID = group.committer.handle.groupID
    const staleFrame = await bob.handle.encrypt({
      plaintext: messageFrame({
        sessionID: 'removed-session',
        seq: 0,
        payload: {
          typ: 'request',
          rid: 'removed-rid',
          prc: 'records/sync',
        },
      }),
    })
    const registry = new EncryptorTestRegistry()
    registry.track(alice.handle)
    await registry.applyCommits(groupID, [await buildRealCommit(group, { removes: 1 })])
    expect(readMessageEpoch(staleFrame)).toBeLessThan(alice.handle.epoch)
    const listener = new MLSEncryptor({
      registry,
      groupID,
      peerDID: bob.identity.id,
      role: 'listener',
    })
    const dispose = vi.fn(async () => {})
    const unwatch = listener.watchPeerRemoval(dispose)
    await expect(listener.decrypt(staleFrame)).rejects.toThrow(
      'MLS peer is no longer a group member',
    )
    expect(dispose).toHaveBeenCalledOnce()
    unwatch()
  })

  test('reply to an outstanding session survives a real epoch rotation', async () => {
    const { group, registry, dialer, bobSeal } = await aliceDialer('rotating-reply')
    const groupID = group.committer.handle.groupID
    const sessionID = 'outstanding-session'
    await dialer.encrypt(
      messageFrame({
        sessionID,
        seq: 0,
        payload: { typ: 'request', rid: 'awaited-rid', prc: 'records/sync' },
      }),
    )
    await dialer.encrypt(
      messageFrame({
        sessionID,
        seq: 1,
        payload: { typ: 'request', rid: 'error-rid', prc: 'records/sync' },
      }),
    )
    const reply = messageFrame({
      sessionID,
      seq: 0,
      payload: { typ: 'result', rid: 'awaited-rid', val: {} },
    })
    const oldEpochReply = await bobSeal(reply)
    const wrongReply = await bobSeal(
      messageFrame({
        sessionID,
        seq: 1,
        payload: { typ: 'result', rid: 'different-rid', val: {} },
      }),
    )
    const errorReply = messageFrame({
      sessionID,
      seq: 2,
      payload: { typ: 'error', rid: 'error-rid', code: 'test' },
    })
    const oldEpochError = await bobSeal(errorReply)
    const lateReceive = (seq: number, rid: string) =>
      bobSeal(messageFrame({ sessionID, seq, payload: { typ: 'receive', rid, val: 'late' } }))
    const lateAwaited = await lateReceive(2, 'awaited-rid')
    const lateError = await lateReceive(3, 'error-rid')
    await registry.applyCommits(groupID, [await buildRealCommit(group)])

    await expect(dialer.decrypt(wrongReply)).rejects.toThrow(STALE)
    expect(await dialer.decrypt(oldEpochReply)).toEqual(reply)
    expect(await dialer.decrypt(oldEpochError)).toEqual(errorReply)
    await expect(dialer.decrypt(lateAwaited)).rejects.toThrow(STALE)
    await expect(dialer.decrypt(lateError)).rejects.toThrow(STALE)
  })

  test('old-epoch frames for requests and sessions the dialer gave up are told apart', async () => {
    const { group, registry, dialer, bobSeal } = await aliceDialer('given-up')
    const groupID = group.committer.handle.groupID
    const request = (sessionID: string, rid: string, seq = 0) =>
      messageFrame({ sessionID, seq, payload: { typ: 'request', rid, prc: 'records/sync' } })
    const reply = (sessionID: string, rid: string) =>
      messageFrame({ sessionID, seq: 1, payload: { typ: 'result', rid, val: {} } })
    const abort = (sessionID: string, rid: string) =>
      messageFrame({ sessionID, seq: 1, payload: { typ: 'abort', rid } })

    await dialer.encrypt(request('live', 'aborted-rid'))
    await dialer.encrypt(request('live', 'awaited-rid', 1))
    await dialer.encrypt(request('ended', 'ended-rid'))
    await dialer.encrypt(request('retired', 'retired-rid'))
    await dialer.encrypt(request('live', 'reused-rid', 2))
    const givenUp = [
      await bobSeal(reply('live', 'aborted-rid')),
      await bobSeal(reply('ended', 'ended-rid')),
      await bobSeal(endFrame('ended', 2)),
      await bobSeal(reply('retired', 'retired-rid')),
    ]
    const unknownReply = await bobSeal(reply('live', 'unknown-rid'))
    const unknownEnd = await bobSeal(endFrame('unknown', 0))
    const peerRequest = await bobSeal(request('ended', 'ended-rid'))
    const reusedReply = reply('live', 'reused-rid')
    const sealedReused = await bobSeal(reusedReply)
    const awaitedReply = reply('live', 'awaited-rid')
    const sealedAwaited = await bobSeal(awaitedReply)
    await dialer.encrypt(abort('live', 'aborted-rid'))
    await dialer.encrypt(abort('live', 'reused-rid'))
    await dialer.encrypt(request('live', 'reused-rid', 3))
    await dialer.encrypt(endFrame('ended', 1))
    dialer.retireSession('retired')
    await registry.applyCommits(groupID, [await buildRealCommit(group)])

    for (const frame of givenUp) {
      await expect(dialer.decrypt(frame)).rejects.toMatchObject({
        name: RetiredFrameError.name,
        reason: 'FRAME_RETIRED',
      })
    }
    expect(registry.failures).toEqual([])
    expect(await dialer.decrypt(sealedReused)).toEqual(reusedReply)
    expect(await dialer.decrypt(sealedAwaited)).toEqual(awaitedReply)
    for (const frame of [unknownReply, unknownEnd, peerRequest]) {
      await expect(dialer.decrypt(frame)).rejects.toThrow(STALE)
    }
    expect(registry.failures).toHaveLength(3)
    await expect(dialer.decrypt(givenUp[0] as Uint8Array)).rejects.toBeInstanceOf(
      DuplicateFrameError,
    )
  })

  test('a replacement dialer recognises frames for a session its predecessor ended', async () => {
    const { group, bob, registry, dialer, bobSeal } = await aliceDialer('replaced-dialer')
    const groupID = group.committer.handle.groupID
    await dialer.encrypt(
      messageFrame({
        sessionID: 'replaced',
        seq: 0,
        payload: { typ: 'request', rid: 'late-rid', prc: 'records/sync' },
      }),
    )
    const reply = await bobSeal(
      messageFrame({
        sessionID: 'replaced',
        seq: 0,
        payload: { typ: 'result', rid: 'late-rid', val: {} },
      }),
    )
    dialer.retireSession('replaced')
    dialer.clear()
    await registry.applyCommits(groupID, [await buildRealCommit(group)])
    const replacement = new MLSEncryptor({
      registry,
      groupID,
      peerDID: bob.identity.id,
      role: 'dialer',
    })
    await expect(replacement.decrypt(reply)).rejects.toBeInstanceOf(RetiredFrameError)
  })

  test('aborted, ended, failed, and disposed dialer requests reject late old-epoch replies', async () => {
    const { group, alice, registry, dialer, bobSeal } = await aliceDialer('cleared-replies')
    const groupID = group.committer.handle.groupID
    const request = (sessionID: string, rid: string) =>
      messageFrame({ sessionID, seq: 0, payload: { typ: 'channel', rid, prc: 'test/channel' } })
    const reply = (sessionID: string, rid: string) =>
      messageFrame({ sessionID, seq: 1, payload: { typ: 'receive', rid, val: 'late' } })
    const publishFailure = new Error('hub publish failed')
    const failingHub = dialer.trackPublish(new FailingHub(publishFailure))
    const publish = (ciphertext: Uint8Array) =>
      failingHub.publish({
        senderDID: alice.identity.id,
        topicID: 'topic',
        payload: encodeEnvelope({ v: 1, groupID, ciphertext: toB64(ciphertext) }),
      })

    expect((await dialer.encrypt(request('aborted', 'abort-rid'))).length).toBeGreaterThan(0)
    await dialer.encrypt(
      messageFrame({ sessionID: 'aborted', seq: 1, payload: { typ: 'abort', rid: 'abort-rid' } }),
    )
    await dialer.encrypt(request('ended', 'end-rid'))
    await dialer.encrypt(endFrame('ended', 1))
    await dialer.encrypt(request('remote-ended', 'remote-end-rid'))
    const remoteEnd = endFrame('remote-ended', 1)
    expect(await dialer.decrypt(await bobSeal(remoteEnd))).toEqual(remoteEnd)
    await dialer.encrypt(request('late-ended', 'late-end-rid'))
    const lateEnd = await bobSeal(endFrame('late-ended', 1))
    const lateEndedReply = await bobSeal(reply('late-ended', 'late-end-rid'))
    const completedCiphertext = await dialer.encrypt(request('completed', 'reused-rid'))
    const completedResult = messageFrame({
      sessionID: 'completed',
      seq: 1,
      payload: {
        typ: 'result',
        rid: 'reused-rid',
        val: 'first',
      },
    })
    expect(await dialer.decrypt(await bobSeal(completedResult))).toEqual(completedResult)
    await dialer.encrypt(request('completed', 'reused-rid'))
    const reusedReply = await bobSeal(reply('completed', 'reused-rid'))
    const failedCiphertext = await dialer.encrypt(request('failed', 'failed-rid'))
    await expect(publish(failedCiphertext)).rejects.toBe(publishFailure)
    const abortedReply = await bobSeal(reply('aborted', 'abort-rid'))
    const endedReply = await bobSeal(reply('ended', 'end-rid'))
    const remoteEndedReply = await bobSeal(reply('remote-ended', 'remote-end-rid'))
    const failedReply = await bobSeal(reply('failed', 'failed-rid'))
    await registry.applyCommits(groupID, [await buildRealCommit(group)])

    await expect(dialer.decrypt(lateEnd)).rejects.toThrow(STALE)
    await expect(dialer.decrypt(lateEndedReply)).rejects.toThrow(STALE)
    await expect(publish(completedCiphertext)).rejects.toBe(publishFailure)
    expect(await dialer.decrypt(reusedReply)).toEqual(reply('completed', 'reused-rid'))
    await expect(dialer.decrypt(abortedReply)).rejects.toBeInstanceOf(RetiredFrameError)
    await expect(dialer.decrypt(endedReply)).rejects.toBeInstanceOf(RetiredFrameError)
    await expect(dialer.decrypt(remoteEndedReply)).rejects.toThrow(STALE)
    await expect(dialer.decrypt(failedReply)).rejects.toThrow(STALE)

    await dialer.encrypt(request('disposed', 'disposed-rid'))
    const disposedReply = await bobSeal(reply('disposed', 'disposed-rid'))
    dialer.clear()
    await expect(dialer.decrypt(disposedReply)).rejects.toThrow(STALE)
  })

  test('a removal observed before re-admission clears old dialer requests', async () => {
    const { group, bob, registry, dialer, bobSeal } = await aliceDialer('removal-observation')
    const groupID = group.committer.handle.groupID
    const dispose = vi.fn(async () => {})
    const unwatch = dialer.watchPeerRemoval(dispose)
    await dialer.encrypt(
      messageFrame({
        sessionID: 'removed-dialer',
        seq: 0,
        payload: {
          typ: 'request',
          rid: 'pending-rid',
          prc: 'records/sync',
        },
      }),
    )
    await registry.applyCommits(groupID, [await buildRealCommit(group, { removes: 1 })])
    expect(dispose).toHaveBeenCalledOnce()
    await registry.applyCommits(groupID, [await readmit(group, bob)])
    const reply = await bobSeal(
      messageFrame({
        sessionID: 'removed-dialer',
        seq: 1,
        payload: { typ: 'result', rid: 'pending-rid', val: {} },
      }),
    )
    await registry.applyCommits(groupID, [await buildRealCommit(group)])
    await expect(dialer.decrypt(reply)).rejects.toThrow(STALE)
    expect(dispose).toHaveBeenCalledOnce()
    unwatch()
  })

  test('an unavailable epoch roster clears old dialer requests', async () => {
    const state = await rotatedDialerWithEpochEvents()
    state.notify(state.startEpoch + 1)
    await expect(state.dialer.decrypt(state.reply)).rejects.toThrow(STALE)
    expect(state.dispose).toHaveBeenCalledOnce()
    state.unwatch()
  })

  test('a throwing epoch membership check clears old dialer requests', async () => {
    const state = await rotatedDialerWithEpochEvents()
    const members = {
      has: () => {
        throw new Error('membership lookup failed')
      },
    } as unknown as ReadonlySet<string>
    state.notify(state.startEpoch + 1, members)
    await expect(state.dialer.decrypt(state.reply)).rejects.toThrow(STALE)
    expect(state.dispose).toHaveBeenCalledOnce()
    state.unwatch()
  })

  test('an epoch jump clears old dialer requests', async () => {
    const { group, bob, registry, dialer, bobSeal } = await aliceDialer('epoch-jump')
    const groupID = group.committer.handle.groupID
    const dispose = vi.fn(async () => {})
    const unwatch = dialer.watchPeerRemoval(dispose)
    await dialer.encrypt(
      messageFrame({
        sessionID: 'jumped',
        seq: 0,
        payload: { typ: 'request', rid: 'pending-rid', prc: 'records/sync' },
      }),
    )
    const first = await buildRealCommit(group)
    const second = await buildRealCommit(group)
    await bob.handle.processMessage({ message: first })
    const reply = await bobSeal(
      messageFrame({
        sessionID: 'jumped',
        seq: 1,
        payload: { typ: 'result', rid: 'pending-rid', val: {} },
      }),
    )
    await registry.applyCommits(groupID, [first, second])
    expect(dispose).toHaveBeenCalledOnce()
    await expect(dialer.decrypt(reply)).rejects.toThrow(STALE)
    unwatch()
  })

  test('the next epoch naming the peer keeps the encryptor open', async () => {
    const { group, registry, dialer, bobSeal } = await aliceDialer('epoch-step')
    const groupID = group.committer.handle.groupID
    const dispose = vi.fn(async () => {})
    const unwatch = dialer.watchPeerRemoval(dispose)
    await dialer.encrypt(
      messageFrame({
        sessionID: 'stepped',
        seq: 0,
        payload: { typ: 'request', rid: 'pending-rid', prc: 'records/sync' },
      }),
    )
    const reply = messageFrame({
      sessionID: 'stepped',
      seq: 1,
      payload: { typ: 'result', rid: 'pending-rid', val: {} },
    })
    const sealed = await bobSeal(reply)
    await registry.applyCommits(groupID, [await buildRealCommit(group)])
    expect(await dialer.decrypt(sealed)).toEqual(reply)
    expect(dispose).not.toHaveBeenCalled()
    unwatch()
  })

  test('listener rejects old-epoch frames after an established request', async () => {
    const { group, alice, bob } = await encryptorGroup('rotating-listener')
    const groupID = group.committer.handle.groupID
    const registry = new EncryptorTestRegistry()
    registry.track(alice.handle)
    const listener = new MLSEncryptor({
      registry,
      groupID,
      peerDID: bob.identity.id,
      role: 'listener',
    })
    const request = messageFrame({
      sessionID: 'channel-session',
      seq: 0,
      payload: {
        typ: 'channel',
        rid: 'channel-rid',
        prc: 'test/channel',
      },
    })
    expect(await listener.decrypt(await bob.handle.encrypt({ plaintext: request }))).toEqual(
      request,
    )
    const oldFrames = [
      await bob.handle.encrypt({
        plaintext: messageFrame({
          sessionID: 'channel-session',
          seq: 1,
          payload: {
            typ: 'send',
            rid: 'channel-rid',
            val: 'late',
          },
        }),
      }),
      await bob.handle.encrypt({ plaintext: endFrame('channel-session', 2) }),
      await bob.handle.encrypt({
        plaintext: messageFrame({
          sessionID: 'new-session',
          seq: 0,
          payload: {
            typ: 'request',
            rid: 'new-rid',
            prc: 'records/sync',
          },
        }),
      }),
    ]
    await registry.applyCommits(groupID, [await buildRealCommit(group)])
    for (const frame of oldFrames) {
      expect(readMessageEpoch(frame)).toBeLessThan(alice.handle.epoch)
      await expect(listener.decrypt(frame)).rejects.toThrow(STALE)
    }
  })

  test('a future-epoch frame is refused until its commit is applied, then opens', async () => {
    const { group, bob, registry, dialer, bobSeal } = await aliceDialer('future-epoch')
    const groupID = group.committer.handle.groupID
    await dialer.encrypt(
      messageFrame({
        sessionID: 'ending',
        seq: 0,
        payload: { typ: 'request', rid: 'pending-rid', prc: 'records/sync' },
      }),
    )
    const commit = await buildRealCommit(group)
    await bob.handle.processMessage({ message: commit })
    const end = endFrame('ending', 1)
    const sealed = await bobSeal(end)
    const refused = await dialer.decrypt(sealed).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(Error)
    expect(refused).not.toBeInstanceOf(DuplicateFrameError)
    expect(registry.failures.at(-1)).toMatchObject({
      groupID,
      epoch: (registry.groupEpoch(groupID) ?? 0) + 1,
    })
    await registry.applyCommits(groupID, [commit])
    expect(await dialer.decrypt(sealed)).toEqual(end)
  })
})

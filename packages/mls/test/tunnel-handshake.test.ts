import type { CryptoProvider } from '@kokuin/crypto'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { sha256 } from '@noble/hashes/sha2.js'
import { defer } from '@sozai/async'
import { concatBytes } from '@sozai/bytes'
import { fromUTF } from '@sozai/codec'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { nativeContext, nativeState } from '../src/engine/native-state.js'
import { signTunnelStatement } from '../src/engine/tunnel.js'
import { XWING_KEM } from '../src/engine/xwing.js'
import { LeafBindingError } from '../src/errors.js'
import {
  engineContextFor,
  engineStateFor,
  type GroupHandle,
  mutexFor,
} from '../src/group-handle.js'
import { removeMember } from '../src/group-membership.js'
import * as lifecycle from '../src/lifecycle.js'
import { TunnelCipher } from '../src/tunnel-cipher.js'
import {
  decodeSealedMessage,
  decodeSignedStatement,
  encodeSignedStatement,
  type TunnelAcceptStatement,
  type TunnelOpenStatement,
  type TunnelStatement,
  tunnelSigningInput,
} from '../src/tunnel-encoding.js'
import {
  assertTunnelBinding,
  checkTunnelPeer,
  readTunnelEpoch,
  type TunnelEpoch,
  tunnelEpochState,
} from '../src/tunnel-epoch.js'
import {
  TunnelDisposedError,
  TunnelEpochChangedError,
  TunnelMessageError,
} from '../src/tunnel-errors.js'
import {
  openTunnel,
  readTunnelOpen,
  type TunnelAnswer,
  type TunnelOpening,
  type TunnelOpenRequest,
  type TunnelSession,
} from '../src/tunnel-handshake.js'
import { sealTunnelMessage, unsealTunnelMessage } from '../src/tunnel-keys.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { delegatedMember } from './fixtures/delegated-member.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { belowGateWelcome, pipelineGroup } from './fixtures/lifecycle-pipeline.js'
import { nativeXWingCrypto } from './fixtures/native-xwing.js'
import { addTestMember, commitEmpty, testTrio } from './fixtures/tunnel-group.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const text = (value: string) => fromUTF(value)
const PROTOCOL = 'test/protocol'

type Side = { group: GroupHandle; epoch: TunnelEpoch }

async function side(group: GroupHandle): Promise<Side> {
  return { group, epoch: await readTunnelEpoch({ group }) }
}

async function sides(options: Parameters<typeof testTrio>[0] = {}) {
  const trio = await testTrio(options)
  return {
    alice: await side(trio.alice),
    bob: await side(trio.bob),
    carol: await side(trio.carol),
  }
}

function open(from: Side, to: Side): Promise<TunnelOpening> {
  return openTunnel({ ...from, peerDID: to.group.credential.id, protocol: PROTOCOL })
}

type ReadParams = { at: Side; from: Side; message: Uint8Array }

function read({ at, from, message }: ReadParams): Promise<TunnelOpenRequest> {
  return readTunnelOpen({ ...at, message, senderDID: from.group.credential.id })
}

async function verified(params: ReadParams): Promise<TunnelOpenRequest> {
  const request = await read(params)
  await request.verify()
  return request
}

function acceptedSession(answer: TunnelAnswer): TunnelSession {
  if (answer.kind !== 'accept') throw new Error('Expected an accepted opening')
  return answer.session
}

async function handshake(from: Side, to: Side) {
  const opening = await open(from, to)
  const request = await verified({ at: to, from, message: opening.message })
  const accepted = await request.accept()
  const session = acceptedSession(await opening.readAnswer(accepted.message))
  return { opening, request, accepted, opener: session, acceptor: accepted.session }
}

function expectConnected(opener: TunnelSession, acceptor: TunnelSession): void {
  expect(opener.sendTopicID).toBe(acceptor.receiveTopicID)
  expect(opener.receiveTopicID).toBe(acceptor.sendTopicID)
  expect(opener.sendTopicID).not.toBe(opener.receiveTopicID)
  expect(acceptor.open(opener.seal(text('ping')).frame)).toEqual({
    number: 0,
    plaintext: text('ping'),
  })
  expect(opener.open(acceptor.seal(text('pong')).frame)).toEqual({
    number: 0,
    plaintext: text('pong'),
  })
}

async function expectRefusal(result: Promise<unknown>, detail: string): Promise<void> {
  const error = await result.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(TunnelMessageError)
  expect(error).toMatchObject({ detail })
}

type SealAsParams = {
  epoch: TunnelEpoch
  kind: 'open' | 'answer'
  topicID: string
  plaintext: Uint8Array
}

function sealAs({ epoch, kind, topicID, plaintext }: SealAsParams): Uint8Array {
  return sealTunnelMessage({
    kind,
    topicID,
    plaintext,
    groupID: epoch.groupID,
    epoch: epoch.epoch,
    sealKey: tunnelEpochState(epoch).secrets.sealKey,
    nonce: crypto.getRandomValues(new Uint8Array(24)),
  })
}

type UnsealAsParams = Omit<SealAsParams, 'plaintext'> & { message: Uint8Array }

function unsealAs({ epoch, kind, topicID, message }: UnsealAsParams): Uint8Array {
  return unsealTunnelMessage({
    kind,
    topicID,
    groupID: epoch.groupID,
    epoch: epoch.epoch,
    sealKey: tunnelEpochState(epoch).secrets.sealKey,
    sealed: decodeSealedMessage(message),
  })
}

function signAs(group: GroupHandle, statement: TunnelStatement): Promise<Uint8Array> {
  return signTunnelStatement({
    state: engineStateFor(group),
    context: engineContextFor(group),
    statement,
  })
}

function openStatementOf(opening: TunnelOpening, epoch: TunnelEpoch): TunnelOpenStatement {
  const { statement } = decodeSignedStatement(
    unsealAs({ epoch, kind: 'open', topicID: opening.topicID, message: opening.message }),
  )
  if (statement.kind !== 'open') throw new Error('Expected an open statement')
  return statement
}

function acceptStatementOf(
  opening: TunnelOpening,
  answer: { epoch: TunnelEpoch; message: Uint8Array },
): TunnelAcceptStatement {
  const { statement } = decodeSignedStatement(
    unsealAs({ ...answer, kind: 'answer', topicID: opening.answerTopicID }),
  )
  if (statement.kind !== 'accept') throw new Error('Expected an accept statement')
  return statement
}

describe('handshake', () => {
  test('two members agree on topics and keys, in both roles', async () => {
    const { alice, bob } = await sides()
    for (const [from, to] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      const result = await handshake(from, to)
      expect(result.opening.topicID).toBe(to.epoch.incomingTopicID)
      expect(result.request.answerTopicID).toBe(result.opening.answerTopicID)
      expect(result.request.openDigest).toEqual(result.opening.openDigest)
      expect(result.request.protocol).toBe(PROTOCOL)
      expect(result.request.peer.did).toBe(from.group.credential.id)
      expect(result.opening.peer.did).toBe(to.group.credential.id)
      expect(result.opener.peer).toEqual(result.opening.peer)
      expect(result.acceptor.peer).toEqual(result.request.peer)
      expectConnected(result.opener, result.acceptor)
    }
  })

  test('a delegated leaf opens and accepts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    const { group } = await pipelineGroup()
    const added = await addTestMember({ author: group, member: await delegatedMember() })
    const alice = await side(added.newGroup)
    const bob = await side(added.joined)
    for (const [from, to] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      const { opener, acceptor } = await handshake(from, to)
      expectConnected(opener, acceptor)
    }
  })

  test('a controller member leaf opens and accepts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    const controller = await buildEpoch({ members: 1 })
    const [member] = controller.members
    if (member == null) throw new Error('Missing member')
    const { group } = await pipelineGroup({
      controllerLog: { chain: controller.log.chain, events: controller.log.events },
    })
    const added = await belowGateWelcome({
      group,
      identity: member.identity,
      binding: {
        id: controller.did,
        head: fixtureHead(controller.log.chain),
        member: { add: member.add, g: controller.head.gen },
        iat: 100,
      },
    })
    const alice = await side(added.author)
    const bob = await side(added.joined)
    for (const [from, to] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      const { opener, acceptor } = await handshake(from, to)
      expectConnected(opener, acceptor)
    }
  })

  test.each(['refused', 'busy', 'unsupported'] as const)('a refusal gives %s', async (reason) => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const message = await request.refuse(reason)
    await expect(opening.readAnswer(message)).resolves.toEqual({ kind: 'refuse', reason })
    await expect(opening.readAnswer(message)).rejects.toThrow('already has an answer')
  })

  test('every opening has its own digest, topics and keys', async () => {
    const { alice, bob } = await sides()
    const first = await handshake(alice, bob)
    const second = await handshake(alice, bob)
    expect(first.opening.openDigest).not.toEqual(second.opening.openDigest)
    expect(first.opening.answerTopicID).not.toBe(second.opening.answerTopicID)
    expect(first.opener.sendTopicID).not.toBe(second.opener.sendTopicID)
    expect(second.acceptor.open(first.opener.seal(text('x')).frame)).toBeNull()
  })

  test('gives the same results with a provider on either side, and calls it', async () => {
    const napi = createNapiCrypto()
    const aliceCrypto = {
      ...nativeXWingCrypto(),
      sign: vi.fn(napi.sign),
      verify: vi.fn(napi.verify),
    }
    const { alice, bob } = await sides({ aliceCrypto })
    for (const spy of [aliceCrypto.sign, aliceCrypto.verify]) spy.mockClear()
    aliceCrypto.xwingDeriveKeyPair.mockClear()
    aliceCrypto.xwingEncapsulate.mockClear()
    aliceCrypto.xwingDecapsulate.mockClear()
    const outgoing = await handshake(alice, bob)
    expectConnected(outgoing.opener, outgoing.acceptor)
    expect(aliceCrypto.sign).toHaveBeenCalledTimes(1)
    expect(aliceCrypto.verify).toHaveBeenCalledTimes(1)
    expect(aliceCrypto.xwingDeriveKeyPair).toHaveBeenCalledTimes(1)
    expect(aliceCrypto.xwingDecapsulate).toHaveBeenCalledTimes(1)
    const incoming = await handshake(bob, alice)
    expectConnected(incoming.opener, incoming.acceptor)
    expect(aliceCrypto.xwingEncapsulate).toHaveBeenCalledTimes(1)
  })

  test('works with the native provider', async () => {
    const provider: CryptoProvider = createNapiCrypto()
    const { alice, bob } = await sides({ aliceCrypto: provider, bobCrypto: provider })
    const { opener, acceptor } = await handshake(alice, bob)
    expectConnected(opener, acceptor)
  })
})

describe('opening checks', () => {
  test('refuses a peer that is no other member, and an invalid protocol', async () => {
    const { alice, bob } = await sides()
    await expectRefusal(open(alice, alice), 'recipient')
    const stranger = await randomIdentity()
    await expectRefusal(
      openTunnel({ ...alice, peerDID: stranger.id, protocol: PROTOCOL }),
      'recipient',
    )
    await expectRefusal(
      openTunnel({ ...alice, peerDID: 'did:peer:4broken:', protocol: PROTOCOL }),
      'recipient',
    )
    const peerDID = bob.group.credential.id
    for (const protocol of ['', 'a'.repeat(257), '\ud800'])
      await expectRefusal(openTunnel({ ...alice, peerDID, protocol }), 'format')
  })

  test('refuses an opening read at another place', async () => {
    const { alice, bob, carol } = await sides()
    const { message } = await open(alice, bob)
    await expectRefusal(read({ at: carol, from: alice, message }), 'seal')
    await expectRefusal(read({ at: bob, from: carol, message }), 'sender')
    await expectRefusal(
      readTunnelOpen({ ...bob, message, senderDID: 'did:peer:4broken:' }),
      'sender',
    )
    await expectRefusal(read({ at: bob, from: alice, message: message.with(8, 99) }), 'epoch')
    await expectRefusal(read({ at: bob, from: alice, message: message.with(0, 2) }), 'format')
    await expectRefusal(
      read({ at: bob, from: alice, message: new Uint8Array(32 * 1024 + 1) }),
      'size',
    )
    for (const index of [9, 32, 33, message.length - 1])
      await expectRefusal(
        read({
          at: bob,
          from: alice,
          message: message.with(index, (message[index] ?? 0) ^ 1),
        }),
        'seal',
      )
  })

  test('names the first check that a changed field fails', async () => {
    const { alice, bob, carol } = await sides()
    const opening = await open(alice, bob)
    const statement = openStatementOf(opening, bob.epoch)
    const stranger = (await randomIdentity()).id
    const bobDID = bob.group.credential.id
    const carolDID = carol.group.credential.id
    const cases: Array<[Partial<TunnelOpenStatement>, string]> = [
      [{ groupID: 'other' }, 'mismatch'],
      [{ epoch: statement.epoch + 1n }, 'epoch'],
      [{ openerDID: carolDID }, 'sender'],
      [{ openerDID: bobDID, acceptorDID: statement.openerDID }, 'sender'],
      [{ acceptorDID: carolDID }, 'recipient'],
      [{ acceptorDID: stranger }, 'recipient'],
    ]
    for (const [change, detail] of cases) {
      const plaintext = await signAs(alice.group, { ...statement, ...change })
      const message = sealAs({
        epoch: bob.epoch,
        kind: 'open',
        topicID: opening.topicID,
        plaintext,
      })
      await expectRefusal(read({ at: bob, from: alice, message }), detail)
    }
    for (const senderDID of [bobDID, stranger]) {
      const plaintext = await signAs(alice.group, { ...statement, openerDID: senderDID })
      const message = sealAs({
        epoch: bob.epoch,
        kind: 'open',
        topicID: opening.topicID,
        plaintext,
      })
      await expectRefusal(readTunnelOpen({ ...bob, message, senderDID }), 'sender')
    }
  })

  test('a changed field under the old signature never verifies', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const place = { epoch: bob.epoch, kind: 'open' as const, topicID: opening.topicID }
    const plaintext = unsealAs({ ...place, message: opening.message })
    const { statement, signature } = decodeSignedStatement(plaintext)
    if (statement.kind !== 'open') throw new Error('Expected an open statement')
    const flipped = (bytes: Uint8Array) => bytes.with(0, (bytes[0] ?? 0) ^ 1)
    for (const signed of [
      { statement: { ...statement, protocol: 'test/other' }, signature },
      { statement: { ...statement, random: flipped(statement.random) }, signature },
      { statement: { ...statement, publicKey: flipped(statement.publicKey) }, signature },
      { statement, signature: flipped(signature) },
    ]) {
      const changed = encodeSignedStatement(signed)
      const message = sealAs({ ...place, plaintext: changed })
      const request = await read({ at: bob, from: alice, message })
      await expectRefusal(request.verify(), 'signature')
      await expect(request.accept()).rejects.toThrow('not verified')
      await expect(request.refuse('busy')).rejects.toThrow('not verified')
    }
  })

  test('a statement signed by another member never verifies', async () => {
    const { alice, bob, carol } = await sides()
    const opening = await open(alice, bob)
    const statement = openStatementOf(opening, bob.epoch)
    const message = sealAs({
      epoch: bob.epoch,
      kind: 'open',
      topicID: opening.topicID,
      plaintext: await signAs(carol.group, statement),
    })
    const request = await read({ at: bob, from: alice, message })
    await expectRefusal(request.verify(), 'signature')
  })

  test('an answer statement is no opening', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const plaintext = await signAs(alice.group, {
      kind: 'refuse',
      groupID: bob.epoch.groupID,
      epoch: bob.epoch.epoch,
      acceptorDID: alice.group.credential.id,
      openerDID: bob.group.credential.id,
      openDigest: new Uint8Array(32),
      reason: 'busy',
    })
    const message = sealAs({ epoch: bob.epoch, kind: 'open', topicID: opening.topicID, plaintext })
    await expectRefusal(read({ at: bob, from: alice, message }), 'format')
  })

  test('a malformed public key fails as a KEM error, and leaves no answer', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const statement = openStatementOf(opening, bob.epoch)
    const message = sealAs({
      epoch: bob.epoch,
      kind: 'open',
      topicID: opening.topicID,
      plaintext: await signAs(alice.group, {
        ...statement,
        publicKey: new Uint8Array(1216).fill(0xff),
      }),
    })
    const request = await verified({ at: bob, from: alice, message })
    await expectRefusal(request.accept(), 'kem')
    await expect(request.refuse('unsupported')).resolves.toBeInstanceOf(Uint8Array)
  })

  test('truncated and random openings never open', async () => {
    const { alice, bob } = await sides()
    const { message } = await open(alice, bob)
    for (let length = 0; length < message.length; length++) {
      await expect(
        read({ at: bob, from: alice, message: message.subarray(0, length) }),
      ).rejects.toBeInstanceOf(TunnelMessageError)
    }
    const header = message.slice(0, 9)
    for (let length = 0; length < 256; length++) {
      const random = crypto.getRandomValues(new Uint8Array(length))
      await expect(read({ at: bob, from: alice, message: random })).rejects.toBeInstanceOf(
        TunnelMessageError,
      )
      if (length < 9) continue
      random.set(header)
      await expect(read({ at: bob, from: alice, message: random })).rejects.toBeInstanceOf(
        TunnelMessageError,
      )
    }
  })
})

describe('one answer', () => {
  test('a request gives one answer, and verify can repeat', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await read({ at: bob, from: alice, message: opening.message })
    await expect(request.accept()).rejects.toThrow('not verified')
    await request.verify()
    await request.verify()
    const pending = request.accept()
    await expect(request.refuse('busy')).rejects.toThrow('already has an answer')
    await pending
    await expect(request.accept()).rejects.toThrow('already has an answer')
    await request.verify()
  })

  test('concurrent valid answers give one session', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message } = await request.accept()
    const results = await Promise.allSettled([
      opening.readAnswer(message),
      opening.readAnswer(message),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  })

  test('an answer for another opening is refused, and the opening stays usable', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const other = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message, session } = await request.accept()
    await expectRefusal(other.readAnswer(message), 'seal')
    const moved = sealAs({
      epoch: alice.epoch,
      kind: 'answer',
      topicID: other.answerTopicID,
      plaintext: unsealAs({
        epoch: alice.epoch,
        kind: 'answer',
        topicID: opening.answerTopicID,
        message,
      }),
    })
    await expectRefusal(other.readAnswer(moved), 'mismatch')
    expectConnected(acceptedSession(await opening.readAnswer(message)), session)
  })

  test('names the first check that a changed answer fails', async () => {
    const { alice, bob, carol } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message, session } = await request.accept()
    const statement = acceptStatementOf(opening, { epoch: alice.epoch, message })
    const place = {
      epoch: alice.epoch,
      kind: 'answer' as const,
      topicID: opening.answerTopicID,
    }
    const cases: Array<[Partial<TunnelAcceptStatement>, string]> = [
      [{ groupID: 'other' }, 'mismatch'],
      [{ epoch: statement.epoch + 1n }, 'epoch'],
      [{ acceptorDID: carol.group.credential.id }, 'sender'],
      [{ openerDID: carol.group.credential.id }, 'recipient'],
      [{ openDigest: new Uint8Array(32) }, 'mismatch'],
    ]
    for (const [change, detail] of cases) {
      const plaintext = await signAs(bob.group, { ...statement, ...change })
      await expectRefusal(opening.readAnswer(sealAs({ ...place, plaintext })), detail)
    }
    const byCarol = await signAs(carol.group, statement)
    await expectRefusal(opening.readAnswer(sealAs({ ...place, plaintext: byCarol })), 'signature')
    const plaintext = unsealAs({ ...place, message })
    for (const index of [plaintext.length - 1, plaintext.length - 64 - 4 - 1]) {
      const changed = plaintext.with(index, (plaintext[index] ?? 0) ^ 1)
      await expectRefusal(opening.readAnswer(sealAs({ ...place, plaintext: changed })), 'signature')
    }
    const asOpen = unsealAs({
      epoch: alice.epoch,
      kind: 'open',
      topicID: opening.topicID,
      message: opening.message,
    })
    await expectRefusal(opening.readAnswer(sealAs({ ...place, plaintext: asOpen })), 'format')
    await expectRefusal(opening.readAnswer(sealAs({ ...place, kind: 'open', plaintext })), 'seal')
    await expectRefusal(opening.readAnswer(message.with(8, 99)), 'epoch')
    await expectRefusal(opening.readAnswer(new Uint8Array(32 * 1024 + 1)), 'size')
    for (let length = 0; length < message.length; length++)
      await expect(opening.readAnswer(message.subarray(0, length))).rejects.toBeInstanceOf(
        TunnelMessageError,
      )
    expectConnected(acceptedSession(await opening.readAnswer(message)), session)
  })
})

describe('epoch changes', () => {
  test('an answer is read after a later commit', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message, session } = await request.accept()
    const { commitMessage } = await commitEmpty(bob.group)
    await alice.group.processMessage({ message: commitMessage })
    expect(alice.group.epoch).toBe(alice.epoch.epoch + 1n)
    expectConnected(acceptedSession(await opening.readAnswer(message)), session)
  })

  test('an opening from an earlier epoch is refused', async () => {
    const { alice, bob } = await sides()
    const { message } = await open(alice, bob)
    const { commitMessage } = await commitEmpty(alice.group)
    await bob.group.processMessage({ message: commitMessage })
    await expect(read({ at: bob, from: alice, message })).rejects.toBeInstanceOf(
      TunnelEpochChangedError,
    )
    await expectRefusal(read({ at: await side(bob.group), from: alice, message }), 'epoch')
  })

  test('a handle of another group or branch does not fit the attempt', async () => {
    const { alice, bob } = await sides()
    const other = await sides({ groupID: 'other-tunnel-group' })
    const signed = vi.spyOn(
      nativeContext(engineContextFor(other.alice.group)).cipherSuite.signature,
      'sign',
    )
    await expect(
      openTunnel({
        group: other.alice.group,
        epoch: alice.epoch,
        peerDID: other.bob.group.credential.id,
        protocol: PROTOCOL,
      }),
    ).rejects.toBeInstanceOf(TunnelEpochChangedError)
    expect(signed).not.toHaveBeenCalled()
    const left = await commitEmpty(alice.group)
    const right = await commitEmpty(alice.group)
    expect(left.newGroup.epoch).toBe(right.newGroup.epoch)
    await expect(
      openTunnel({
        group: right.newGroup,
        epoch: await readTunnelEpoch({ group: left.newGroup }),
        peerDID: bob.group.credential.id,
        protocol: PROTOCOL,
      }),
    ).rejects.toBeInstanceOf(TunnelEpochChangedError)
  })

  test('an attempt is bound to its epoch number and group ID', async () => {
    const { alice } = await sides()
    const { binding } = tunnelEpochState(alice.epoch)
    expect(() => assertTunnelBinding(alice.group, binding)).not.toThrow()
    for (const change of [{ epoch: binding.epoch + 1n }, { groupID: 'other' }])
      expect(() => assertTunnelBinding(alice.group, { ...binding, ...change })).toThrow(
        TunnelEpochChangedError,
      )
  })

  test('a commit that removed the peer is reported as an epoch change', async () => {
    const { alice, bob } = await sides()
    const leafIndex = alice.group.findMemberLeafIndex(bob.group.credential.id)
    if (leafIndex == null) throw new Error('Missing member')
    const { newGroup } = await removeMember({
      group: alice.group,
      identity: identityForGroup(alice.group),
      leafIndex,
    })
    await expect(open({ ...alice, group: newGroup }, bob)).rejects.toBeInstanceOf(
      TunnelEpochChangedError,
    )
  })

  test('a removed member has no tunnel epoch', async () => {
    const { alice, bob } = await sides()
    const leafIndex = alice.group.findMemberLeafIndex(bob.group.credential.id)
    if (leafIndex == null) throw new Error('Missing member')
    const { commitMessage } = await removeMember({
      group: alice.group,
      identity: identityForGroup(alice.group),
      leafIndex,
    })
    await bob.group.processMessage({ message: commitMessage })
    await expect(readTunnelEpoch({ group: bob.group })).rejects.toBeInstanceOf(
      TunnelEpochChangedError,
    )
    await expect(open(bob, alice)).rejects.toBeInstanceOf(TunnelEpochChangedError)
  })

  test('a commit that lands before the signature stops the opening unsigned', async () => {
    const { alice, bob } = await sides({ aliceCrypto: nativeXWingCrypto() })
    const { commitMessage } = await commitEmpty(bob.group)
    const reached = defer<void>()
    const release = defer<void>()
    const derive = XWING_KEM.publicKeyFromPrivate
    vi.spyOn(XWING_KEM, 'publicKeyFromPrivate').mockImplementation(async (...params) => {
      reached.resolve()
      await release.promise
      return await derive(...params)
    })
    const sign = vi.spyOn(
      nativeContext(engineContextFor(alice.group)).cipherSuite.signature,
      'sign',
    )
    const pending = open(alice, bob)
    await reached.promise
    await alice.group.processMessage({ message: commitMessage })
    release.resolve()
    await expect(pending).rejects.toBeInstanceOf(TunnelEpochChangedError)
    expect(sign).not.toHaveBeenCalled()
  })

  test('a commit that lands before an accept or refusal stops it unsigned', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { commitMessage } = await commitEmpty(alice.group)
    await bob.group.processMessage({ message: commitMessage })
    const sign = vi.spyOn(nativeContext(engineContextFor(bob.group)).cipherSuite.signature, 'sign')
    await expect(request.accept()).rejects.toBeInstanceOf(TunnelEpochChangedError)
    await expect(request.refuse('busy')).rejects.toBeInstanceOf(TunnelEpochChangedError)
    expect(sign).not.toHaveBeenCalled()
  })

  test('a commit waits for a running signature, and the message names the old epoch', async () => {
    const { alice, bob } = await sides()
    const { commitMessage } = await commitEmpty(bob.group)
    const reached = defer<void>()
    const release = defer<void>()
    const { signature } = nativeContext(engineContextFor(alice.group)).cipherSuite
    const original = signature.sign
    vi.spyOn(signature, 'sign').mockImplementationOnce(async (...params) => {
      reached.resolve()
      await release.promise
      return await original(...params)
    })
    const pending = open(alice, bob)
    await reached.promise
    const before = alice.group.epoch
    const committed = alice.group.processMessage({ message: commitMessage })
    await new Promise((resolve) => setImmediate(resolve))
    expect(alice.group.epoch).toBe(before)
    release.resolve()
    const { message } = await pending
    await committed
    expect(decodeSealedMessage(message).epoch).toBe(before)
    expect(alice.group.epoch).toBe(before + 1n)
    await expectRefusal(read({ at: await side(alice.group), from: bob, message }), 'epoch')
  })
})

function labelledContent(label: string, content: Uint8Array): Uint8Array {
  const vector = (bytes: Uint8Array) =>
    concatBytes([new Uint8Array([0x40 | (bytes.length >> 8), bytes.length & 0xff]), bytes])
  const name = text(`MLS 1.0 ${label}`)
  return concatBytes([new Uint8Array([name.length]), name, vector(content)])
}

describe('signatures', () => {
  test('a tunnel signature is no MLS signature, and the other way round', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const plaintext = unsealAs({
      epoch: bob.epoch,
      kind: 'open',
      topicID: opening.topicID,
      message: opening.message,
    })
    const { statement } = decodeSignedStatement(plaintext)
    const suite = nativeContext(engineContextFor(alice.group)).cipherSuite
    const publicKey = opening.peer.signatureKey
    const own = nativeState(engineStateFor(bob.group)).signaturePrivateKey
    const input = tunnelSigningInput(statement)
    const signed = await suite.signature.sign(own, input)
    await expect(suite.signature.verify(publicKey, input, signed)).resolves.toBe(true)
    for (const label of ['FramedContentTBS', 'LeafNodeTBS', 'KeyPackageTBS', 'GroupInfoTBS']) {
      const content = labelledContent(label, input)
      await expect(suite.signature.verify(publicKey, content, signed)).resolves.toBe(false)
      const labelled = await suite.signature.sign(own, content)
      await expect(suite.signature.verify(publicKey, content, labelled)).resolves.toBe(true)
      await expect(suite.signature.verify(publicKey, input, labelled)).resolves.toBe(false)
    }
  })
})

describe('peer status', () => {
  test('follows the current tree', async () => {
    const { alice, bob } = await sides()
    const { opener } = await handshake(alice, bob)
    const { peer } = opener
    await expect(checkTunnelPeer({ group: alice.group, peer })).resolves.toBe('current')
    const { commitMessage } = await commitEmpty(bob.group)
    await alice.group.processMessage({ message: commitMessage })
    await expect(checkTunnelPeer({ group: alice.group, peer })).resolves.toBe('current')
    for (const change of [
      { leafIndex: peer.leafIndex + 1 },
      { leafIndex: 99 },
      { did: alice.group.credential.id },
      { signatureKey: new Uint8Array(32) },
    ])
      await expect(
        checkTunnelPeer({ group: alice.group, peer: { ...peer, ...change } }),
      ).resolves.toBe('gone')
    const { newGroup } = await removeMember({
      group: alice.group,
      identity: identityForGroup(alice.group),
      leafIndex: peer.leafIndex,
    })
    await expect(checkTunnelPeer({ group: newGroup, peer })).resolves.toBe('gone')
  })

  test('a request is unverified while the lapse check itself fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    const { group } = await pipelineGroup()
    const added = await addTestMember({ author: group, member: await delegatedMember() })
    const alice = await side(added.newGroup)
    const bob = await side(added.joined)
    const { message } = await open(bob, alice)
    const tokens = vi.spyOn(alice.group, 'capabilityTokens', 'get').mockReturnValue(new Map())
    const request = await read({ at: alice, from: bob, message })
    const expectFailure = async () => {
      await expect(request.verify()).rejects.toBeInstanceOf(LeafBindingError)
      await expect(request.accept()).rejects.toThrow('not verified')
      await expect(request.refuse('busy')).rejects.toThrow('not verified')
    }
    await expectFailure()
    await expect(
      checkTunnelPeer({ group: alice.group, peer: request.peer }),
    ).rejects.toBeInstanceOf(LeafBindingError)
    tokens.mockRestore()
    await request.verify()
    vi.spyOn(alice.group, 'capabilityTokens', 'get').mockReturnValue(new Map())
    await expectFailure()
  })

  test('a lapsed peer can neither open nor accept', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    const { group } = await pipelineGroup()
    const withBob = await addTestMember({ author: group, member: await delegatedMember() })
    const alice = await side(withBob.newGroup)
    const bob = await side(withBob.joined)
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message } = await request.accept()
    await expect(checkTunnelPeer({ group: alice.group, peer: opening.peer })).resolves.toBe(
      'current',
    )
    vi.setSystemTime(660_000)
    const later = await delegatedMember(81, 650)
    const withCarol = await addTestMember({ author: withBob.joined, member: later })
    await alice.group.processMessage({ message: withCarol.commitMessage })
    await expect(checkTunnelPeer({ group: alice.group, peer: opening.peer })).resolves.toBe(
      'lapsed',
    )
    await expectRefusal(opening.readAnswer(message), 'lapsed')
    const lapsed = await side(withCarol.newGroup)
    const carol = await side(withCarol.joined)
    const late = await open(lapsed, carol)
    await expectRefusal(
      (await read({ at: carol, from: lapsed, message: late.message })).verify(),
      'lapsed',
    )
  })
})

const ZERO = new Uint8Array(32)

function captureKem(name: 'publicKeyFromPrivate' | 'encap' | 'decap') {
  const secrets: Array<Uint8Array> = []
  const reached = defer<void>()
  const release = defer<void>()
  if (name === 'publicKeyFromPrivate') {
    const original = XWING_KEM.publicKeyFromPrivate
    vi.spyOn(XWING_KEM, name).mockImplementation(async (privateKey, crypto) => {
      secrets.push(privateKey)
      reached.resolve()
      await release.promise
      return await original(privateKey, crypto)
    })
  } else if (name === 'encap') {
    const original = XWING_KEM.encap
    vi.spyOn(XWING_KEM, name).mockImplementation(async (params) => {
      reached.resolve()
      await release.promise
      const result = await original(params)
      secrets.push(result.sharedSecret)
      return result
    })
  } else {
    const original = XWING_KEM.decap
    vi.spyOn(XWING_KEM, name).mockImplementation(async (params) => {
      secrets.push(params.recipientPrivateKey)
      const sharedSecret = await original({
        ...params,
        recipientPrivateKey: params.recipientPrivateKey.slice(),
      })
      secrets.push(sharedSecret)
      reached.resolve()
      await release.promise
      return sharedSecret
    })
  }
  return { secrets, reached: reached.promise, release: () => release.resolve() }
}

function captureVerify(group: GroupHandle) {
  const reached = defer<void>()
  const release = defer<void>()
  const { signature } = nativeContext(engineContextFor(group)).cipherSuite
  const original = signature.verify
  vi.spyOn(signature, 'verify').mockImplementationOnce(async (...params) => {
    reached.resolve()
    await release.promise
    return await original(...params)
  })
  return { reached: reached.promise, release: () => release.resolve() }
}

describe('disposal', () => {
  test('an epoch overwrites its secrets and is no longer usable', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const { secrets } = tunnelEpochState(alice.epoch)
    alice.epoch.dispose()
    alice.epoch.dispose()
    for (const secret of Object.values(secrets)) expect(secret).toEqual(ZERO)
    await expect(open(alice, bob)).rejects.toBeInstanceOf(TunnelDisposedError)
    await expect(read({ at: alice, from: bob, message: opening.message })).rejects.toBeInstanceOf(
      TunnelDisposedError,
    )
    const request = await verified({ at: bob, from: alice, message: opening.message })
    bob.epoch.dispose()
    const { message, session } = await request.accept()
    expectConnected(acceptedSession(await opening.readAnswer(message)), session)
  })

  test('an epoch disposed during an opening leaves the opening working', async () => {
    const { alice, bob } = await sides()
    const kem = captureKem('publicKeyFromPrivate')
    const pending = open(alice, bob)
    await kem.reached
    alice.epoch.dispose()
    kem.release()
    const { message } = await pending
    await expect(read({ at: bob, from: alice, message })).resolves.toBeDefined()
  })

  test('a KEM failure has its own detail, keeps the cause and overwrites the one-time key', async () => {
    const { alice, bob } = await sides()
    const cause = new Error('No key pair')
    const keys: Array<Uint8Array> = []
    vi.spyOn(XWING_KEM, 'publicKeyFromPrivate').mockImplementationOnce(async (privateKey) => {
      keys.push(privateKey)
      throw cause
    })
    const failed = open(alice, bob)
    await expect(failed).rejects.toBeInstanceOf(TunnelMessageError)
    await expect(failed).rejects.toMatchObject({ detail: 'kem', cause })
    expect(keys).toEqual([ZERO])
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const encapsulation = new Error('No encapsulation')
    vi.spyOn(XWING_KEM, 'encap').mockRejectedValueOnce(encapsulation)
    await expect(request.accept()).rejects.toMatchObject({ detail: 'kem', cause: encapsulation })
    await expect(request.accept()).resolves.toBeDefined()
  })

  test('a failed opening overwrites its one-time key', async () => {
    const { alice, bob } = await sides()
    const kem = captureKem('publicKeyFromPrivate')
    kem.release()
    vi.spyOn(
      nativeContext(engineContextFor(alice.group)).cipherSuite.signature,
      'sign',
    ).mockRejectedValueOnce(new Error('No signature'))
    await expect(open(alice, bob)).rejects.toThrow('No signature')
    expect(kem.secrets).toEqual([ZERO])
  })

  test('an opening disposed during decapsulation overwrites every secret', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message } = await request.accept()
    const kem = captureKem('decap')
    const pending = opening.readAnswer(message)
    await kem.reached
    opening.dispose()
    opening.dispose()
    expect(kem.secrets[0]).toEqual(ZERO)
    expect(kem.secrets[1]).not.toEqual(ZERO)
    kem.release()
    await expect(pending).rejects.toBeInstanceOf(TunnelDisposedError)
    expect(kem.secrets).toEqual([ZERO, ZERO])
    await expect(opening.readAnswer(message)).rejects.toBeInstanceOf(TunnelDisposedError)
  })

  test('a read answer leaves no secret in the opening, and its session lives on', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message, session } = await request.accept()
    const kem = captureKem('decap')
    kem.release()
    const own = acceptedSession(await opening.readAnswer(message))
    expect(kem.secrets).toEqual([ZERO, ZERO])
    opening.dispose()
    request.dispose()
    expectConnected(own, session)
    own.dispose()
    expect(() => own.seal(text('x'))).toThrow(TunnelDisposedError)
    expect(session.seal(text('x')).number).toBe(1)
  })

  test('a failed answer read keeps the one-time key', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message, session } = await request.accept()
    const cause = new Error('No decapsulation')
    vi.spyOn(XWING_KEM, 'decap').mockRejectedValueOnce(cause)
    await expect(opening.readAnswer(message)).rejects.toMatchObject({ detail: 'kem', cause })
    expectConnected(acceptedSession(await opening.readAnswer(message)), session)
  })

  test('a request disposed during encapsulation signs nothing', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const sign = vi.spyOn(nativeContext(engineContextFor(bob.group)).cipherSuite.signature, 'sign')
    const kem = captureKem('encap')
    const pending = request.accept()
    await kem.reached
    request.dispose()
    kem.release()
    await expect(pending).rejects.toBeInstanceOf(TunnelDisposedError)
    expect(kem.secrets).toEqual([ZERO])
    expect(sign).not.toHaveBeenCalled()
    await expect(request.verify()).rejects.toBeInstanceOf(TunnelDisposedError)
    await expect(request.refuse('busy')).rejects.toBeInstanceOf(TunnelDisposedError)
  })

  test('an accept that cannot sign overwrites its secret, and can be tried again', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const kem = captureKem('encap')
    kem.release()
    vi.spyOn(
      nativeContext(engineContextFor(bob.group)).cipherSuite.signature,
      'sign',
    ).mockRejectedValueOnce(new Error('No signature'))
    await expect(request.accept()).rejects.toThrow('No signature')
    expect(kem.secrets).toEqual([ZERO])
    const { message, session } = await request.accept()
    expect(kem.secrets).toEqual([ZERO, ZERO])
    expectConnected(acceptedSession(await opening.readAnswer(message)), session)
  })

  test('a request disposed while it waits for the group signs nothing', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const sign = vi.spyOn(nativeContext(engineContextFor(bob.group)).cipherSuite.signature, 'sign')
    const release = defer<void>()
    const held = mutexFor(bob.group).run(() => release.promise)
    const pending = request.refuse('busy')
    request.dispose()
    release.resolve()
    await held
    await expect(pending).rejects.toBeInstanceOf(TunnelDisposedError)
    expect(sign).not.toHaveBeenCalled()
  })

  test.each(['accept', 'refuse'] as const)(
    'a request disposed as its %s ends gives no answer and leaves no session',
    async (kind) => {
      const { alice, bob } = await sides()
      const opening = await open(alice, bob)
      const request = await verified({ at: bob, from: alice, message: opening.message })
      const { rng } = nativeContext(engineContextFor(bob.group)).cipherSuite
      const original = rng.randomBytes
      const nonces: Array<number> = []
      vi.spyOn(rng, 'randomBytes').mockImplementation((length) => {
        if (length === 24) {
          nonces.push(length)
          queueMicrotask(() => request.dispose())
        }
        return original(length)
      })
      const disposed = vi.spyOn(TunnelCipher.prototype, 'dispose')
      const pending = kind === 'accept' ? request.accept() : request.refuse('busy')
      await expect(pending).rejects.toBeInstanceOf(TunnelDisposedError)
      expect(nonces).toHaveLength(1)
      expect(disposed).toHaveBeenCalledTimes(kind === 'accept' ? 1 : 0)
    },
  )

  test('a request disposed while a signature is checked stays unverified', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await read({ at: bob, from: alice, message: opening.message })
    const check = captureVerify(bob.group)
    const lapse = vi.spyOn(lifecycle, 'isLapsed')
    const pending = request.verify()
    await check.reached
    request.dispose()
    check.release()
    await expect(pending).rejects.toBeInstanceOf(TunnelDisposedError)
    expect(lapse).not.toHaveBeenCalled()
    await expect(request.accept()).rejects.toBeInstanceOf(TunnelDisposedError)
  })

  test('an opening disposed while a signature is checked gives no session', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { message } = await request.accept()
    const check = captureVerify(alice.group)
    const lapse = vi.spyOn(lifecycle, 'isLapsed')
    const decap = vi.spyOn(XWING_KEM, 'decap')
    const pending = opening.readAnswer(message)
    await check.reached
    opening.dispose()
    check.release()
    await expect(pending).rejects.toBeInstanceOf(TunnelDisposedError)
    expect(lapse).not.toHaveBeenCalled()
    expect(decap).not.toHaveBeenCalled()
  })

  test('a KEM that fails after disposal reports the disposal', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const accepted = await request.accept()
    const second = await verified({ at: bob, from: alice, message: opening.message })
    vi.spyOn(XWING_KEM, 'encap').mockImplementationOnce(async () => {
      second.dispose()
      throw new Error('No encapsulation')
    })
    await expect(second.accept()).rejects.toBeInstanceOf(TunnelDisposedError)
    vi.spyOn(XWING_KEM, 'decap').mockImplementationOnce(async () => {
      opening.dispose()
      throw new Error('No decapsulation')
    })
    await expect(opening.readAnswer(accepted.message)).rejects.toBeInstanceOf(TunnelDisposedError)
  })

  test('a request disposed during its signature gives no answer', async () => {
    const { alice, bob } = await sides()
    const opening = await open(alice, bob)
    const request = await verified({ at: bob, from: alice, message: opening.message })
    const { signature } = nativeContext(engineContextFor(bob.group)).cipherSuite
    const original = signature.sign
    vi.spyOn(signature, 'sign').mockImplementationOnce(async (...params) => {
      request.dispose()
      return await original(...params)
    })
    await expect(request.refuse('busy')).rejects.toBeInstanceOf(TunnelDisposedError)
  })
})

test('the digest covers the whole signed message', async () => {
  const { alice, bob } = await sides()
  const opening = await open(alice, bob)
  const plaintext = unsealAs({
    epoch: bob.epoch,
    kind: 'open',
    topicID: opening.topicID,
    message: opening.message,
  })
  expect(opening.openDigest).toEqual(sha256(plaintext))
})

import { sha256 } from '@noble/hashes/sha2.js'
import { equalBytes } from '@sozai/bytes'

import type { TokenSet } from './capability-tokens.js'
import { engineRandomBytes, signTunnelStatement, verifyTunnelStatement } from './engine/tunnel.js'
import { XWING_KEM } from './engine/xwing.js'
import { XWING_SEED_LENGTH } from './engine/xwing-params.js'
import { engineContextFor, engineStateFor, type GroupHandle, mutexFor } from './group-handle.js'
import { isLapsed } from './lifecycle.js'
import { type OpenedTunnelFrame, type SealedTunnelFrame, TunnelCipher } from './tunnel-cipher.js'
import {
  assertTunnelProtocol,
  canonicalDID,
  decodeSealedMessage,
  decodeSignedStatement,
  type SignedTunnelStatement,
  TUNNEL_NONCE_LENGTH,
  TUNNEL_RANDOM_LENGTH,
  type TunnelDirection,
  type TunnelRefusalReason,
  type TunnelStatement,
} from './tunnel-encoding.js'
import {
  assertTunnelBinding,
  findPeerLeaf,
  lapseSnapshot,
  type TunnelBinding,
  type TunnelEpoch,
  type TunnelPeer,
  type TunnelPeerLeaf,
  tunnelEpochState,
} from './tunnel-epoch.js'
import { TunnelMessageError } from './tunnel-errors.js'
import {
  answerTopicID,
  type DeriveSessionOutputsParams,
  deriveSessionOutputs,
  incomingTopicID,
  sealTunnelMessage,
  TunnelSecretScope,
  unsealTunnelMessage,
} from './tunnel-keys.js'

export type TunnelSession = {
  sendTopicID: string
  receiveTopicID: string
  peer: TunnelPeer
  seal: (plaintext: Uint8Array) => SealedTunnelFrame
  open: (frame: Uint8Array) => OpenedTunnelFrame | null
  dispose: () => void
}

export type TunnelAnswer =
  { kind: 'accept'; session: TunnelSession } | { kind: 'refuse'; reason: TunnelRefusalReason }

export type TunnelOpening = {
  message: Uint8Array
  topicID: string
  answerTopicID: string
  openDigest: Uint8Array
  peer: TunnelPeer
  readAnswer: (message: Uint8Array) => Promise<TunnelAnswer>
  dispose: () => void
}

export type TunnelAcceptance = {
  message: Uint8Array
  session: TunnelSession
}

export type TunnelOpenRequest = {
  openDigest: Uint8Array
  peer: TunnelPeer
  protocol: string
  answerTopicID: string
  verify: () => Promise<void>
  accept: () => Promise<TunnelAcceptance>
  refuse: (reason: TunnelRefusalReason) => Promise<Uint8Array>
  dispose: () => void
}

type CreateSessionParams = DeriveSessionOutputsParams & {
  peer: TunnelPeer
  sendDirection: TunnelDirection
}

function createSession({ peer, sendDirection, ...input }: CreateSessionParams): TunnelSession {
  const outputs = deriveSessionOutputs(input)
  const send = outputs[sendDirection]
  const receive = outputs[sendDirection === 0 ? 1 : 0]
  const cipher = new TunnelCipher({ sendKey: send.key, receiveKey: receive.key, sendDirection })
  return {
    sendTopicID: send.topicID,
    receiveTopicID: receive.topicID,
    peer,
    seal: (plaintext) => cipher.seal(plaintext),
    open: (frame) => cipher.open(frame),
    dispose: () => cipher.dispose(),
  }
}

type RunKEMParams<T> = {
  run: () => Promise<T>
  assertLive: () => void
}

async function runKEM<T>({ run, assertLive }: RunKEMParams<T>): Promise<T> {
  try {
    return await run()
  } catch (cause) {
    assertLive()
    throw new TunnelMessageError('kem', { cause })
  }
}

type SignStatementParams = {
  group: GroupHandle
  binding: TunnelBinding
  statement: TunnelStatement
}

async function signStatement({
  group,
  binding,
  statement,
}: SignStatementParams): Promise<Uint8Array> {
  assertTunnelBinding(group, binding)
  return await signTunnelStatement({
    state: engineStateFor(group),
    context: engineContextFor(group),
    statement,
  })
}

type AssertAuthenticParams = {
  group: GroupHandle
  scope: TunnelSecretScope
  signed: SignedTunnelStatement
  sender: TunnelPeerLeaf
  tokens: TokenSet
}

async function assertAuthentic({
  group,
  scope,
  signed,
  sender,
  tokens,
}: AssertAuthenticParams): Promise<void> {
  const context = engineContextFor(group)
  const signatureKey = sender.leaf.signaturePublicKey
  let valid: boolean
  try {
    valid = await verifyTunnelStatement({ context, signed, signatureKey })
  } catch (cause) {
    scope.assertLive()
    throw new TunnelMessageError('signature', { cause })
  }
  scope.assertLive()
  if (!valid) throw new TunnelMessageError('signature')
  const snapshot = await mutexFor(group).run(() => lapseSnapshot(group, tokens))
  const lapsed = await isLapsed({ group: snapshot, leaf: sender.leaf })
  scope.assertLive()
  if (lapsed) throw new TunnelMessageError('lapsed')
}

export type OpenTunnelParams = {
  group: GroupHandle
  epoch: TunnelEpoch
  peerDID: string
  protocol: string
}

export async function openTunnel({
  group,
  epoch,
  peerDID,
  protocol,
}: OpenTunnelParams): Promise<TunnelOpening> {
  const { binding, secrets } = tunnelEpochState(epoch)
  assertTunnelProtocol(protocol)
  const scope = new TunnelSecretScope()
  try {
    const context = engineContextFor(group)
    const sealKey = scope.own(secrets.sealKey.slice())
    const sessionSalt = scope.own(secrets.sessionSalt.slice())
    const topicSecret = scope.own(secrets.topicSecret.slice())
    const privateKey = scope.own(engineRandomBytes(context, XWING_SEED_LENGTH))
    const publicKey = await runKEM({
      run: () => XWING_KEM.publicKeyFromPrivate(privateKey, group.crypto),
      assertLive: () => scope.assertLive(),
    })
    const { signed, target, tokens } = await mutexFor(group).run(async () => {
      assertTunnelBinding(group, binding)
      const target = findPeerLeaf({ group, binding, did: canonicalDID(peerDID) })
      if (target == null) throw new TunnelMessageError('recipient')
      const tokens = group.capabilityTokens
      const signed = await signStatement({
        group,
        binding,
        statement: {
          kind: 'open',
          groupID: binding.groupID,
          epoch: binding.epoch,
          protocol,
          openerDID: binding.ownDID,
          acceptorDID: target.peer.did,
          random: engineRandomBytes(context, TUNNEL_RANDOM_LENGTH),
          publicKey,
        },
      })
      return { signed, target, tokens }
    })
    const { peer } = target
    const attempt = { groupID: binding.groupID, epoch: binding.epoch }
    const openDigest = sha256(signed)
    const topicID = incomingTopicID({ topicSecret, epoch: binding.epoch, did: peer.did })
    const answerTopic = answerTopicID({ topicSecret, epoch: binding.epoch, openDigest })
    topicSecret.fill(0)
    const message = sealTunnelMessage({
      ...attempt,
      kind: 'open',
      topicID,
      sealKey,
      nonce: engineRandomBytes(context, TUNNEL_NONCE_LENGTH),
      plaintext: signed,
    })
    let answered = false
    const assertUnanswered = () => {
      scope.assertLive()
      if (answered) throw new Error('The tunnel opening already has an answer')
    }
    return {
      message,
      topicID,
      answerTopicID: answerTopic,
      openDigest: openDigest.slice(),
      peer,
      readAnswer: async (answer) => {
        assertUnanswered()
        const sealed = decodeSealedMessage(answer)
        if (sealed.epoch !== binding.epoch) throw new TunnelMessageError('epoch')
        const plaintext = unsealTunnelMessage({
          ...attempt,
          kind: 'answer',
          topicID: answerTopic,
          sealKey,
          sealed,
        })
        const signedAnswer = decodeSignedStatement(plaintext)
        const { statement } = signedAnswer
        if (statement.kind === 'open') throw new TunnelMessageError('format')
        if (statement.groupID !== binding.groupID) throw new TunnelMessageError('mismatch')
        if (statement.epoch !== binding.epoch) throw new TunnelMessageError('epoch')
        if (statement.acceptorDID !== peer.did) throw new TunnelMessageError('sender')
        if (statement.openerDID !== binding.ownDID) throw new TunnelMessageError('recipient')
        if (!equalBytes(statement.openDigest, openDigest)) throw new TunnelMessageError('mismatch')
        await assertAuthentic({ group, scope, signed: signedAnswer, sender: target, tokens })
        assertUnanswered()
        if (statement.kind === 'refuse') {
          answered = true
          scope.wipe()
          return { kind: 'refuse', reason: statement.reason }
        }
        const sharedSecret = await runKEM({
          run: () =>
            XWING_KEM.decap({
              enc: statement.encapsulation,
              recipientPrivateKey: privateKey,
              crypto: group.crypto,
            }),
          assertLive: assertUnanswered,
        })
        try {
          assertUnanswered()
          const session = createSession({
            peer,
            sendDirection: 0,
            sessionSalt,
            sharedSecret,
            openDigest,
            acceptDigest: sha256(plaintext),
          })
          answered = true
          scope.wipe()
          return { kind: 'accept', session }
        } finally {
          sharedSecret.fill(0)
        }
      },
      dispose: () => scope.dispose(),
    }
  } catch (error) {
    scope.dispose()
    throw error
  }
}

export type ReadTunnelOpenParams = {
  group: GroupHandle
  epoch: TunnelEpoch
  message: Uint8Array
  senderDID: string
}

export async function readTunnelOpen({
  group,
  epoch,
  message,
  senderDID,
}: ReadTunnelOpenParams): Promise<TunnelOpenRequest> {
  const { binding, secrets, scope: epochScope } = tunnelEpochState(epoch)
  const attempt = { groupID: binding.groupID, epoch: binding.epoch }
  const sealed = decodeSealedMessage(message)
  const read = await mutexFor(group).run(() => {
    epochScope.assertLive()
    assertTunnelBinding(group, binding)
    if (sealed.epoch !== binding.epoch) throw new TunnelMessageError('epoch')
    const plaintext = unsealTunnelMessage({
      ...attempt,
      kind: 'open',
      topicID: epoch.incomingTopicID,
      sealKey: secrets.sealKey,
      sealed,
    })
    const signed = decodeSignedStatement(plaintext)
    const { statement } = signed
    if (statement.kind !== 'open') throw new TunnelMessageError('format')
    if (statement.groupID !== binding.groupID) throw new TunnelMessageError('mismatch')
    if (statement.epoch !== binding.epoch) throw new TunnelMessageError('epoch')
    if (canonicalDID(senderDID) !== statement.openerDID) throw new TunnelMessageError('sender')
    const sender = findPeerLeaf({ group, binding, did: statement.openerDID })
    if (sender == null) throw new TunnelMessageError('sender')
    if (statement.acceptorDID !== binding.ownDID) throw new TunnelMessageError('recipient')
    return {
      signed,
      statement,
      sender,
      openDigest: sha256(plaintext),
      tokens: group.capabilityTokens,
      sealKey: secrets.sealKey.slice(),
      sessionSalt: secrets.sessionSalt.slice(),
      topicSecret: secrets.topicSecret.slice(),
    }
  })
  const { signed, statement, sender, openDigest, tokens } = read
  const scope = new TunnelSecretScope()
  const sealKey = scope.own(read.sealKey)
  const sessionSalt = scope.own(read.sessionSalt)
  const topicID = answerTopicID({
    topicSecret: read.topicSecret,
    epoch: binding.epoch,
    openDigest,
  })
  read.topicSecret.fill(0)
  const context = engineContextFor(group)
  const answerFields = {
    ...attempt,
    acceptorDID: binding.ownDID,
    openerDID: sender.peer.did,
    openDigest,
  }
  let verified = false
  let answered = false

  const answer = async <T>(build: () => Promise<T>, discard?: (result: T) => void): Promise<T> => {
    scope.assertLive()
    if (!verified) throw new Error('The tunnel opening message is not verified')
    if (answered) throw new Error('The tunnel opening message already has an answer')
    answered = true
    try {
      const result = await build()
      try {
        scope.assertLive()
      } catch (error) {
        discard?.(result)
        throw error
      }
      scope.wipe()
      return result
    } catch (error) {
      answered = false
      throw error
    }
  }
  const sign = async (content: TunnelStatement): Promise<Uint8Array> => {
    const bytes = await mutexFor(group).run(() => {
      scope.assertLive()
      return signStatement({ group, binding, statement: content })
    })
    scope.assertLive()
    return bytes
  }
  const seal = (plaintext: Uint8Array): Uint8Array =>
    sealTunnelMessage({
      ...attempt,
      kind: 'answer',
      topicID,
      sealKey,
      nonce: engineRandomBytes(context, TUNNEL_NONCE_LENGTH),
      plaintext,
    })
  const encapsulate = async () => {
    const scratch: Array<Uint8Array> = []
    try {
      return await runKEM({
        run: () =>
          XWING_KEM.encap({
            recipientPublicKey: statement.publicKey,
            randomBytes: (length) => {
              const bytes = engineRandomBytes(context, length)
              scratch.push(bytes)
              return bytes
            },
            crypto: group.crypto,
          }),
        assertLive: () => scope.assertLive(),
      })
    } finally {
      for (const bytes of scratch) bytes.fill(0)
    }
  }

  return {
    openDigest: openDigest.slice(),
    peer: sender.peer,
    protocol: statement.protocol,
    answerTopicID: topicID,
    verify: async () => {
      scope.assertLive()
      try {
        await assertAuthentic({ group, scope, signed, sender, tokens })
        verified = true
      } catch (error) {
        verified = false
        throw error
      }
    },
    accept: () =>
      answer(
        async () => {
          const { sharedSecret, enc } = await encapsulate()
          try {
            scope.assertLive()
            const accepted = await sign({ ...answerFields, kind: 'accept', encapsulation: enc })
            const sealedAnswer = seal(accepted)
            const session = createSession({
              peer: sender.peer,
              sendDirection: 1,
              sessionSalt,
              sharedSecret,
              openDigest,
              acceptDigest: sha256(accepted),
            })
            return { message: sealedAnswer, session }
          } finally {
            sharedSecret.fill(0)
          }
        },
        ({ session }) => session.dispose(),
      ),
    refuse: (reason) =>
      answer(async () => seal(await sign({ ...answerFields, kind: 'refuse', reason }))),
    dispose: () => scope.dispose(),
  }
}

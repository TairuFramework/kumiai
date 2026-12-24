import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { expand, extract } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U } from '@sozai/codec'

import type { GroupHandle } from './group-handle.js'
import {
  encodeSealedMessage,
  encodeTunnelFields,
  encodeUint64,
  type SealAssociatedDataParams,
  type SealedTunnelMessage,
  sealAssociatedData,
  sessionInfo,
  type TunnelDirection,
} from './tunnel-encoding.js'
import { TunnelDisposedError, TunnelMessageError } from './tunnel-errors.js'

const SECRET_LENGTH = 32
const SEAL_KEY_LABEL = 'kumiai/tunnel/v1/seal-key'
const SESSION_SALT_LABEL = 'kumiai/tunnel/v1/session-salt'
const TOPIC_SECRET_LABEL = 'kumiai/tunnel/v1/topic-secret'
const INCOMING_TOPIC_LABEL = 'kumiai/tunnel/v1/topic/incoming'
const ANSWER_TOPIC_LABEL = 'kumiai/tunnel/v1/topic/answer'

export class TunnelSecretScope {
  #buffers: Set<Uint8Array> = new Set()
  #disposed = false

  assertLive(): void {
    if (this.#disposed) throw new TunnelDisposedError()
  }

  own(bytes: Uint8Array): Uint8Array {
    this.#buffers.add(bytes)
    if (this.#disposed) {
      this.wipe()
      throw new TunnelDisposedError()
    }
    return bytes
  }

  wipe(): void {
    for (const bytes of this.#buffers) bytes.fill(0)
    this.#buffers.clear()
  }

  dispose(): void {
    this.#disposed = true
    this.wipe()
  }
}

export type TunnelSecrets = {
  sealKey: Uint8Array
  sessionSalt: Uint8Array
  topicSecret: Uint8Array
}

export type ExportTunnelSecretsParams = {
  group: Pick<GroupHandle, 'exportSecret' | 'groupID'>
  scope: TunnelSecretScope
}

export async function exportTunnelSecrets({
  group,
  scope,
}: ExportTunnelSecretsParams): Promise<TunnelSecrets> {
  const context = fromUTF(group.groupID)
  const read = async (label: string) =>
    scope.own(await group.exportSecret({ label, context, length: SECRET_LENGTH }))
  return {
    sealKey: await read(SEAL_KEY_LABEL),
    sessionSalt: await read(SESSION_SALT_LABEL),
    topicSecret: await read(TOPIC_SECRET_LABEL),
  }
}

export type IncomingTopicIDParams = {
  topicSecret: Uint8Array
  epoch: bigint
  did: string
}

export function incomingTopicID({ topicSecret, epoch, did }: IncomingTopicIDParams): string {
  const input = encodeTunnelFields([INCOMING_TOPIC_LABEL, encodeUint64(epoch), did])
  return toB64U(hmac(sha256, topicSecret, input))
}

export type AnswerTopicIDParams = {
  topicSecret: Uint8Array
  epoch: bigint
  openDigest: Uint8Array
}

export function answerTopicID({ topicSecret, epoch, openDigest }: AnswerTopicIDParams): string {
  const input = encodeTunnelFields([ANSWER_TOPIC_LABEL, encodeUint64(epoch), openDigest])
  return toB64U(hmac(sha256, topicSecret, input))
}

export type SealTunnelMessageParams = SealAssociatedDataParams & {
  sealKey: Uint8Array
  nonce: Uint8Array
  plaintext: Uint8Array
}

export function sealTunnelMessage({
  sealKey,
  nonce,
  plaintext,
  ...associated
}: SealTunnelMessageParams): Uint8Array {
  const cipher = xchacha20poly1305(sealKey, nonce, sealAssociatedData(associated))
  return encodeSealedMessage({
    epoch: associated.epoch,
    nonce,
    ciphertext: cipher.encrypt(plaintext),
  })
}

export type UnsealTunnelMessageParams = SealAssociatedDataParams & {
  sealKey: Uint8Array
  sealed: SealedTunnelMessage
}

export function unsealTunnelMessage({
  sealKey,
  sealed,
  ...associated
}: UnsealTunnelMessageParams): Uint8Array {
  const cipher = xchacha20poly1305(sealKey, sealed.nonce, sealAssociatedData(associated))
  try {
    return cipher.decrypt(sealed.ciphertext)
  } catch (cause) {
    throw new TunnelMessageError('seal', { cause })
  }
}

export type DeriveSessionOutputsParams = {
  sessionSalt: Uint8Array
  sharedSecret: Uint8Array
  openDigest: Uint8Array
  acceptDigest: Uint8Array
}

export type TunnelSessionOutput = {
  key: Uint8Array
  topicID: string
}

export type TunnelSessionOutputs = Record<TunnelDirection, TunnelSessionOutput>

export function deriveSessionOutputs({
  sessionSalt,
  sharedSecret,
  openDigest,
  acceptDigest,
}: DeriveSessionOutputsParams): TunnelSessionOutputs {
  const prk = extract(sha256, sharedSecret, sessionSalt)
  const derive = (output: 'key' | 'topic', direction: TunnelDirection) => {
    const info = sessionInfo({ output, direction, openDigest, acceptDigest })
    return expand(sha256, prk, info, SECRET_LENGTH)
  }
  const deriveDirection = (direction: TunnelDirection): TunnelSessionOutput => {
    const topic = derive('topic', direction)
    const topicID = toB64U(topic)
    topic.fill(0)
    return { key: derive('key', direction), topicID }
  }
  try {
    return { 0: deriveDirection(0), 1: deriveDirection(1) }
  } finally {
    prk.fill(0)
  }
}

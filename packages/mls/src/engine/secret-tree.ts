import type { GenerationSecret, KeyAndNonce, SecretTree } from 'ts-mls'

import { nativeContext } from './native-state.js'
import { expandWithLabel } from './sender-data.js'
import type { EngineContext } from './state.js'

function mergeGenerationSecrets(a: GenerationSecret, b: GenerationSecret): GenerationSecret {
  const [ahead, behind] = a.generation >= b.generation ? [a, b] : [b, a]
  const unusedGenerations: Record<number, KeyAndNonce> = {}
  for (const [generationText, secret] of Object.entries(ahead.unusedGenerations)) {
    const generation = Number(generationText)
    if (generation >= behind.generation || Object.hasOwn(behind.unusedGenerations, generation)) {
      unusedGenerations[generation] = secret
    }
  }
  return { ...ahead, unusedGenerations }
}

export type MergeReceiveSecretTreeParams = {
  target: SecretTree
  source: SecretTree
}

export function mergeReceiveSecretTree({
  target,
  source,
}: MergeReceiveSecretTreeParams): SecretTree {
  const intermediateNodes: SecretTree['intermediateNodes'] = {
    ...target.intermediateNodes,
    ...source.intermediateNodes,
  }
  const leafNodes: SecretTree['leafNodes'] = { ...target.leafNodes }
  for (const [indexText, node] of Object.entries(source.leafNodes)) {
    const index = Number(indexText)
    const prior = leafNodes[index]
    leafNodes[index] =
      prior == null
        ? node
        : {
            handshake: mergeGenerationSecrets(prior.handshake, node.handshake),
            application: mergeGenerationSecrets(prior.application, node.application),
          }
  }
  const occupied = [...Object.keys(intermediateNodes), ...Object.keys(leafNodes)].map(Number)
  for (const ancestorText of Object.keys(intermediateNodes)) {
    const ancestor = Number(ancestorText)
    let level = 0
    while (((ancestor >> level) & 1) === 1) level++
    const span = 2 ** level - 1
    if (
      occupied.some(
        (node) => node !== ancestor && node >= ancestor - span && node <= ancestor + span,
      )
    ) {
      delete intermediateNodes[ancestor]
    }
  }
  return { leafWidth: target.leafWidth, intermediateNodes, leafNodes }
}

type NextRatchetSecretParams = {
  context: EngineContext
  secret: Uint8Array
  generation: number
}

function nextRatchetSecret({
  context,
  secret,
  generation,
}: NextRatchetSecretParams): Promise<Uint8Array> {
  const encodedGeneration = new Uint8Array(4)
  new DataView(encodedGeneration.buffer).setUint32(0, generation)
  return expandWithLabel({
    context: nativeContext(context),
    secret,
    label: 'secret',
    labelContext: encodedGeneration,
    length: nativeContext(context).cipherSuite.kdf.size,
  })
}

export type AdvanceSendingRatchetParams = {
  context: EngineContext
  ratchet: GenerationSecret
  target: number
}

export type AdvancedSendingRatchet = {
  ratchet: GenerationSecret
  consumed: Array<Uint8Array>
}

export async function advanceSendingRatchet({
  context,
  ratchet,
  target,
}: AdvanceSendingRatchetParams): Promise<AdvancedSendingRatchet> {
  const consumed: Array<Uint8Array> = []
  let { secret, generation } = ratchet
  try {
    while (generation < target) {
      consumed.push(secret)
      secret = await nextRatchetSecret({ context: nativeContext(context), secret, generation })
      generation++
    }
  } catch (error) {
    for (const derived of [...consumed.slice(1), secret]) {
      if (derived !== ratchet.secret) derived.fill(0)
    }
    throw error
  }
  return { ratchet: { ...ratchet, secret, generation }, consumed }
}

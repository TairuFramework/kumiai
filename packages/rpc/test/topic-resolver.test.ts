import { normalizeDID } from '@kokuin/token'
import { deriveBoundTopicID, deriveChainID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { expect, test } from 'vitest'

import { commitTopic, inboxTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { createTopicResolver } from '../src/topic-resolver.js'

test('all anchored topic IDs are resolved exactly once', () => {
  const secret = new Uint8Array(32).fill(3)
  const chainID = deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(4)).publicKey)
  const original = chainID.slice()
  const resolver = createTopicResolver({ chainID })
  const unbound = createTopicResolver({ chainID: null })
  chainID.fill(0)
  for (const tag of [
    commitTopic(secret),
    rendezvousTopic(secret),
    protocolTopic({ secret, epoch: 7, protocol: 'chat' }),
    inboxTopic({ secret, epoch: 7, memberDID: normalizeDID('did:key:alice') }),
  ]) {
    const final = deriveBoundTopicID({ chainID: original, tag })
    expect(resolver.resolve(tag)).toBe(final)
    expect(resolver.resolve(tag)).toBe(final)
    expect(unbound.resolve(tag)).toBe(tag)
  }
})

import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { createGroupPeer } from '../src/peer.js'
import { detectRosterChange } from '../src/roster.js'
import { APP_TOPIC_LABEL, inboxTopic, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

const SHORT_B = 'did:peer:4zBobShort'
const LONG_B = 'did:peer:4zBobShort:eyLongFormSuffix'

const proto = {
  ping: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies ProtocolDefinition

type Protocols = { proto: typeof proto }

type MakePeerParams = {
  hub: FakeHub
  localDID: string
  handlers?: Record<string, unknown>
}

function makePeer({ hub, localDID, handlers = {} }: MakePeerParams) {
  const crypto = createFakeCrypto({ epoch: 1, localDID })
  return createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub,
    crypto,
    localDID,
    protocols: { proto },
    handlers: { proto: handlers } as never,
  })
}

describe('DID normalization at rpc ingress', () => {
  test('directed call to a long-form DID matches short-form MLS replies', async () => {
    const hub = new FakeHub()
    const a = makePeer({ hub, localDID: 'a' })
    const b = makePeer({ hub, localDID: SHORT_B, handlers: { ping: () => ({ pong: true }) } })
    await flush()

    const client = await a.protocol('proto').to(LONG_B)
    const result = await client.request('ping', { param: {} })

    expect(result).toEqual({ pong: true })

    await a.dispose()
    await b.dispose()
  })

  test('roster change is not detected on an equivalent DID-form flip', () => {
    const before = [SHORT_B, 'carol'].map(normalizeDID)
    const after = [LONG_B, 'carol'].map(normalizeDID)
    expect(detectRosterChange({ before, after })).toBe(false)

    expect(detectRosterChange({ before: [SHORT_B, 'carol'], after: [LONG_B, 'carol'] })).toBe(true)
  })

  test('self-echo suppression holds across DID forms in the app-lane drain', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x77)
    const anchorSecret = fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL })
    const chatTopicID = protocolTopic({ secret: anchorSecret, epoch: 1, protocol: 'chat' })

    const echoCrypto = createFakeCrypto({ epoch: 1, localDID: LONG_B })
    const echoSealed = await echoCrypto.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'echo' } }),
      aad: encodeAppAAD({ topicID: chatTopicID, intent: 'log' }),
    })
    await hub.publish({
      senderDID: LONG_B,
      topicID: chatTopicID,
      payload: echoSealed,
      retain: 'log',
    })

    const carolCrypto = createFakeCrypto({ epoch: 1, localDID: 'carol' })
    const carolSealed = await carolCrypto.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'from carol' } }),
      aad: encodeAppAAD({ topicID: chatTopicID, intent: 'log' }),
    })
    await hub.publish({
      senderDID: 'carol',
      topicID: chatTopicID,
      payload: carolSealed,
      retain: 'log',
    })

    const seen: Array<unknown> = []
    const bob = makeMLSPeer({
      hub,
      localDID: SHORT_B,
      recoverySecret,
      options: {
        epoch: 1,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()

    expect(seen).toEqual([{ text: 'from carol' }])

    await bob.peer.dispose()
  })

  test('short-form inbox topic is unchanged (golden pin)', () => {
    const secret = new Uint8Array(32).fill(7)
    expect(inboxTopic({ secret, epoch: 1, memberDID: 'did:peer:4zQmShort' })).toBe(
      'p1PLMa1iPmh-AkN44pvTl7gdIoidbm7MyxrUtM-QiDQ',
    )
  })
})

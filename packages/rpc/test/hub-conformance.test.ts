import { deriveNodeID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import {
  testAckConformance,
  testLogHubConformance,
  testMailboxAckConformance,
} from '@kumiai/hub-conformance'
import type { MailboxHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { fromB64U, toB64U } from '@sozai/codec'
import { afterEach, expect, test } from 'vitest'

import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createHubMux, type HubMux } from '../src/hub-mux.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { publishCommit } from './fixtures/commits.js'
import { delegatedPeers } from './fixtures/delegated-recovery.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

testLogHubConformance({
  supportsInfo: true,
  label: 'FakeHub',
  unsupportedChain: true,
  createHub: (options) => new FakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

testLogHubConformance({
  supportsInfo: true,
  label: 'DurableFakeHub',
  unsupportedChain: true,
  createHub: (options) => new DurableFakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

testAckConformance({
  label: 'DurableFakeHub',
  createHub: (options) => new DurableFakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  redeliver: ({ hub, subscriberDID }) => hub.redeliver(subscriberDID),
})

const MUX_LOCAL_DID = 'did:key:mux-mailbox-subject'

type MuxMailboxTestHub = MailboxHub & { redeliver: () => void }

const muxInstances: Array<HubMux> = []

function createMuxMailboxHub(options: {
  maxRetention: number
  maxDepth: number
}): MuxMailboxTestHub {
  const inner = new DurableFakeHub(options)
  const mux = createHubMux({
    hub: inner,
    localDID: MUX_LOCAL_DID,
    onSubscribeFailed: () => {},
  })
  muxInstances.push(mux)
  return Object.assign(mux.mailbox, {
    redeliver: () => inner.redeliver(MUX_LOCAL_DID),
  })
}

afterEach(async () => {
  await Promise.all(muxInstances.splice(0).map((mux) => mux.dispose()))
})

testMailboxAckConformance({
  label: 'hub-mux mailbox (createHubMux(...).mailbox)',
  createHub: (options) => createMuxMailboxHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  redeliver: ({ hub }) => hub.redeliver(),
})

testLogHubConformance({
  supportsInfo: true,
  label: 'ScriptedRecoveryHub before registration',
  unsupportedChain: true,
  createHub: (options) =>
    new ScriptedRecoveryHub(hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey, options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

test('the activated scripted hub keeps child reads exact and refuses a missing commit transition', async () => {
  const s = await delegatedPeers()
  await publishCommit({
    hub: s.hub,
    hubAnchor: s.hubAnchor,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch: 1,
  })
  await s.alice.peer.resync()
  const key = await s.alice.crypto.hubEpochKey()
  const saved = (await s.alice.anchorStore.load())?.proved
  if (saved == null) throw new Error('Missing installed proof')
  expect(saved.nodeID).toBe(
    toB64U(deriveNodeID({ chainID: fromB64U(saved.chainID), publicKey: key.publicKey })),
  )

  const before = s.hub.published.length
  await expect(
    s.hub.publish({
      senderDID: 'alice',
      topicID: s.topic,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.ledgerRequest,
        payload: new Uint8Array([1]),
      }),
      retain: 'log',
    }),
  ).rejects.toBeInstanceOf(Error)
  expect(s.hub.published).toHaveLength(before)
  await expect(
    s.hub.fetchTopic({
      subscriberDID: 'alice',
      topicID: s.topic,
      node: saved.nodeID,
      requireBound: saved.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ messages: [], head: null, oldest: null })
})

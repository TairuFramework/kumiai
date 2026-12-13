import {
  testAckConformance,
  testLogHubConformance,
  testMailboxAckConformance,
} from '@kumiai/hub-conformance'
import type { MailboxHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach } from 'vitest'

import { createHubMux, type HubMux } from '../src/hub-mux.js'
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

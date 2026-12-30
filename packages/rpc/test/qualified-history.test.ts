import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { type BusEvents, encodeEventFrame } from '@kumiai/broadcast'
import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  type HubKeyPair,
  type HubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createMemoryPeerStores } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppCursorKey } from '../src/app-cursor.js'
import { createAppLane } from '../src/app-lane.js'
import type { HubGroupIdentity } from '../src/hub-activation.js'
import { createHubMux } from '../src/hub-mux.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { createTopicBindings } from '../src/topic-bindings.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

async function historyFixture() {
  const serverIdentity = randomIdentity()
  const authorIdentity = randomIdentity()
  const readerIdentity = randomIdentity()
  const store = createMemoryStore()
  const first = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const second = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const server = createHub({
    identity: serverIdentity,
    signReply: true,
    transport: first.server,
    store,
    purge: false,
  })
  server.server.handle(second.server)
  const author = createHubLike({
    runtime: createRuntime(),
    localDID: authorIdentity.id,
    authenticatedHub: {
      identity: authorIdentity,
      getHubDID: () => serverIdentity.id,
      createTransport: () => first.client,
    },
  })
  const reader = createHubLike({
    runtime: createRuntime(),
    localDID: readerIdentity.id,
    authenticatedHub: {
      identity: readerIdentity,
      getHubDID: () => serverIdentity.id,
      createTransport: () => second.client,
    },
  })
  const authorChain = author.chain
  const readerChain = reader.chain
  if (authorChain == null || readerChain == null) throw new Error('Missing authenticated chains')
  const key = (seed: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const genesisKey = key(1)
  const nodes = { P: key(2), C: key(3), S: key(4), R: key(5) }
  type Node = keyof typeof nodes
  const chainBytes = deriveChainID(genesisKey.publicKey)
  const chainID = toB64U(chainBytes)
  const nodeBytes = (node: Node) =>
    deriveNodeID({ chainID: chainBytes, publicKey: nodes[node].publicKey })
  const nodeID = (node: Node) => toB64U(nodeBytes(node))
  const signed = (statement: HubStatement, signer: HubKeyPair) =>
    encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey }))
  const commitTag = toB64U(key(6).publicKey)
  const rendezvousTag = toB64U(key(7).publicKey)
  const appTag = toB64U(key(8).publicKey)
  const identity: HubGroupIdentity = {
    anchor: { genesisKey: genesisKey.publicKey, initialControllerKey: null },
    chainID,
    commitTag,
    rendezvousTag,
    commitTopicID: deriveBoundTopicID({ chainID: chainBytes, tag: commitTag }),
    rendezvousTopicID: deriveBoundTopicID({ chainID: chainBytes, tag: rendezvousTag }),
  }
  const appTopic = deriveBoundTopicID({ chainID: chainBytes, tag: appTag })
  const prove = async (input: { node: Node; reader: boolean }) => {
    const did = input.reader ? readerIdentity.id : authorIdentity.id
    await (input.reader ? readerChain : authorChain).prove({
      proof: signed(
        {
          kind: 'proof',
          audience: serverIdentity.id,
          requesterDID: did,
          chainID: chainBytes,
          node: nodeBytes(input.node),
          issuedAt: Math.floor(Date.now() / 1000),
        },
        nodes[input.node],
      ),
    })
  }
  const sender = createFakeCrypto({ epoch: 1, localDID: authorIdentity.id })
  const payload = (topicID: string, text: string) =>
    sender.wrap({
      bytes: encodeEventFrame({ prc: 'posted', data: { text } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
  const frames = new Map<string, string>()
  await authorChain.register({
    genesisKey: genesisKey.publicKey,
    genesis: signed(
      {
        kind: 'genesis',
        chainID: chainBytes,
        rootEpoch: 1,
        rootKey: nodes.P.publicKey,
        rendezvousKey: key(9).publicKey,
        initialControllerKey: null,
        commitTag,
        rendezvousTag,
      },
      genesisKey,
    ),
  })
  await prove({ node: 'P', reader: false })
  await authorChain.bind({ chainID, tags: [appTag] })
  let head: string | null = null
  for (const node of ['C', 'S', 'R'] as const) {
    const publishID = crypto.randomUUID()
    const accepted: { sequenceID: string } = await author.publish({
      senderDID: authorIdentity.id,
      topicID: identity.commitTopicID,
      payload: await payload(identity.commitTopicID, `creation:${node}`),
      retain: 'log',
      expectedHead: head,
      publishID,
      transition: {
        rotation: signed(
          {
            kind: 'rotation',
            chainID: chainBytes,
            parent: nodeBytes('P'),
            epoch: 2,
            childKey: nodes[node].publicKey,
            committerDID: authorIdentity.id,
            commitTopic: identity.commitTopicID,
            expectedHead: head,
            publishID,
            handover: null,
          },
          nodes.P,
        ),
        handover: null,
        delegation: null,
      },
    })
    head = accepted.sequenceID
    frames.set(`creation:${node}`, accepted.sequenceID)
    await prove({ node, reader: false })
  }
  for (const node of ['P', 'S', 'R', 'C'] as const) {
    const accepted = await author.publish({
      senderDID: authorIdentity.id,
      topicID: appTopic,
      payload: await payload(appTopic, `app:${node}`),
      retain: 'log',
      node: nodeID(node),
    })
    frames.set(`app:${node}`, accepted.sequenceID)
  }
  const cursors = createMemoryPeerStores().appCursorStore
  let installed: Node = 'C'
  let topic: 'app' | 'commit' = 'app'
  const position = () => ({
    audience: serverIdentity.id,
    chainID,
    nodeID: nodeID(installed),
    epoch: installed === 'P' ? 1 : 2,
  })
  const rollback = vi.fn()
  const bindings = createTopicBindings({
    source: 'hub:history',
    identity,
    hub: reader,
    localDID: readerIdentity.id,
    signal: new AbortController().signal,
    loadTrustedCursor: (key) => cursors.load(key),
    installedStatus: async () => {
      throw new Error('Historical preparation must not bind')
    },
    proofs: {
      position: async () => position(),
      checkSaved: async () => {},
      checkedInfo: () => readerChain.info({ chainID }),
      revision: () => undefined,
      proveInstalled: async () => position(),
      epochProof: async () => {
        throw new Error('Historical preparation must not prove erased epochs')
      },
      rendezvousProof: async () => {
        throw new Error('Unused')
      },
      disarm() {},
      drained: async () => {},
    },
  })
  bindings.events.on('rollbackSuspected', rollback)
  const mux = createHubMux({ hub: reader, localDID: readerIdentity.id })
  mux.start()
  const notices = vi.fn()
  const delivered: Array<string> = []
  const events = new EventEmitter<BusEvents>()
  events.on('posted', ({ data }) => {
    delivered.push((data as { text: string }).text)
  })
  const topicID = () => (topic === 'app' ? appTopic : identity.commitTopicID)
  const cursorKey = (): AppCursorKey => ({
    source: 'hub:history',
    topicID: topicID(),
    authority: { audience: serverIdentity.id, chainID, nodeID: nodeID(installed) },
  })
  const fetch = vi.spyOn(reader, 'fetchTopic')
  const subscribe = vi.spyOn(reader, 'subscribe')
  const bind = vi.spyOn(readerChain, 'bind')
  const lane = createAppLane({
    logSource: 'hub:history',
    mux,
    crypto: createFakeCrypto({ epoch: 1, localDID: readerIdentity.id }),
    localDID: readerIdentity.id,
    protocols: {
      chat: defineGroupProtocol({
        posted: { type: 'event', retain: 'log', data: { type: 'object' } },
      }),
    },
    eventHandlers: new Map([['chat', events]]),
    retentionSeconds: 60,
    anchor: () => ({ epoch: 1, secret: new Uint8Array(32) }),
    groupID: () => 'group',
    appCursorStore: cursors,
    onAppWindowPruned: notices,
    cursorKey: async () => cursorKey(),
    prepare: () =>
      bindings.prepare({ tag: topic === 'app' ? appTag : commitTag, historical: true }),
  })
  return {
    lane,
    store,
    cursors,
    nodeID,
    appTopic,
    identity,
    cursorKey,
    frames,
    notices,
    delivered,
    fetch,
    subscribe,
    bind,
    rollback,
    prove,
    install: (node: Node) => {
      installed = node
    },
    setTopic: (value: typeof topic) => {
      topic = value
    },
    async dispose() {
      lane.dispose()
      await mux.dispose()
      await bindings.drained()
      await reader.dispose()
      await author.dispose()
      await server.dispose()
      await first.dispose()
      await second.dispose()
    },
  }
}

test.each([
  { reader: 'Welcome child without creation history', proved: ['C'], walked: ['C'], trim: false },
  { reader: 'parent and child', proved: ['P', 'C'], walked: ['P', 'C'], trim: false },
  { reader: 'parent and winning sibling', proved: ['P', 'S'], walked: ['P', 'S'], trim: false },
  { reader: 'child without sibling', proved: ['C'], walked: ['C'], trim: false },
  { reader: 'child with unproved removals', proved: ['C'], walked: ['C'], trim: true },
  {
    reader: 'parent and sibling with authorised removals',
    proved: ['P', 'S', 'C'],
    walked: ['P', 'S', 'C'],
    trim: true,
  },
] as const)(
  '$reader drains bound history using real possession',
  async ({ proved, walked, trim }) => {
    const f = await historyFixture()
    try {
      for (const node of proved) await f.prove({ node, reader: true })
      if (trim) await f.store.trim({ topicID: f.appTopic, before: f.frames.get('app:C') as string })
      const expected: Array<string> = []
      const expectedKeys: Array<AppCursorKey> = []
      for (const node of walked) {
        f.install(node)
        for (const topic of ['app', 'commit'] as const) {
          f.setTopic(topic)
          const key = f.cursorKey()
          expectedKeys.push(key)
          const possesses = proved.some((value) => value === node)
          const labels = !possesses
            ? []
            : topic === 'commit'
              ? node === 'P'
                ? ['creation:C', 'creation:S', 'creation:R']
                : []
              : trim && node !== 'C'
                ? []
                : [`app:${node}`]
          expected.push(...labels)
          await f.lane.deliver()
          const page = await f.fetch.mock.results.at(-1)?.value
          expect(page).toMatchObject({
            messages: labels.map((label) => ({ sequenceID: f.frames.get(label) })),
            oldest: labels.length === 0 ? null : f.frames.get(labels[0] as string),
            head:
              topic === 'app'
                ? f.frames.get(`app:${node}`)
                : node === 'P'
                  ? f.frames.get('creation:R')
                  : null,
            gap: trim && topic === 'app' && possesses && node !== 'C',
          })
          expect(await f.cursors.load(key)).toBe(
            labels.length === 0 ? null : f.frames.get(labels.at(-1) as string),
          )
          expect(await f.store.getTopicBinding({ topicID: key.topicID })).toMatchObject({
            chainID: f.identity.chainID,
            kind: topic === 'app' ? 'member' : 'commit',
          })
        }
      }
      expect(f.delivered).toEqual(expected)
      expect(
        f.fetch.mock.calls.map(([params]) => ({
          source: 'hub:history',
          topicID: params.topicID,
          authority: {
            audience: f.cursorKey().authority?.audience,
            chainID: params.requireBound,
            nodeID: params.node,
          },
        })),
      ).toEqual(expectedKeys)
      for (const [params] of f.fetch.mock.calls) {
        expect(params.bound).toBe(true)
        expect(params.after).toBeUndefined()
      }
      const pages = await Promise.all(f.fetch.mock.results.map((result) => result.value))
      expect(pages.filter((page) => page.gap)).toHaveLength(
        trim ? proved.filter((node) => node !== 'C').length : 0,
      )
      expect(f.notices).toHaveBeenCalledTimes(
        trim ? proved.filter((node) => node !== 'C').length : 0,
      )
      expect(f.rollback).not.toHaveBeenCalled()
      expect(f.bind).not.toHaveBeenCalled()
      expect(
        f.subscribe.mock.calls.every(([params]) => params.requireBound === f.identity.chainID),
      ).toBe(true)
    } finally {
      await f.dispose()
    }
  },
)

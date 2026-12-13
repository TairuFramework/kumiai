import type { DataOf } from '@enkaku/protocol'
import type { Kysely } from '@hozon/db'
import { createUnsignedToken } from '@kokuin/token'
import type { HubProtocol, HubStore, PublishParams } from '@kumiai/hub-protocol'
import { createHandlers, HubClientRegistry } from '@kumiai/hub-server'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { createHubStoreDefinition } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, DID, rotationFixture } from '../test/chainFixtures.js'
import { backends, hubTables } from '../test/databases.js'

type PrepareChainParams = {
  store: HubStore
  tables: Kysely<HubTables>
  seed: number
  length: number
}

type ReceiveAck = DataOf<HubProtocol['hub/v1/receive']['send']>
type ReceiveFrame = DataOf<HubProtocol['hub/v1/receive']['receive']>

type ChainTarget = { nodeID: string; chainID: string; topicID: string; readTopicID: string }

function rowCounter() {
  const tables = [
    'hub_chains',
    'hub_chain_proofs',
    'hub_chain_proof_nodes',
    'hub_chain_nodes',
    'hub_chain_heads',
  ]
  const selected = new WeakMap<object, Array<string>>()
  let rows = 0
  const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
    transformQuery({ node, queryId }) {
      if (node.kind === 'SelectQueryNode') {
        const encoded = JSON.stringify(node)
        selected.set(
          queryId,
          tables.filter((table) => encoded.includes(`${table}"`)),
        )
      }
      return node
    },
    async transformResult({ queryId, result }) {
      rows += (selected.get(queryId)?.length ?? 0) * result.rows.length
      return result
    },
  }
  return {
    plugin,
    reset: () => {
      rows = 0
    },
    rows: () => rows,
  }
}

function context(param: { topicID: string; limit: number }) {
  return {
    param,
    signal: new AbortController().signal,
    message: createUnsignedToken({
      payload: {
        iss: DID,
        typ: 'request' as const,
        prc: 'hub/v1/topic/fetch' as const,
        rid: crypto.randomUUID(),
        prm: param,
      },
    }),
  }
}

const databases = backends().filter(
  (backend) => process.env.CI === 'true' || backend.name !== 'postgres',
)

for (const backend of databases) {
  describe(backend.name, () => {
    const counter = rowCounter()
    const targets = new Map<number, ChainTarget>()
    const concurrent: Array<ChainTarget> = []
    let store: HubStore
    let fetchScoped: () => Promise<unknown>
    let pump: () => Promise<void>

    function publish(target: ChainTarget) {
      const params: PublishParams = {
        senderDID: DID,
        topicID: target.topicID,
        payload: new Uint8Array(256),
        retain: 'log',
        chain: { kind: 'member', chainID: target.chainID, nodeID: target.nodeID },
      }
      return store.publish(params)
    }

    beforeAll(async () => {
      const db = await backend.open()
      db.register(createHubStoreDefinition({ maxDepth: 1 }))
      const tables = await hubTables(db)
      const setup = createHubStore({ db: tables, adapter: db.adapter, options: { maxDepth: 1 } })
      store = createHubStore({
        db: tables.withPlugin(counter.plugin),
        adapter: db.adapter,
        options: { maxDepth: 1 },
      })
      for (const [index, length] of [10, 100, 1000].entries()) {
        const target = await prepareChain({ store: setup, tables, seed: index * 8 + 1, length })
        targets.set(length, target)
      }
      const target = targets.get(1000)
      if (target === undefined) throw new Error('Missing 1000-node chain')
      concurrent.push(target)
      for (let index = 1; index < 8; index++) {
        const next = await prepareChain({
          store: setup,
          tables,
          seed: index * 8 + 25,
          length: 1000,
        })
        concurrent.push(next)
      }
      const reader = 'did:key:benchmark-reader'
      const proof = await setup.getProof({ chainID: target.chainID, did: DID })
      if (proof?.latestNode == null) throw new Error('Missing benchmark proof')
      await setup.recordProof({ chainID: target.chainID, did: reader, nodeID: proof.latestNode })
      await setup.subscribe({
        subscriberDID: reader,
        topicID: target.readTopicID,
        chain: { chainID: target.chainID, kind: 'member' },
      })
      await setup.subscribe({
        subscriberDID: DID,
        topicID: target.readTopicID,
        chain: { chainID: target.chainID, kind: 'member' },
      })
      await publish({ ...target, topicID: target.readTopicID })
      const handlers = createHandlers({
        store,
        registry: new HubClientRegistry(),
        serverDID: 'did:key:benchmark-hub',
        rateLimits: {
          perDID: { rate: Number.POSITIVE_INFINITY, burst: Number.POSITIVE_INFINITY },
          perTopic: { rate: Number.POSITIVE_INFINITY, burst: Number.POSITIVE_INFINITY },
        },
      })
      fetchScoped = async () =>
        handlers['hub/v1/topic/fetch'](context({ topicID: target.readTopicID, limit: 1 }))
      pump = async () => {
        const abort = new AbortController()
        const delivered = Promise.withResolvers<void>()
        const timer = setTimeout(
          () => delivered.reject(new Error('Receive pump timed out')),
          10_000,
        )
        const done = handlers['hub/v1/receive']({
          message: createUnsignedToken({
            payload: {
              iss: reader,
              typ: 'channel' as const,
              prc: 'hub/v1/receive' as const,
              rid: crypto.randomUUID(),
              prm: {},
            },
          }),
          param: {},
          signal: abort.signal,
          readable: new ReadableStream<ReceiveAck>(),
          writable: new WritableStream<ReceiveFrame>({
            write() {
              delivered.resolve()
            },
          }),
        })
        try {
          await delivered.promise
        } finally {
          clearTimeout(timer)
          abort.abort()
          await done
        }
      }
      await fetchScoped()
      await pump()
      for (const [length, chain] of targets) {
        counter.reset()
        await publish(chain)
        console.log(`${backend.name} member ${length}: ${counter.rows()} authority rows/publish`)
      }
      counter.reset()
      await Promise.all(Array.from({ length: 8 }, () => publish(target)))
      console.log(
        `${backend.name} same chain: ${counter.rows()} authority rows/batch (8 publishes)`,
      )
      counter.reset()
      await Promise.all(concurrent.map(publish))
      console.log(
        `${backend.name} eight chains: ${counter.rows()} authority rows/batch (8 publishes)`,
      )
      counter.reset()
      await fetchScoped()
      console.log(`${backend.name} scoped fetch: ${counter.rows()} authority rows/operation`)
      counter.reset()
      await pump()
      console.log(`${backend.name} pump: ${counter.rows()} authority rows/operation`)
      expect(counter.rows()).toBe(3)
    }, 120_000)

    afterAll(() => backend.cleanup())

    const options = { time: 1000, warmupTime: 250, iterations: 20 }
    for (const length of [10, 100, 1000]) {
      test(`member publish ${length} nodes`, async ({ bench }) => {
        const target = targets.get(length)
        if (target === undefined) throw new Error('Missing benchmark chain')
        await bench(`member publish ${length} nodes`, async () => {
          await publish(target)
        }).run(options)
      })
    }
    test('8 concurrent member publishes on one 1000-node chain', async ({ bench }) => {
      const target = targets.get(1000)
      if (target === undefined) throw new Error('Missing benchmark chain')
      await bench('8 concurrent member publishes on one 1000-node chain', async () => {
        await Promise.all(Array.from({ length: 8 }, () => publish(target)))
      }).run(options)
    })
    test('8 concurrent member publishes across 8 1000-node chains', async ({ bench }) => {
      await bench('8 concurrent member publishes across 8 1000-node chains', async () => {
        await Promise.all(concurrent.map(publish))
      }).run(options)
    })
    test('scoped fetch 1000 nodes, warm cache, limit 1', async ({ bench }) => {
      await bench('scoped fetch 1000 nodes, warm cache, limit 1', fetchScoped).run(options)
    })
    test('receive pump 1000 nodes, warm cache, one frame', async ({ bench }) => {
      await bench('receive pump 1000 nodes, warm cache, one frame', pump).run(options)
    })
  })
}

async function prepareChain({
  store,
  tables,
  seed,
  length,
}: PrepareChainParams): Promise<ChainTarget> {
  const { chain, root, topicIDs } = chainFixture(seed)
  await store.registerChain({ chain, root })
  await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
  await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) })
  let parent = root
  const { counter } = await tables
    .selectFrom('hub_sequence')
    .select('counter')
    .where('id', '=', 0)
    .executeTakeFirstOrThrow()
  const nodes: Array<HubTables['hub_chain_nodes']> = []
  const heads: Array<HubTables['hub_chain_heads']> = []
  let sequence = counter
  while (parent.epoch < length - 2) {
    const keySeed = new Uint8Array(32)
    new DataView(keySeed.buffer).setUint32(0, parent.epoch + 1)
    const rotation = rotationFixture({ chain, parent, keySeed })
    const child = rotation.chain.child
    const acceptedSeq = String(++sequence).padStart(12, '0')
    nodes.push({
      chain_id: child.chainID,
      node_id: child.nodeID,
      parent_id: child.parentID,
      epoch: child.epoch,
      key: child.key,
      committer_did: child.committerDID,
      publish_id: child.publishID,
      accepted_seq: acceptedSeq,
      delegation: child.delegation,
      rotation: child.rotation,
      handover: child.handover,
      handover_key: child.handoverKey,
      state: child.state,
      adopted_child: child.adoptedChild,
    })
    heads.push({ chain_id: chain.chainID, node_id: parent.nodeID, seq: acceptedSeq })
    parent = { ...child, acceptedSeq }
  }
  await tables.transaction().execute(async (trx) => {
    await trx.insertInto('hub_chain_nodes').values(nodes).execute()
    await trx.insertInto('hub_chain_heads').values(heads).execute()
    await trx
      .insertInto('hub_chain_proof_nodes')
      .values(
        nodes.map((node) => ({
          chain_id: chain.chainID,
          did: DID,
          node_id: node.node_id,
        })),
      )
      .execute()
    await trx.updateTable('hub_sequence').set({ counter: sequence }).where('id', '=', 0).execute()
    await trx
      .updateTable('hub_chains')
      .set((eb) => ({ version: eb('version', '+', nodes.length) }))
      .where('chain_id', '=', chain.chainID)
      .execute()
  })
  await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: parent.nodeID })
  const keySeed = new Uint8Array(32)
  new DataView(keySeed.buffer).setUint32(0, parent.epoch + 1)
  const rotation = rotationFixture({ chain, parent, keySeed })
  const result = await store.publish(rotation)
  parent = { ...rotation.chain.child, acceptedSeq: result.sequenceID }
  await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: parent.nodeID })
  return {
    nodeID: parent.nodeID,
    chainID: chain.chainID,
    topicID: topicIDs[2],
    readTopicID: topicIDs[3],
  }
}

import { HozonDB, type Kysely, type Migration, sql } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { readScope } from '@kumiai/hub-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { hubStoreMigrations } from '../src/migrations.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, DID, rotationFixture } from './chainFixtures.js'
import { backends, hubTables } from './databases.js'

async function migrated(): Promise<{ db: HozonDB; tables: Kysely<HubTables> }> {
  const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
  db.register(createHubStoreDefinition())
  await getHubStore(db)
  return { db, tables: await hubTables(db) }
}

describe('hub migrations', () => {
  test('attribution extends the initial schema with a new migration', () => {
    const adapter = new NodeSQLiteAdapter({ database: ':memory:' })
    const migrations = hubStoreMigrations({
      tablePrefix: 'hozon',
      kind: adapter.kind,
      types: adapter.types,
      functions: adapter.functions,
    })
    expect(Object.keys(migrations).sort()).toEqual([
      '0-init',
      '1-attribution',
      '2-subscription-generation',
      '3-hub-chain',
      '4-hub-path-reads',
      '5-hub-hot-path',
      '6-hub-transition-reads',
    ])
  })

  test('a fresh database carries the columns the folded migrations used to add', async () => {
    const { db, tables } = await migrated()
    await tables
      .insertInto('hub_publish_ids')
      .values({ topic_id: 't', publish_id: 'p', sequence_id: 's', recorded_at: 1 })
      .execute()
    await tables
      .insertInto('hub_key_packages')
      .values({ owner_did: 'did:test:a', key_package: 'kp', not_after: 42 })
      .execute()
    await tables
      .insertInto('hub_last_resort_key_packages')
      .values({ owner_did: 'did:test:a', key_package: 'kp-lr' })
      .execute()

    const rows = await tables.selectFrom('hub_key_packages').selectAll().execute()
    expect(rows[0]?.not_after).toBe(42)
    await db.close()
  })

  test('indexes support topic scans, subscriber quotas and publish-id expiry', async () => {
    const { db, tables } = await migrated()
    try {
      const indexes = [
        ['hozon_hub_messages_topic', ['topic_id', 'retain', 'sequence_id']],
        ['hozon_hub_subscriptions_subscriber', ['subscriber_did']],
        ['hozon_hub_publish_ids_recorded', ['recorded_at']],
        ['hozon_hub_chains_commit_topic', ['commit_topic_id']],
        ['hozon_hub_chain_nodes_accepted', ['chain_id', 'accepted_seq']],
        ['hozon_hub_chain_nodes_parent', ['chain_id', 'parent_id']],
        ['hozon_hub_chain_nodes_publish', ['chain_id', 'publish_id']],
        ['hozon_hub_messages_node', ['topic_id', 'node_id', 'sequence_id']],
        ['hozon_hub_removed_frames_node', ['topic_id', 'node_id', 'sequence_id']],
      ] as const
      for (const [name, columns] of indexes) {
        const result = await sql<{ name: string }>`PRAGMA index_info(${sql.lit(name)})`.execute(
          tables,
        )
        expect(result.rows.map((row) => row.name)).toEqual(columns)
      }
    } finally {
      await db.close()
    }
  })

  test('the last-resort slot holds one package per owner', async () => {
    const { db, tables } = await migrated()
    await tables
      .insertInto('hub_last_resort_key_packages')
      .values({ owner_did: 'did:test:a', key_package: 'kp-1' })
      .execute()
    await expect(
      tables
        .insertInto('hub_last_resort_key_packages')
        .values({ owner_did: 'did:test:a', key_package: 'kp-2' })
        .execute(),
    ).rejects.toThrow()
    await db.close()
  })
})

describe.each(backends())('subscription migration ($name)', (backend) => {
  afterEach(() => backend.cleanup())
  test('upgrades existing subscriptions without losing deliveries or reusing their generation', async () => {
    const open = await backend.createReopenable()
    const legacy = open()
    const definition = createHubStoreDefinition()
    legacy.register({
      ...definition,
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        delete migrations['2-subscription-generation']
        delete migrations['3-hub-chain']
        delete migrations['4-hub-path-reads']
        delete migrations['5-hub-hot-path']
        return migrations
      },
    })
    const tables = await hubTables(legacy)
    await tables
      .insertInto('hub_subscriptions')
      .values({ topic_id: 't', subscriber_did: 'did:test:reader', last_active_at: 1 })
      .execute()
    await tables
      .insertInto('hub_messages')
      .values({
        sequence_id: '000000000001',
        sender_did: 'did:test:sender',
        topic_id: 't',
        payload: new Uint8Array([1]),
        stored_at: 1,
        retain: 'mailbox',
      })
      .execute()
    await tables
      .insertInto('hub_deliveries')
      .values({ sequence_id: '000000000001', recipient_did: 'did:test:reader' })
      .execute()
    await legacy.close()
    const db = open()
    db.register(definition)
    const store = await getHubStore(db)
    const upgraded = await hubTables(db)
    const row = await upgraded.selectFrom('hub_subscriptions').selectAll().executeTakeFirstOrThrow()
    expect(row.generation).toBe('0')
    expect((await store.fetch({ recipientDID: 'did:test:reader' })).messages).toHaveLength(1)
    const generation = await store.subscribe({ topicID: 't', subscriberDID: 'did:test:reader' })
    expect(
      await store.unsubscribe({
        topicID: 't',
        subscriberDID: 'did:test:reader',
        expectedGeneration: '0',
      }),
    ).toBe(false)
    expect((await store.fetch({ recipientDID: 'did:test:reader' })).messages).toHaveLength(1)
    expect(BigInt(generation)).toBeGreaterThan(0n)
  })
})

describe.each(backends())('chain migration ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test('upgrades to 3-hub-chain and round-trips each chain table', async () => {
    const reopen = await backend.createReopenable()
    const legacy = reopen()
    legacy.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        delete migrations['3-hub-chain']
        delete migrations['4-hub-path-reads']
        delete migrations['5-hub-hot-path']
        return migrations
      },
    })
    await getHubStore(legacy)
    await legacy.close()

    const db = reopen()
    db.register(createHubStoreDefinition())
    const tables = await hubTables(db)
    const bytes =
      backend.name === 'postgres' ? Buffer.from([0, 128, 255]) : new Uint8Array([0, 128, 255])
    const chain = {
      chain_id: 'chain',
      version: 1,
      genesis: bytes,
      genesis_key: bytes,
      rendezvous_key: bytes,
      initial_controller_key: null,
      root_id: 'root',
      commit_topic_id: 'commit',
      rendezvous_topic_id: 'rendezvous',
      controller_seq: 0,
      controller_key: null,
      handover_count: 0,
    }
    const node = {
      chain_id: 'chain',
      node_id: 'root',
      parent_id: null,
      epoch: 0,
      key: bytes,
      committer_did: null,
      publish_id: null,
      accepted_seq: null,
      rotation: null,
      delegation: null,
      handover: null,
      handover_key: null,
      state: 'live' as const,
      adopted_child: null,
    }
    const handover = { chain_id: 'chain', idx: 1, handover: bytes, controller_key: bytes }
    const nonce = { chain_id: 'chain', nonce: 'nonce' }
    const binding = { topic_id: 'commit', chain_id: 'chain', kind: 'commit' as const }
    const proof = {
      chain_id: 'chain',
      did: 'did:test:reader',
      first_node: null,
      latest_node: null,
      rendezvous: 1,
    }
    const proofNode = { chain_id: 'chain', did: 'did:test:reader', node_id: 'root' }

    await tables.insertInto('hub_chains').values(chain).execute()
    await tables.insertInto('hub_chain_nodes').values(node).execute()
    await tables.insertInto('hub_chain_handovers').values(handover).execute()
    await tables.insertInto('hub_chain_nonces').values(nonce).execute()
    await tables.insertInto('hub_chain_bindings').values(binding).execute()
    await tables.insertInto('hub_chain_proofs').values(proof).execute()
    await tables.insertInto('hub_chain_proof_nodes').values(proofNode).execute()

    expect(await tables.selectFrom('hub_chains').selectAll().execute()).toEqual([chain])
    expect(await tables.selectFrom('hub_chain_nodes').selectAll().execute()).toEqual([node])
    expect(await tables.selectFrom('hub_chain_handovers').selectAll().execute()).toEqual([handover])
    expect(await tables.selectFrom('hub_chain_nonces').selectAll().execute()).toEqual([nonce])
    expect(await tables.selectFrom('hub_chain_bindings').selectAll().execute()).toEqual([binding])
    expect(await tables.selectFrom('hub_chain_proofs').selectAll().execute()).toEqual([proof])
    expect(await tables.selectFrom('hub_chain_proof_nodes').selectAll().execute()).toEqual([
      proofNode,
    ])

    await expect(tables.insertInto('hub_chains').values(chain).execute()).rejects.toThrow()
    await expect(tables.insertInto('hub_chain_nodes').values(node).execute()).rejects.toThrow()
    await expect(
      tables.insertInto('hub_chain_handovers').values(handover).execute(),
    ).rejects.toThrow()
    await expect(tables.insertInto('hub_chain_nonces').values(nonce).execute()).rejects.toThrow()
    await expect(
      tables.insertInto('hub_chain_bindings').values(binding).execute(),
    ).rejects.toThrow()
    await expect(tables.insertInto('hub_chain_proofs').values(proof).execute()).rejects.toThrow()
    await expect(
      tables.insertInto('hub_chain_proof_nodes').values(proofNode).execute(),
    ).rejects.toThrow()

    await tables
      .insertInto('hub_chain_nodes')
      .values({ ...node, node_id: 'other-root' })
      .execute()
    const child = {
      ...node,
      node_id: 'child',
      parent_id: 'root',
      epoch: 1,
      committer_did: 'did:test:sender',
      publish_id: 'publish',
      accepted_seq: '0001',
      rotation: bytes,
      handover: bytes,
      handover_key: bytes,
      adopted_child: 'grandchild',
    }
    await tables.insertInto('hub_chain_nodes').values(child).execute()
    expect(
      await tables
        .selectFrom('hub_chain_nodes')
        .selectAll()
        .where('node_id', '=', 'child')
        .executeTakeFirstOrThrow(),
    ).toEqual(child)
    await expect(
      tables
        .insertInto('hub_chain_nodes')
        .values({ ...child, node_id: 'duplicate' })
        .execute(),
    ).rejects.toThrow()
    await tables
      .insertInto('hub_chain_nodes')
      .values({ ...child, chain_id: 'other-chain' })
      .execute()
    await tables
      .updateTable('hub_chains')
      .set({
        initial_controller_key: bytes,
        controller_key: bytes,
        controller_seq: 1,
        handover_count: 1,
      })
      .execute()
    expect(await tables.selectFrom('hub_chains').selectAll().executeTakeFirstOrThrow()).toEqual({
      ...chain,
      initial_controller_key: bytes,
      controller_key: bytes,
      controller_seq: 1,
      handover_count: 1,
    })
    await tables
      .updateTable('hub_chain_proofs')
      .set({ first_node: 'root', latest_node: 'child', rendezvous: 0 })
      .execute()
    expect(
      await tables.selectFrom('hub_chain_proofs').selectAll().executeTakeFirstOrThrow(),
    ).toEqual({ ...proof, first_node: 'root', latest_node: 'child', rendezvous: 0 })
  })

  test('the down step removes the chain schema and preserves the existing log', async () => {
    const db = await backend.open()
    let migration: Migration | undefined
    db.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        migration = migrations['3-hub-chain']
        return migrations
      },
    })
    const store = await getHubStore(db)
    await store.publish({
      topicID: 'topic',
      senderDID: 'sender',
      retain: 'log',
      payload: new Uint8Array([1]),
    })
    const tables = await hubTables(db)
    expect(migration?.down).toBeDefined()
    if (migration?.down == null) throw new Error('Missing chain down migration')
    await migration.down(tables)
    for (const table of [
      'hub_chains',
      'hub_chain_nodes',
      'hub_chain_heads',
      'hub_chain_handovers',
      'hub_chain_nonces',
      'hub_chain_bindings',
      'hub_chain_proofs',
      'hub_chain_proof_nodes',
    ] as const) {
      await expect(tables.selectFrom(table).selectAll().execute()).rejects.toThrow()
    }
    await expect(tables.selectFrom('hub_messages').select('node_id').execute()).rejects.toThrow()
    expect(await tables.selectFrom('hub_messages').select('topic_id').execute()).toEqual([
      { topic_id: 'topic' },
    ])
    await migration.up(tables)
    expect(await tables.selectFrom('hub_messages').select('node_id').execute()).toEqual([
      { node_id: null },
    ])
  })

  test('an existing unbound log survives the upgrade', async () => {
    const reopen = await backend.createReopenable()
    const legacy = reopen()
    legacy.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        delete migrations['3-hub-chain']
        delete migrations['4-hub-path-reads']
        delete migrations['5-hub-hot-path']
        return migrations
      },
    })
    const legacyTables = await hubTables(legacy)
    const params = {
      topicID: 'topic',
      senderDID: 'did:test:sender',
      payload: new Uint8Array([0, 128, 255]),
      retain: 'log' as const,
      publishID: 'publish',
    }
    const published = { sequenceID: '000000000001' }
    const payload = backend.name === 'postgres' ? Buffer.from(params.payload) : params.payload
    await legacyTables
      .insertInto('hub_messages')
      .values({
        sequence_id: published.sequenceID,
        sender_did: params.senderDID,
        topic_id: params.topicID,
        payload,
        payload_size: payload.length,
        stored_at: Date.now(),
        retain: 'log',
      })
      .execute()
    await legacyTables
      .insertInto('hub_subscriptions')
      .values({
        topic_id: params.topicID,
        subscriber_did: 'did:test:reader',
        last_active_at: Date.now(),
        retention: 0,
      })
      .execute()
    await legacyTables
      .insertInto('hub_topics')
      .values({ topic_id: params.topicID, head: published.sequenceID })
      .execute()
    await legacyTables
      .insertInto('hub_publish_ids')
      .values({
        topic_id: params.topicID,
        publish_id: params.publishID,
        sequence_id: published.sequenceID,
        recorded_at: Date.now(),
      })
      .execute()
    const fetchParams = { topicID: 'topic', subscriberDID: 'did:test:reader' }
    const before = {
      messages: [
        {
          sequenceID: published.sequenceID,
          senderDID: params.senderDID,
          topicID: params.topicID,
          payload: params.payload,
          logPosition: published.sequenceID,
        },
      ],
      head: published.sequenceID,
      oldest: published.sequenceID,
      gap: false,
    }
    await legacy.close()

    const db = reopen()
    db.register(createHubStoreDefinition())
    const upgraded = await getHubStore(db)
    expect(await upgraded.fetchTopic(fetchParams)).toEqual(before)
    expect(await upgraded.publish(params)).toEqual({
      sequenceID: published.sequenceID,
      deduped: true,
      outcome: 'deduplicated',
      storedBytes: 0,
      nodeID: null,
    })
    const tables = await hubTables(db)
    expect(await tables.selectFrom('hub_messages').select('node_id').execute()).toEqual([
      { node_id: null },
    ])
  })
})

describe.each(backends())('path reads migration ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test('upgrading a removed bound frame preserves conservative gaps around the historical floor', async () => {
    const reopen = await backend.createReopenable()
    const legacy = reopen()
    legacy.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        delete migrations['4-hub-path-reads']
        delete migrations['5-hub-hot-path']
        return migrations
      },
    })
    const data = chainFixture()
    const { chain, root } = data
    const topicID = chain.commitTopicID
    const tables = await hubTables(legacy)
    await sql`INSERT INTO ${sql.table('hub_chains')} (
      chain_id, genesis, genesis_key, rendezvous_key, initial_controller_key,
      root_id, commit_topic_id, rendezvous_topic_id, controller_seq, controller_key, handover_count
    ) VALUES (${chain.chainID}, ${chain.genesis}, ${chain.genesisKey}, ${chain.rendezvousKey},
      ${chain.initialControllerKey}, ${chain.rootID}, ${chain.commitTopicID},
      ${chain.rendezvousTopicID}, 0, ${chain.controllerKey}, 0)`.execute(tables)
    await tables
      .insertInto('hub_chain_bindings')
      .values([
        { topic_id: chain.commitTopicID, chain_id: chain.chainID, kind: 'commit' },
        { topic_id: chain.rendezvousTopicID, chain_id: chain.chainID, kind: 'rendezvous' },
      ])
      .execute()
    await tables
      .insertInto('hub_chain_nodes')
      .values({
        chain_id: chain.chainID,
        node_id: root.nodeID,
        parent_id: null,
        epoch: 0,
        key: root.key,
        committer_did: null,
        publish_id: null,
        accepted_seq: null,
        rotation: null,
        delegation: null,
        handover: null,
        handover_key: null,
        state: 'live',
        adopted_child: null,
      })
      .execute()
    await tables
      .insertInto('hub_chain_proofs')
      .values({
        chain_id: chain.chainID,
        did: DID,
        first_node: root.nodeID,
        latest_node: root.nodeID,
        rendezvous: 0,
      })
      .execute()
    await tables
      .insertInto('hub_subscriptions')
      .values({
        topic_id: topicID,
        subscriber_did: DID,
        last_active_at: Date.now(),
      })
      .execute()
    const sequenceID = '000000000002'
    await tables
      .insertInto('hub_messages')
      .values({
        sequence_id: sequenceID,
        topic_id: topicID,
        sender_did: DID,
        payload: backend.name === 'postgres' ? Buffer.from([1]) : new Uint8Array([1]),
        payload_size: 1,
        stored_at: Date.now(),
        retain: 'log',
        node_id: data.root.nodeID,
      })
      .execute()
    await tables.insertInto('hub_topics').values({ topic_id: topicID, head: sequenceID }).execute()
    await tables.deleteFrom('hub_messages').where('sequence_id', '=', sequenceID).execute()
    await tables
      .updateTable('hub_topics')
      .set({ removed_through: sequenceID })
      .where('topic_id', '=', topicID)
      .execute()
    await legacy.close()
    const db = reopen()
    db.register(createHubStoreDefinition())
    const upgraded = await getHubStore(db)
    const view = await upgraded.getChainView({ chainID: data.chain.chainID })
    const proof = await upgraded.getProof({ chainID: data.chain.chainID, did: DID })
    if (view == null || proof == null) throw new Error('Missing upgraded authority')
    const scope = readScope(view, proof)
    if (scope == null) throw new Error('Missing upgraded scope')
    for (const after of [undefined, '000000000001', sequenceID, '000000000003']) {
      const result = await upgraded.fetchTopic({
        topicID,
        subscriberDID: DID,
        scope: {
          ...scope,
          expect: {
            version: view.chain.version,
            proof: { did: DID, firstNode: proof.firstNode, latestNode: proof.latestNode },
          },
        },
        after,
      })
      expect(result.messages).toEqual([])
      expect(result.gap).toBe(after == null || after < sequenceID)
    }
  })

  test('round-trips receipt tags and tombstones and removes path read schema on downgrade', async () => {
    const db = await backend.open()
    let migration: Migration | undefined
    db.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        migration = migrations['4-hub-path-reads']
        return migrations
      },
    })
    await getHubStore(db)
    const tables = await hubTables(db)
    await tables
      .insertInto('hub_publish_ids')
      .values([
        {
          topic_id: 'topic',
          publish_id: 'tagged',
          sequence_id: '1',
          recorded_at: 1,
          node_id: 'root',
        },
        {
          topic_id: 'topic',
          publish_id: 'untagged',
          sequence_id: '2',
          recorded_at: 1,
          node_id: null,
        },
      ])
      .execute()
    expect(
      await tables.selectFrom('hub_publish_ids').select('node_id').orderBy('publish_id').execute(),
    ).toEqual([{ node_id: 'root' }, { node_id: null }])
    await tables.insertInto('hub_topics').values({ topic_id: 'topic', head: '2' }).execute()
    expect(await tables.selectFrom('hub_topics').select('tombstone_floor').execute()).toEqual([
      { tombstone_floor: null },
    ])
    const removed = { topic_id: 'topic', node_id: 'root', sequence_id: '1', stored_at: 42 }
    await tables.insertInto('hub_removed_frames').values(removed).execute()
    expect(await tables.selectFrom('hub_removed_frames').selectAll().execute()).toEqual([removed])
    await expect(
      tables
        .insertInto('hub_removed_frames')
        .values({ ...removed, node_id: 'other' })
        .execute(),
    ).rejects.toThrow()
    if (migration?.down == null) throw new Error('Missing path reads down migration')
    await migration.down(tables)
    await expect(tables.selectFrom('hub_removed_frames').selectAll().execute()).rejects.toThrow()
    await expect(
      tables.selectFrom('hub_topics').select('tombstone_floor').execute(),
    ).rejects.toThrow()
    expect(
      await tables
        .selectFrom('hub_publish_ids')
        .select('sequence_id')
        .orderBy('publish_id')
        .execute(),
    ).toEqual([{ sequence_id: '1' }, { sequence_id: '2' }])
    await expect(tables.selectFrom('hub_publish_ids').select('node_id').execute()).rejects.toThrow()
    await migration.up(tables)
    expect(
      await tables.selectFrom('hub_publish_ids').select('node_id').orderBy('publish_id').execute(),
    ).toEqual([{ node_id: null }, { node_id: null }])
  })
})

describe.each(backends())('chain storage isolation ($name)', (backend) => {
  afterEach(async () => {
    await backend.cleanup()
  })

  test('topic churn creates no permanent lock rows', async () => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const store = await getHubStore(db)
    const tables = await hubTables(db)
    const before = await tables.selectFrom('hub_meta').selectAll().execute()
    for (const topicID of ['churn:a', 'churn:b']) {
      await store.subscribe({ subscriberDID: DID, topicID })
      await store.publish({ senderDID: DID, topicID, payload: new Uint8Array([1]) })
      await store.unsubscribe({ subscriberDID: DID, topicID })
    }
    expect(await tables.selectFrom('hub_meta').selectAll().execute()).toEqual(before)
  })

  test('node-local identifiers and heads are isolated across chains', async () => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const store = await getHubStore(db)
    const tables = await hubTables(db)
    const first = chainFixture()
    const second = chainFixture(10)
    const sharedNodeID = first.root.nodeID
    for (const data of [first, second]) {
      data.root.nodeID = sharedNodeID
      data.chain.rootID = sharedNodeID
      await store.registerChain(data)
      await store.recordProof({ chainID: data.chain.chainID, did: DID, nodeID: sharedNodeID })
    }
    const a = rotationFixture({ chain: first.chain, parent: first.root })
    const b = rotationFixture({ chain: second.chain, parent: second.root })
    b.publishID = a.publishID
    b.chain.child.publishID = a.publishID ?? null
    b.chain.child.nodeID = a.chain.child.nodeID
    const acceptedA = await store.publish(a)
    const acceptedB = await store.publish(b)
    const heads = await tables.selectFrom('hub_chain_heads').selectAll().orderBy('seq').execute()
    expect(heads).toEqual([
      { chain_id: first.chain.chainID, node_id: sharedNodeID, seq: acceptedA.sequenceID },
      { chain_id: second.chain.chainID, node_id: sharedNodeID, seq: acceptedB.sequenceID },
    ])
    const publishID = a.chain.child.publishID
    if (publishID == null) throw new Error('Rotation fixture requires a publish ID')

    expect(
      (
        await store.findAcceptedRotation({
          chainID: first.chain.chainID,
          publishID,
        })
      )?.acceptedSeq,
    ).toBe(acceptedA.sequenceID)
    expect(
      (
        await store.findAcceptedRotation({
          chainID: second.chain.chainID,
          publishID,
        })
      )?.acceptedSeq,
    ).toBe(acceptedB.sequenceID)
  })
})

describe.each(backends())('hot path migration ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test('upgrading to 5-hub-hot-path', async () => {
    const reopen = await backend.createReopenable()
    const legacy = reopen()
    legacy.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        delete migrations['6-hub-transition-reads']
        delete migrations['5-hub-hot-path']
        return migrations
      },
    })
    const tables = await hubTables(legacy)
    await sql`INSERT INTO ${sql.table('hub_chains')} (
      chain_id, genesis, genesis_key, rendezvous_key, initial_controller_key,
      root_id, commit_topic_id, rendezvous_topic_id, controller_seq, controller_key, handover_count
    ) VALUES ('legacy', ${new Uint8Array([1])}, ${new Uint8Array([2])}, ${new Uint8Array([3])},
      NULL, 'root', 'commit', 'rendezvous', 0, NULL, 0)`.execute(tables)
    await tables
      .insertInto('hub_subscriptions')
      .values({
        topic_id: 'subscription',
        subscriber_did: DID,
        last_active_at: 1,
      })
      .execute()
    await tables
      .insertInto('hub_messages')
      .values({
        topic_id: 'mailbox',
        sequence_id: '1',
        sender_did: DID,
        payload: new Uint8Array([1]),
        stored_at: 1,
        retain: 'mailbox',
      })
      .execute()
    await tables
      .insertInto('hub_chain_bindings')
      .values({
        topic_id: 'binding',
        chain_id: 'legacy',
        kind: 'member',
      })
      .execute()
    await tables.insertInto('hub_topics').values({ topic_id: 'topic', head: '1' }).execute()
    await legacy.close()
    const db = reopen()
    db.register(createHubStoreDefinition())
    const upgraded = await hubTables(db)
    expect(
      await upgraded.selectFrom('hub_chains').select(['chain_id', 'version']).execute(),
    ).toEqual([{ chain_id: 'legacy', version: 1 }])
    expect(
      await upgraded.selectFrom('hub_topic_fences').selectAll().orderBy('topic_id').execute(),
    ).toEqual([
      { topic_id: 'binding', touched: 0 },
      { topic_id: 'mailbox', touched: 0 },
      { topic_id: 'subscription', touched: 0 },
      { topic_id: 'topic', touched: 0 },
    ])
  })
})

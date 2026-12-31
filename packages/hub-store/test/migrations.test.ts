import { type Migration, SchemaVersionError, sql } from '@hozon/db'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { hubStoreMigrations } from '../src/migrations.js'
import { chainFixture, DID, rotationFixture } from './chainFixtures.js'
import { backends, hubTables, icuBackend } from './databases.js'

const runners = backends()
const icuURL = inject('postgresICUURL')
const icu = icuBackend()
if (icu != null) runners.push(icu)

describe.each(runners)('fresh hub schema ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test('discovery schema requires one owner per topic', async () => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    await getHubStore(db)
    const tables = await hubTables(db)
    const row = { topic_id: 'discovery', owner_did: 'owner' }
    await tables.insertInto('hub_discovery_topics').values(row).execute()
    expect(await tables.selectFrom('hub_discovery_topics').selectAll().execute()).toEqual([row])
    await expect(
      tables
        .insertInto('hub_discovery_topics')
        .values({ ...row, owner_did: 'other' })
        .execute(),
    ).rejects.toThrow()
  })

  test.skipIf(backend !== icu)('ICU migration DDL is isolated from conformance', async () => {
    if (icuURL == null) throw new Error('ICU database is unavailable')
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const tables = await hubTables(db)
    const { rows } = await sql<{
      database: string
      provider: string
      locale: string
    }>`SELECT datname AS database, datlocprovider AS provider, datlocale AS locale
       FROM pg_database WHERE datname = current_database()`.execute(tables)
    expect(rows[0]?.database).not.toBe(new URL(icuURL).pathname.slice(1))
    expect(rows[0]).toMatchObject({ provider: 'i', locale: 'en' })
  })

  test('fresh schema has exact proof summaries, permanent maxima and required indexes', async () => {
    const db = await backend.open()
    let prefix = ''
    db.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        prefix = ctx.tablePrefix
        return hubStoreMigrations(ctx)
      },
    })
    const store = await getHubStore(db)
    const tables = await hubTables(db)
    const data = chainFixture()
    await store.registerChain(data)
    await store.recordProof({ chainID: data.chain.chainID, did: DID, nodeID: data.root.nodeID })
    expect(await tables.selectFrom('hub_chain_proofs').selectAll().execute()).toEqual([
      { chain_id: data.chain.chainID, did: DID, epoch_proven: 1, rendezvous: 0, revision: 1 },
    ])
    const removal = {
      topic_id: 'topic',
      node_id: data.root.nodeID,
      removed_through: '000000000001',
    }
    await tables.insertInto('hub_node_removals').values(removal).execute()
    expect(await tables.selectFrom('hub_node_removals').selectAll().execute()).toEqual([removal])
    await expect(tables.insertInto('hub_node_removals').values(removal).execute()).rejects.toThrow()
    await tables
      .insertInto('hub_topics')
      .values({ topic_id: 'topic', head: '000000000001' })
      .execute()
    expect(await tables.selectFrom('hub_topics').selectAll().execute()).toEqual([
      { topic_id: 'topic', head: '000000000001', removed_through: null },
    ])
    const indexes = [
      ['hub_messages_topic', ['topic_id', 'retain', 'sequence_id']],
      ['hub_messages_node', ['topic_id', 'node_id', 'sequence_id']],
      ['hub_deliveries_recipient', ['recipient_did', 'sequence_id']],
      ['hub_chain_bindings_chain', ['chain_id', 'topic_id']],
      ['hub_chain_nodes_accepted', ['chain_id', 'accepted_seq']],
      ['hub_chain_nodes_parent', ['chain_id', 'parent_id']],
      ['hub_chain_nodes_publish', ['chain_id', 'publish_id']],
      ['hub_subscriptions_subscriber', ['subscriber_did']],
      ['hub_publish_ids_recorded', ['recorded_at']],
      ['hub_quotas_started', ['started_at']],
      ['hub_chains_commit_topic', ['commit_topic_id']],
    ] as const
    for (const [suffix, columns] of indexes) {
      const name = `${prefix}_${suffix}`
      if (backend.name === 'node-sqlite') {
        const result = await sql<{ name: string }>`PRAGMA index_info(${sql.lit(name)})`.execute(
          tables,
        )
        expect(result.rows.map((row) => row.name)).toEqual(columns)
      } else {
        const result = await sql<{
          indexdef: string
        }>`SELECT indexdef FROM pg_indexes WHERE indexname = ${name}`.execute(tables)
        expect(result.rows[0]?.indexdef).toContain(`(${columns.join(', ')})`)
      }
    }
  })

  test('the migration runs down and up again', async () => {
    const db = await backend.open()
    let init: Migration | undefined
    let prefix = ''
    db.register({
      ...createHubStoreDefinition(),
      migrations(ctx) {
        const migrations = hubStoreMigrations(ctx)
        init = migrations['0-init']
        prefix = ctx.tablePrefix
        return migrations
      },
    })
    await getHubStore(db)
    const tables = await hubTables(db)
    if (init?.down == null) throw new Error('Missing down migration')
    await init.down(tables)
    expect(
      (await tables.introspection.getTables()).filter(
        ({ name }) =>
          name.startsWith(`${prefix}_hub_`) &&
          !name.endsWith('_migration') &&
          !name.endsWith('_migration_lock'),
      ),
    ).toEqual([])
    await init.up(tables)
    expect(await tables.selectFrom('hub_discovery_topics').selectAll().execute()).toEqual([])
    expect(await tables.selectFrom('hub_quotas').selectAll().execute()).toEqual([])
    expect(await tables.selectFrom('hub_node_removals').selectAll().execute()).toEqual([])
    expect(await tables.selectFrom('hub_chain_proofs').selectAll().execute()).toEqual([])
    expect(await tables.selectFrom('hub_sequence').selectAll().execute()).toEqual([
      { id: 0, counter: 0 },
    ])
  })
})

test.each(runners)(
  'a database with the former separate migrations is refused ($name)',
  async (backend) => {
    const reopen = await backend.createReopenable()
    try {
      const former = reopen()
      former.register({
        ...createHubStoreDefinition(),
        migrations: (ctx) => ({
          ...hubStoreMigrations(ctx),
          '1-attribution': { up: async () => {} },
        }),
      })
      await getHubStore(former)
      await former.close()
      const db = reopen()
      db.register(createHubStoreDefinition())
      await expect(getHubStore(db)).rejects.toBeInstanceOf(SchemaVersionError)
    } finally {
      await backend.cleanup()
    }
  },
)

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

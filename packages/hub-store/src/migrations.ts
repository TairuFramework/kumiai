import type { Kysely, Migration, MigrationContext } from '@hozon/db'
import { sql } from '@hozon/db'

import type { HubTables } from './tables.js'

export function hubStoreMigrations(ctx: MigrationContext): Record<string, Migration> {
  const t = ctx.types
  const p = ctx.tablePrefix
  return {
    '8-hub-discovery': {
      async up(db) {
        await db.schema
          .createTable('hub_discovery_topics')
          .addColumn('topic_id', t.text, (col) => col.primaryKey())
          .addColumn('owner_did', t.text, (col) => col.notNull())
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_discovery_topics').execute()
      },
    },
    '7-hub-quotas': {
      async up(db) {
        await db.schema
          .createTable('hub_quotas')
          .addColumn('scope', t.text, (col) => col.notNull())
          .addColumn('key', t.text, (col) => col.notNull())
          .addColumn('used', t.bigint, (col) => col.notNull())
          .addColumn('started_at', t.bigint, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_quotas_pk`, ['scope', 'key'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_quotas_started`)
          .on('hub_quotas')
          .column('started_at')
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_quotas').execute()
      },
    },
    '6-hub-transition-reads': {
      async up(db) {
        await db.schema
          .createIndex(`${p}_hub_chains_commit_topic`)
          .on('hub_chains')
          .column('commit_topic_id')
          .execute()
        await db.schema
          .createIndex(`${p}_hub_chain_nodes_accepted`)
          .on('hub_chain_nodes')
          .columns(['chain_id', 'accepted_seq'])
          .execute()
      },
      async down(db) {
        await db.schema.dropIndex(`${p}_hub_chain_nodes_accepted`).execute()
        await db.schema.dropIndex(`${p}_hub_chains_commit_topic`).execute()
      },
    },
    '5-hub-hot-path': {
      async up(db) {
        await db.schema
          .alterTable('hub_chains')
          .addColumn('version', 'integer', (col) => col.notNull().defaultTo(1))
          .execute()
        await db.schema
          .createTable('hub_topic_fences')
          .addColumn('topic_id', t.text, (col) => col.notNull().primaryKey())
          .addColumn('touched', 'integer', (col) => col.notNull())
          .execute()
        const tables = db as Kysely<HubTables>
        const topics = tables
          .selectFrom('hub_subscriptions')
          .select('topic_id')
          .union(tables.selectFrom('hub_messages').select('topic_id'))
          .union(tables.selectFrom('hub_chain_bindings').select('topic_id'))
          .union(tables.selectFrom('hub_topics').select('topic_id'))
        await tables
          .insertInto('hub_topic_fences')
          .columns(['topic_id', 'touched'])
          .expression(
            tables
              .selectFrom(topics.as('topics'))
              .select(['topic_id', sql<number>`0`.as('touched')]),
          )
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_topic_fences').execute()
        await db.schema.alterTable('hub_chains').dropColumn('version').execute()
      },
    },
    '4-hub-path-reads': {
      async up(db) {
        await db.schema.alterTable('hub_publish_ids').addColumn('node_id', t.text).execute()
        await db.schema
          .createTable('hub_node_removals')
          .addColumn('topic_id', t.text, (col) => col.notNull())
          .addColumn('node_id', t.text, (col) => col.notNull())
          .addColumn('removed_through', t.text, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_node_removals_pk`, ['topic_id', 'node_id'])
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_node_removals').execute()
        await db.schema.alterTable('hub_publish_ids').dropColumn('node_id').execute()
      },
    },
    '3-hub-chain': {
      async up(db) {
        await db.schema
          .createTable('hub_chains')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('genesis', t.binary, (col) => col.notNull())
          .addColumn('genesis_key', t.binary, (col) => col.notNull())
          .addColumn('rendezvous_key', t.binary, (col) => col.notNull())
          .addColumn('initial_controller_key', t.binary)
          .addColumn('root_id', t.text, (col) => col.notNull())
          .addColumn('commit_topic_id', t.text, (col) => col.notNull())
          .addColumn('rendezvous_topic_id', t.text, (col) => col.notNull())
          .addColumn('controller_seq', t.bigint, (col) => col.notNull())
          .addColumn('controller_key', t.binary)
          .addColumn('handover_count', t.bigint, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_chains_pk`, ['chain_id'])
          .execute()
        await db.schema
          .createTable('hub_chain_nodes')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('node_id', t.text, (col) => col.notNull())
          .addColumn('parent_id', t.text)
          .addColumn('epoch', t.bigint, (col) => col.notNull())
          .addColumn('key', t.binary, (col) => col.notNull())
          .addColumn('committer_did', t.text)
          .addColumn('publish_id', t.text)
          .addColumn('accepted_seq', t.text)
          .addColumn('rotation', t.binary)
          .addColumn('delegation', t.binary)
          .addColumn('handover', t.binary)
          .addColumn('handover_key', t.binary)
          .addColumn('state', t.text, (col) => col.notNull())
          .addColumn('adopted_child', t.text)
          .addPrimaryKeyConstraint(`${p}_hub_chain_nodes_pk`, ['chain_id', 'node_id'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_chain_nodes_parent`)
          .on('hub_chain_nodes')
          .columns(['chain_id', 'parent_id'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_chain_nodes_publish`)
          .unique()
          .on('hub_chain_nodes')
          .columns(['chain_id', 'publish_id'])
          .execute()
        await db.schema
          .createTable('hub_chain_heads')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('node_id', t.text, (col) => col.notNull())
          .addColumn('seq', t.text, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_chain_heads_pk`, ['chain_id', 'node_id'])
          .execute()
        await db.schema
          .createTable('hub_chain_handovers')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('idx', t.bigint, (col) => col.notNull())
          .addColumn('handover', t.binary, (col) => col.notNull())
          .addColumn('controller_key', t.binary, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_chain_handovers_pk`, ['chain_id', 'idx'])
          .execute()
        await db.schema
          .createTable('hub_chain_nonces')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('nonce', t.text, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_chain_nonces_pk`, ['chain_id', 'nonce'])
          .execute()
        await db.schema
          .createTable('hub_chain_bindings')
          .addColumn('topic_id', t.text, (col) => col.notNull())
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('kind', t.text, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_chain_bindings_pk`, ['topic_id'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_chain_bindings_chain`)
          .on('hub_chain_bindings')
          .columns(['chain_id', 'topic_id'])
          .execute()
        await db.schema
          .createTable('hub_chain_proofs')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('did', t.text, (col) => col.notNull())
          .addColumn('epoch_proven', t.bigint, (col) => col.notNull().defaultTo(0))
          .addColumn('rendezvous', t.bigint, (col) => col.notNull())
          .addColumn('revision', t.bigint, (col) => col.notNull().defaultTo(0))
          .addPrimaryKeyConstraint(`${p}_hub_chain_proofs_pk`, ['chain_id', 'did'])
          .execute()
        await db.schema
          .createTable('hub_chain_proof_nodes')
          .addColumn('chain_id', t.text, (col) => col.notNull())
          .addColumn('did', t.text, (col) => col.notNull())
          .addColumn('node_id', t.text, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_chain_proof_nodes_pk`, ['chain_id', 'did', 'node_id'])
          .execute()
        await db.schema.alterTable('hub_messages').addColumn('node_id', t.text).execute()
        await db.schema
          .createIndex(`${p}_hub_messages_node`)
          .on('hub_messages')
          .columns(['topic_id', 'node_id', 'sequence_id'])
          .execute()
      },
      async down(db) {
        await db.schema.dropIndex(`${p}_hub_messages_node`).execute()
        await db.schema.alterTable('hub_messages').dropColumn('node_id').execute()
        await db.schema.dropTable('hub_chain_proof_nodes').execute()
        await db.schema.dropTable('hub_chain_proofs').execute()
        await db.schema.dropTable('hub_chain_bindings').execute()
        await db.schema.dropTable('hub_chain_nonces').execute()
        await db.schema.dropTable('hub_chain_handovers').execute()
        await db.schema.dropTable('hub_chain_heads').execute()
        await db.schema.dropTable('hub_chain_nodes').execute()
        await db.schema.dropTable('hub_chains').execute()
      },
    },
    '2-subscription-generation': {
      async up(db) {
        await db.schema
          .alterTable('hub_subscriptions')
          .addColumn('generation', t.text, (col) => col.notNull().defaultTo('0'))
          .execute()
        await db.schema
          .createTable('hub_subscription_sequence')
          .addColumn('id', t.bigint, (col) => col.notNull().primaryKey())
          .addColumn('counter', t.bigint, (col) => col.notNull())
          .execute()
        await (db as Kysely<HubTables>)
          .insertInto('hub_subscription_sequence')
          .values({ id: 0, counter: 0 })
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_subscription_sequence').execute()
        await db.schema.alterTable('hub_subscriptions').dropColumn('generation').execute()
      },
    },
    '1-attribution': {
      async up(db) {
        await db.schema
          .alterTable('hub_messages')
          .addColumn('payload_size', 'integer', (col) => col.notNull().defaultTo(0))
          .execute()
        for (const column of ['account', 'actor', 'via']) {
          await db.schema.alterTable('hub_messages').addColumn(column, t.text).execute()
        }
        await (db as Kysely<HubTables>)
          .updateTable('hub_messages')
          .set({ payload_size: sql<number>`length(${sql.ref('payload')})` })
          .execute()
        await db.schema
          .createTable('hub_meta')
          .addColumn('key', t.text, (col) => col.notNull().primaryKey())
          .addColumn('value', t.text, (col) => col.notNull())
          .execute()
        await (db as Kysely<HubTables>)
          .insertInto('hub_meta')
          .values({ key: 'storeID', value: crypto.randomUUID() })
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_meta').execute()
        for (const column of ['via', 'actor', 'account', 'payload_size']) {
          await db.schema.alterTable('hub_messages').dropColumn(column).execute()
        }
      },
    },
    '0-init': {
      async up(db) {
        await db.schema
          .createTable('hub_messages')
          .addColumn('sequence_id', t.text, (col) => col.notNull().primaryKey())
          .addColumn('sender_did', t.text, (col) => col.notNull())
          .addColumn('topic_id', t.text, (col) => col.notNull())
          .addColumn('payload', t.binary, (col) => col.notNull())
          .addColumn('stored_at', t.bigint, (col) => col.notNull())
          .addColumn('retain', t.text, (col) => col.notNull().defaultTo('mailbox'))
          .execute()
        await db.schema
          .createIndex(`${p}_hub_messages_topic`)
          .on('hub_messages')
          .columns(['topic_id', 'retain', 'sequence_id'])
          .execute()

        await db.schema
          .createTable('hub_deliveries')
          .addColumn('sequence_id', t.text, (col) => col.notNull())
          .addColumn('recipient_did', t.text, (col) => col.notNull())
          .addPrimaryKeyConstraint(`${p}_hub_deliveries_pk`, ['sequence_id', 'recipient_did'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_deliveries_recipient`)
          .on('hub_deliveries')
          .columns(['recipient_did', 'sequence_id'])
          .execute()

        await db.schema
          .createTable('hub_key_packages')
          .addColumn('id', t.serial, (col) => col.primaryKey())
          .addColumn('owner_did', t.text, (col) => col.notNull())
          .addColumn('key_package', t.text, (col) => col.notNull())
          .addColumn('not_after', t.bigint)
          .execute()
        await db.schema
          .createIndex(`${p}_hub_key_packages_owner`)
          .on('hub_key_packages')
          .column('owner_did')
          .execute()

        await db.schema
          .createTable('hub_last_resort_key_packages')
          .addColumn('owner_did', t.text, (col) => col.notNull().primaryKey())
          .addColumn('key_package', t.text, (col) => col.notNull())
          .execute()

        await db.schema
          .createTable('hub_subscriptions')
          .addColumn('topic_id', t.text, (col) => col.notNull())
          .addColumn('subscriber_did', t.text, (col) => col.notNull())
          .addColumn('last_active_at', t.bigint, (col) => col.notNull().defaultTo(0))
          .addColumn('retention', t.bigint, (col) => col.notNull().defaultTo(0))
          .addPrimaryKeyConstraint(`${p}_hub_subscriptions_pk`, ['topic_id', 'subscriber_did'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_subscriptions_subscriber`)
          .on('hub_subscriptions')
          .columns(['subscriber_did'])
          .execute()

        await db.schema
          .createTable('hub_topics')
          .addColumn('topic_id', t.text, (col) => col.notNull().primaryKey())
          .addColumn('head', t.text, (col) => col.notNull())
          .addColumn('removed_through', t.text)
          .execute()

        await db.schema
          .createTable('hub_sequence')
          .addColumn('id', t.bigint, (col) => col.notNull().primaryKey())
          .addColumn('counter', t.bigint, (col) => col.notNull())
          .execute()
        await (db as Kysely<HubTables>)
          .insertInto('hub_sequence')
          .values({ id: 0, counter: 0 })
          .execute()

        await db.schema
          .createTable('hub_publish_ids')
          .addColumn('sender_did', t.text, (col) => col.notNull())
          .addColumn('topic_id', t.text, (col) => col.notNull())
          .addColumn('publish_id', t.text, (col) => col.notNull())
          .addColumn('sequence_id', t.text)
          .addColumn('recorded_at', t.bigint, (col) => col.notNull().defaultTo(0))
          .addPrimaryKeyConstraint(`${p}_hub_publish_ids_pk`, ['topic_id', 'publish_id'])
          .execute()
        await db.schema
          .createIndex(`${p}_hub_publish_ids_recorded`)
          .on('hub_publish_ids')
          .columns(['recorded_at'])
          .execute()
      },
      async down(db) {
        await db.schema.dropTable('hub_publish_ids').execute()
        await db.schema.dropTable('hub_sequence').execute()
        await db.schema.dropTable('hub_topics').execute()
        await db.schema.dropTable('hub_subscriptions').execute()
        await db.schema.dropTable('hub_last_resort_key_packages').execute()
        await db.schema.dropTable('hub_key_packages').execute()
        await db.schema.dropTable('hub_deliveries').execute()
        await db.schema.dropTable('hub_messages').execute()
      },
    },
  }
}

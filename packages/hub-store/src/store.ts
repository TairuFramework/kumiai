import type { Adapter } from '@hozon/adapter'
import type { Kysely } from '@hozon/db'
import { sql, withStoreTransaction } from '@hozon/db'
import type {
  AckParams,
  AdoptByControllerParams,
  BindTopicsParams,
  ChainInfo,
  ChainNodeRecord,
  ChainProofParams,
  ChainProofRecord,
  ChainRecord,
  ChainTopicKind,
  ChainView,
  ConsumeQuotaParams,
  ConsumeQuotaResult,
  CountKeyPackagesParams,
  FetchKeyPackagesParams,
  FetchLastResortKeyPackageParams,
  FetchParams,
  FetchPendingParams,
  FetchResult,
  FetchTopicParams,
  FetchTopicResult,
  FindAcceptedRotationParams,
  GetChainParams,
  GetDiscoveryOwnerParams,
  GetNodeParams,
  GetSubscribersParams,
  GetTopicBindingParams,
  HubStore,
  HubStoreEvents,
  ListPendingChainsParams,
  OccupancyRow,
  PublishParams,
  PublishResult,
  PurgeParams,
  RecordedProof,
  RecordProofParams,
  RegisterChainParams,
  StoredMessage,
  StoredTransition,
  StoreKeyPackageParams,
  StoreLastResortKeyPackageParams,
  SubscribeParams,
  TopicBinding,
  TrimParams,
  UnsubscribeParams,
} from '@kumiai/hub-protocol'
import {
  AuthorizationDeniedError,
  assertQuotaCharges,
  ChainExistsError,
  ControllerStaleError,
  HeadMismatchError,
  InvalidStatementError,
  isWitness,
  KeyPackageQuotaExceededError,
  NodeUnknownError,
  NotSubscribedError,
  ProofRequiredError,
  pathHead,
  pathTo,
  planAdoption,
  QUOTA_RETENTION_MS,
  RetentionExceededError,
  StaleEpochError,
  StaleViewError,
  SubscriptionQuotaExceededError,
  SupersededError,
  TopicInUseError,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import { equalBytes } from '@sozai/bytes'
import { EventEmitter } from '@sozai/event'
import type { Now } from '@sozai/runtime'

import type { HubTables } from './tables.js'

export type HubStoreOptions = {
  now?: Now
  defaultRetention?: number
  maxRetention?: number
  maxDepth?: number
  maxKeyPackagesPerDID?: number
  maxSubscriptionsPerDID?: number
}

class QuotaExceeded extends Error {
  #index: number

  constructor(index: number) {
    super('Quota exceeded')
    this.#index = index
  }

  get index(): number {
    return this.#index
  }
}

const PUBLISH_ID_RETENTION_SECONDS = 365 * 24 * 60 * 60

const DELETE_CHUNK_SIZE = 500

const DEFAULT_MAX_KEY_PACKAGES_PER_DID = 100
const DEFAULT_MAX_SUBSCRIPTIONS_PER_DID = 1000

function toBytes(value: Uint8Array): Uint8Array {
  return new Uint8Array(value as unknown as ArrayLike<number>)
}

function transitionFields(row: {
  rotation?: Uint8Array | null
  handover?: Uint8Array | null
  delegation?: Uint8Array | null
}): { transition?: StoredTransition } {
  return row.rotation == null
    ? {}
    : {
        transition: {
          rotation: toBytes(row.rotation),
          handover: row.handover == null ? null : toBytes(row.handover),
          delegation: row.delegation == null ? null : toBytes(row.delegation),
        },
      }
}

export type CreateHubStoreParams = {
  db: Kysely<HubTables>
  adapter: Adapter
  options?: HubStoreOptions
}

export type HubSubscriptionReaper = {
  purgeSubscriptions(params: {
    olderThan: number
  }): Promise<Array<{ topicID: string; subscriberDID: string }>>
}

export type SQLHubStore = HubStore &
  HubSubscriptionReaper & {
    occupancy(): Promise<Array<OccupancyRow>>
    storeID(): Promise<string>
  }

export function createHubStore(params: CreateHubStoreParams): SQLHubStore {
  const { db, adapter, options = {} } = params
  const wallNow = options.now ?? (() => Date.now())
  const nowSeconds = (): number => Math.floor(wallNow() / 1000)
  const defaultRetention = options.defaultRetention ?? 0
  const maxRetention = options.maxRetention ?? 30 * 24 * 60 * 60
  const maxDepth = options.maxDepth ?? 1000
  const maxKeyPackagesPerDID = options.maxKeyPackagesPerDID ?? DEFAULT_MAX_KEY_PACKAGES_PER_DID
  const maxSubscriptionsPerDID = options.maxSubscriptionsPerDID ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_DID

  const events = new EventEmitter<HubStoreEvents>()

  function readSnapshot<Result>(fn: (trx: Kysely<HubTables>) => Promise<Result>): Promise<Result> {
    return db.isTransaction
      ? fn(db)
      : db.transaction().setIsolationLevel('repeatable read').execute(fn)
  }

  async function boundTransaction(trx: Kysely<HubTables>): Promise<void> {
    if (db.isTransaction && adapter.kind === 'postgres') {
      const result = await sql<{
        isolation: string
      }>`SELECT current_setting('transaction_isolation') AS isolation`.execute(trx)
      if (!['repeatable read', 'serializable'].includes(result.rows[0]?.isolation ?? ''))
        throw new Error('A bound read needs a repeatable read transaction')
    }
  }

  async function validateRead({
    trx,
    chainID,
    did,
    expect,
  }: {
    trx: Kysely<HubTables>
    chainID: string
    did: string
    expect: FetchPendingParams['expect']
  }) {
    const chain = await trx
      .selectFrom('hub_chains')
      .select('version')
      .where('chain_id', '=', chainID)
      .executeTakeFirst()
    const proof = await trx
      .selectFrom('hub_chain_proofs')
      .selectAll()
      .where('chain_id', '=', chainID)
      .where('did', '=', did)
      .executeTakeFirst()
    if (
      chain?.version !== expect.version ||
      expect.proof.did !== did ||
      proof == null ||
      proof.revision !== expect.proof.revision
    )
      throw new StaleViewError('Chain version or reader proof changed')
    return proof
  }

  async function deleteFrames(
    executor: Kysely<HubTables>,
    sequenceIDs: Array<string>,
  ): Promise<void> {
    for (let index = 0; index < sequenceIDs.length; index += DELETE_CHUNK_SIZE) {
      const chunk = sequenceIDs.slice(index, index + DELETE_CHUNK_SIZE)
      await executor.deleteFrom('hub_deliveries').where('sequence_id', 'in', chunk).execute()
      await executor.deleteFrom('hub_messages').where('sequence_id', 'in', chunk).execute()
    }
  }

  type RecordRemovalsParams = {
    executor: Kysely<HubTables>
    rows: Array<{
      topic_id: string
      node_id: string | null
      sequence_id: string
      stored_at: number
    }>
  }

  async function recordRemovals({ executor, rows }: RecordRemovalsParams): Promise<void> {
    const maxima = new Map<string, Map<string, string>>()
    for (const row of rows) {
      if (row.node_id == null) continue
      const topic = maxima.get(row.topic_id) ?? new Map<string, string>()
      const previous = topic.get(row.node_id)
      if (previous == null || row.sequence_id > previous) topic.set(row.node_id, row.sequence_id)
      maxima.set(row.topic_id, topic)
    }
    for (const [topicID, nodes] of maxima) {
      for (const [nodeID, position] of nodes) {
        await executor
          .insertInto('hub_node_removals')
          .values({ topic_id: topicID, node_id: nodeID, removed_through: position })
          .onConflict((oc) =>
            oc.columns(['topic_id', 'node_id']).doUpdateSet((eb) => ({
              removed_through: eb
                .case()
                .when(
                  eb.ref('excluded.removed_through'),
                  '>',
                  eb.ref('hub_node_removals.removed_through'),
                )
                .then(eb.ref('excluded.removed_through'))
                .else(eb.ref('hub_node_removals.removed_through'))
                .end(),
            })),
          )
          .execute()
      }
    }
  }

  type AdvanceRemovedThroughParams = {
    executor: Kysely<HubTables>
    topicID: string
    sequenceID: string
  }

  async function advanceRemovedThrough({
    executor,
    topicID,
    sequenceID,
  }: AdvanceRemovedThroughParams): Promise<void> {
    await executor
      .updateTable('hub_topics')
      .set({ removed_through: sequenceID })
      .where('topic_id', '=', topicID)
      .where((eb) => {
        return eb.or([eb('removed_through', 'is', null), eb('removed_through', '<', sequenceID)])
      })
      .execute()
  }

  async function lockTopic(trx: Kysely<HubTables>, topicID: string): Promise<string | null> {
    const row = await trx
      .selectFrom('hub_topics')
      .select('head')
      .where('topic_id', '=', topicID)
      .$if(adapter.kind === 'postgres', (qb) => qb.forUpdate())
      .executeTakeFirst()
    return row?.head ?? null
  }

  async function fenceTopics(trx: Kysely<HubTables>, topicIDs: Array<string>): Promise<void> {
    for (const topicID of [...new Set(topicIDs)].sort()) {
      await trx
        .insertInto('hub_topic_fences')
        .values({ topic_id: topicID, touched: 0 })
        .onConflict((oc) =>
          oc
            .column('topic_id')
            .doUpdateSet({ touched: sql<number>`1 - ${sql.ref('hub_topic_fences.touched')}` }),
        )
        .execute()
    }
  }

  type AssertBindingParams = {
    trx: Kysely<HubTables>
    topicID: string
    input?: PublishParams['chain'] | TopicBinding
  }

  async function assertBinding({ trx, topicID, input }: AssertBindingParams): Promise<void> {
    const binding = await trx
      .selectFrom('hub_chain_bindings')
      .selectAll()
      .where('topic_id', '=', topicID)
      .executeTakeFirst()
    if (input == null) {
      if (binding != null) throw new ProofRequiredError(topicID)
    } else if (
      binding?.chain_id !== input.chainID ||
      binding.kind !== (input.kind === 'rotation' ? 'commit' : input.kind)
    ) {
      throw new InvalidStatementError('Topic binding mismatch')
    }
  }

  function encodeBinary(value: Uint8Array): Uint8Array {
    return adapter.encodeBinary(value) as Uint8Array
  }

  function asChain(row: HubTables['hub_chains']): ChainRecord {
    return {
      chainID: row.chain_id,
      version: row.version,
      genesis: toBytes(row.genesis),
      genesisKey: toBytes(row.genesis_key),
      rendezvousKey: toBytes(row.rendezvous_key),
      initialControllerKey:
        row.initial_controller_key == null ? null : toBytes(row.initial_controller_key),
      rootID: row.root_id,
      commitTopicID: row.commit_topic_id,
      rendezvousTopicID: row.rendezvous_topic_id,
      controllerSeq: row.controller_seq,
      controllerKey: row.controller_key == null ? null : toBytes(row.controller_key),
      handoverCount: row.handover_count,
    }
  }

  function asNode(row: HubTables['hub_chain_nodes']): ChainNodeRecord {
    return {
      chainID: row.chain_id,
      nodeID: row.node_id,
      parentID: row.parent_id,
      epoch: row.epoch,
      key: toBytes(row.key),
      committerDID: row.committer_did,
      publishID: row.publish_id,
      acceptedSeq: row.accepted_seq,
      rotation: row.rotation == null ? null : toBytes(row.rotation),
      delegation: row.delegation == null ? null : toBytes(row.delegation),
      handover: row.handover == null ? null : toBytes(row.handover),
      handoverKey: row.handover_key == null ? null : toBytes(row.handover_key),
      state: row.state,
      adoptedChild: row.adopted_child,
    }
  }

  async function lockChain(trx: Kysely<HubTables>, chainID: string): Promise<ChainRecord | null> {
    const row = await trx
      .selectFrom('hub_chains')
      .selectAll()
      .where('chain_id', '=', chainID)
      .$if(adapter.kind === 'postgres', (qb) => qb.forUpdate())
      .executeTakeFirst()
    return row == null ? null : asChain(row)
  }

  async function lockChainShared(
    trx: Kysely<HubTables>,
    chainID: string,
  ): Promise<ChainRecord | null> {
    const row = await trx
      .selectFrom('hub_chains')
      .selectAll()
      .where('chain_id', '=', chainID)
      .$if(adapter.kind === 'postgres', (qb) => qb.forShare())
      .executeTakeFirst()
    return row == null ? null : asChain(row)
  }

  type ReadNodeParams = {
    trx: Kysely<HubTables>
    chainID: string
    nodeID: string
  }

  async function readNode({
    trx,
    chainID,
    nodeID,
  }: ReadNodeParams): Promise<ChainNodeRecord | null> {
    const row = await trx
      .selectFrom('hub_chain_nodes')
      .selectAll()
      .where('chain_id', '=', chainID)
      .where('node_id', '=', nodeID)
      .executeTakeFirst()
    return row == null ? null : asNode(row)
  }

  async function assertTopicUnused(trx: Kysely<HubTables>, topicID: string): Promise<void> {
    const binding = await trx
      .selectFrom('hub_chain_bindings')
      .select('chain_id')
      .where('topic_id', '=', topicID)
      .executeTakeFirst()
    const message = await trx
      .selectFrom('hub_messages')
      .select('sequence_id')
      .where('topic_id', '=', topicID)
      .executeTakeFirst()
    const subscription = await trx
      .selectFrom('hub_subscriptions')
      .select('subscriber_did')
      .where('topic_id', '=', topicID)
      .executeTakeFirst()
    if (binding != null || message != null || subscription != null)
      throw new TopicInUseError(topicID)
  }

  type InsertBindingParams = {
    trx: Kysely<HubTables>
    chainID: string
    topicID: string
    kind: ChainTopicKind
  }

  async function insertBinding({
    trx,
    chainID,
    topicID,
    kind,
  }: InsertBindingParams): Promise<void> {
    const inserted = await trx
      .insertInto('hub_chain_bindings')
      .values({ chain_id: chainID, topic_id: topicID, kind })
      .onConflict((oc) => oc.column('topic_id').doNothing())
      .returning('topic_id')
      .executeTakeFirst()
    if (inserted == null) throw new TopicInUseError(topicID)
  }

  async function insertNode(trx: Kysely<HubTables>, node: ChainNodeRecord): Promise<void> {
    await trx
      .insertInto('hub_chain_nodes')
      .values({
        chain_id: node.chainID,
        node_id: node.nodeID,
        parent_id: node.parentID,
        epoch: node.epoch,
        key: encodeBinary(node.key),
        committer_did: node.committerDID,
        publish_id: node.publishID,
        accepted_seq: node.acceptedSeq,
        rotation: node.rotation == null ? null : encodeBinary(node.rotation),
        delegation: node.delegation == null ? null : encodeBinary(node.delegation),
        handover: node.handover == null ? null : encodeBinary(node.handover),
        handover_key: node.handoverKey == null ? null : encodeBinary(node.handoverKey),
        state: node.state,
        adopted_child: node.adoptedChild,
      })
      .execute()
  }

  async function chainView(trx: Kysely<HubTables>, chain: ChainRecord): Promise<ChainView> {
    const rows = await trx
      .selectFrom('hub_chain_nodes')
      .selectAll()
      .where('chain_id', '=', chain.chainID)
      .execute()
    const headRows = await trx
      .selectFrom('hub_chain_heads')
      .selectAll()
      .where('chain_id', '=', chain.chainID)
      .execute()
    return {
      chain,
      nodes: new Map(rows.map((row) => [row.node_id, asNode(row)])),
      commitHeadByNode: new Map(headRows.map((row) => [row.node_id, row.seq])),
    }
  }

  type AdoptParams = { trx: Kysely<HubTables>; view: ChainView; childID: string }

  async function adopt({ trx, view, childID }: AdoptParams): Promise<void> {
    const plan = planAdoption(view, childID)
    await trx
      .updateTable('hub_chain_nodes')
      .set({ state: 'superseded', adopted_child: childID })
      .where('chain_id', '=', view.chain.chainID)
      .where('node_id', '=', plan.superseded)
      .execute()
    if (plan.dead.length > 0)
      await trx
        .updateTable('hub_chain_nodes')
        .set({ state: 'dead' })
        .where('chain_id', '=', view.chain.chainID)
        .where('node_id', 'in', plan.dead)
        .execute()
    let deepestID = childID
    while (view.nodes.get(deepestID)?.adoptedChild != null) {
      deepestID = view.nodes.get(deepestID)?.adoptedChild ?? deepestID
    }
    const path = pathTo(view, deepestID).filter((node) => node.handover !== null)
    for (const [index, node] of path.entries()) {
      if (node.handover == null || node.handoverKey == null)
        throw new InvalidStatementError('Missing handover key')
      const handover = encodeBinary(node.handover)
      const controllerKey = encodeBinary(node.handoverKey)
      await trx
        .insertInto('hub_chain_handovers')
        .values({
          chain_id: view.chain.chainID,
          idx: index + 1,
          handover,
          controller_key: controllerKey,
        })
        .onConflict((oc) =>
          oc.columns(['chain_id', 'idx']).doUpdateSet({
            handover,
            controller_key: controllerKey,
          }),
        )
        .execute()
    }
    await trx
      .deleteFrom('hub_chain_handovers')
      .where('chain_id', '=', view.chain.chainID)
      .where('idx', '>', path.length)
      .execute()
    const controllerKey = path.at(-1)?.handoverKey ?? view.chain.initialControllerKey
    await trx
      .updateTable('hub_chains')
      .set({
        controller_key: controllerKey == null ? null : encodeBinary(controllerKey),
        handover_count: path.length,
        version: sql<number>`version + 1`,
      })
      .where('chain_id', '=', view.chain.chainID)
      .execute()
  }

  async function findAcceptedRotation(
    { chainID, publishID }: FindAcceptedRotationParams,
    trx: Kysely<HubTables> = db,
  ): Promise<ChainNodeRecord | null> {
    const row = await trx
      .selectFrom('hub_chain_nodes')
      .selectAll()
      .where('chain_id', '=', chainID)
      .where('publish_id', '=', publishID)
      .executeTakeFirst()
    return row == null ? null : asNode(row)
  }

  async function adoptByController({
    chainID,
    parentID,
    childID,
    seq,
    controllerKey,
  }: AdoptByControllerParams): Promise<void> {
    await withStoreTransaction(db, async (trx) => {
      const chain = await lockChain(trx, chainID)
      if (chain == null) throw new NodeUnknownError(chainID)
      if (chain.controllerKey == null || !equalBytes(chain.controllerKey, controllerKey))
        throw new ControllerStaleError(chainID)
      const view = await chainView(trx, chain)
      const parent = view.nodes.get(parentID)
      const child = view.nodes.get(childID)
      if (parent == null || child == null) throw new NodeUnknownError(childID)
      if (child.parentID !== parentID) throw new InvalidStatementError(childID)
      if (parent.adoptedChild === childID) return
      if (seq !== chain.controllerSeq + 1) throw new ControllerStaleError(chainID)
      await adopt({ trx, view, childID })
      await trx
        .updateTable('hub_chains')
        .set({ controller_seq: seq })
        .where('chain_id', '=', chainID)
        .execute()
    })
  }

  async function registerChain({
    chain,
    root,
  }: RegisterChainParams): Promise<'registered' | 'existing'> {
    return await withStoreTransaction(db, async (trx) => {
      let existing = await lockChain(trx, chain.chainID)
      if (existing == null) {
        const inserted = await trx
          .insertInto('hub_chains')
          .values({
            chain_id: chain.chainID,
            version: 1,
            genesis: encodeBinary(chain.genesis),
            genesis_key: encodeBinary(chain.genesisKey),
            rendezvous_key: encodeBinary(chain.rendezvousKey),
            initial_controller_key:
              chain.initialControllerKey == null ? null : encodeBinary(chain.initialControllerKey),
            root_id: chain.rootID,
            commit_topic_id: chain.commitTopicID,
            rendezvous_topic_id: chain.rendezvousTopicID,
            controller_seq: chain.controllerSeq,
            controller_key: chain.controllerKey == null ? null : encodeBinary(chain.controllerKey),
            handover_count: chain.handoverCount,
          })
          .onConflict((oc) => oc.column('chain_id').doNothing())
          .returning('chain_id')
          .executeTakeFirst()
        if (inserted == null) existing = await lockChain(trx, chain.chainID)
      }
      if (existing != null) {
        if (equalBytes(existing.genesis, chain.genesis)) return 'existing'
        throw new ChainExistsError(chain.chainID)
      }
      const topicIDs = [...new Set([chain.commitTopicID, chain.rendezvousTopicID])].sort()
      await fenceTopics(trx, topicIDs)
      for (const topicID of topicIDs) await assertTopicUnused(trx, topicID)
      await insertBinding({
        trx,
        chainID: chain.chainID,
        topicID: chain.commitTopicID,
        kind: 'commit',
      })
      await insertBinding({
        trx,
        chainID: chain.chainID,
        topicID: chain.rendezvousTopicID,
        kind: 'rendezvous',
      })
      await insertNode(trx, root)
      return 'registered'
    })
  }

  async function bindTopics({ chainID, did, topicIDs }: BindTopicsParams): Promise<void> {
    await withStoreTransaction(db, async (trx) => {
      await lockChain(trx, chainID)
      const sortedTopicIDs = [...new Set(topicIDs)].sort()
      await fenceTopics(trx, sortedTopicIDs)
      const possessed = await trx
        .selectFrom('hub_chain_proof_nodes as proof')
        .innerJoin('hub_chain_nodes as node', (join) =>
          join
            .onRef('node.chain_id', '=', 'proof.chain_id')
            .onRef('node.node_id', '=', 'proof.node_id'),
        )
        .select(['node.state', 'node.node_id'])
        .where('proof.chain_id', '=', chainID)
        .where('proof.did', '=', did)
        .execute()
      if (possessed.length === 0) throw new ProofRequiredError(did)
      if (!possessed.some((node) => node.state === 'live')) {
        possessed.sort((a, b) => (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0))
        const superseded = possessed.find((node) => node.state === 'superseded')
        if (superseded != null) throw new StaleEpochError(superseded.node_id)
        const dead = possessed.find((node) => node.state === 'dead')
        if (dead == null) throw new NodeUnknownError(chainID)
        throw new SupersededError(dead.node_id)
      }
      for (const topicID of sortedTopicIDs) {
        const binding = await trx
          .selectFrom('hub_chain_bindings')
          .select('chain_id')
          .where('topic_id', '=', topicID)
          .executeTakeFirst()
        if (binding?.chain_id === chainID) continue
        await assertTopicUnused(trx, topicID)
        await insertBinding({ trx, chainID, topicID, kind: 'member' })
      }
    })
  }

  async function getTopicBinding({ topicID }: GetTopicBindingParams): Promise<TopicBinding | null> {
    const row = await db
      .selectFrom('hub_chain_bindings')
      .selectAll()
      .where('topic_id', '=', topicID)
      .executeTakeFirst()
    return row == null ? null : { chainID: row.chain_id, kind: row.kind }
  }

  async function getChainVersion({ chainID }: GetChainParams): Promise<number | null> {
    const row = await db
      .selectFrom('hub_chains')
      .select('version')
      .where('chain_id', '=', chainID)
      .executeTakeFirst()
    return row?.version ?? null
  }

  async function getChainView({ chainID }: GetChainParams): Promise<ChainView | null> {
    return await readSnapshot(async (trx) => {
      const row = await trx
        .selectFrom('hub_chains')
        .selectAll()
        .where('chain_id', '=', chainID)
        .executeTakeFirst()

      return row == null ? null : await chainView(trx, asChain(row))
    })
  }

  async function getChain({ chainID, nodes }: GetChainParams): Promise<ChainInfo | null> {
    return await readSnapshot(async (trx) => {
      const row = await trx
        .selectFrom('hub_chains')
        .selectAll()
        .where('chain_id', '=', chainID)
        .executeTakeFirst()
      if (row == null) return null
      const chain = asChain(row)
      const rows = await trx
        .selectFrom('hub_chain_handovers')
        .select('handover')
        .where('chain_id', '=', chainID)
        .orderBy('idx', 'asc')
        .execute()
      const view = nodes != null && nodes.length > 0 ? await chainView(trx, chain) : null

      return {
        chain,
        handovers: rows.map((row) => toBytes(row.handover)),
        controllerKey: chain.controllerKey,
        ...(nodes == null
          ? {}
          : {
              nodes: nodes.map((nodeID) => {
                const node = view?.nodes.get(nodeID)
                return {
                  nodeID,
                  state: node?.state ?? null,
                  adoptedChild: node?.adoptedChild ?? null,
                  head: view !== null && node != null ? pathHead(view, nodeID) : null,
                }
              }),
            }),
      }
    })
  }

  async function getNode({ chainID, nodeID }: GetNodeParams): Promise<ChainNodeRecord | null> {
    return await readNode({ trx: db, chainID, nodeID })
  }

  async function recordProof({ chainID, did, nodeID }: RecordProofParams): Promise<RecordedProof> {
    return await withStoreTransaction(db, async (trx) => {
      const chain = await lockChain(trx, chainID)
      if (chain == null) throw new NodeUnknownError(chainID)
      const view = await chainView(trx, chain)
      const node = view.nodes.get(nodeID)
      if (node == null) throw new NodeUnknownError(nodeID)
      const parent = node.parentID == null ? undefined : view.nodes.get(node.parentID)
      const history = await trx
        .selectFrom('hub_chain_proof_nodes')
        .select('node_id')
        .where('chain_id', '=', chainID)
        .where('did', '=', did)
        .execute()
      let adoptedChild = parent?.adoptedChild ?? null
      if (
        parent?.state === 'live' &&
        parent.adoptedChild !== nodeID &&
        isWitness({ provenNodes: new Set(history.map((row) => row.node_id)), child: node, did })
      ) {
        await adopt({ trx, view, childID: nodeID })
        adoptedChild = nodeID
      }
      const inserted = await trx
        .insertInto('hub_chain_proof_nodes')
        .values({ chain_id: chainID, did, node_id: nodeID })
        .onConflict((oc) => oc.columns(['chain_id', 'did', 'node_id']).doNothing())
        .returning('node_id')
        .executeTakeFirst()
      if (inserted != null) {
        await trx
          .insertInto('hub_chain_proofs')
          .values({ chain_id: chainID, did, epoch_proven: 1, revision: 1, rendezvous: 0 })
          .onConflict((oc) =>
            oc.columns(['chain_id', 'did']).doUpdateSet((eb) => ({
              epoch_proven: 1,
              revision: eb('hub_chain_proofs.revision', '+', 1),
            })),
          )
          .execute()
      }
      return { node: nodeID, live: node.state === 'live', adoptedChild }
    })
  }

  async function recordRendezvousProof({ chainID, did }: ChainProofParams): Promise<void> {
    await withStoreTransaction(db, async (trx) => {
      const chain = await lockChain(trx, chainID)
      if (chain == null) throw new NodeUnknownError(chainID)
      await trx
        .insertInto('hub_chain_proofs')
        .values({ chain_id: chainID, did, epoch_proven: 0, revision: 1, rendezvous: 1 })
        .onConflict((oc) =>
          oc
            .columns(['chain_id', 'did'])
            .doUpdateSet((eb) => ({
              rendezvous: 1,
              revision: eb('hub_chain_proofs.revision', '+', 1),
            }))
            .where('hub_chain_proofs.rendezvous', '=', 0),
        )
        .execute()
    })
  }

  async function getProof({ chainID, did }: ChainProofParams): Promise<ChainProofRecord | null> {
    const row = await db
      .selectFrom('hub_chain_proofs')
      .selectAll()
      .where('chain_id', '=', chainID)
      .where('did', '=', did)
      .executeTakeFirst()
    return row == null
      ? null
      : {
          chainID,
          did,
          epochProven: row.epoch_proven === 1,
          revision: row.revision,
          rendezvous: row.rendezvous === 1,
        }
  }

  async function nextSequenceID(trx: Kysely<HubTables>): Promise<string> {
    const row = await trx
      .updateTable('hub_sequence')
      .set((eb) => ({ counter: eb('counter', '+', 1) }))
      .where('id', '=', 0)
      .returning('counter')
      .executeTakeFirstOrThrow()
    return String(row.counter).padStart(12, '0')
  }

  async function evictDepth(trx: Kysely<HubTables>, topicID: string): Promise<void> {
    if (maxDepth === Number.POSITIVE_INFINITY) return
    const logRows = await trx
      .selectFrom('hub_messages')
      .select(['topic_id', 'node_id', 'sequence_id', 'stored_at'])
      .where('topic_id', '=', topicID)
      .where('retain', '=', 'log')
      .orderBy('sequence_id', 'asc')
      .execute()
    if (logRows.length <= maxDepth) return
    const removedRows = logRows.slice(0, logRows.length - maxDepth)
    const evict = removedRows.map((r) => r.sequence_id)
    await recordRemovals({ executor: trx, rows: removedRows })
    await deleteFrames(trx, evict)
    await advanceRemovedThrough({
      executor: trx,
      topicID,
      sequenceID: evict[evict.length - 1] as string,
    })
  }

  async function publish(publishParams: PublishParams): Promise<PublishResult> {
    const input = publishParams.chain
    const rotation = input?.kind === 'rotation' ? input : null
    const retain = rotation == null ? (publishParams.retain ?? 'mailbox') : 'log'
    const { senderDID, topicID } = publishParams

    return await withStoreTransaction(db, async (trx) => {
      const lock = rotation == null ? lockChainShared : lockChain
      const chain = input == null ? null : await lock(trx, input.chainID)
      await fenceTopics(trx, [topicID])
      await assertBinding({ trx, topicID, input })
      if (input != null && chain == null) throw new NodeUnknownError(input.chainID)
      let view: ChainView | null = null
      let nodeID: string | null = null
      let memberNode: ChainNodeRecord | null = null
      if (input != null && chain != null) {
        if (rotation != null) {
          const accepted =
            publishParams.publishID == null
              ? null
              : await findAcceptedRotation(
                  {
                    chainID: input.chainID,
                    publishID: publishParams.publishID,
                  },
                  trx,
                )
          if (accepted != null) {
            if (
              accepted.rotation == null ||
              rotation.child.rotation == null ||
              !equalBytes(accepted.rotation, rotation.child.rotation) ||
              accepted.committerDID !== senderDID
            )
              throw new InvalidStatementError('Rotation replay mismatch')
            if (accepted.acceptedSeq == null)
              throw new InvalidStatementError('Missing accepted sequence')
            return {
              sequenceID: accepted.acceptedSeq,
              nodeID: accepted.parentID,
              deduped: true,
              outcome: 'deduplicated',
              storedBytes: 0,
            }
          }
          view = await chainView(trx, chain)
          const parent = view.nodes.get(rotation.parentID)
          if (parent == null) throw new NodeUnknownError(rotation.parentID)
          if (parent.state !== 'live') throw new SupersededError(parent.nodeID)
          if (rotation.delegationNonce == null) {
            const proof = await trx
              .selectFrom('hub_chain_proof_nodes')
              .select('node_id')
              .where('chain_id', '=', input.chainID)
              .where('did', '=', senderDID)
              .where('node_id', '=', parent.nodeID)
              .executeTakeFirst()
            if (proof == null) throw new ProofRequiredError(senderDID)
          }
          if (view.nodes.has(rotation.child.nodeID))
            throw new InvalidStatementError(rotation.child.nodeID)
          if (
            publishParams.publishID == null ||
            publishParams.expectedHead === undefined ||
            (publishParams.retain != null && publishParams.retain !== 'log') ||
            rotation.child.publishID !== publishParams.publishID ||
            rotation.child.committerDID !== senderDID
          )
            throw new InvalidStatementError('Invalid rotation inputs')
          if (pathHead(view, parent.nodeID) !== publishParams.expectedHead)
            throw new HeadMismatchError('Head mismatch')
          if (rotation.delegationNonce != null) {
            const spent = await trx
              .insertInto('hub_chain_nonces')
              .values({ chain_id: input.chainID, nonce: rotation.delegationNonce })
              .onConflict((oc) => oc.columns(['chain_id', 'nonce']).doNothing())
              .returning('nonce')
              .executeTakeFirst()
            if (spent == null) throw new InvalidStatementError('Spent delegation nonce')
          }
          nodeID = parent.nodeID
        } else {
          if (input.kind === 'member') {
            const node = await readNode({ trx, chainID: input.chainID, nodeID: input.nodeID })
            if (node == null) throw new NodeUnknownError(input.nodeID)
            const membership = await trx
              .selectFrom('hub_chain_proof_nodes')
              .select('node_id')
              .where('chain_id', '=', input.chainID)
              .where('did', '=', senderDID)
              .where('node_id', '=', input.nodeID)
              .executeTakeFirst()
            if (membership == null) throw new ProofRequiredError(senderDID)
            nodeID = input.nodeID
            memberNode = node
          } else {
            const proof = await trx
              .selectFrom('hub_chain_proofs')
              .selectAll()
              .where('chain_id', '=', input.chainID)
              .where('did', '=', senderDID)
              .executeTakeFirst()
            if (proof == null || (proof.rendezvous !== 1 && proof.epoch_proven !== 1))
              throw new ProofRequiredError(senderDID)
          }
        }
      }
      if (rotation == null && publishParams.publishID != null) {
        const existing = await trx
          .selectFrom('hub_publish_ids')
          .select(['sequence_id', 'node_id', 'sender_did'])
          .where('topic_id', '=', topicID)
          .where('publish_id', '=', publishParams.publishID)
          .executeTakeFirst()
        if (existing != null) {
          if (input?.kind === 'member' && existing.sender_did !== senderDID)
            throw new InvalidStatementError('Publish replay sender mismatch')
          if (existing.sequence_id == null) throw new Error('Incomplete publish-id record')
          return {
            sequenceID: existing.sequence_id,
            nodeID: existing.node_id,
            deduped: true,
            outcome: 'deduplicated',
            storedBytes: 0,
          }
        }
      }
      if (memberNode?.state === 'superseded') throw new StaleEpochError(memberNode.nodeID)
      if (memberNode?.state === 'dead') throw new SupersededError(memberNode.nodeID)
      if (rotation == null && publishParams.publishID != null) {
        await trx
          .insertInto('hub_publish_ids')
          .values({
            topic_id: topicID,
            publish_id: publishParams.publishID,
            sequence_id: null,
            sender_did: senderDID,
            node_id: nodeID,
            recorded_at: wallNow(),
          })
          .execute()
      }

      const topicRow = await trx
        .selectFrom('hub_topics')
        .select('head')
        .where('topic_id', '=', topicID)
        .executeTakeFirst()
      const currentHead = topicRow?.head ?? null

      if (
        rotation == null &&
        publishParams.expectedHead !== undefined &&
        currentHead !== publishParams.expectedHead
      ) {
        throw new HeadMismatchError(
          input == null
            ? `head mismatch: expected ${String(publishParams.expectedHead)}, current ${String(currentHead)}`
            : 'Head mismatch',
        )
      }

      const subscriberRows = await trx
        .selectFrom('hub_subscriptions')
        .select('subscriber_did')
        .where('topic_id', '=', topicID)
        .execute()
      const recipients = subscriberRows
        .map((r) => r.subscriber_did)
        .filter((did) => did !== senderDID)

      const inserted = retain === 'log' || recipients.length > 0
      const payload = inserted ? encodeBinary(publishParams.payload) : null
      const storedBytes = payload?.byteLength ?? 0
      const sequenceID = await nextSequenceID(trx)
      if (payload != null) {
        await trx
          .insertInto('hub_messages')
          .values({
            sequence_id: sequenceID,
            sender_did: senderDID,
            topic_id: topicID,
            payload,
            payload_size: storedBytes,
            account: publishParams.attribution?.account ?? null,
            actor: publishParams.attribution?.actor ?? null,
            via: publishParams.attribution?.via ?? null,
            stored_at: wallNow(),
            retain,
            ...(nodeID == null ? {} : { node_id: nodeID }),
          })
          .execute()

        if (recipients.length > 0) {
          await trx
            .insertInto('hub_deliveries')
            .values(recipients.map((did) => ({ sequence_id: sequenceID, recipient_did: did })))
            .execute()
        }
      }

      if (rotation != null) {
        await insertNode(trx, { ...rotation.child, state: 'live', acceptedSeq: sequenceID })
        await trx
          .updateTable('hub_chains')
          .set({ version: sql<number>`version + 1` })
          .where('chain_id', '=', rotation.chainID)
          .execute()
      }
      if (inserted && view != null && nodeID != null && topicID === view.chain.commitTopicID) {
        await trx
          .insertInto('hub_chain_heads')
          .values({ chain_id: view.chain.chainID, node_id: nodeID, seq: sequenceID })
          .onConflict((oc) => oc.columns(['chain_id', 'node_id']).doUpdateSet({ seq: sequenceID }))
          .execute()
      }

      if (retain === 'log') {
        if (rotation != null || publishParams.expectedHead === undefined) {
          await trx
            .insertInto('hub_topics')
            .values({ topic_id: topicID, head: sequenceID })
            .onConflict((oc) => oc.column('topic_id').doUpdateSet({ head: sequenceID }))
            .execute()
        } else if (publishParams.expectedHead === null) {
          const inserted = await trx
            .insertInto('hub_topics')
            .values({ topic_id: topicID, head: sequenceID })
            .onConflict((oc) => oc.column('topic_id').doNothing())
            .executeTakeFirst()
          if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 0) {
            throw new HeadMismatchError(
              input == null
                ? 'head mismatch: expected null, a concurrent publish set the head first'
                : 'Head mismatch',
            )
          }
        } else {
          const updated = await trx
            .updateTable('hub_topics')
            .set({ head: sequenceID })
            .where('topic_id', '=', topicID)
            .where('head', '=', publishParams.expectedHead)
            .executeTakeFirst()
          if (Number(updated.numUpdatedRows ?? 0n) === 0) {
            throw new HeadMismatchError(
              input == null
                ? `head mismatch: expected ${publishParams.expectedHead}, a concurrent publish advanced it`
                : 'Head mismatch',
            )
          }
        }
        await evictDepth(trx, topicID)
      }

      if (rotation == null && publishParams.publishID != null) {
        await trx
          .updateTable('hub_publish_ids')
          .set({ sequence_id: sequenceID })
          .where('topic_id', '=', topicID)
          .where('publish_id', '=', publishParams.publishID)
          .execute()
      }

      return {
        sequenceID,
        deduped: false,
        outcome: inserted ? 'inserted' : 'no-recipients',
        nodeID,
        storedBytes,
      }
    })
  }

  async function listPendingChains({
    recipientDID,
  }: ListPendingChainsParams): Promise<Array<string>> {
    const rows = await db
      .selectFrom('hub_deliveries')
      .innerJoin('hub_messages', 'hub_messages.sequence_id', 'hub_deliveries.sequence_id')
      .innerJoin('hub_chain_bindings', 'hub_chain_bindings.topic_id', 'hub_messages.topic_id')
      .select('hub_chain_bindings.chain_id')
      .distinct()
      .where('hub_deliveries.recipient_did', '=', recipientDID)
      .execute()

    return rows.map((row) => row.chain_id)
  }

  async function fetchPending(fetchParams: FetchPendingParams): Promise<FetchResult> {
    return await readSnapshot(async (trx) => {
      await boundTransaction(trx)
      const proof = await validateRead({
        trx,
        chainID: fetchParams.chainID,
        did: fetchParams.recipientDID,
        expect: fetchParams.expect,
      })
      let query = trx
        .selectFrom('hub_deliveries')
        .innerJoin('hub_messages', 'hub_messages.sequence_id', 'hub_deliveries.sequence_id')
        .innerJoin('hub_chain_bindings', 'hub_chain_bindings.topic_id', 'hub_messages.topic_id')
        .leftJoin('hub_chains as message_chain', (join) => {
          return join
            .onRef('message_chain.commit_topic_id', '=', 'hub_messages.topic_id')
            .on('hub_messages.node_id', 'is not', null)
        })
        .leftJoin('hub_chain_nodes as transition_node', (join) => {
          return join
            .onRef('transition_node.chain_id', '=', 'message_chain.chain_id')
            .onRef('transition_node.accepted_seq', '=', 'hub_messages.sequence_id')
        })
        .select([
          'hub_messages.sequence_id',
          'hub_messages.sender_did',
          'hub_messages.topic_id',
          'hub_messages.payload',
          'hub_messages.retain',
          'hub_messages.node_id',
          'hub_chain_bindings.chain_id',
          'hub_chain_bindings.kind',
          'transition_node.rotation',
          'transition_node.handover',
          'transition_node.delegation',
        ])
        .where('hub_deliveries.recipient_did', '=', fetchParams.recipientDID)
        .where('hub_chain_bindings.chain_id', '=', fetchParams.chainID)
        .where((eb) =>
          eb.or([
            eb.and([
              eb('hub_chain_bindings.kind', '=', 'rendezvous'),
              eb.val(proof.rendezvous === 1 || proof.epoch_proven === 1),
            ]),
            eb.and([
              eb('hub_chain_bindings.kind', 'in', ['member', 'commit']),
              eb.exists(
                eb
                  .selectFrom('hub_chain_proof_nodes as p')
                  .select('p.node_id')
                  .whereRef('p.chain_id', '=', 'hub_chain_bindings.chain_id')
                  .whereRef('p.did', '=', 'hub_deliveries.recipient_did')
                  .whereRef('p.node_id', '=', 'hub_messages.node_id'),
              ),
            ]),
          ]),
        )
        .orderBy('hub_messages.sequence_id', 'asc')

      if (fetchParams.from != null) {
        query = query.where('hub_messages.sequence_id', '>=', fetchParams.from)
      }

      const rows = await query.limit(fetchParams.limit + 1).execute()
      const hasMore = rows.length > fetchParams.limit
      const resultRows = rows.slice(0, fetchParams.limit)

      const messages: Array<StoredMessage> = resultRows.map((row) => ({
        sequenceID: row.sequence_id,
        nodeID: row.node_id,
        binding:
          row.chain_id == null || row.kind == null
            ? null
            : { chainID: row.chain_id, kind: row.kind },
        senderDID: row.sender_did,
        topicID: row.topic_id,
        payload: toBytes(row.payload),
        ...transitionFields(row),
        ...(row.retain === 'log' ? { logPosition: row.sequence_id } : {}),
      }))

      const cursor = messages.at(-1)?.sequenceID ?? null

      const sequence = await trx
        .selectFrom('hub_sequence')
        .select('counter')
        .where('id', '=', 0)
        .executeTakeFirstOrThrow()
      return {
        messages,
        cursor,
        scannedThrough: String(sequence.counter).padStart(12, '0'),
        ...(hasMore ? { hasMore: true } : {}),
      }
    })
  }

  async function fetch(fetchParams: FetchParams): Promise<FetchResult> {
    if (fetchParams.ack != null && fetchParams.ack.length > 0) {
      await ack({ recipientDID: fetchParams.recipientDID, sequenceIDs: fetchParams.ack })
    }

    let query = db
      .selectFrom('hub_deliveries')
      .innerJoin('hub_messages', 'hub_messages.sequence_id', 'hub_deliveries.sequence_id')
      .leftJoin('hub_chain_bindings', 'hub_chain_bindings.topic_id', 'hub_messages.topic_id')
      .leftJoin('hub_chains as message_chain', (join) => {
        return join
          .onRef('message_chain.commit_topic_id', '=', 'hub_messages.topic_id')
          .on('hub_messages.node_id', 'is not', null)
      })
      .leftJoin('hub_chain_nodes as transition_node', (join) => {
        return join
          .onRef('transition_node.chain_id', '=', 'message_chain.chain_id')
          .onRef('transition_node.accepted_seq', '=', 'hub_messages.sequence_id')
      })
      .select([
        'hub_messages.sequence_id',
        'hub_messages.sender_did',
        'hub_messages.topic_id',
        'hub_messages.payload',
        'hub_messages.retain',
        'hub_messages.node_id',
        'hub_chain_bindings.chain_id',
        'hub_chain_bindings.kind',
        'transition_node.rotation',
        'transition_node.handover',
        'transition_node.delegation',
      ])
      .where('hub_deliveries.recipient_did', '=', fetchParams.recipientDID)
      .orderBy('hub_messages.sequence_id', 'asc')

    if (fetchParams.unboundOnly) query = query.where('hub_chain_bindings.topic_id', 'is', null)

    if (fetchParams.after != null) {
      query = query.where('hub_messages.sequence_id', '>', fetchParams.after)
    }

    const limit = fetchParams.limit
    if (limit != null) {
      query = query.limit(limit + 1)
    }

    const rows = await query.execute()

    let hasMore = false
    let resultRows = rows
    if (limit != null && rows.length > limit) {
      hasMore = true
      resultRows = rows.slice(0, limit)
    }

    const messages: Array<StoredMessage> = resultRows.map((row) => ({
      sequenceID: row.sequence_id,
      nodeID: row.node_id,
      binding:
        row.chain_id == null || row.kind == null ? null : { chainID: row.chain_id, kind: row.kind },
      senderDID: row.sender_did,
      topicID: row.topic_id,
      payload: toBytes(row.payload),
      ...transitionFields(row),
      ...(row.retain === 'log' ? { logPosition: row.sequence_id } : {}),
    }))

    const cursor = messages.at(-1)?.sequenceID ?? null

    return { messages, cursor, ...(hasMore ? { hasMore: true } : {}) }
  }

  async function fetchTopic(fetchParams: FetchTopicParams): Promise<FetchTopicResult> {
    const { subscriberDID, topicID, after, read, liveHead } = fetchParams
    return await readSnapshot(async (trx) => {
      if (read != null || liveHead != null) await boundTransaction(trx)
      const binding = await trx
        .selectFrom('hub_chain_bindings')
        .select(['chain_id', 'kind'])
        .where('topic_id', '=', topicID)
        .executeTakeFirst()
      if (fetchParams.requireBound !== undefined && binding?.chain_id !== fetchParams.requireBound)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      if (
        fetchParams.expectedBinding !== undefined &&
        (binding?.chain_id !== fetchParams.expectedBinding?.chainID ||
          binding?.kind !== fetchParams.expectedBinding?.kind)
      )
        throw new StaleViewError('Topic binding changed')
      if (read != null && liveHead != null)
        throw new InvalidStatementError('Conflicting read descriptors')
      const state = liveHead ?? read
      if (state != null && binding?.chain_id !== state.chainID)
        throw new StaleViewError('Topic binding changed')
      if (binding != null && state == null)
        throw new ProofRequiredError('Bound read requires authority')
      const proof =
        state == null
          ? null
          : await validateRead({
              trx,
              chainID: state.chainID,
              did: subscriberDID,
              expect: state.expect,
            })
      if (liveHead != null) {
        if (binding?.kind !== 'commit')
          throw new InvalidStatementError('Live head requires commit binding')
        if (proof == null || (proof.epoch_proven !== 1 && proof.rendezvous !== 1))
          throw new ProofRequiredError('Missing read authority')
        const head = await trx
          .selectFrom('hub_chain_heads')
          .select('seq')
          .where('chain_id', '=', liveHead.chainID)
          .where('node_id', '=', liveHead.node)
          .executeTakeFirst()
        const node =
          head == null
            ? await trx
                .selectFrom('hub_chain_nodes')
                .select('accepted_seq')
                .where('chain_id', '=', liveHead.chainID)
                .where('node_id', '=', liveHead.node)
                .executeTakeFirst()
            : null
        return {
          messages: [],
          head: head?.seq ?? node?.accepted_seq ?? null,
          oldest: null,
          gap: false,
        }
      }
      const exact = binding != null && binding.kind !== 'rendezvous'
      if (binding?.kind === 'rendezvous') {
        if (read?.node != null) throw new InvalidStatementError('Rendezvous has no node selector')
        if (proof == null || (proof.epoch_proven !== 1 && proof.rendezvous !== 1))
          throw new ProofRequiredError('Missing rendezvous authority')
      } else if (exact) {
        if (proof == null || proof.epoch_proven !== 1)
          throw new ProofRequiredError('Missing epoch authority')
        if (read?.node != null) {
          const possession = await trx
            .selectFrom('hub_chain_proof_nodes')
            .select('node_id')
            .where('chain_id', '=', binding.chain_id)
            .where('did', '=', subscriberDID)
            .where('node_id', '=', read.node)
            .executeTakeFirst()
          if (possession == null) throw new ProofRequiredError('Missing exact node authority')
        }
      }
      const subscription = await trx
        .selectFrom('hub_subscriptions')
        .select('subscriber_did')
        .where('topic_id', '=', topicID)
        .where('subscriber_did', '=', subscriberDID)
        .executeTakeFirst()
      if (subscription == null)
        throw new NotSubscribedError(`${subscriberDID} is not subscribed to ${topicID}`)
      const authority = (alias: string) => {
        const membership = sql<boolean>`EXISTS (SELECT 1 FROM ${sql.table('hub_chain_proof_nodes')} AS p WHERE p.chain_id = ${binding?.chain_id} AND p.did = ${subscriberDID} AND p.node_id = ${sql.ref(`${alias}.node_id`)})`
        return read?.node == null
          ? membership
          : sql<boolean>`${membership} AND ${sql.ref(`${alias}.node_id`)} = ${read.node}`
      }
      const bounds = await trx
        .selectFrom('hub_messages')
        .select((eb) => [
          eb.fn.min<string>('sequence_id').as('oldest'),
          eb.fn.max<string>('sequence_id').as('head'),
        ])
        .where('topic_id', '=', topicID)
        .where('retain', '=', 'log')
        .$if(exact, (query) => query.where(authority('hub_messages')))
        .executeTakeFirst()
      let head: string | null
      let removed: string | null
      if (exact) {
        const loss = await trx
          .selectFrom('hub_node_removals')
          .select((eb) => eb.fn.max<string>('removed_through').as('head'))
          .where('topic_id', '=', topicID)
          .where(authority('hub_node_removals'))
          .executeTakeFirst()
        removed = loss?.head ?? null
        if (binding?.kind === 'commit') {
          const commit = await trx
            .selectFrom('hub_chain_heads')
            .select((eb) => eb.fn.max<string>('seq').as('head'))
            .where('chain_id', '=', binding.chain_id)
            .where(authority('hub_chain_heads'))
            .executeTakeFirst()
          head = commit?.head ?? null
        } else {
          head =
            [bounds?.head, removed]
              .filter((value): value is string => value != null)
              .sort()
              .at(-1) ?? null
        }
      } else {
        const topic = await trx
          .selectFrom('hub_topics')
          .select(['head', 'removed_through'])
          .where('topic_id', '=', topicID)
          .executeTakeFirst()
        head = topic?.head ?? null
        removed = topic?.removed_through ?? null
      }
      let query = trx
        .selectFrom('hub_messages')
        .leftJoin('hub_chain_nodes as transition_node', (join) =>
          join
            .on('transition_node.chain_id', '=', binding?.chain_id ?? '')
            .onRef('transition_node.accepted_seq', '=', 'hub_messages.sequence_id'),
        )
        .select([
          'hub_messages.sequence_id',
          'hub_messages.sender_did',
          'hub_messages.topic_id',
          'hub_messages.payload',
          'hub_messages.node_id',
          'transition_node.rotation',
          'transition_node.handover',
          'transition_node.delegation',
        ])
        .where('hub_messages.topic_id', '=', topicID)
        .where('hub_messages.retain', '=', 'log')
        .$if(exact, (query) => query.where(authority('hub_messages')))
        .orderBy('hub_messages.sequence_id', 'asc')
      if (after != null) query = query.where('hub_messages.sequence_id', '>', after)
      if (fetchParams.limit != null) query = query.limit(fetchParams.limit)
      const rows = await query.execute()
      const messages: Array<StoredMessage> = rows.map((row) => ({
        sequenceID: row.sequence_id,
        senderDID: row.sender_did,
        topicID: row.topic_id,
        payload: toBytes(row.payload),
        nodeID: row.node_id,
        ...transitionFields(row),
        logPosition: row.sequence_id,
      }))
      return {
        messages,
        head,
        oldest: bounds?.oldest ?? null,
        gap: removed != null && (after == null || removed > after),
      }
    })
  }

  async function ack(ackParams: AckParams): Promise<void> {
    if (ackParams.sequenceIDs.length === 0) return

    await db
      .deleteFrom('hub_deliveries')
      .where('recipient_did', '=', ackParams.recipientDID)
      .where('sequence_id', 'in', ackParams.sequenceIDs)
      .execute()

    const withDeliveries = await db
      .selectFrom('hub_deliveries')
      .select('sequence_id')
      .where('sequence_id', 'in', ackParams.sequenceIDs)
      .execute()

    const stillDelivered = new Set(withDeliveries.map((r) => r.sequence_id))
    const fullyAcked = ackParams.sequenceIDs.filter((id) => !stillDelivered.has(id))

    if (fullyAcked.length > 0) {
      await db
        .deleteFrom('hub_messages')
        .where('sequence_id', 'in', fullyAcked)
        .where('retain', '=', 'mailbox')
        .execute()
    }
  }

  async function trim(trimParams: TrimParams): Promise<void> {
    await withStoreTransaction(db, async (trx) => {
      await lockTopic(trx, trimParams.topicID)
      const logRows = await trx
        .selectFrom('hub_messages')
        .select(['topic_id', 'node_id', 'sequence_id', 'stored_at'])
        .where('topic_id', '=', trimParams.topicID)
        .where('retain', '=', 'log')
        .where('sequence_id', '<', trimParams.before)
        .orderBy('sequence_id', 'asc')
        .execute()

      const sequenceIDs = logRows.map((r) => r.sequence_id)
      if (sequenceIDs.length === 0) return

      await recordRemovals({ executor: trx, rows: logRows })
      await deleteFrames(trx, sequenceIDs)
      await advanceRemovedThrough({
        executor: trx,
        topicID: trimParams.topicID,
        sequenceID: sequenceIDs.at(-1) as string,
      })
    })
  }

  async function selectPurgeTopics(threshold: number) {
    const oldestLogs = db
      .selectFrom('hub_messages')
      .select((eb) => eb.fn.min('sequence_id').as('sequence_id'))
      .where('retain', '=', 'log')
      .groupBy('topic_id')
    const expired = db
      .selectFrom(oldestLogs.as('oldest_logs'))
      .innerJoin('hub_messages', 'hub_messages.sequence_id', 'oldest_logs.sequence_id')
      .select(['hub_messages.topic_id', 'hub_messages.stored_at'])
      .where('hub_messages.stored_at', '<=', threshold)
      .unionAll(
        db
          .selectFrom('hub_messages')
          .select(['hub_messages.topic_id', 'hub_messages.stored_at'])
          .where('retain', '=', 'mailbox')
          .where('stored_at', '<=', threshold),
      )
    return await db
      .selectFrom(expired.as('expired'))
      .select((eb) => [
        'expired.topic_id',
        eb.fn.min('expired.stored_at').as('oldest'),
        eb
          .selectFrom('hub_subscriptions')
          .select((sub) => sub.fn.max('hub_subscriptions.retention').as('retention'))
          .whereRef('hub_subscriptions.topic_id', '=', 'expired.topic_id')
          .as('retention'),
      ])
      .groupBy('expired.topic_id')
      .orderBy('expired.topic_id', 'asc')
      .execute()
  }

  async function consumeQuota({ charges }: ConsumeQuotaParams): Promise<ConsumeQuotaResult> {
    assertQuotaCharges(charges)
    if (db.isTransaction) throw new Error('Quotas cannot be charged inside a transaction')
    if (charges.length === 0) return { exceeded: null }

    const ordered = charges
      .map((charge, index) => ({ charge, index }))
      .sort((a, b) => {
        if (a.charge.scope !== b.charge.scope) return a.charge.scope < b.charge.scope ? -1 : 1
        return a.charge.key < b.charge.key ? -1 : a.charge.key > b.charge.key ? 1 : 0
      })

    try {
      await db
        .transaction()
        .setIsolationLevel('read committed')
        .execute(async (trx) => {
          const now = wallNow()
          let exceeded: number | null = null

          for (const { charge, index } of ordered) {
            const used = sql.ref('hub_quotas.used')
            const startedAt = sql.ref('hub_quotas.started_at')
            const active = sql`abs(${startedAt} - cast(${now} as bigint)) < cast(${charge.windowMs} as bigint)`
            const result = await trx
              .insertInto('hub_quotas')
              .values({
                scope: charge.scope,
                key: charge.key,
                used: charge.amount,
                started_at: now,
              })
              .onConflict((conflict) =>
                conflict.columns(['scope', 'key']).doUpdateSet({
                  used: sql<number>`case when ${active} then ${used} + cast(${charge.amount} as bigint) else cast(${charge.amount} as bigint) end`,
                  started_at: sql<number>`case when ${active} then ${startedAt} else cast(${now} as bigint) end`,
                }),
              )
              .returning('used')
              .executeTakeFirstOrThrow()

            if (Number(result.used) > charge.limit) exceeded = Math.min(exceeded ?? index, index)
          }
          if (exceeded != null) throw new QuotaExceeded(exceeded)
        })
      return { exceeded: null }
    } catch (error) {
      if (error instanceof QuotaExceeded) return { exceeded: error.index }
      throw error
    }
  }

  async function purge(purgeParams: PurgeParams): Promise<Array<string>> {
    const now = wallNow()
    const olderThan = purgeParams.olderThan

    await db
      .deleteFrom('hub_publish_ids')
      .where('recorded_at', '<=', now - PUBLISH_ID_RETENTION_SECONDS * 1000)
      .execute()

    await db
      .deleteFrom('hub_quotas')
      .where('started_at', '<=', now - QUOTA_RETENTION_MS)
      .execute()

    const minRetention = Math.max(olderThan, defaultRetention)
    const topicRows = await selectPurgeTopics(now - minRetention * 1000)

    const removed: Array<string> = []
    for (const { topic_id, oldest, retention } of topicRows) {
      const effective = Math.max(minRetention, Number(retention ?? 0))
      const threshold = now - effective * 1000
      if (Number(oldest) > threshold) continue

      const ids = await withStoreTransaction(db, async (trx) => {
        const head = await lockTopic(trx, topic_id)

        const keptRow = await trx
          .selectFrom('hub_messages')
          .select((eb) => eb.fn.min('sequence_id').as('firstKept'))
          .where('topic_id', '=', topic_id)
          .where('retain', '=', 'log')
          .where('stored_at', '>', threshold)
          .executeTakeFirst()
        const firstKept = (keptRow?.firstKept as string | null | undefined) ?? null

        const frames = await trx
          .selectFrom('hub_messages')
          .select(['topic_id', 'node_id', 'sequence_id', 'stored_at', 'retain'])
          .where('topic_id', '=', topic_id)
          .where((eb) => {
            const mailbox = eb.and([eb('retain', '=', 'mailbox'), eb('stored_at', '<=', threshold)])
            if (head == null) return mailbox
            const log = [eb('retain', '=', 'log'), eb('sequence_id', '<=', head)]
            if (firstKept != null) log.push(eb('sequence_id', '<', firstKept))
            return eb.or([mailbox, eb.and(log)])
          })
          .orderBy('sequence_id', 'asc')
          .execute()
        if (frames.length === 0) return []

        const frameIDs = frames.map((frame) => frame.sequence_id)
        await recordRemovals({
          executor: trx,
          rows: frames.filter((frame) => frame.retain === 'log'),
        })
        await deleteFrames(trx, frameIDs)
        const lastLog = frames.findLast((frame) => frame.retain === 'log')
        if (lastLog != null) {
          await advanceRemovedThrough({
            executor: trx,
            topicID: topic_id,
            sequenceID: lastLog.sequence_id,
          })
        }
        return frameIDs
      })
      removed.push(...ids)
    }
    removed.sort()

    if (removed.length === 0) return []
    await events.emit('purge', { sequenceIDs: removed })
    return removed
  }

  async function purgeSubscriptions({
    olderThan,
  }: {
    olderThan: number
  }): Promise<Array<{ topicID: string; subscriberDID: string }>> {
    const rows = await db
      .deleteFrom('hub_subscriptions')
      .where('last_active_at', '<', wallNow() - olderThan * 1000)
      .returning(['topic_id', 'subscriber_did'])
      .execute()
    return rows.map((row) => ({ topicID: row.topic_id, subscriberDID: row.subscriber_did }))
  }

  async function deleteExpiredKeyPackages(ownerDID: string): Promise<void> {
    await db
      .deleteFrom('hub_key_packages')
      .where('owner_did', '=', ownerDID)
      .where('not_after', 'is not', null)
      .where('not_after', '<=', nowSeconds())
      .execute()
  }

  async function storeKeyPackage({
    ownerDID,
    keyPackage,
    notAfter,
  }: StoreKeyPackageParams): Promise<void> {
    await deleteExpiredKeyPackages(ownerDID)
    const row = await db
      .selectFrom('hub_key_packages')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('owner_did', '=', ownerDID)
      .executeTakeFirst()
    if (Number(row?.count ?? 0) >= maxKeyPackagesPerDID) {
      throw new KeyPackageQuotaExceededError(
        `DID ${ownerDID} exceeds the maximum of ${maxKeyPackagesPerDID} stored key packages`,
      )
    }
    await db
      .insertInto('hub_key_packages')
      .values({ owner_did: ownerDID, key_package: keyPackage, not_after: notAfter ?? null })
      .execute()
  }

  async function fetchKeyPackages({
    ownerDID,
    count,
  }: FetchKeyPackagesParams): Promise<Array<string>> {
    await deleteExpiredKeyPackages(ownerDID)
    const rows = await db
      .deleteFrom('hub_key_packages')
      .where(
        'id',
        'in',
        db
          .selectFrom('hub_key_packages')
          .select('id')
          .where('owner_did', '=', ownerDID)
          .orderBy('id', 'asc')
          .limit(count ?? 1),
      )
      .returning('key_package')
      .execute()

    return rows.map((r) => r.key_package)
  }

  async function countKeyPackages({ ownerDID }: CountKeyPackagesParams): Promise<number> {
    const row = await db
      .selectFrom('hub_key_packages')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('owner_did', '=', ownerDID)
      .where((eb) => eb.or([eb('not_after', 'is', null), eb('not_after', '>', nowSeconds())]))
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  async function storeLastResortKeyPackage({
    ownerDID,
    keyPackage,
  }: StoreLastResortKeyPackageParams): Promise<void> {
    await db
      .insertInto('hub_last_resort_key_packages')
      .values({ owner_did: ownerDID, key_package: keyPackage })
      .onConflict((oc) => {
        return oc
          .column('owner_did')
          .doUpdateSet({ key_package: (eb) => eb.ref('excluded.key_package') })
      })
      .execute()
  }

  async function fetchLastResortKeyPackage({
    ownerDID,
  }: FetchLastResortKeyPackageParams): Promise<string | null> {
    const row = await db
      .selectFrom('hub_last_resort_key_packages')
      .select('key_package')
      .where('owner_did', '=', ownerDID)
      .executeTakeFirst()
    return row?.key_package ?? null
  }

  async function subscribe(subscribeParams: SubscribeParams): Promise<string> {
    const { subscriberDID, topicID } = subscribeParams
    if (
      subscribeParams.retention != null &&
      maxRetention != null &&
      subscribeParams.retention > maxRetention
    ) {
      throw new RetentionExceededError(
        `requested retention ${subscribeParams.retention} exceeds the hub maximum ${maxRetention}`,
      )
    }
    const retention = subscribeParams.retention ?? defaultRetention

    return await withStoreTransaction(db, async (trx) => {
      if (subscribeParams.chain != null) await lockChain(trx, subscribeParams.chain.chainID)
      await fenceTopics(trx, [topicID])
      if (subscribeParams.requireBound !== undefined) {
        const binding = await trx
          .selectFrom('hub_chain_bindings')
          .select('chain_id')
          .where('topic_id', '=', topicID)
          .executeTakeFirst()
        if (binding?.chain_id !== subscribeParams.requireBound)
          throw new TopicNotBoundError('Topic is not bound to the expected chain')
      }
      await assertBinding({ trx, topicID, input: subscribeParams.chain })
      if (subscribeParams.discovery != null) {
        const owner = await trx
          .selectFrom('hub_discovery_topics')
          .select('owner_did')
          .where('topic_id', '=', topicID)
          .executeTakeFirst()
        if (owner != null && owner.owner_did !== subscriberDID) {
          throw new AuthorizationDeniedError('Not authorized to subscribe to topic')
        }
      }
      if (subscribeParams.discovery === 'owner') {
        await trx
          .insertInto('hub_discovery_topics')
          .values({ topic_id: topicID, owner_did: subscriberDID })
          .onConflict((oc) => oc.column('topic_id').doNothing())
          .execute()
        await trx
          .deleteFrom('hub_subscriptions')
          .where('topic_id', '=', topicID)
          .where('subscriber_did', '!=', subscriberDID)
          .execute()
        await trx
          .deleteFrom('hub_deliveries')
          .where('recipient_did', '!=', subscriberDID)
          .where(
            'sequence_id',
            'in',
            trx.selectFrom('hub_messages').select('sequence_id').where('topic_id', '=', topicID),
          )
          .execute()
        await trx
          .deleteFrom('hub_messages')
          .where('topic_id', '=', topicID)
          .where('retain', '=', 'mailbox')
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('hub_deliveries')
                  .select('sequence_id')
                  .whereRef('hub_deliveries.sequence_id', '=', 'hub_messages.sequence_id'),
              ),
            ),
          )
          .execute()
      }
      const row = await trx
        .updateTable('hub_subscription_sequence')
        .set((eb) => ({ counter: eb('counter', '+', 1) }))
        .where('id', '=', 0)
        .returning(sql<string>`cast(${sql.ref('counter')} as text)`.as('generation'))
        .executeTakeFirstOrThrow()

      const held = await trx
        .selectFrom('hub_subscriptions')
        .select('topic_id')
        .where('subscriber_did', '=', subscriberDID)
        .execute()
      if (!held.some((row) => row.topic_id === topicID) && held.length >= maxSubscriptionsPerDID) {
        throw new SubscriptionQuotaExceededError(
          `DID ${subscriberDID} exceeds the maximum of ${maxSubscriptionsPerDID} subscriptions`,
        )
      }
      await trx
        .insertInto('hub_subscriptions')
        .values({
          topic_id: topicID,
          subscriber_did: subscriberDID,
          last_active_at: wallNow(),
          retention,
          generation: row.generation,
        })
        .onConflict((oc) => {
          return oc.columns(['topic_id', 'subscriber_did']).doUpdateSet({
            last_active_at: (eb) => eb.ref('excluded.last_active_at'),
            retention: (eb) => eb.ref('excluded.retention'),
            generation: (eb) => eb.ref('excluded.generation'),
          })
        })
        .execute()
      return row.generation
    })
  }

  async function unsubscribe({
    subscriberDID,
    topicID,
    expectedGeneration,
  }: UnsubscribeParams): Promise<boolean> {
    return await withStoreTransaction(db, async (trx) => {
      let deletion = trx
        .deleteFrom('hub_subscriptions')
        .where('topic_id', '=', topicID)
        .where('subscriber_did', '=', subscriberDID)
      if (expectedGeneration != null) {
        deletion = deletion.where('generation', '=', expectedGeneration)
      }
      const deleted = await deletion.returning('generation').executeTakeFirst()
      const removed = deleted != null
      if (!removed && expectedGeneration != null) return false

      const pending = await trx
        .selectFrom('hub_deliveries')
        .innerJoin('hub_messages', 'hub_messages.sequence_id', 'hub_deliveries.sequence_id')
        .select('hub_deliveries.sequence_id')
        .where('hub_deliveries.recipient_did', '=', subscriberDID)
        .where('hub_messages.topic_id', '=', topicID)
        .execute()

      if (pending.length === 0) return removed
      const sequenceIDs = pending.map((r) => r.sequence_id)

      await trx
        .deleteFrom('hub_deliveries')
        .where('recipient_did', '=', subscriberDID)
        .where('sequence_id', 'in', sequenceIDs)
        .execute()

      const remaining = await trx
        .selectFrom('hub_deliveries')
        .select('sequence_id')
        .where('sequence_id', 'in', sequenceIDs)
        .execute()

      const stillDelivered = new Set(remaining.map((r) => r.sequence_id))
      const orphaned = sequenceIDs.filter((id) => !stillDelivered.has(id))

      if (orphaned.length > 0) {
        await trx
          .deleteFrom('hub_messages')
          .where('sequence_id', 'in', orphaned)
          .where('retain', '=', 'mailbox')
          .execute()
      }
      return removed
    })
  }

  async function getDiscoveryOwner({ topicID }: GetDiscoveryOwnerParams): Promise<string | null> {
    const row = await db
      .selectFrom('hub_discovery_topics')
      .select('owner_did')
      .where('topic_id', '=', topicID)
      .executeTakeFirst()
    return row?.owner_did ?? null
  }

  async function getSubscribers({ topicID }: GetSubscribersParams): Promise<Array<string>> {
    const rows = await db
      .selectFrom('hub_subscriptions')
      .select('subscriber_did')
      .where('topic_id', '=', topicID)
      .execute()
    return rows.map((r) => r.subscriber_did)
  }

  async function occupancy(): Promise<Array<OccupancyRow>> {
    const rows = await db
      .selectFrom('hub_messages')
      .select((eb) => {
        return [
          eb.fn.coalesce('account', 'sender_did').as('account'),
          eb.fn.coalesce('actor', 'sender_did').as('actor'),
          eb.fn.coalesce(eb.ref('via'), sql<'direct'>`'direct'`).as('via'),
          eb.fn.sum<number>('payload_size').as('bytes'),
          eb.fn.countAll<number>().as('frames'),
        ]
      })
      .groupBy((eb) => {
        return [
          eb.fn.coalesce('account', 'sender_did'),
          eb.fn.coalesce('actor', 'sender_did'),
          eb.fn.coalesce(eb.ref('via'), sql<'direct'>`'direct'`),
        ]
      })
      .execute()
    return rows.map((row) => ({ ...row, bytes: Number(row.bytes), frames: Number(row.frames) }))
  }

  async function storeID(): Promise<string> {
    const row = await db
      .selectFrom('hub_meta')
      .select('value')
      .where('key', '=', 'storeID')
      .executeTakeFirstOrThrow()
    return row.value
  }

  return {
    registerChain,
    findAcceptedRotation,
    adoptByController,
    bindTopics,
    getTopicBinding,
    getChain,
    getChainView,
    getChainVersion,
    fetchPending,
    listPendingChains,
    getNode,
    recordProof,
    recordRendezvousProof,
    getProof,
    occupancy,
    storeID,
    events,
    publish,
    fetch,
    fetchTopic,
    ack,
    purge,
    consumeQuota,
    purgeSubscriptions,
    trim,
    storeKeyPackage,
    fetchKeyPackages,
    countKeyPackages,
    storeLastResortKeyPackage,
    fetchLastResortKeyPackage,
    subscribe,
    unsubscribe,
    getSubscribers,
    getDiscoveryOwner,
  }
}

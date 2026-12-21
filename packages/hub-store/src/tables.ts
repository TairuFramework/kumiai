import type { ColumnType } from '@hozon/db'
import type { ChainNodeState, ChainTopicKind, HubAttribution } from '@kumiai/hub-protocol'

export type HubTables = {
  hub_discovery_topics: {
    topic_id: string
    owner_did: string
  }
  hub_quotas: {
    scope: string
    key: string
    used: number
    started_at: number
  }
  hub_meta: {
    key: string
    value: string
  }
  hub_messages: {
    sequence_id: string
    sender_did: string
    topic_id: string
    payload_size: ColumnType<number, number | undefined, number>
    account: ColumnType<string | null, string | null | undefined, string | null>
    actor: ColumnType<string | null, string | null | undefined, string | null>
    via: ColumnType<
      HubAttribution['via'] | null,
      HubAttribution['via'] | null | undefined,
      HubAttribution['via'] | null
    >
    node_id: ColumnType<string | null, string | null | undefined, string | null>
    payload: Uint8Array
    stored_at: number
    retain: string
  }
  hub_node_removals: {
    topic_id: string
    node_id: string
    removed_through: string
  }
  hub_deliveries: {
    sequence_id: string
    recipient_did: string
  }
  hub_key_packages: {
    id: ColumnType<number, number | undefined, never>
    owner_did: string
    key_package: string
    not_after: ColumnType<number | null, number | null | undefined, never>
  }
  hub_last_resort_key_packages: {
    owner_did: string
    key_package: string
  }
  hub_subscriptions: {
    topic_id: string
    subscriber_did: string
    generation: ColumnType<string, string | undefined, string>
    last_active_at: number
    retention: ColumnType<number, number | undefined, number>
  }
  hub_topics: {
    topic_id: string
    head: string
    removed_through: ColumnType<string | null, string | null | undefined, string | null>
  }
  hub_subscription_sequence: {
    id: number
    counter: number
  }
  hub_sequence: {
    id: number
    counter: number
  }
  hub_publish_ids: {
    sender_did: string
    topic_id: string
    publish_id: string
    sequence_id: string | null
    node_id: ColumnType<string | null, string | null | undefined, string | null>
    recorded_at: number
  }
  hub_topic_fences: {
    topic_id: string
    touched: number
  }
  hub_chains: {
    version: number
    chain_id: string
    genesis: Uint8Array
    genesis_key: Uint8Array
    rendezvous_key: Uint8Array
    initial_controller_key: Uint8Array | null
    root_id: string
    commit_topic_id: string
    rendezvous_topic_id: string
    controller_seq: number
    controller_key: Uint8Array | null
    handover_count: number
  }
  hub_chain_nodes: {
    chain_id: string
    node_id: string
    parent_id: string | null
    epoch: number
    key: Uint8Array
    committer_did: string | null
    publish_id: string | null
    accepted_seq: string | null
    delegation: Uint8Array | null
    rotation: Uint8Array | null
    handover: Uint8Array | null
    handover_key: Uint8Array | null
    state: ChainNodeState
    adopted_child: string | null
  }
  hub_chain_heads: {
    chain_id: string
    node_id: string
    seq: string
  }
  hub_chain_handovers: {
    chain_id: string
    idx: number
    handover: Uint8Array
    controller_key: Uint8Array
  }
  hub_chain_nonces: {
    chain_id: string
    nonce: string
  }
  hub_chain_bindings: {
    topic_id: string
    chain_id: string
    kind: ChainTopicKind
  }
  hub_chain_proofs: {
    chain_id: string
    did: string
    epoch_proven: number
    rendezvous: number
    revision: number
  }
  hub_chain_proof_nodes: {
    chain_id: string
    did: string
    node_id: string
  }
}

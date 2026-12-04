import type { ColumnType } from '@hozon/db'
import type { HubAttribution } from '@kumiai/hub-protocol'

export type HubTables = {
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
    payload: Uint8Array
    stored_at: number
    retain: string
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
    topic_id: string
    publish_id: string
    sequence_id: string | null
    recorded_at: number
  }
}

# @kumiai/hub-tunnel

Peer-to-peer transport tunneled through a hub relay. Carries any `@enkaku` protocol over a pluggable `Encryptor` (BYO key exchange).

## Log hub surface

`LogHub` extends `HubBase` with `publish`, `fetchTopic` and optional `chain: HubChainCapability`.
`HubBase` supplies subscribe, optional unsubscribe, receive and optional status events.
`MailboxHubEvent` includes `{ type: 'subscriptionFailed', topicID, error }`.

| Type | Fields |
| --- | --- |
| `HubPublishParams` | `senderDID`, `topicID`, byte `payload`, optional `retain`, `expectedHead`, `publishID`, `transition` and `proof` |
| `HubSubscribeOptions` | Optional `retention` and `proof` |
| `HubFetchTopicParams` | `subscriberDID`, `topicID`, optional `after`, `limit`, `proof`, `liveHead: true` and `bound: true` |
| `HubPublishTransition` | Byte `rotation`, nullable byte `handover` and `delegation` |
| `HubProofFactory` | `() => Promise<string>`, returning a base64 proof statement |

`HubBaseSubscribeParams` combines `subscriberDID` and `topicID` with `HubSubscribeOptions`.
Publish, subscribe and fetch proofs use factories. `bound` is a local pacing hint.
`liveHead` selects a bound commit topic's live head.
`HubFetchTopicResult.messages` contains `StoredMessage` values, including optional byte-valued transitions.

`HubChainCapability` exposes the hub DID as `audience` and methods `register`, `bind`, `prove`,
`info` and `control`. Each method takes its exported `HubChain*Params` object and returns a promise.
Register accepts byte `genesisKey` and `genesis`. Prove accepts byte `proof`. Control accepts byte `statement`.
Bind uses string `chainID` and `tags`. Info uses `chainID` and optional `nodes` with at most two identifiers.

`HubChainInfo` returns byte `genesis`, nullable byte `controllerKey`, `controllerSeq`, `controllerIndex`,
byte `handovers` and optional node statuses. Node statuses contain `nodeID`, nullable `state` and nullable `adoptedChild`.
The controller index identifies the current key in the controller history.

## Sharing a host receive lane

A hub server binds one receive writer per DID. A reconnect replaces that writer.
When a host runs a group peer alongside external directed tunnels, wrap its hub adapter once:

```ts
import { createSharedHub, createHubTunnelTransport } from '@kumiai/hub-tunnel'
import { createGroupPeer } from '@kumiai/rpc'

// wireLogHub is the host's LogHub adapter over its authenticated HubClient connection.
const shared = createSharedHub({ hub: wireLogHub })
const peer = createGroupPeer({ ...peerParams, hub: shared.createView() })
const tunnel = createHubTunnelTransport({ ...tunnelParams, hub: shared.hub })

// At host shutdown, after disposing its peer and tunnels:
shared.dispose()
```

Give each peer its own `shared.createView()`. External tunnels use `shared.hub`.
Calling the underlying adapter's
`receive` opens another wire channel and replaces the shared writer.
`HubClient.receive()` remains the low-level channel API.

`createSharedHub` accepts a `MailboxHub` or `LogHub` and preserves its publish, subscription,
fetch and connection-event behaviour. It opens one unscoped upstream receive per DID.
Local receives can name a topic. Only matching consumers receive and acknowledge each frame.
Each peer view scopes unscoped receives to topics requested through that view's `subscribe`.
This prevents peers claiming unrelated tunnel frames. Subscribe and unsubscribe still forward to the underlying hub.
Unmatched startup frames wait in a bounded host buffer until a matching consumer subscribes.
The upstream acknowledgement waits for every matching consumer. An abandoned frame remains unacknowledged.

Closing one consumer keeps the others live. Closing the last consumer releases that DID's wire lane.
A later receive opens a fresh lane. Wire errors and normal endings reach every attached consumer.
The host owns reconnection. `dispose()` closes all lanes without unsubscribing durable topics.

`inboxCapacity` defaults to 1024 queued or unacknowledged frames per consumer.
The same bound applies to unmatched frames. Past it, the lane drops the oldest local copy without acknowledging it, so a reconnect can redeliver that durable frame. The lane and its consumers stay live.
An overflowing consumer fails with `BackpressureError`, leaving other consumers live and lost frames unacknowledged.

## Authenticated chain adapters

`LogHub.chain` is optional. `@kumiai/hub-client` exposes it when `createHubLike` receives
`authenticatedHub`; the legacy `createClient` form leaves it undefined. Its `audience` is a live,
normalised hub DID, including before the first connection. Shared hubs and views forward the
capability live, so proof factories see the audience of the connection used for replay.

The five operations use byte statements and proofs. Sign `prove` bytes for the audience read by
the caller; requests invalidated by connection replacement reject without replay. An approved
hub identity change is a new proof audience. Hosts must account for that change in durable state.
Receive channels remain unsigned; MLS and signed transition checks authenticate delivered content.

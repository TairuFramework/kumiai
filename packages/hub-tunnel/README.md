# @kumiai/hub-tunnel

Peer-to-peer transport tunnelled through a hub relay. Carries any `@enkaku` protocol over a pluggable `Encryptor` (BYO key exchange).

**Deployment: hub stores must start fresh. There is no migration or old-schema reader.** Do not open an existing hub database with this release. The coordinated 0.14 contract changes do not activate bound peers.

## Log hub surface

`LogHub` extends `HubBase` with `publish`, `fetchTopic` and optional `chain: HubChainCapability`.
`HubBase` supplies subscribe, optional unsubscribe, receive and optional status events.
`MailboxHubEvent` includes `{ type: 'subscriptionFailed', topicID, error }`.

| Type | Fields |
| --- | --- |
| `HubPublishParams` | `senderDID`, `topicID`, byte `payload`, optional `node`, `retain`, `expectedHead`, `publishID`, `transition` and `proof` |
| `HubSubscribeOptions` | Optional `retention` and `proof` |
| `HubFetchTopicParams` | `subscriberDID`, `topicID`, optional `node`, `after`, `limit`, `proof`, `liveHead: true` and `bound: true` |
| `HubPublishTransition` | Byte `rotation`, nullable byte `handover` and `delegation` |
| `HubProofFactory` | `() => Promise<string>`, returning a base64 proof statement |

`HubBaseSubscribeParams` combines `subscriberDID` and `topicID` with `HubSubscribeOptions`.
Publish, subscribe and fetch proofs use factories. `bound` is a local pacing hint.
`node` on member publication identifies the handle sealing those exact bytes, independent of
inline proof. New inserts require exact proof and a live node; old-ID retries retain their receipt
after node/proof checks before liveness. Rotations retain their explicit parent and do not accept
node. Unbound and rendezvous publications also reject node.
Normal member/commit fetch requires subscription: omitted node reads union H, supplied node reads
only that proved node. H is cumulative per audience/chain/DID, including dead/superseded nodes,
without ancestor/interval/cutoff grants. Binding needs any live node in H; subscribing needs any
epoch proof. Rendezvous retains its exemption and rejects selectors.
`liveHead` returns only adopted-tip metadata under rendezvous-or-epoch authority, without
subscription, with empty messages, null oldest and false gap. It rejects explicit node.
Obtain rotation CAS from `chain.info({chainID, nodes: [P]})` for the explicit parent or the
authenticated delegated-parent head, never from union fetch/liveHead.
`HubFetchTopicResult.messages` contains `StoredMessage` values, including `nodeID` decoded from wire `node`, optional byte-valued transitions and log positions.
Shared hubs, views and muxes preserve these fields and caller nodes. Normal head/oldest/gap use
the same authority before pagination; permanent per-topic/node removal maxima report log loss.
Mailbox cleanup cannot create a log gap. Unsupported-chain doubles reject node-bearing calls.

`HubChainCapability` exposes the hub DID as `audience` and methods `register`, `bind`, `prove`,
`info` and `control`. Each method takes its exported `HubChain*Params` object and returns a promise.
Register accepts byte `genesisKey` and `genesis`. Prove accepts byte `proof`. Control accepts byte `statement`.
Bind uses string `chainID` and `tags`. Info uses `chainID` and optional `nodes` with at most two identifiers.

`HubChainInfo` returns byte `genesis`, nullable byte `controllerKey`, `controllerSeq`, `controllerIndex`,
byte `handovers` and optional node statuses. Node statuses contain `nodeID`, nullable `state` and nullable `adoptedChild`, plus nullable explicit-parent CAS `head`.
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

## Delivery and activation limits

Held, unproved rows remain in storage until explicit acknowledgement, unsubscribe cleanup,
trim/depth or retention deletion removes them; later proof releases only surviving rows. They use
no receive credit or buffer while held. Receipts are per DID, so one same-DID device's explicit
mailbox acknowledgement affects the others. Mailboxes guarantee live completion or expiry:
passing the sealing epoch can lose a message even on one device. A future-node frame already
transmitted may return on reconnect; duplicate proof need not resend it on the same channel.
No mailbox drain barrier is supplied.

Default log depth is 1,000 per topic and maximum requested retention is 30 days, configurable.
Depth does not bound mailboxes or recipient bytes. Purge uses max(requested age, store default,
subscriber retention); `createHub` defaults hourly with a seven-day age floor and can disable it.
SQL's default 90-day idle subscription reaper stops new fan-out but leaves queued rows deliverable
under proof without re-subscription until payload expiry; memory has no reaper. A subscribed frame
can create one delivery row per recipient DID; a mailbox payload remains while any row remains.
There is no hard recipient row/byte quota. Without timely purge, finite retention and bounded
inputs there is no finite storage bound. Quotas and proof-age subscription policy are separate work.

Bound-peer activation remains PR 5 work: prove every installed epoch and durably record
`proved: {audience, chainID, nodeID, epoch}` before relying on it or clearing its journal. Capture
the node with the handle sealing each protocol, inbox, reply and durable-outbox publication; keep
it with those exact bytes on retry. A rebuild captures a new node; an inline proof cannot choose it.
App anchors span MLS epochs and cannot stand in for sealing identity. Qualify app and commit cursors
by log source for every group, including unanchored groups; anchored groups also require audience,
chain and installed node. Use `node = installedNode` on every anchored drain, drain before advance,
stop parent pages on handle advance and use only exact-key durable coverage as `after`.
Hub/loopback and distinct-hub switches never reuse another source's position. Source identity
must be settled with the Kubun adoption session; no format is chosen here. Keep durable pending
records, delivery deduplication, at-least-once delivery and the commit strand flag.

PR 5 also owns authenticated status-based sibling handling and the continuous installed-node
watcher, including silent controller adoption; it must not infer loss from sequence or epoch
ordering. Recovery confirms before installed-child adoption/proof, with no candidate proof.
Guarded reads and recovery-ordering amendments retain their separate pending approval; this hub
change resolves neither vanished-binding known-success evidence/provenance/lifetime nor missing
historical topics or durable inbox receipts. The complete handoff and activation matrix are in
[the persistent slice 3 plan](../../docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md).

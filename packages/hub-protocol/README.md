# @kumiai/hub-protocol

The hub's wire definition and storage contract: an `@enkaku` `ProtocolDefinition` for blind pub/sub
over opaque topic IDs, the `HubStore` interface a host implements behind it, and the named errors
that cross the wire. Types, schemas and pure chain rules - no client, no server, no storage.

## Exports

- `hubProtocol` / `HubProtocol` - the enkaku protocol definition: `hub/v1/publish`,
  `hub/v1/subscribe`, `hub/v1/unsubscribe`, `hub/v1/topic/fetch`, `hub/v1/receive` (a channel),
  `hub/v1/keypackage/upload`, `hub/v1/keypackage/fetch`, `hub/v1/keypackage/status`.
- `HubStore` and its params/result types - the storage contract, verified by
  `@kumiai/hub-conformance`.
- `HeadMismatchError`, `NotSubscribedError`, `RetentionExceededError`, `HUB_ERROR_CODES`,
  `hubErrorCodeOf`, `hubErrorFromCode` - the named errors and their wire codes, so a caller can tell
  "I lost the compare-and-set, rebase and retry" from "the hub is unreachable". A transport failure
  carries no hub code at all.
- `keyPackageDigest` - SHA-256 hex digest of a stored key package string, used to compare a client's
  retained last-resort record against `hub/v1/keypackage/status`'s `lastResort` field.

Payloads are base64 on the wire and `Uint8Array` in the store.
`MAX_PAYLOAD_LENGTH`, `MAX_KEY_PACKAGE_LENGTH` and `MAX_KEY_PACKAGES_PER_UPLOAD` expose the schema caps.
Unbound topic IDs are opaque. Chain registration and binding derive bound topic IDs from signed genesis data and tags.

## Chain calls

`hubProtocol` and `HubProtocol` include these five request procedures.
The corresponding `HubClient` methods come from `@kumiai/hub-client`.
Each method returns a validated request call with metadata and cancellation support.

| Procedure | Client call | Result |
| --- | --- | --- |
| `hub/v1/chain/register` | `registerChain({ genesisKey, genesis })` | `{ chainID }` |
| `hub/v1/chain/bind` | `bindChain({ chainID, tags })` | `{ topicIDs }` |
| `hub/v1/chain/prove` | `proveChain({ proof })` | `{ node, live, adoptedChild }` |
| `hub/v1/chain/info` | `chainInfo({ chainID, nodes? })` | `{ genesis, controllerKey, controllerSeq, controllerIndex, handovers, nodes? }` |
| `hub/v1/chain/control` | `controlChain({ statement })` | `{ adopted: true }` |

Keys and signed statements use base64 on the wire. Chain IDs, node IDs and tags use base64url.
Tags contain 43 characters, and bind accepts one through 64 tags.
Statement inputs have a 4096-character limit.
Registration binds the genesis commit and rendezvous topics. Identical genesis registration succeeds again.
Member-topic binding requires the caller's latest epoch proof to identify a live node.

An epoch proof records membership and may trigger witness adoption.
Its result names the proven node and the parent's adopted child, which may be null.
A root proof has no parent and returns `adoptedChild: null`.
A rendezvous proof returns `{ node: null, live: true, adoptedChild: null }`.
Proofs bind the authenticated requester and hub DID. Their Unix-seconds issue time must be within 300 seconds of the hub clock.
Info returns ordered handovers and the current controller key, or null for an uncontrolled chain.
`controllerIndex` is a non-negative integer identifying the current key in the controller history.
It is distinct from `controllerSeq`, the controller adoption sequence.
Info accepts optional `nodes` with at most two node identifiers.
Its optional result `nodes` contains `{ nodeID, state, adoptedChild, head }` records.
`state` is `live`, `superseded`, `dead` or null for an unknown node. `adoptedChild` is nullable.
`head` is the node's commit head computed by `pathHead`, exactly the value publication compares.
It is null for an unknown node or a caller without a recorded epoch or rendezvous proof on the chain.
State and `adoptedChild` remain visible regardless of the caller's proof.
Control accepts a signed controller adoption. Only controller adoption advances `controllerSeq`.

Publish accepts optional `rotation`, `handover`, `delegation` and `proof` statements.
Subscribe and topic fetch accept optional `proof` for recording a proof with the request.
These wire fields are also available on the corresponding `HubClient` methods.
Topic-fetch messages and receive frames carry optional `transition` objects.
Each transition requires base64 `rotation` and accepts optional base64 `handover` and `delegation`.
`StoredTransition` uses byte arrays and explicit nulls for absent handover and delegation statements.
`StoredMessage.transition` carries this decoded form.
The store's `PublishParams.chain` instead carries verified `ChainPublish` data. Store subscribe and fetch parameters do not carry wire proofs.

## Bound topic authority

Bound topics use chain authority and bypass the host `authorize` hook for publishing, subscribing, topic fetch and receive delivery.
Procedure access rules still apply. Unbound topics retain the host hook and its allow-all default when omitted.
A failed binding lookup or missing bound chain row fails closed with an internal error.
Neither condition falls back to the host hook.

Member publishing requires the caller's latest proven node to be live.
Rendezvous publishing accepts a recorded rendezvous proof or epoch proof.
Commit publishing requires a signed rotation, `publishID` and `expectedHead`, including an explicit null head when appropriate.
The publish ID and expected head must match the signed rotation.
The rotation head is the latest commit-topic sequence tagged with its parent node.
Without such a frame, it is the parent's accepted sequence, or null for the root.
Frame deletion does not reset this head.
Rotation retention must be omitted or `log`. Accepted rotations always use log retention.
Non-delegated rotations require historical proof at the live parent. Delegated rotations require no publisher proof.
Delegations expire between the current hub time and 900 seconds later, inclusive.

Rotation replay matches the chain, publish ID, signed rotation bytes and authenticated issuer.
It returns the original sequence after adoption, expiry, trim or purge without another frame or fan-out.
A different statement or issuer under the same rotation publish ID is rejected.

Bound member and commit reads require a recorded epoch proof. Rendezvous reads accept a rendezvous proof or epoch proof.
Normal topic fetch requires a subscription and filters frames by the latest proven path.
The read floor is the epoch of the DID's immutable first proven node.
A path includes the proven node and ancestors at or above that floor.
Ancestor frames are visible only through the next child's `acceptedSeq`. Sibling branches are invisible.
Visibility follows the latest proof, including a proof moving backwards or onto another branch.

`hub/v1/topic/fetch` accepts `liveHead?: true` on the bound commit topic only.
A rendezvous proof or epoch proof authorises this request without a subscription, even when the epoch proof is stale.
It returns the adopted live path's head with `messages: []`, `oldest: null` and `gap: false`.
`HubClient.fetchTopic({ topicID, liveHead: true })` exposes this wire option.

`readScope(view, proof)` returns a `ReadScope`, or null without a latest node proof.
`classifyFrame({ view, scope, frame })` returns `write`, `hold` or `drop` for a tagged frame.
Visible frames are written. Descendant frames at or above the floor are held. Other frames are dropped.
Unknown node tags throw `NodeUnknownError`. `isFrameVisible` selects only `write` frames.
`liveTip(view)` follows `adoptedChild` links from the root.

## Chain errors

`HUB_ERROR_CODES`, `hubErrorCodeOf` and `hubErrorFromCode` include these exported errors.
The named wire errors extend the exported abstract `HubError` class.
Its `code` getter returns a `HubErrorCode`. `hubErrorFromCode({ code, message })` returns `HubError | null`.
`hubErrorCodeOf(error)` returns a recognised code or null.

`hubRetryKind(code)` returns a `HubRetryKind` or null.

| Code | Retry kind |
| --- | --- |
| `HUB_RATE_LIMITED` | `same` |
| `HUB_STALE_EPOCH`, `HUB_CONTROLLER_STALE` | `refresh` |
| `HUB_HEAD_MISMATCH` | `rebuild` |
| `HUB_NODE_UNKNOWN` | `conditional` |
| Other hub codes | null |

The classifier describes retry handling. It does not retry requests.

| Error | Wire code | Meaning |
| --- | --- | --- |
| `ChainExistsError` | `HUB_CHAIN_EXISTS` | Conflicting genesis for an existing chain. |
| `TopicInUseError` | `HUB_TOPIC_IN_USE` | A requested binding conflicts with occupied or bound topics. |
| `StaleEpochError` | `HUB_STALE_EPOCH` | An action uses a superseded node. |
| `SupersededError` | `HUB_SUPERSEDED` | An action uses a dead node, or rotation/adoption uses a superseded or dead parent. |
| `NodeUnknownError` | `HUB_NODE_UNKNOWN` | The requested chain or node is unknown. |
| `ControllerStaleError` | `HUB_CONTROLLER_STALE` | The controller key or adoption sequence is stale. |
| `EpochKeyMismatchError` | `HUB_EPOCH_KEY_MISMATCH` | An epoch proof fails verification under the recorded node key. |
| `ProofRequiredError` | `HUB_PROOF_REQUIRED` | The caller lacks the required recorded proof. |
| `InvalidStatementError` | `HUB_INVALID_STATEMENT` | A statement, signature, binding or replay identity is invalid. |

## Chain store contract

`HubStore` requires the following chain methods from every implementation and double.

| Method | Result |
| --- | --- |
| `registerChain({ chain, root })` | `'registered'` or `'existing'` |
| `bindTopics({ chainID, did, topicIDs })` | No value |
| `getTopicBinding({ topicID })` | `TopicBinding` or null |
| `getChain({ chainID })` | `ChainInfo` or null |
| `getChainView({ chainID })` | `ChainView` or null |
| `fetchPending({ recipientDID, chainID, from?, limit })` | `FetchResult` |
| `listPendingChains({ recipientDID })` | Distinct chain IDs with pending deliveries |
| `getNode({ chainID, nodeID })` | `ChainNodeRecord` or null |
| `recordProof({ chainID, did, nodeID })` | `RecordedProof` |
| `recordRendezvousProof({ chainID, did })` | No value |
| `getProof({ chainID, did })` | `ChainProofRecord` or null |
| `findAcceptedRotation({ chainID, publishID })` | `ChainNodeRecord` or null |
| `adoptByController({ chainID, parentID, childID, seq, controllerKey })` | No value |

All methods return promises. Store records use base64url IDs and `Uint8Array` keys and signed statements.
`ChainRecord`, `ChainNodeRecord`, `ChainProofRecord`, `TopicBinding`, `ChainInfo`, `RecordedProof` and `ChainPublish` are public exports.
`ChainNodeState` is `live`, `superseded` or `dead`. `ChainTopicKind` is `commit`, `rendezvous` or `member`.
Chain state and accepted-rotation identity survive frame deletion.
`ChainView` contains the chain record, nodes and durable commit heads by node.
`fetchPending` returns unacked deliveries across the chain's bound topics, including rendezvous topics, in ascending sequence order.
Its optional `from` is inclusive. `cursor` names the last returned sequence, and `hasMore` indicates another page.
`StoredMessage.nodeID` is optional in the type. Store fetches populate it for delivery classification.
`PublishResult.nodeID` is required and preserves the accepted tag on deduplicated receipts, even after frame deletion.
Member frames carry the publisher's proven node. Rotations carry their parent node. Unbound and rendezvous frames carry null.
Node tags are store metadata and do not appear on wire receive frames.
Run `testHubChainConformance` from `@kumiai/hub-conformance` alongside the existing store suite for every implementation and double.

## Path-scoped topic fetch

`FetchTopicParams.scope?: ReadScope` selects visible log frames after `after`, filling `limit` across hidden rows.
`oldest` is the lowest visible retained sequence, or null.
On the commit topic, `head` is the durable path head for `scope.node`, even after all frames disappear.
On member topics, `head` is the highest visible sequence among retained frames and removal tombstones.

Trim, depth eviction and purge record tombstones for removed tagged log frames. Mailbox acknowledgement and unsubscribe cleanup do not.
Within the tombstone horizon, `gap` means a visible removed frame exists after `after`, or anywhere when `after` is omitted.
`tombstoneRetention` defaults to 2,592,000 seconds (30 days), measured from the removed frame's original storage time.
Purge prunes expired tombstones and advances the topic's `tombstone_floor`.
With a floor set, omitted `after` or `after` below the floor uses the conservative topic-level removal rule.
At or above the floor, gap detection remains exact for the scope. Conservative gaps can require resynchronisation unnecessarily.

`FetchTopicParams.liveHead?: { chainID }` returns only the adopted live path's durable commit head, without checking subscription.
The server authorises the wire request and supplies this store parameter.
Without `scope` or `liveHead`, topic fetch retains its topic-level behaviour.

## Retention is a class and a duration, and they are independent

The **class** is declared per publish (`retain: 'log' | 'mailbox'`); the **duration** is requested
per subscribe.
- `'mailbox'` (the default) is delivery-derived: every reader is known at publish time, so the last
  ack frees the frame.
- `'log'` is not: a subscriber that must read a frame may not exist when it is published - a member
  invited tomorrow reads commits published today - so no refcount over current subscribers can free
  it. It is appended whether or not anyone is subscribed, and only `trim` removes it. Never `ack`,
  never `unsubscribe`.

A topic's log is its log-class frames and **nothing else**. That exclusion is load-bearing: a
mailbox frame does not move the head, so a reader that met one in the log would advance its cursor
to a position the head can never equal, and every compare-and-set anchored there would lose forever.
Since the class is the _publisher's_ to choose, a store that serves mailbox frames from the log lets
any member permanently wedge every writer on the topic with a single publish. The same reasoning
governs any depth bound a host layers on: count log-class frames only, or a mailbox flood evicts the
log.

## The head is stored state, not a projection of the log

`head` names the last accepted log publish and **outlives every frame**, so it still stands after a
`trim` or `purge` empties the log. A host that derives it (`SELECT max(sequenceID) WHERE topic = ?
AND retain = 'log'`) passes every single-connection test, then returns `null` the first time a log
ages out - and a peer that reads that `null`, compare-and-sets on `expectedHead: null`, wins, and
forks the group.

Three more things a plausible store gets wrong:
- **`sequenceID` is minted by the store, inside the accepting transaction** - never by the calling
  process, which collides across two hubs on one database. It is lexicographically ordered and
  strictly increasing within a topic: fixed-width zero-padded, not a bare decimal (`"10" < "9"`) and
  not a UUID. Every comparison the design makes is a string comparison on this value.
- **`publish` is one transaction, in one order**: check `publishID` for a replay, then compare
  `expectedHead`, then mint, append, and advance the head. Dedup before the head check, because a
  replay carries a stale `expectedHead` by construction - the publish it replays is what moved the
  head - so a store comparing first tells the caller its commit was lost when it landed. And the
  `publishID` record is **not a log entry**: no deleter may reach it, its retention is its own
  (indefinite recommended), and it outlives the frame it names.
- **The last-resort slot is not the ordinary pool, in either direction.** `fetchLastResortKeyPackage`
  NEVER consumes - repeated calls return the same package, because it carries MLS's `last_resort`
  extension and is reusable by design - and `storeLastResortKeyPackage` MUST NOT count against
  `maxKeyPackagesPerDID`, or a full ordinary pool could block the one floor meant to survive it. The
  easy SQL mistake runs both ways in a single `key_packages` table: a last-resort read that forgets
  `AND is_last_resort` falls through and re-serves an ordinary, single-use package forever; a cap
  check that counts rows regardless of the flag charges the slot anyway.

Wire `after` cursors and receive ack items must contain 1–64 ASCII decimal digits (`^[0-9]+$`).
Hub-issued sequence IDs are 12-digit zero-padded decimals.

## `logPosition` is not `sequenceID`

A pushed frame on `hub/v1/receive` carries both. `sequenceID` names its place in **this recipient's
delivery queue** - a sequence that runs across every subscribed topic, skips the recipient's own
frames, and is emptied by acking. `logPosition` names where the frame sits in **its topic's log**,
which is the position `hub/v1/topic/fetch` would serve it at, and therefore the only value a
reader's log cursor may be moved to.

It is present exactly when the frame is log-class and absent otherwise. A mailbox frame has no place
in any log, so an empty string or a zero would be a lie a cursor acts on - and a cursor moved to a
position the log does not contain skips every frame between it and the real one, permanently and
silently. The store is the one party that can report it, because it assigned both.

## Attribution and publish outcomes

`HubAttribution` is `{ account, actor, via: 'direct' | 'delegated' | 'group' }`.
`PublishParams.attribution` is optional host metadata, never a caller-controlled wire field.
Only a verified delegation yields `via: 'delegated'`.

`PublishOutcome` is `'inserted' | 'deduplicated' | 'no-recipients'`.
`PublishResult` requires `outcome` and `storedBytes`, alongside `sequenceID`, `deduped` and `nodeID`.
Custom `HubStore` implementations must add these fields when upgrading.

- `inserted`: a new frame was stored. `storedBytes` is its payload byte length, counted once regardless of delivery fan-out.
- `deduplicated`: the publish ID already exists. `storedBytes` is `0`, even if the original frame still exists.
- `no-recipients`: a mailbox publish had no recipients and stored no frame. `storedBytes` is `0`.

Log publishes can be inserted without subscribers. Deduplicated publishes are never counted as stored bytes.
These result fields describe storage effects without changing retention or deduplication semantics.

`HubStore.occupancy?()` returns `Array<OccupancyRow>` grouped by account, actor and via.
`OccupancyRow` extends `HubAttribution` with `bytes` and `frames`, counting retained physical frames rather than delivery rows.
`HubStore.storeID?()` returns a persistent store identifier for occupancy sample deduplication.
Both methods are optional, so existing stores can omit occupancy reporting.

## Subscription generations

`hub/v1/subscribe` returns `{ subscribed: true, generation: string }`.
Every accepted subscribe creates a new generation, including a refresh on an existing subscription.
Generations are canonical decimal strings. Clients should treat them as opaque fences.

`hub/v1/unsubscribe` accepts `{ topicID, expectedGeneration?: string }`.
With a fence, the store atomically removes membership and pending deliveries only if the current generation matches.
With a fence, `{ unsubscribed: boolean }` indicates whether membership was removed.
With a fence, a stale or absent subscription returns `false` without deleting deliveries.
Without a fence, unsubscribe unconditionally cleans up membership and pending deliveries, as before.
Unfenced wire calls retain the legacy `{ unsubscribed: true }` success response, including no-op removals.
The store API always returns whether it removed membership.

A client subscribing twice must retain the latest generation.
Removing the first generation cannot cancel the second subscription, even when both use the same connection.
After reconnecting, a client must use the generation returned by its replacement subscribe.
A delayed removal must retain its original generation, even if a newer subscribe has completed.
Custom `HubStore` implementations must implement the same return values and atomicity contract.

Bound subscriptions pass `SubscribeParams.chain` with the authorised chain ID and topic kind.
Stores recheck publish and subscribe bindings atomically before writing. Missing chain authority on a bound topic raises `ProofRequiredError`.
Mismatched chain IDs or topic kinds raise `InvalidStatementError`. Rotations require a commit binding.
Node records retain nullable `delegation` bytes so delegated rotations remain verifiable from genesis.

## Request reply authentication

`isVerifiableHubProcedure(procedure: string): boolean` derives its selection from `hubProtocol`.
It returns true for every request, including all five chain operations, and false for
`hub/v1/receive` and unknown procedure names. Pass it as the server's `signReply` and the client's
`verifyReply` selector. Enkaku signs request results and errors, but cannot verify channel replies.

## Fetch port exhaustion

`HubStore.fetchTopic` returns retained visible frames in ascending sequence order, after the exclusive `after` cursor.
The store respects `limit`. A complete, non-empty unbound page ends at `head`.
An empty unbound page below `head` reports `gap: true`, because retained history was removed.
The handler may shorten pages further to bound response bytes.

After a non-empty wire page, stop only when its final sequence equals `head`.
Otherwise fetch again after that final sequence, regardless of page length or the count limit.
An empty page always ends the walk. `liveHead` returns no messages and never requires a continuation fetch.
Scoped heads can exceed visible history, including when a reader's first proof starts at a child.
Such readers may receive an empty page below `head` with `gap: false`.
Bound-topic retention decisions must trust the explicit `gap` value.

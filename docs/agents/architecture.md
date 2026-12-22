# Architecture

kumiai (組合, "union / cooperative") is the MLS group-messaging layer - the top of the stack.

This file is the overview: what the packages are, what a host plugs in, and what the design does not
promise. The domain detail lives in [`docs/reference/`](../reference/), indexed below.

## Packages

mls (E2EE identity + membership via MLS - the crypto core), broadcast (generic fan-out),
the hub subsystem (hub-protocol, hub-client, hub-server, hub-store, hub-http, hub-tunnel,
hub-wake), rpc, and hub-chain.
`hub-chain` supplies chain identifiers, key derivations and signed statements shared by the hub side and MLS side.
Those sides never depend on each other.
Eighteen packages share one version band while pre-1.0 (young, tightly coupled).

`hub-store` provides durable SQL storage through Hozon adapters. `hub-http` composes that store
with the Teikyo database, access and rate-limit plugins, and the Sozai HTTP server. The hub stack
therefore depends downward on hozon for persistence and teikyo for HTTP hosting integrations.

Alongside them: **mls-rpc**, the real implementation of rpc's two consumer ports over a live MLS
handle; **mls-hub**, which owns the last-resort key package lifecycle; **device**, the storage port,
shared hub connections and local log a group device is built on; and three contract suites,
**rpc-conformance** (`GroupCrypto`, `GroupMLS`), **hub-conformance** (the hub store and the
log/mailbox hub views) and **device-conformance** (the device storage port).
The suites run against every implementation and every double.

## Position in the stack

Depends downward on sozai, kokuin, and enkaku; nothing depends on kumiai. See the stack
overview: https://github.com/TairuFramework/kigu/blob/main/docs/stack.md

## Reference

| Document                                                     | Covers                                                                                                                |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| [Reserved namespaces](../reference/reserved-namespaces.md)   | The `kumiai.` and `kumiai/` prefixes, and the three MLS extension type numbers. **Read this before naming anything.** |
| [Lanes and retention](../reference/lanes-and-retention.md)   | `mailbox` vs `log`, the four lanes, the 28-day window, and a subscribe the hub refuses.                               |
| [The app lane](../reference/app-lane.md)                     | The anchor and why it is per-epoch, segments, the returning-member drain, the cursor and `frameEpoch`.                |
| [Defining a group protocol](../reference/group-protocols.md) | Procedure kind × retention, and why only events may be `log`.                                                         |
| [Two seals](../reference/sealing.md)                         | `wrap`/`unwrap` vs `sealEntries`/`openEntries`, and where the version byte sits.                                      |
| [Bound-leaf lifecycle](../reference/mls-lifecycle.md)        | Genesis, membership, proofs, renewal, recovery and security residuals.                                                |
| [Wake notifications](../reference/wake-notifications.md)     | The push doorbell: the sealed hint, leading-edge debouncing, sender verdicts, and the iOS limits.                     |

## MLS management tier

Lifecycle groups use capability bindings or membership bindings (`member: { add, g }`, ordering-only `iat`).
Capabilities can name a member root through `mbr`. Standard groups remain root-only.
The registry holds the authoritative `ControllerLog`, member-removal tombstones, floors and pinned-key time attestations.
Creation requires a controller log and installs it through a first-position `seed` entry.
Effect-free `log` entries carry updates or settlement. `revoke` and `reset` carry exact effects and `ControllerLog` proofs.
Proof references identify chain indices, epoch events or reset snapshots.
Incarnation removal cascades through rooted leaves. Verified holder or survivor grants can preserve them with bounded expiry.
Tree time combines the floor, root token times and a quorum over distinct effective pinned keys.
Member-rooted admission caps applied epoch events at 32, with settlement advice from 24.
Recovery adopts only authenticated candidate registries retaining known lifecycle effects and MLS time.
The [lifecycle reference](../reference/mls-lifecycle.md) defines the public surface.

## What a host wires

`createGroupPeer` takes two ports and five durable stores, plus `appOutboxLimit`.
The type requires these stores alongside the `mls` port because they preserve commit, recovery, rotation, cursor and send state.

|                  |                                                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GroupCrypto`    | `epoch`, `hubEpochKey`, `signHubProof`, `signHubDelegation`, `exportSecret`, `wrap`, `unwrap`, `frameEpoch`, `frameAAD`, `sealEntries`, `openEntries`; optional `pending` for durable app delivery |
| `GroupMLS`       | hub anchor keys, commit lifecycle, synchronous `sendAdmission`, recovery preparation and confirmed adoption, verdicts, roster and commit headers                |
| `CommitJournal`  | single slot preserving commits and revoke holds across the acceptance crash window                                                             |
| `RecoveryJournal` | required opaque recovery envelopes and intent bytes, exact publication replay, and abandoned commit identities |
| `AnchorStore`    | the anchor and one unresolved advance, repaired before another advance or startup delivery                                                     |
| `AppOutbox`      | durable ordered log acceptance, encrypted by the host, bounded by `appOutboxLimit`                                                             |
| `AppCursorStore` | the read position; without it the drain re-reads history forever                                                                               |

`onAppWindowPruned` is optional and reports the fetch's `gap` on every page with a cursor.
The notice carries that fetch's exclusive cursor and `oldest: string | null`, null for an empty retained window.
Notices deduplicate per topic and cursor in memory. Surviving frames still deliver, and a restart can repeat a notice.
Removing only the cursor frame reports no gap. Sparse `oldest` positions cannot establish coverage.

Log dispatch resolves at durable outbox acceptance, with at-least-once delivery and per-sender order.
Hosts encrypt the outbox, make handlers completion-safe, and give each group's stores to one designated-hub peer.
Ownership handover disposes that peer and awaits `drained()` before starting its replacement.
The [app lane](../reference/app-lane.md) defines retries, rotation repair, callback safety and notice loss.

**A host implementing the ports itself owes the conformance suites.** A wrong
`GroupCrypto.exportSecret` fails silently: an evicted member can still name and read the topic.

With `pending`, the host atomically saves the consumed MLS handle state and each opened app record.
The handler receives its stable frame id, applies its effect, and returns to acknowledge. A failed
handler or completion retries the record. The host must let a handler settle; one that never does
holds later events in that protocol. Live log-intent pushes await a retained fetch and open before
later protocol or inbox frames can open for that group. A failed fetch retries while holding this
ingress queue. A hung fetch stalls the group's live opens and retains queued ciphertext in memory.
The delivery worker runs outside the commit and app-lane mutexes.

## Anchored peer lifecycle

Decisions and invariants. The [peer README](../../packages/rpc/README.md#hub-anchored-peers) and
[creator contract](../../packages/mls-rpc/README.md#hub-anchored-creation) hold the host surface.

- `createHubAnchoredGroup` (mls-rpc root) stores signed genesis before erasing signing secrets and
  calling host `persist`. Ordinary `createGroupPeer` activates through the immutable hub anchor.
- Anchored peers require the MLS port, authenticated `hub.chain` and durable
  `adoptionObligations`, including controllerless anchors. Only the creator needs
  `registrationStore`. A missing unregistered creator record yields `KM05 NODE_UNKNOWN`.
- Each installed epoch is proved and `AnchorSlot.proved` saved before reliance. All four lanes bind
  once, historical reads are guarded, and each node drains under its own coverage before advance.
- Controller secrets stay with the host. Signers route by algorithm-tagged `genesisKey`; deferred
  signing returns `null` and approval calls `peer.reconcileAdoptions()`. Foreground work never
  waits for approval. Notice and signer `groupID` is the final commit topic ID.
- Every peer starts receive only after configuration and store-identity preflight. Store identity
  gates each connection before requests, receive and acknowledgements.
- Non-root installed nodes have a status watcher independent of duties (2, 4, 8, 16 seconds, then
  one minute doubling to one hour, then hourly). Only authenticated dead status establishes loss;
  a failed lookup decides nothing. Stale-epoch replay allows three catch-up/prove rounds.
- Delegated recovery confirms before durable adoption and installed-child proof, then saves proof
  before re-arming the commit subscription. No speculative candidate proof is recorded.
- Same-DID commits from another leaf pass validation; only the own leaf is refused. The hub binds
  one receive connection per DID, so each device needs its own DID and one hub adapter
  ([why several are not supported](plans/backlog/2026-12-15-hub-per-connection-receive.md)).
- Unanchored groups keep wire bytes, topic/AAD derivation, undelegated recovery and gap rules, and
  do no chain work. Source-qualified cursors and receive preflight apply to every peer.
- Each group's stores belong to one durable log source (`hub:<storeID>` or `loopback:<id>`),
  persisted by the host before construction and never inferred from endpoints. Anchored source
  reassignment is unsupported. See
  [host source ownership](../../packages/rpc/README.md#host-source-ownership-and-handoff).

## Stated residuals

Bounds this design has, on purpose, rather than hides:
- **Mailbox delivery is live completion or expiry, per DID.** Advancing past an unopened frame's
  epoch can lose it. There is no mailbox drain barrier.
- **Held rows have no hard recipient row/byte quota.** Without timely purge, finite retention and
  bounded input, total storage has no finite bound. Defaults are in the
  [server README](../../packages/hub-server/README.md#delivery-and-storage-limits).
- **Anchored deployments start fresh.** There is no migration, anchor retrofit, anchored source
  migration or controller reset/reopen. Authenticated insider lockout requires a new group.
- **A member away beyond the retention window** loses those messages - surfaced as a pruned-window
  notice from each cursor-bearing fetch, including an empty retained window. Notices can be lost on crash or disposal.
- **A host advancing outside the peer can lose a rotation secret.** The durable rotation record then
  requires confirmed recovery before publishing or advancing again.
- **A laggard publisher retains its accepted log entries.** The worker catches up or obtains confirmed recovery, then re-seals at the current epoch.
  Sustained commit pressure can delay certification. Ephemeral traffic remains best-effort.
- **A fresh joiner cannot drain pre-join frames** (its ts-mls history window is empty). Correct by
  design: forward secrecy.
- **Durable log delivery depends on the hub and the peer's epoch.** A hub can withhold or omit
  frames; a frame first fetched after the peer has moved past its sealing epoch is refused. A
  future-epoch claim stays retained with the cursor behind it, even if the hub omits its commit.
  The peer opens it on reaching that epoch; a forged claim can hold delivery until an operator
  calls `dropAppFrame`. The host receives one `onAppDeliveryStalled` notice for that wait.
- **App pages must advance their cursors.** A page containing a position at or
  before `after`, or positions out of order, fails as a hub fault. The commit walk also rejects a
  non-forward full page; it still examines a short, one-shot fork reveal below its cursor.
- **A wake ping tells the push provider that a device received something, and when.** The content
  is sealed and the topic never leaves the hub, but timing is inherent to waking a suspended app.
  Self-hosting the push service collapses this to the hub operator, who already saw the timing.
- **A wake registry is a `DID → endpoint` map, and that is new linkability at the hub** - a stable
  per-device identifier that outlives every group the device belongs to. It is the one thing wake
  adds that the hub did not already have; the hub already saw topics, senders and timing.
- **A hub restart drops every pending debounce window**, losing at most a trailing summary. The
  timer map is in-process, which is exactly why the debounce is leading-edge: a trailing-only
  scheme would lose the notification itself whenever a restart landed inside a window.
- **The hub issues authenticated POSTs to caller-chosen HTTPS origins.** `allowEndpoint`'s default
  only blocks non-HTTPS schemes; an internal HTTPS service (a loopback admin port, a metadata
  endpoint) is still reachable and its 404/410-vs-anything-else outcome is still readable back
  through `unregisterWake()`. A host on a network with internal HTTPS services must narrow
  `allowEndpoint` to an origin allowlist rather than rely on the default.

## Hub attribution and storage accounting

`@kumiai/hub-protocol` exports `HubAttribution`, `PublishOutcome` and `OccupancyRow` alongside the `HubStore` contract.
Custom stores must return `PublishResult.outcome` and `storedBytes`.
Only inserted frames contribute stored bytes. Deduplicated and no-recipient publishes report zero.
Optional `occupancy()` supports host accounting. Required `storeID()` supplies durable log identity.

`@kumiai/hub-server` accepts optional `onInvocation` and `resolveAttribution` hooks.
Without a resolver result, attribution is `{ account: senderDID, actor: senderDID, via: 'direct' }`.
Only a verified delegation yields delegated attribution.
`@kumiai/hub-http` forwards these hooks and accepts transport accounting options.

`@kumiai/hub-store` includes payload sizes, nullable attribution and persistent store identity.
Unattributed rows attribute occupancy to `sender_did`. There is no old-schema migration or reader.
See the [storage README](../../packages/hub-store/README.md) and [server README](../../packages/hub-server/README.md).

## Recovery persistence and hub authority

Every MLS-backed peer requires a durable `RecoveryJournal`. The host stores kumiai's versioned
record content and intent as opaque bytes. Each envelope carries an immutable commit identity,
publication ID, position, adoption fingerprint and abandonment flag. Each write is atomic and
durable before its promise resolves. Marking abandonment also retains the identity atomically;
the record stays readable until cleared or replaced. Positions compare as plain strings in hub
order, and a journal belongs to one hub. Journal writes need no atomic co-commit with the commit
journal. A malformed record blocks recovery and names its publication ID, while commit catch-up
continues. Hosts may delete all journal rows when the group is left or removed.

A hub-anchored rejoiner requests a one-use delegation from a current member, signs the rotation,
and journals the exact signed bytes before publishing to the bound commit topic. Rendezvous-only
authority permits recovery and reading the delegated parent's own head through chain information;
it does not grant commit-topic fetch authority. After confirmation and durable adoption, the peer
proves the installed child, saves proof and re-arms the commit topic before clearing the journal.
`peer.reauthorize()` remains a host trigger for lifecycle rechecking.

Restart replays an uncertain publication before reading commit frames. An accepted attempt whose
candidate handle was lost is marked abandoned. If nobody proved at that child, recovery publishes
a sibling against the parent's updated head; if another member adopted it, recovery starts from
that epoch. An accepted but unconfirmed attempt is replaced after its request key expires, with
its identity and owed-entry intent retained. Delegation validity allows a responder clock up to
300 seconds ahead or 600 seconds behind the hub, less delivery time.

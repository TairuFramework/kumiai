# Architecture

kumiai (組合, "union / cooperative") is the MLS group-messaging layer -- the top of the stack.

This file is the overview: what the packages are, what a host plugs in, and what the design does not
promise. The domain detail lives in [`docs/reference/`](../reference/), indexed below.

## Packages

mls (E2EE identity + membership via MLS -- the crypto core), broadcast (generic fan-out),
the hub subsystem (hub-protocol, hub-client, hub-server, hub-store, hub-http, hub-tunnel,
hub-wake), and rpc. One version band while pre-1.0 (young, tightly coupled).

`hub-store` provides durable SQL storage through Hozon adapters. `hub-http` composes that store
with the Teikyo database, access and rate-limit plugins, and the Sozai HTTP server. The hub stack
therefore depends downward on hozon for persistence and teikyo for HTTP hosting integrations.

`hub-client` owns `createBufferedPeerHubView`, the bounded, unauthenticated peer prefilter before tunnel decryption.
`mls-rpc` supplies `createBufferedEpochInspection(access.runtime)` from committed runtime snapshots.
Subscriptions preserve retention and forget cached successes after failures, reconnects or ended receive streams.
The [hub-client surface](../../packages/hub-client/README.md) and [tunnel wiring](../../packages/mls-rpc/README.md) describe construction and disposal.

Alongside them: **mls-rpc**, the real implementation of rpc's two consumer ports over a live MLS
handle — until it existed nothing had ever run the ports outside fixtures — **mls-hub**, which owns
when a peer's last-resort key package is generated, uploaded, retained, and pruned (the mechanism
shipped first and nothing decided any of it), and two contract suites, **rpc-conformance**
(`GroupCrypto`, `GroupMLS`) and **hub-conformance** (the hub store and
the log/mailbox hub views). Both suites run against every implementation AND every double, because
every serious defect this stack has had came from a double answering where its real port refuses.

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

`createGroupPeer` takes two ports and four durable stores, plus `appOutboxLimit`.
The type requires these stores alongside the `mls` port and the host's `build`, `adopt` and
`deliverWelcome` callbacks because they preserve control, rotation, cursor and send state.

|                  |                                                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GroupCrypto`    | `epoch`, `exportSecret`, `wrap`, `unwrap`, `frameEpoch`, `frameAAD`, `sealEntries`, `openEntries`; optional `pending` for durable app delivery                 |
| `GroupMLS`       | commit lifecycle, synchronous `sendAdmission`, recovery preparation and confirmed adoption, verdicts, roster and commit headers                                |
| `ControlStore`   | FIFO operations, a durable rejoin record, outcomes, Welcome obligations, the newest 64 epochs of applied commits and external responses, and the commit cursor |
| `AnchorStore`    | the anchor and one unresolved advance, repaired before another advance or startup delivery                                                                     |
| `AppOutbox`      | durable ordered log acceptance, encrypted by the host, bounded by `appOutboxLimit`                                                                             |
| `AppCursorStore` | the read position; without it the drain re-reads history forever                                                                                               |

The control store, MLS state and anchor slot share one host database. Every own, incoming or
recovery adoption commits its `AdoptionWrite` with the state save, including the last mutation ID
and any matching anchor landed mark. A failed transaction leaves the live handle and all three
stores unchanged. The host resolves ambiguous state saves; the peer resolves state-free control
applies by reading `lastMutation()`, with backoff capped at 15 seconds.

The following raw build/adopt wiring describes standalone hosts. Managed hosts use named registry commands.

`build(op)` produces a speculative candidate, exact commit bytes and a complete invitation artifact.
`adopt(journal, expected, write)` compares the source identity, preserves ratchet progress and saves
the candidate with its control changes. Outcomes remain durable until `ack(id)`. Welcome delivery
is at least once and independent of adoption; undelivered obligations survive recovery. Recovery
persists the rejoin's exact payload, candidate, stages and explicit request key, and adopts only
after confirmation. Hosts encrypt the candidate and request key at rest.

For Welcome re-admission, stop and drain the peer before `seed({replace: true})`. In one root
transaction, compare-and-set the stored version, install the joined state and apply
`readmissionChanges(snapshot)`: open operations and the rejoin become `unknown` outcomes and are
deleted; applied rows, external responses and the commit cursor are cleared. Clear the anchor slot
in that transaction too. Keep prior outcomes and Welcome obligations. Restart captures the anchor
at the joined epoch. `controlSettled(snapshot)` gates host deletion; explicit `abandon()` accepts
loss of open control and undelivered Welcomes before deletion.

`onAppWindowPruned` is optional and reports the fetch's `gap` on every page with a cursor.
The notice carries that fetch's exclusive cursor and `oldest: string | null`, null for an empty retained window.
Notices deduplicate per topic and cursor in memory. Surviving frames still deliver, and a restart can repeat a notice.
Removing only the cursor frame reports no gap. Sparse `oldest` positions cannot establish coverage.

Log dispatch resolves at durable outbox acceptance, with at-least-once delivery and per-sender order.
Hosts encrypt the outbox, make handlers completion-safe, and give each group's stores to one designated-hub peer.
Ownership handover disposes that peer and awaits `drained()` before starting its replacement.
The [app lane](../reference/app-lane.md) defines retries, rotation repair, callback safety and notice loss.

**A host implementing the ports itself owes the conformance suites.** `GroupCrypto.exportSecret` is
the method whose only failure mode is silent: get it wrong and the group still works, members still
talk, removals still remove, and the single symptom is that an evicted member can still name and
read the topic. Take `@kumiai/mls-rpc` and it is right by construction; write your own and
`@kumiai/rpc-conformance` is the only thing that will tell you.

With `pending`, the host atomically saves the consumed MLS handle state and each opened app record.
The handler receives its stable frame id, applies its effect, and returns to acknowledge. A failed
handler or completion retries the record. The host must let a handler settle; one that never does
holds later events in that protocol. Live log-intent pushes await a retained fetch and open before
later protocol or inbox frames can open for that group. A failed fetch retries while holding this
ingress queue. A hung fetch stalls the group's live opens and retains queued ciphertext in memory.
The delivery worker runs outside the commit and app-lane mutexes.

## Managed device lifecycle

Managed hosts use one `DevicePersistence` coordinator for groups, kinded packages, canonical receipts, cleanup and restore work.
The [Welcome wiring example](../../packages/mls-hub/README.md) supplies matched provider/owner/source/store participants.
Ordinary installation consumes a device/ref once across aliases in the same transaction as group installation.
Last-resort packages remain reusable, with authenticated spent-group identity preventing reinstallations.
Device cleanup runs after normal startup or proven installation, outside ownership during adapter calls.
Cleanup debt survives retirement and replacement. Disposal stops timers and drains started calls before acquiring owners.
Retired Welcome delivery retains separate host transport authority and deletes obligations only after acceptance.

Managed registry access exposes copied data and named commands. Builders, recovery and switches keep reusable private authority inside commands.
Source wire gates bind exact incarnation and lifecycle generation at actual transport invocation.
Displacement or rollback requires reconstructing peers and adapters with fresh admission. Old references remain revoked.
`GroupCrypto.exportSecret` stays unchanged, with returned epoch bytes owned by the host.
Standalone raw handles and retained raw keys remain trusted host boundaries.

Each retained handler requires atomic pending storage and exact-key canonical `completion`, independently of `recoveryCompletion`.
Custom completion without ordered coverage cannot advance durable cursors. Its traversal cursor remains volatile.
After terminal, completion opens sealed saved plaintext and cursor records without restoring MLS state or invoking source transport.

Backup restoration requires `declareRestoredFromBackup()` before device use. Startup quarantines groups before publication and certified finalisation.
Stable `database-restored` events preserve original failure data and replay until acknowledged. Saved plaintext completion remains available.
Phase 2 retains the full `invalidate` work list and refuses startup with `restore-pending`, including after acknowledgement and reconstruction.
Package invalidation/rotation and restored-group resynchronisation remain phase-4 work. Undeclared restoration remains outside the model.

The source-authority and Welcome/restore conformance wrappers run against real MLS and the sealed-memory double.
Contract gates include both wrappers in the complete mls-rpc package run. See its [migration guide](../../packages/mls-rpc/README.md).

## Stated residuals

Bounds this design has, on purpose, rather than hides:
- **A member away beyond the retention window** loses those messages — surfaced as a pruned-window
  notice from each cursor-bearing fetch, including an empty retained window. Notices can be lost on crash or disposal.
- **A host advancing outside the peer can lose a rotation secret.** The durable rotation record then
  requires confirmed recovery before publishing or advancing again.
- **A laggard publisher retains its accepted log entries.** The worker catches up or obtains confirmed recovery, then re-seals at the current epoch.
  Sustained commit pressure can delay certification. Ephemeral traffic remains best-effort.
- **A fresh joiner cannot drain pre-join frames** (its ts-mls history window is empty). Correct by
  design: forward secrecy.
- **Durable log delivery depends on the hub and the peer's epoch.** A hub can withhold or omit
  frames. Retained-log protocols with handlers and durable pending storage stage before key eviction.
  A frame first received after its required epoch keys were evicted remains unreadable.
  A future-epoch claim stays retained with the cursor behind it, even if the hub omits its commit.
  The peer opens it on reaching that epoch; a forged claim can hold delivery until an operator
  calls `dropAppFrame`. The host receives one `onAppDeliveryStalled` notice for that wait.
- **A relevant arrival after the commit write is issued is concurrent with eviction.**
  Without a wire epoch-closed fence, retained-log staging cannot cover that arrival.
- **App pages must advance their cursors.** A page containing a position at or
  before `after`, or positions out of order, fails as a hub fault. The commit walk also rejects a
  non-forward full page; it still examines a short, one-shot fork reveal below its cursor.
- **A wake ping tells the push provider that a device received something, and when.** The content
  is sealed and the topic never leaves the hub, but timing is inherent to waking a suspended app.
  Self-hosting the push service collapses this to the hub operator, who already saw the timing.
- **A wake registry is a `DID → endpoint` map, and that is new linkability at the hub** — a stable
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
Optional `occupancy()` and `storeID()` hooks support host accounting without changing delivery semantics.

`@kumiai/hub-server` accepts optional `onInvocation` and `resolveAttribution` hooks.
Without a resolver result, attribution is `{ account: senderDID, actor: senderDID, via: 'direct' }`.
Only a verified delegation yields delegated attribution.
`@kumiai/hub-http` forwards these hooks and accepts transport accounting options.

`@kumiai/hub-store` applies migration `1-attribution` for payload sizes, nullable attribution and persistent store identity.
Legacy and unattributed rows attribute occupancy to `sender_did`.
See the [storage README](../../packages/hub-store/README.md) and [server README](../../packages/hub-server/README.md).

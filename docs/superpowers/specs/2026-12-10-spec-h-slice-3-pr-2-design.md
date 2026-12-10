# Spec H slice 3 PR 2: chain transport - design

Date: 2026-12-10. Base: kumiai main `74bfa024`. Parent: `docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md` (slice 3 design, section "PR 2" and decisions 1, 3, 7, 8). The slice 3 design stays authoritative for everything this document does not change.

## Intent

PR 1 gave the commit lifecycle what bound groups need. The hub already stores chains, nodes and transition bytes, and the wire already accepts most chain fields on publish and fetch. No peer can reach any of it: the `LogHub` adapter in hub-client drops every chain field, and the mux and `JournalEntry` never carry them. PR 2 plumbs the chain through the transport, so PR 5 can switch groups on without touching hub-client, hub-protocol or the mux again.

No peer behaviour changes. Groups without hub anchors see the same wire traffic as today.

## Goals

- `LogHub` exposes an optional chain capability with an authenticated audience.
- Publish carries rotation, handover, delegation and proof. Fetch carries proof and `liveHead`.
- Proofs stay fresh across reconnect.
- Fetch and receive deliver a commit frame's transition metadata.
- mls-rpc binds the rotation to the MLS committer, the hub sender and the arrival topic.
- `chain/info` reports node status and the controller handover index.
- `JournalEntry` replays exact transition bytes.
- Bound fetch costs one pacer token.
- Retryable hub codes are exported, and `superseded` reaches callers as a typed error.

## Non-goals

- Using bound topics in the peer, signing in the peer, registration, prove-after-adoption (PR 5).
- Adoption obligations and the controller signer (PR 3).
- Recovery delegation (PR 4).

## Anti-goals

- Any wire or behaviour change for unbound topics, apart from the new optional fields being absent.
- A proof replayed after its 300 s window.
- An adapter that holds signing keys.

## Scope

hub-protocol, hub-store, hub-server, hub-client, hub-tunnel, rpc (mux, journal, peer replay), and mls-rpc. mls-rpc is added to the slice design's package list: the committer and topic checks belong in `verifyCommitTransition`, which runs before persistence and already sees the MLS committer.

## Decisions

1. **Proof refresh: a proof factory (user ruling 2026-12-10).** `subscribe`, bound `fetchTopic` and bound `publish` take `proof?: () => Promise<string>` instead of a proof value. The adapter calls the factory for every request it sends, including each subscription it replays on reconnect and each publish it replays from its pending queue. The adapter stays mechanical and owns no keys. A factory that rejects fails that request with the factory's error. A replayed subscription whose factory rejects is reported through the adapter's existing access-denied path, and is not retried until the next reconnect. Rejected alternative: a `reconnected` event with the peer re-subscribing, which leaves a window where the replayed subscription fails with `PROOF_REQUIRED`.

2. **Chain capability.** `LogHub` gains `chain?: HubChainCapability`, present only when the transport authenticates the hub:
   - `audience: string`, the hub's authenticated DID, used as the proof statement audience. An endpoint URL cannot supply it.
   - `register`, `bind`, `prove`, `info`, `control`, with byte-typed parameters (`Uint8Array`). The adapter encodes base64.
   - `fetchTopic` gains `liveHead?: true`, so recovery can read the commit head with rendezvous-only authority.

   The planner verifies where hub-client learns the authenticated hub DID. If the client cannot authenticate the server today, PR 2 adds that, and the capability is absent until it does.

3. **Publish fields.** `HubPublishParams` and `MuxPublishParams` gain `transition?: { rotation: Uint8Array; handover: Uint8Array | null; delegation: Uint8Array | null }` and `proof?` (the factory). The adapter maps them to the existing wire fields.

4. **Incoming transition metadata.** The `hub/v1/topic/fetch` and `hub/v1/receive` message schemas gain an optional `transition: { rotation; handover?; delegation? }` (base64, same 4096 cap as publish). The server projects it from the node record in the same read snapshot as the message, only for commit frames that created a node. `StoredMessage` gains `transition?` as bytes. The adapter and the mux pass it through to `InboundListener`. The rpc peer forwards it to `GroupMLS.processCommit` when present. It is absent for unbound topics, so unanchored groups see no change.

5. **Committer and topic binding.** `CommitTransition` gains `topicID: string` (the arrival topic) and `senderDID: string` (the hub-set sender). The hub mux has no stamped `iss`, so the hub's `senderDID` is the stamped sender. `verifyCommitTransition` adds, before persistence:
   - `rotation.committerDID` equals `senderDID`, both normalised.
   - `rotation.committerDID` equals the MLS committer's DID. For an external commit it equals the joiner's credential DID, and the existing check ties it to `delegation.requesterDID`.
   - `rotation.commitTopic` equals `topicID`.

   A failure is `refusal: 'transition'`, as in PR 1. Both contract suites gain cases for each, and the memory double stays stricter (it refuses every transition).

6. **Journal replay.** `JournalEntry` gains `transition: { rotation; handover; delegation } | null`, the exact signed bytes. Replay passes them unchanged to `mux.publish`, with a fresh proof from the factory. Nothing in PR 2 writes a non-null value outside tests: signing before the journal write lands in PR 5.

7. **Pacing.** The adapter's `fetchTopic` takes one pacer token when the request carries a proof (a bound fetch), and zero otherwise, as today.

8. **`chain/info`.** The request gains `nodes?: Array<string>` (at most 2). The reply gains `controllerIndex: number` (the handover count, 0 means `C_0`, matching `hubController().index`) and, when `nodes` is given, `nodes: Array<{ nodeID: string; state: ChainNodeState | null; adoptedChild: string | null }>` in request order. `null` state means the hub has no such node. Both stores implement it from the existing node records.

9. **Retryable codes and `superseded`.** hub-protocol exports the retryable set: `HUB_STALE_EPOCH`, `HUB_NODE_UNKNOWN`, `HUB_CONTROLLER_STALE`, `HUB_HEAD_MISMATCH`, plus the rate-limit code. hub-client raises a typed error carrying the hub code, so callers branch without parsing messages. `HUB_SUPERSEDED` is not retryable and gets its own typed error.

## Tests

- A real bound commit published by one peer's mux and received by another through the wire fixtures, with its transition metadata verified by mls-rpc.
- A rotation whose `committerDID` differs from the sender, the MLS committer, or whose `commitTopic` differs from the arrival topic, is refused before persistence (contract suites, both crypto paths).
- Welcome admission: a joiner proves and subscribes over the wire. The subscription survives a reconnect past 300 s through the factory.
- Crash replay after another member adopted the child: a journal-backed harness replays the exact bytes and the hub answers `HeadMismatch` or the accepted sequence without a duplicate node.
- `chain/info` node status for live, superseded with `adoptedChild`, dead and unknown nodes, on both stores.
- Bound fetch takes one token and unbound fetch none.

## Left to the planner

- Exact type and error class names.
- How hub-client learns the authenticated hub DID (decision 2).
- The split between hub-protocol schema tests and hub-server handler tests.
- README updates for hub-client, hub-tunnel and hub-protocol.

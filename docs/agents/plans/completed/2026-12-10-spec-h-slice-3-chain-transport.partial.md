# Spec H slice 3 PR 2: chain transport (partial)

PR 2 of Spec H slice 3 carries chain data through the hub transport, so PR 5 can activate bound groups without touching hub-client, hub-protocol, hub-tunnel or the mux again. The slice 3 design, its decisions and the remaining PRs are in `docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md`.

## What was built

- `@kumiai/hub-protocol`:
  - Optional transition metadata (rotation, handover and delegation) on fetched and received commit frames.
  - `chain/info` node status and `controllerIndex`.
  - `hubRetryKind` and a common `code` on hub errors. `superseded` keeps its typed error.
- `@kumiai/hub-store` and `@kumiai/hub-server`:
  - Both stores project transition metadata from the node that a commit created, including superseded and dead children.
  - Reads use indexed joins, and unbound topics skip them.
  - Proof audiences are compared after DID normalisation.
  - Transition bytes count toward the receive window.
- `@kumiai/hub-client`:
  - Publish, fetch and subscribe take a `proof?: () => Promise<string>` factory. It is called inside pacing on every attempt, and its errors propagate unchanged, never as rate limits.
  - A failed subscription replay emits `subscriptionFailed`. A proof-bearing subscribe queues during reconnect like any other.
  - A bound fetch costs one pacer token.
  - The `HubClient` fetch and receive result types expose `WireTransition`.
- `@kumiai/hub-tunnel`:
  - `StoredMessage.transition`, `HubChainCapability`, the optional `LogHub.chain` and the new params fields.
  - The shared hub forwards the chain fields and reads `chain` live.
- `@kumiai/rpc`:
  - The mux forwards the chain fields.
  - The first supplied proof factory survives later proof-less subscribers.
  - A local factory failure is not retried automatically.
  - The peer passes the transition, arrival topic and hub sender to `processCommit`.
  - `JournalEntry.transition` holds the exact signed bytes, and replay republishes them unchanged.
- `@kumiai/mls-rpc`: `verifyCommitTransition` binds the rotation's `committerDID` to the MLS committer and the stamped sender, and its `commitTopic` to the arrival topic.
- `@kumiai/hub-conformance` and `@kumiai/rpc-conformance`:
  - The LogHub contract covers proofs, transitions, `liveHead` and `bound`.
  - Doubles refuse unsupported chain operations rather than ignore them.
  - The journal contract checks byte isolation.
- Integration: `tests/integration/test/chain-transport.test.ts` drives bound commits, proofs and the crash-replay table over the wire.

## Design decisions

- **A proof factory, not a proof value.** A replayed subscription after a long outage needs a fresh timestamped proof. A factory called at send time gives one on every attempt, and the hub's 300 s window stays the final freshness check. A `reconnected` event with re-subscription was rejected, because it leaves a window where the replay fails with `PROOF_REQUIRED`.
- **`bound` is a local pacing hint.** It never goes on the wire.
- **Transition metadata appears only on chain-bound commit topics.** Unbound topics see no wire or behaviour change.
- **The mux stays private.** Integration tests reach it through `createGroupPeer`, and the rpc package tests it directly.
- **A double may be stricter than the real implementation, never more permissive.** Every LogHub double explicitly refuses the chain operations that it does not support.

## Follow-on work

- **Adapter chain capability with an authenticated audience.** `LogHub.chain` from the hub-client adapter, with `serverID` from each client and a terminal error on a reconnect to a different server identity. It waits for the Enkaku signed-replies release (enkaku#83) and its adoption.
- **For PR 5:**
  - Refuse an anchored commit frame without transition metadata. This is already listed in PR 5.
  - Decide how replay handles a hub refusal other than a head mismatch, such as `SupersededError`. Today the journal entry is kept and replay repeats the refusal.
- **Polish:**
  - `subscriptionFailed` also fires on transient replay failures.
  - `HUB_PROOF_REQUIRED` maps to no retry kind, where `refresh` may fit.
  - A malformed transition on the receive loop reconnects and redelivers, like a malformed payload.

## Status

Partial. Everything except the adapter chain capability is built. PRs 3 to 5 of slice 3 remain.

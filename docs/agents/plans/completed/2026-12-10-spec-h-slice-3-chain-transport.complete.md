# Spec H slice 3 PR 2: chain transport

PR 2 of Spec H slice 3 carries chain data through the hub transport, so PR 5 can activate bound groups without touching hub-client, hub-protocol, hub-tunnel or the mux again. The slice 3 design, its decisions and the remaining PRs are in `docs/agents/plans/completed/2026-12-09-spec-h-slice-3-peer-integration.complete.md`.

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
- Adapter chain capability (2026-12-11, its own PR):
  - `createHubLike` accepts `authenticatedHub` instead of `createClient`. The adapter builds the Enkaku client, pins the hub DID and verifies every request reply.
  - That form exposes `LogHub.chain`, with the connection's hub DID as `audience` in its short form.
  - `createHub` forwards `signReply`, the HTTP clients forward `verifyReply`, and `isVerifiableHubProcedure` selects the requests.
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
- **The adapter builds the client for chain calls.** `client.verifiedServerID` covers the whole client, so checking it after a call let a forged result through. Only verification of every request reply proves one result.
- **A chain call is never replayed.** It rejects when its connection is replaced, because the caller signed for that connection's audience.
- **A hub DID change needs host approval.** Without it the adapter closes with `HubIdentityChangedError`. Only a connection with a verified reply sets the baseline and uses up an approval, so a wrong first DID can still be corrected.
- **The receive channel stays unverified.** Enkaku signs request replies only. An unsigned refusal there can close the adapter or reach `onAccessDenied`, so the host checks a new DID before approving it. A proof is also sent before the hub's first verified reply, so a wrong endpoint can see participation.
- **`bound` is a local pacing hint.** It never goes on the wire.
- **Transition metadata appears only on chain-bound commit topics.** Unbound topics see no wire or behaviour change.
- **The mux stays private.** Integration tests reach it through `createGroupPeer`, and the rpc package tests it directly.
- **A double may be stricter than the real implementation, never more permissive.** Every LogHub double explicitly refuses the chain operations that it does not support.

## Follow-on work

- **For PR 5:**
  - Refuse an anchored commit frame without transition metadata. This is already listed in PR 5.
  - Decide how replay handles a hub refusal other than a head mismatch, such as `SupersededError`. Today the journal entry is kept and replay repeats the refusal.
- **Hub-client adapter:**
  - After its own retries run out, the mux refuses `publish` and `fetchTopic` on a topic until `rearmRefusedTopics()`, even when the adapter has resubscribed it.
  - With no topics and a wrong hub DID, chain calls keep failing while `retryNow()` returns `true` until the connection drops.
  - `retryNow()` during the very first open causes one extra reconnect.
  - A replay where every subscribe times out locally still emits `connected`.
  - An `unsubscribe` during an in-flight subscribe that then fails authentication is lost, and the topic stays retained.
- **Test load:** the hub-store case for a removed ancestor frame at 120 above cutoff 100 makes about 120 sequential writes against a 10 s limit, and times out under load.
- **Polish:**
  - `subscriptionFailed` also fires on transient replay failures.
  - `HUB_PROOF_REQUIRED` maps to no retry kind, where `refresh` may fit.
  - A malformed transition on the receive loop reconnects and redelivers, like a malformed payload.

## Status

Complete. PRs 3 to 5 of slice 3 remain.

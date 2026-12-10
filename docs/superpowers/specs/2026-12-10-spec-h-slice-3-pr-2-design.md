# Spec H slice 3 PR 2: chain transport - design

Date: 2026-12-10. Base: kumiai main `74bfa024`. Parent: `docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md` (slice 3 design, section "PR 2" and decisions 1, 3, 7, 8). The slice 3 design stays authoritative for everything this document does not change.

## Intent

PR 1 gave the commit lifecycle what bound groups need. The hub already stores chains, nodes and transition bytes, and the wire already accepts most chain fields on publish and fetch. No peer can reach any of it: the `LogHub` adapter in hub-client drops every chain field, and the mux, the shared hub wrapper and `JournalEntry` never carry them. PR 2 plumbs the chain through the transport, so PR 5 can switch groups on without touching hub-client, hub-protocol, hub-tunnel or the mux again.

No peer behaviour changes. Groups without hub anchors see the same wire traffic as today.

## Goals

- `LogHub` and the mux expose an optional chain capability with an authenticated audience.
- Publish carries rotation, handover, delegation and proof. Fetch carries proof and `liveHead`.
- Proofs are generated fresh for every send attempt, including reconnect replay.
- Fetch and live receive deliver a commit frame's transition metadata.
- mls-rpc binds the rotation to the MLS committer, the hub sender and the arrival topic.
- `chain/info` reports node status and the controller handover index.
- `JournalEntry` replays exact transition bytes, and accepted replay returns the original sequence.
- Bound fetch costs one pacer token.
- Hub chain errors carry their code and a retry kind, and `superseded` reaches callers as its existing typed error.

## Non-goals

- Using bound topics in the peer, signing in the peer, registration, prove-after-adoption, and supplying proof factories from the peer (PR 5).
- Adoption obligations and the controller signer (PR 3).
- Recovery delegation (PR 4).
- Member-side checks of the rotation's `expectedHead` and `publishID`. The hub binds both to the outer publish request. Incoming frames do not carry that request, and comparing with the receiver's own head would refuse valid historical commits.

## Anti-goals

- Any wire or behaviour change for unbound topics, apart from the new optional fields being absent.
- A proof generated before a pacing or queue wait and sent after it.
- A local signing failure that terminates the shared adapter, or affects other topics.
- An adapter that holds signing keys.

## Scope

hub-protocol, hub-store, hub-server, hub-client, hub-tunnel (including `shared-hub.ts`), rpc (mux, journal, peer replay), and mls-rpc. mls-rpc is added to the slice design's package list: the committer and topic checks belong in `verifyCommitTransition`, which runs before persistence.

## Decisions

1. **Proof refresh: a proof factory (user ruling 2026-12-10).** `subscribe`, `fetchTopic` and `publish` take `proof?: () => Promise<string>` instead of a proof value.
   - The adapter calls the factory inside the paced send callback, after pacing admission, on every attempt. This covers rate-limit retries, queued subscriptions, and subscriptions replayed on reconnect. The hub's `|issuedAt - now| <= 300` check stays the final freshness test.
   - A factory rejection is a local failure. It is distinct from network interruption and from hub access denial, and it never enters the adapter's terminal access-denied path.
   - Initial `subscribe` rejects with the factory's error, and leaves no pending subscription.
   - A replayed subscription whose factory rejects moves that topic to a failed state, reported as a per-topic `subscriptionFailed { topicID, error }` adapter event. Other topics are unaffected. The topic is retried on the next reconnect or `retryNow`, and a success clears the state.
   - A request without a factory is sent without a proof, as today. The hub may accept it on recorded authority.
   - The adapter has no publish replay queue. Durable republish belongs to rpc journal replay (decision 6).

   Rejected alternative: a `reconnected` event with the peer re-subscribing, which leaves a window where the replayed subscription fails with `PROOF_REQUIRED`.

2. **Chain capability and audience.**
   - `HubClient` exposes the Enkaku `serverID` it was configured with.
   - The adapter reads it from each client it creates.
   - `LogHub.chain` is present only when that client has a `serverID`.
   - A reconnect client with a different `serverID` is a terminal error.
   - `fetchHubInfo` is discovery only and never supplies the audience.
   - `HubChainCapability` contains:
     - `audience: string`, the authenticated hub DID.
     - `register`, `bind`, `prove`, `info` and `control`, with byte-typed parameters (`Uint8Array`). The adapter encodes base64.
   - `fetchTopic` gains `liveHead?: true`, so recovery can read the commit head with rendezvous-only authority.
   - Planning confirmed that Enkaku's client does not authenticate the server: `serverID` only sets `aud` on the client's signed requests. User ruling 2026-12-10: add server authentication in Enkaku. The chain capability lands after that Enkaku release, as the last PR 2 task, and the rest of PR 2 does not depend on it. The hub compares proof audiences after DID normalisation.

3. **Publish fields.** `HubPublishParams` and `MuxPublishParams` gain `transition?: { rotation: Uint8Array; handover: Uint8Array | null; delegation: Uint8Array | null }` and `proof?` (the factory). The adapter maps them to the existing wire fields, omitting null handover and delegation (the wire takes strings, not null).

4. **Incoming transition metadata.** The `hub/v1/topic/fetch` and `hub/v1/receive` message schemas gain an optional `transition: { rotation; handover?; delegation? }` (base64, same 4096 cap as publish).
   - A rotation message is tagged with its parent node, so the server resolves the creating child: the node with the same chain whose `acceptedSeq` equals the message's sequence ID, on the commit topic. Joining on the message's node tag would return the parent's rotation.
   - Metadata appears on every retained node-creating commit, including one whose child is now superseded or dead. It never appears on member, inbox or rendezvous frames, genesis, tombstones, or an empty `liveHead` result.
   - Snapshot: in hub-store the child is joined in the same SQL statement as the message read, for `fetchTopic`, `fetch` and `fetchPending`. In the memory store it is projected and cloned during the synchronous collection.
   - The wire encoders in `hub-server/src/handlers.ts` emit it.
   - `StoredMessage` gains `transition?` as bytes. The adapter, `shared-hub.ts` and the mux pass it through to `InboundListener`. The rpc peer forwards it, with the arrival topic and hub sender, to `GroupMLS.processCommit` when present. It is absent for unbound topics, so unanchored groups see no change.

5. **Committer and topic binding.** `CommitTransition` gains `topicID: string` (the arrival topic, from `StoredMessage`) and `senderDID: string` (the hub-set sender). The hub mux has no stamped `iss`; the hub stamps `senderDID` from the authenticated publisher, so it is the stamped sender.
   - `VerifyCommitTransitionParams` gains `committerDID`, passed from `apply-commit.ts`, which already reads it from the authenticated commit header. For a member commit it is the sender leaf's DID. For an external commit it is the authenticated credential DID. A supplied transition with no committer identity fails closed.
   - New checks, before persistence:
     - `rotation.committerDID` equals `senderDID`.
     - `rotation.committerDID` equals `committerDID`.
     - `rotation.commitTopic` equals `topicID`.
   - All DID comparisons use the normalisation `apply-commit.ts` already uses. That includes the existing `delegation.requesterDID` comparison, which is literal today.
   - A failure is `refusal: 'transition'`, as in PR 1. Epoch is already bound. Delegation expiry is not checked against receive time, because accepted commits can arrive late.

6. **Journal replay.** `JournalEntry` gains optional `transition?: { rotation; handover; delegation }`, the exact signed bytes. Absent means none, so existing records need no migration. Replay passes the bytes unchanged to `mux.publish` and keeps `publishID` and `expectedHead`, as replay already does.
   - `MuxPublishParams.proof` lets a caller supply a factory. The peer supplies none in PR 2: an accepted replay bypasses proof processing on the hub, and PR 5 wires the peer's factory.
   - Nothing in PR 2 writes a transition outside tests: signing before the journal write lands in PR 5.

7. **Pacing.** `HubFetchTopicParams` and `MuxFetchTopicParams` gain `bound?: true`, a local declaration that is never sent on the wire. The adapter takes one pacer token for a bound fetch, including `liveHead`, and zero otherwise, as today. Proof presence does not decide the cost: a bound fetch on recorded authority carries no proof, and still costs one token.

8. **`chain/info`.** The request gains `nodes?: Array<string>` (at most 2). The reply gains:
   - `controllerIndex: number`: the adopted controller path count, where 0 means `C_0`. It matches `hubController().index`, and the next handover's position is `controllerIndex + 1`. Speculative branch handovers are not counted, and it is distinct from `controllerSeq`.
   - When `nodes` is given, `nodes: Array<{ nodeID: string; state: ChainNodeState | null; adoptedChild: string | null }>` in request order. A `null` state means the hub has no such node.

   hub-store reads node states in the same snapshot as the chain and controller history. The memory store assembles them synchronously.

9. **Error codes and retry kinds.** hub-protocol exports `hubRetryKind(code)`. It returns:

   | Kind | Codes | Meaning |
   |---|---|---|
   | `'same'` | rate limit | Resend the same request. |
   | `'refresh'` | `HUB_STALE_EPOCH`, `HUB_CONTROLLER_STALE` | Catch up, then re-prove or re-sign. |
   | `'rebuild'` | `HUB_HEAD_MISMATCH` | Rebuild and re-sign the intent. Identical bytes never succeed, because the rotation signs `expectedHead`. |
   | `'conditional'` | `HUB_NODE_UNKNOWN` | Retry only under slice decision 7, never on suspected rollback. |
   | `null` | anything else, including `HUB_SUPERSEDED` | Do not retry. |

   The existing typed errors (`SupersededError`, the head-mismatch recognition in `rpc/src/commit.ts`) keep their identity. They gain a common `code` field, so callers branch without parsing messages. Unbound CAS behaviour stays the same.

## Tests

- **Wire round trip:** a real bound commit published by one peer's mux and received by another through the wire fixtures, on both fetch and live receive. mls-rpc verifies the transition metadata.
- **Projection, both stores:** the parent and child rotations are distinguishable, and sibling branches get the correct child's metadata. A superseded child keeps its metadata. Genesis, member, inbox and rendezvous frames carry none.
- **Binding refusals, contract suites, both crypto paths:** a rotation whose `committerDID` differs from the sender, or from the MLS committer, or whose `commitTopic` differs from the arrival topic, is refused before persistence. A missing committer identity is also refused. The memory double stays stricter: it refuses every transition.
- **Proof factory:**
  - The factory is called again on a rate-limit retry, on a queued subscription, and on reconnect replay past 300 s.
  - Initial subscribe rejects with the factory error.
  - A replay failure fails only that topic, while another subscription stays healthy. The failed topic recovers on the next reconnect.
  - A factory failure never terminates the adapter.
- **Welcome admission:** a joiner proves and subscribes over the wire, and survives a reconnect past 300 s.
- **Crash replay, journal-backed harness:**

  | Situation | Required outcome |
  |---|---|
  | Same accepted publish ID, identical rotation, same sender | The original sequence, and no new node |
  | Accepted publish ID, changed rotation or sender | `InvalidStatement` |
  | Never accepted, live parent, changed head | `HeadMismatch` |
  | Never accepted, parent superseded or dead | `Superseded` |

- **`chain/info`, both stores:** node state for live, superseded with `adoptedChild`, dead and unknown nodes. `controllerIndex` at genesis, with an unadopted handover, with an adopted handover, and after several adoptions without a handover.
- **Pacing:** a bound fetch takes one token, including a fetch on recorded authority without a proof and a `liveHead` fetch. An unbound fetch takes none.
- **Audience:** no `chain` capability without `serverID`. A reconnect to a different server identity is a terminal error.
- **Unanchored regressions:** existing journal records without `transition` replay unchanged. Unbound `HeadMismatch` recognition is unchanged.

## Left to the planner

- Exact type and error class names.
- Confirming Enkaku's `serverID` enforcement (decision 2).
- The split between hub-protocol schema tests and hub-server handler tests.
- README updates for hub-client, hub-tunnel, hub-protocol and rpc.

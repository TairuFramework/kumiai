# Spec H slice 3 PR 2: chain transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plumb the hub chain through the transport (hub-protocol wire, both stores, hub-server, hub-client adapter, hub-tunnel, rpc mux and journal, mls-rpc verification), so PR 5 can activate bound groups without touching these layers again.

**Architecture:** Optional fields end to end. The wire gains transition metadata on fetch and receive, and node status on `chain/info`. The stores project metadata from the creating child node in the same read. The adapter gains a chain capability, proof factories called per send attempt, and bound pacing. The mux and journal pass bytes through unchanged. mls-rpc binds the rotation to committer, sender and arrival topic before persistence. Unbound topics see no change.

**Tech Stack:** TypeScript, vitest, pnpm/turbo, Enkaku RPC, `@sozai/*`, ts-mls via `@kumiai/mls`.

**Spec:** `docs/superpowers/specs/2026-12-10-spec-h-slice-3-pr-2-design.md` (approved 2026-12-10). Parent: `docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md`.

## Global Constraints

- No peer behaviour change. Groups and topics without hub anchors produce the same wire traffic as before. New fields are optional and absent for unbound topics.
- Both contract suites run against every implementation and every double: `hub-conformance` (both stores) and `rpc-conformance` (both mls-rpc crypto paths and the memory doubles).
- Doubles may be stricter than their port, never more permissive.
- No internal-access hacks (no Reflect, defineProperty, Proxy, deep-path or createRequire reach-ins), no module mocking, no `/testing` subpath exports. Tests use public surfaces or typed seams owned by the package.
- Prefer `@sozai` utilities over ad-hoc helpers.
- Conventions: `type` not `interface`, `Array<T>`, `#private` fields, single params object for 3+ parameters, `ID`/`DID` casing, no code comments, no blank lines inside objects, types or class field blocks.
- Wire: nullable handover and delegation are omitted on the wire, never sent as null. Base64 fields use `contentEncoding: 'base64'` and `maxLength: 4096`, matching `hub/v1/publish`.
- Proof freshness: the hub accepts `|issuedAt - now| <= 300` seconds. A proof factory is called inside the paced request callback, after pacer admission, on every attempt.
- `controllerIndex` 0 means `C_0`. It equals `GroupMLS.hubController().index` for the same chain state, and the next handover's position is `controllerIndex + 1`.
- Every vitest step is paired with the package's `test:types` (vitest strips types).
- Run repo scripts as `rtk proxy pnpm ...`. Lint with `rtk proxy pnpm run lint` before each commit.
- Prose in READMEs: British spelling, single spaced hyphen ` - `, never an em dash.
- Commit trailers on every commit:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo`

## Rulings made while planning

- **Audience source.** Enkaku's client `serverID` only sets `aud` on the client's signed requests. `@enkaku/server` refuses a request whose `aud` differs from its own DID (`enkaku/packages/server/src/access-control.ts:160,178`). The client never authenticates the server. So `chain.audience` is the `serverID` the host configures on `createHubLike`, the same value it gives the Enkaku `Client`. A hub with another DID refuses every request, so a proof never reaches a hub that accepted the connection under a different identity. The design's "reconnect to a different server" test becomes "a hub whose DID differs from `serverID` refuses the request". The adapter cannot read `serverID` from an Enkaku `Client` (it is private), so it is an explicit `CreateHubLikeParams` field.
- **Sender source.** `CommitContext.senderDID` already carries the hub-set sender into `processCommit` (`rpc/src/peer.ts:1354-1359`). `CommitTransition` therefore gains only `topicID`. The verifier reads the sender from the commit context.

## Review Focus

1. A proof factory that hangs or rejects while the connection is healthy: subscribe must reject, not wait for the next connection (Task 6).
2. A bound fetch on recorded authority with no proof attached: it must still cost one pacer token (Task 5).
3. Sibling branches whose rotation messages share a parent node tag: each frame must carry its own child's rotation, never the parent's or a sibling's (Task 2).
4. An accepted journal entry replayed after another member's proof adopted the child: the original sequence must come back, and the journal must not be cleared as a head mismatch (Task 9).
5. DIDs in different textual forms for the same key (long and short `did:key`): the committer and sender checks must normalise both sides, including the existing `delegation.requesterDID` comparison (Task 7).

---

### Task 1: hub-protocol wire, store types and retry kinds

**Files:**
- Modify: `packages/hub-protocol/src/protocol.ts` (`hub/v1/chain/info` ~l.64, `hub/v1/topic/fetch` message items ~l.193, `hub/v1/receive` `receive` ~l.231)
- Modify: `packages/hub-protocol/src/types.ts` (`StoredMessage` l.5, `GetChainParams`, `ChainInfo`)
- Modify: `packages/hub-protocol/src/errors.ts`
- Test: `packages/hub-protocol/test/protocol-chain.test.ts`, `packages/hub-protocol/test/errors.test.ts`

**Interfaces:**
- Produces:
  - `type StoredTransition = { rotation: Uint8Array; handover: Uint8Array | null; delegation: Uint8Array | null }` (types.ts, exported).
  - `StoredMessage.transition?: StoredTransition`.
  - `GetChainParams = { chainID: string; nodes?: Array<string> }`.
  - `type ChainNodeStatus = { nodeID: string; state: ChainNodeState | null; adoptedChild: string | null }`.
  - `ChainInfo` gains `nodes?: Array<ChainNodeStatus>` (present when `nodes` was requested, in request order).
  - Wire message item schema gains optional `transition: { rotation: string; handover?: string; delegation?: string }` (`additionalProperties: false`, `rotation` required) on both fetch messages and receive.
  - `hub/v1/chain/info` param gains `nodes: { type: 'array', items: topicIDSchema, maxItems: 2 }` (optional). Result gains required `controllerIndex: { type: 'integer', minimum: 0 }` and optional `nodes: Array<{ nodeID; state: 'live' | 'superseded' | 'dead' | null; adoptedChild: string | null }>`.
  - `type HubRetryKind = 'same' | 'refresh' | 'rebuild' | 'conditional'` and `hubRetryKind(code: HubErrorCode): HubRetryKind | null` in errors.ts, with the table: `HUB_RATE_LIMITED` -> `'same'`; `HUB_STALE_EPOCH`, `HUB_CONTROLLER_STALE` -> `'refresh'`; `HUB_HEAD_MISMATCH` -> `'rebuild'`; `HUB_NODE_UNKNOWN` -> `'conditional'`; every other code (including `HUB_SUPERSEDED`) -> `null`.
  - `class HubError extends Error` with a `code: HubErrorCode` getter. Every existing hub error class (`HeadMismatchError`, `SupersededError`, `StaleEpochError`, and the rest mapped by `hubErrorFromCode`) extends it and reports its own code. Class names and `instanceof` identity are unchanged.

- [ ] **Step 1: Write failing tests.** In `protocol-chain.test.ts`: fetch and receive message schemas accept `transition` with only `rotation`, accept all three fields, and reject `handover: null`. `chain/info` param accepts `nodes` of length 2 and rejects 3. `chain/info` result requires `controllerIndex`. In `errors.test.ts`: `hubRetryKind` returns the table above for every code in `HUB_ERROR_CODES`. `hubErrorFromCode` returns an error with `.code` equal to the input and still `instanceof` the existing class (for example `SupersededError`).
- [ ] **Step 2: Run and confirm they fail.** `rtk proxy pnpm --filter @kumiai/hub-protocol exec vitest run test/protocol-chain.test.ts test/errors.test.ts` - FAIL.
- [ ] **Step 3: Implement** the schemas, types, `HubError` base and `hubRetryKind`. Export the new names from the package index.
- [ ] **Step 4: Verify.** The same vitest command passes, and `rtk proxy pnpm --filter @kumiai/hub-protocol run test:types` passes.
- [ ] **Step 5: Commit** `feat(hub-protocol): chain transport wire fields and retry kinds`.

### Task 2: store projection and chain/info node status (both stores)

**Files:**
- Modify: `packages/hub-store/src/store.ts` (`fetchPending` ~l.1022-1058, `fetch` ~l.1065-1114, `fetchTopic` scoped reads ~l.1124-1289, `getChain` ~l.622-642)
- Modify: `packages/hub-server/src/memoryStore.ts` (`getChain` l.314, `fetchPending` ~l.604-628, `fetch` ~l.641-688, `fetchTopic` ~l.691-759)
- Test: `packages/hub-conformance/src/chain.ts` (new cases in `testHubChainConformance`; both stores run it through `hub-store/test/conformance.test.ts` and `hub-server/test/conformance.test.ts`)

**Interfaces:**
- Consumes: Task 1 `StoredTransition`, `GetChainParams.nodes`, `ChainNodeStatus`, `ChainInfo.nodes`.
- Produces: every `StoredMessage` returned by `fetchTopic`, `fetch` and `fetchPending` carries `transition` when, and only when, the message created a node: there is a node in the message's chain whose `acceptedSeq` equals the message's `sequenceID` and the message is on the chain's commit topic. `transition` holds that child's `rotation`, `handover` and `delegation` bytes (copies, never shared buffers). `getChain({ chainID, nodes })` returns `nodes` in request order, `state: null` and `adoptedChild: null` for an unknown node ID.

Projection rule, which the tests pin: never join on the message's own node tag. A rotation message is tagged with its parent for visibility, so that join returns the parent's rotation. In hub-store, join the child in the same SQL statement as the message read, inside the existing repeatable-read transaction. In the memory store, project and copy during the synchronous collection. Genesis has null `acceptedSeq` and null rotation, so it never matches.

- [ ] **Step 1: Write failing conformance tests** in `chain.ts`:
  - `fetchTopic projects each child's transition onto its own rotation frame`: register a chain, accept rotation A at root, then sibling rotation B at root (build the sibling the same way as the existing test "a known sibling frame is filtered, not refused"), then rotation C at A's child. Each rotation frame's `transition.rotation` equals the bytes published with it, and differs from its parent's.
  - `transition survives supersession`: after a witness proof adopts one sibling, the losing sibling's frame, where still readable, keeps its own transition.
  - `member, rendezvous and genesis-era frames carry no transition`.
  - `fetch and fetchPending project the same transition as fetchTopic` for one recipient.
  - `getChain reports node status in request order`: live root, superseded parent with `adoptedChild`, dead sibling, and an unknown node ID with `state: null`.
  - `getChain without nodes omits nodes`.
- [ ] **Step 2: Run and confirm they fail.** `rtk proxy pnpm --filter @kumiai/hub-server exec vitest run test/conformance.test.ts` and `rtk proxy pnpm --filter @kumiai/hub-store exec vitest run test/conformance.test.ts` - FAIL.
- [ ] **Step 3: Implement** the projection and `nodes` in both stores.
- [ ] **Step 4: Verify.** Both commands pass. `test:types` passes for hub-store, hub-server and hub-conformance. Run the whole hub-store and hub-server `test:unit` once, because projection touches every read path.
- [ ] **Step 5: Commit** `feat(hub-store): project transition metadata and node status`.

### Task 3: hub-server handlers

**Files:**
- Modify: `packages/hub-server/src/handlers.ts` (fetch message encoder ~l.251-258, receive encoder ~l.647-652)
- Modify: `packages/hub-server/src/chain.ts` (the `chain/info` path around `getChain` l.122)
- Test: `packages/hub-server/test/handlers-chain.test.ts`, `packages/hub-server/test/handlers-receive.test.ts`

**Interfaces:**
- Consumes: Task 1 wire schema, Task 2 store results.
- Produces: the wire fetch and receive messages carry `transition` (base64, null fields omitted). `chain/info` forwards `nodes` to `store.getChain` and replies with `controllerIndex: info.handovers.length` plus `nodes` when requested.

- [ ] **Step 1: Write failing tests.** `handlers-chain.test.ts`:
  - `chain/info reports controllerIndex 0 at genesis`, `stays 0 with an unadopted handover`, `is 1 after a handover is adopted`, `stays 1 after further adoptions without a handover`.
  - `chain/info returns requested node states`.
  - `topic fetch returns base64 transition for a rotation frame and none for a member frame`.

  `handlers-receive.test.ts`: `receive pushes transition on a rotation frame`.
- [ ] **Step 2: Run and confirm they fail.** `rtk proxy pnpm --filter @kumiai/hub-server exec vitest run test/handlers-chain.test.ts test/handlers-receive.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** the vitest command and hub-server `test:types`.
- [ ] **Step 5: Commit** `feat(hub-server): serve transition metadata and chain node status`.

### Task 4: hub-tunnel types and shared hub forwarding

**Files:**
- Modify: `packages/hub-tunnel/src/transport.ts` (l.31-90)
- Modify: `packages/hub-tunnel/src/shared-hub.ts` (l.248-260)
- Test: `packages/hub-tunnel/test/shared-hub.test.ts`

**Interfaces:**
- Produces (all exported from hub-tunnel):
  - `type HubProofFactory = () => Promise<string>`.
  - `type HubPublishTransition = { rotation: Uint8Array; handover: Uint8Array | null; delegation: Uint8Array | null }`.
  - `HubPublishParams` gains `transition?: HubPublishTransition` and `proof?: HubProofFactory`.
  - `HubSubscribeOptions` gains `proof?: HubProofFactory`.
  - `HubFetchTopicParams` gains `proof?: HubProofFactory`, `liveHead?: true`, `bound?: true`.
  - `type HubChainCapability = { audience: string; register; bind; prove; info; control }`. Each method takes the matching `hub/v1/chain/{register,bind,prove,info,control}` param and returns its result. In both, every base64 string field becomes `Uint8Array`, and every other field keeps its protocol type. Name the param and result types `HubChain<Method>Params` and `HubChain<Method>Result`, except for info, which uses the shape below. `HubChainInfo = { genesis: Uint8Array; controllerKey: Uint8Array | null; controllerSeq: number; controllerIndex: number; handovers: Array<Uint8Array>; nodes?: Array<ChainNodeStatus> }`.
  - `LogHub` gains `readonly chain?: HubChainCapability`.
- `createSharedHub` forwards `chain` when present, and per-consumer views keep it.

- [ ] **Step 1: Write failing test** in `shared-hub.test.ts`: `forwards the chain capability and new publish and fetch fields`, using the existing fake hub fixture with a `chain` object. Assert that the view's `chain` is the same object, and that `publish` and `fetchTopic` receive `transition`, `proof`, `liveHead` and `bound` unchanged.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/hub-tunnel exec vitest run test/shared-hub.test.ts` - FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest, and hub-tunnel `test:types`. Run repo-wide `rtk proxy pnpm turbo run test:types`, because these types are consumed in hub-client, rpc and the integration tests.
- [ ] **Step 5: Commit** `feat(hub-tunnel): chain capability and transport fields`.

### Task 5: hub-client adapter - chain capability, publish and fetch fields, pacing, incoming metadata

**Files:**
- Modify: `packages/hub-client/src/hub-like-types.ts` (`CreateHubLikeParams` l.15, `HubReceiveMessage` l.29)
- Modify: `packages/hub-client/src/hub-like.ts` (`publish` l.544, `fetchTopic` l.569, receive mapping, `createHubLike` l.703)
- Test: `packages/hub-client/test/client-chain.test.ts` (real `createHub` over in-process transports, as in its existing fixture at l.55-90)

**Interfaces:**
- Consumes: Task 4 types, Task 1 wire.
- Produces:
  - `CreateHubLikeParams.serverID?: string`. When set, the adapter exposes `chain` with `audience: serverID`. When unset, `chain` is `undefined`.
  - `publish` maps `transition` to the wire `rotation`, `handover` and `delegation` fields (null omitted), and calls `proof` inside the `pacedRequest` callback.
  - `fetchTopic` sends `proof` (called inside the callback) and `liveHead`. It takes `tokens: params.bound === true ? 1 : 0`, and decodes `transition` on each message into `StoredMessage.transition`.
  - The receive path decodes `transition` the same way. `HubReceiveMessage` gains the wire `transition`.

- [ ] **Step 1: Write failing tests** in `client-chain.test.ts`:
  - `exposes chain only with serverID`.
  - `chain.register, bind, prove and info round-trip bytes against a real hub`.
  - `a hub whose DID differs from serverID refuses the request`.
  - `publish carries a signed rotation and fetch returns it as transition`, using a registered chain. Build the rotation with the existing chain fixtures in this file, or with `hub-store/test/chainFixtures.ts` patterns.
  - `receive delivers transition on a rotation frame`.
  - `the proof factory is called once per attempt, including a rate-limit retry`: the store refuses the first publish with `RateLimitedError`, and the factory is called twice.
  - `a bound fetch takes one pacer token without a proof, a liveHead bound fetch takes one, an unbound fetch takes none`, asserted through a `RequestPacer` test instance (existing `request-pacer.test.ts` shows its observable surface).
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/hub-client exec vitest run test/client-chain.test.ts` - FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest, hub-client `test:types`, and the existing `hub-like.test.ts` and `hub-like-conformance.test.ts` (unbound behaviour unchanged).
- [ ] **Step 5: Commit** `feat(hub-client): chain capability, transition fields and bound pacing`.

### Task 6: hub-client adapter - subscription proof factories and failure states

**Files:**
- Modify: `packages/hub-client/src/topic-subscriptions.ts` (`subscribe` l.71-133, `resubscribe` l.56, `#subscribeTopic`)
- Modify: `packages/hub-client/src/hub-like.ts` (subscribe l.594, reconnect replay ~l.303-358, `retryNow` ~l.530)
- Modify: `packages/hub-client/src/hub-like-types.ts` (`HubLikeEvent`)
- Test: `packages/hub-client/test/hub-like.test.ts`, `packages/hub-client/test/client-chain.test.ts`

**Interfaces:**
- Consumes: Task 4 `HubSubscribeOptions.proof`.
- Produces:
  - `class ProofFactoryError extends Error` (hub-client, exported) wrapping the factory's rejection as `cause`.
  - `HubLikeEvent` gains `{ type: 'subscriptionFailed'; topicID: string; error: ProofFactoryError }`.
  - The factory is called inside the paced callback of `subscribe` and `resubscribe`, for every attempt.
  - Initial `subscribe` rejects with `ProofFactoryError` and leaves no retained or armed topic. This is distinct from the non-`RequestError` path, which today defers to the next connection.
  - A replayed subscription whose factory rejects emits `subscriptionFailed` and marks only that topic failed. It is retried on the next reconnect or `retryNow`, and success clears the state.
  - A factory failure never reaches `onAccessDenied` and never terminates the adapter.

- [ ] **Step 1: Write failing tests.**
  - `subscribe rejects with ProofFactoryError while the connection stays healthy`, with a timeout guard so a hang fails the test.
  - `a replayed subscription whose factory fails emits subscriptionFailed and leaves another topic subscribed`.
  - `a failed topic recovers on the next reconnect`.
  - `a factory failure does not call onAccessDenied and the adapter stays active`.
  - `client-chain.test.ts`: `a bound subscription survives a reconnect past 300 s`. Drive the server clock forward past 300 s through the hub's injectable `now`, force a reconnect, and assert that the replay used a freshly issued proof (the factory was called again) and delivery continues.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/hub-client exec vitest run test/hub-like.test.ts test/client-chain.test.ts` - FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest, hub-client `test:types`, then the whole hub-client `test:unit`, because reconnect and subscription state are shared.
- [ ] **Step 5: Commit** `feat(hub-client): proof factories on subscriptions with per-topic failure`.

### Task 7: mls-rpc committer and topic binding

**Files:**
- Modify: `packages/rpc/src/crypto.ts` (`CommitTransition` l.207)
- Modify: `packages/mls-rpc/src/hub-transition.ts` (`VerifyCommitTransitionParams` l.41, checks ~l.78-92)
- Modify: `packages/mls-rpc/src/apply-commit.ts` (header read l.87-91, verify call l.135-146)
- Test: `packages/mls-rpc/test/hub-transition.test.ts`, `packages/rpc-conformance/src/group-mls.ts`

**Interfaces:**
- Produces:
  - `CommitTransition` gains `topicID: string`, the arrival topic.
  - `VerifyCommitTransitionParams` gains `committerDID: string | null` (from the authenticated commit header) and `senderDID: string` (from `params.context.senderDID`).
  - New checks before persistence, all comparing `normalizeDID` values:
    - `rotation.committerDID === senderDID`.
    - `committerDID != null && rotation.committerDID === committerDID`. Null fails closed.
    - `rotation.commitTopic === transition.topicID`.
    - The existing `delegation.requesterDID === rotation.committerDID` check is also normalised.
  - Any failure throws `HubTransitionError`, which `apply-commit.ts` already maps to `refusal: 'transition'`.

- [ ] **Step 1: Write failing tests.**
  - In `hub-transition.test.ts`: refusal for a sender mismatch, an MLS committer mismatch, a null committer, and a topic mismatch. Acceptance when the committer DID is in long form and the rotation's DID is in short form for the same key.
  - In `rpc-conformance/src/group-mls.ts`: a real commit with a signed rotation, processed with a mismatched `context.senderDID`, is refused with `refusal: 'transition'` and the receiver's epoch is unchanged. The same applies with a mismatched `transition.topicID`. These run against both crypto paths through the existing mls-rpc conformance tests. The memory double already refuses every transition, which satisfies "stricter".
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/mls-rpc exec vitest run test/hub-transition.test.ts test/ports-conformance.test.ts test/registry-ports-conformance.test.ts` - FAIL.
- [ ] **Step 3: Implement.** Update existing tests and fixtures that construct `CommitTransition` to pass `topicID`.
- [ ] **Step 4: Verify** vitest, and repo-wide `rtk proxy pnpm turbo run test:types` (`CommitTransition` is a port type).
- [ ] **Step 5: Commit** `feat(mls-rpc): bind rotation committer, sender and topic`.

### Task 8: rpc mux pass-through and peer forwarding

**Files:**
- Modify: `packages/rpc/src/hub-mux.ts` (`MuxPublishParams` l.68, `MuxFetchTopicParams` l.76, `HubMux` l.88, publish l.476-488, fetch l.492-502)
- Modify: `packages/rpc/src/peer.ts` (`processCommit` call l.1354)
- Test: `packages/rpc/test/hub-mux.test.ts`, `packages/rpc/test/peer-commit-lane.test.ts`

**Interfaces:**
- Consumes: Task 4 types, Task 7 `CommitTransition.topicID`.
- Produces:
  - `MuxPublishParams` gains `transition?: HubPublishTransition` and `proof?: HubProofFactory`.
  - `MuxFetchTopicParams` gains `proof?`, `liveHead?: true`, `bound?: true`.
  - `HubMux` gains `readonly chain: HubChainCapability | undefined`, taken from the `LogHub`.
  - The peer passes `transition: { ...message.transition, topicID: message.topicID }` to `processCommit` when `message.transition` is present, and omits it otherwise.

- [ ] **Step 1: Write failing tests.**
  - `hub-mux.test.ts`: `publish and fetch forward chain fields unchanged`, and `chain is exposed from the hub`.
  - `peer-commit-lane.test.ts`: `a commit frame with transition metadata reaches processCommit with its arrival topic`, and `a frame without metadata reaches processCommit without transition`. Use a recording `GroupMLS` double from rpc-testing; extend it to record params if needed.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/rpc exec vitest run test/hub-mux.test.ts test/peer-commit-lane.test.ts` - FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest and rpc `test:types`.
- [ ] **Step 5: Commit** `feat(rpc): forward chain fields through the mux and peer`.

### Task 9: journal transition bytes and exact replay

**Files:**
- Modify: `packages/rpc/src/commit.ts` (`JournalEntry` l.18)
- Modify: `packages/rpc/src/peer.ts` (replay publish l.1644-1650)
- Modify: `packages/rpc-conformance/src/commit-journal.ts`
- Test: `packages/rpc/test/peer-commit-replay.test.ts`, `packages/rpc/test/commit-journal-conformance.test.ts`

**Interfaces:**
- Produces:
  - `JournalEntry.transition?: HubPublishTransition`. Absent means none, so existing records need no migration.
  - Replay passes `transition` unchanged to `mux.publish`, together with the unchanged `publishID` and `expectedHead`. The peer passes no `proof` in this PR.
  - The commit-journal contract round-trips `transition` byte-exactly, and returns entries without it unchanged.

- [ ] **Step 1: Write failing tests.**
  - `commit-journal.ts` contract: `stores and returns transition bytes exactly`, and `an entry without transition reads back without it`.
  - `peer-commit-replay.test.ts`: `replay republishes the journalled transition bytes and publish identity unchanged`, and `replay of an entry without transition publishes no chain fields`.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/rpc exec vitest run test/peer-commit-replay.test.ts test/commit-journal-conformance.test.ts` - FAIL.
- [ ] **Step 3: Implement.** Update every `CommitJournal` implementation and double so it passes the contract (rpc-testing and any in-repo store).
- [ ] **Step 4: Verify** vitest, then rpc and rpc-testing `test:types`, then the whole rpc `test:unit`.
- [ ] **Step 5: Commit** `feat(rpc): journal exact transition bytes for replay`.

### Task 10: integration over the wire

**Files:**
- Create: `tests/integration/test/chain-transport.test.ts`
- Reuse: `tests/integration/test/log-hub-over-wire.ts`, the chain setup in `tests/integration/test/hub-chain-authority.test.ts`, and the signer in `packages/mls-rpc/src/hub-signing.ts` (`withRotationSigner`)

**Interfaces:**
- Consumes: everything above. This task adds no production code. If a test exposes a defect, fix it in the owning package and name the fix in the report.

- [ ] **Step 1: Write the tests.**
  - `a bound commit published through one mux is received through another with verified metadata`. Two mls-rpc members share a registered chain over `createHub` and `createHubLike` with `serverID`. The committer signs the rotation, publishes through its mux, and the receiver gets the frame on both live receive and `fetchTopic`. `processCommit` with the forwarded transition advances the epoch.
  - `controllerIndex matches hubController().index` after a handover commit is adopted.
  - `a joiner proves and subscribes over the wire and keeps receiving after a reconnect past 300 s`.
  - The crash-replay table, through a journal-backed harness (the rpc peer with a persistent `CommitJournal` and a real hub):

    | Situation | Expected |
    |---|---|
    | Accepted, then the child was adopted by another member's proof, and the same entry is replayed | The original `sequenceID`; no new node; the journal is marked accepted, not cleared |
    | Accepted `publishID` replayed with changed rotation bytes, or from another sender | `InvalidStatementError` |
    | Never accepted, live parent, changed head | `HeadMismatchError`; the journal entry is cleared |
    | Never accepted, parent superseded or dead | `SupersededError` |
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/integration-tests exec vitest run test/chain-transport.test.ts` and make them pass.
- [ ] **Step 3: Verify** integration `test:types`.
- [ ] **Step 4: Commit** `test(integration): chain transport over the wire`.

### Task 11: docs and changeset

**Files:**
- Modify: `packages/hub-client/README.md`, `packages/hub-tunnel/README.md`, `packages/hub-protocol/README.md`, `packages/rpc/README.md`
- Create: `.changeset/chain-transport.md`

- [ ] **Step 1: Document** the surface only:
  - hub-client: `serverID`, `chain`, proof factories, `bound`, `subscriptionFailed`, `ProofFactoryError`.
  - hub-tunnel: the new `LogHub` and params fields.
  - hub-protocol: the wire fields, `controllerIndex`, `hubRetryKind`, `HubError`.
  - rpc: mux fields, `HubMux.chain`, `JournalEntry.transition`.
- [ ] **Step 2: Write the changeset.** Minor bumps for `@kumiai/hub-protocol`, `@kumiai/hub-store`, `@kumiai/hub-server`, `@kumiai/hub-client`, `@kumiai/hub-tunnel`, `@kumiai/hub-conformance`, `@kumiai/rpc`, `@kumiai/rpc-conformance` and `@kumiai/mls-rpc`. Use the same format as the existing intents in `.changeset/`.
- [ ] **Step 3: Lint** with `rtk proxy pnpm run lint`.
- [ ] **Step 4: Commit** `docs: chain transport surface`.

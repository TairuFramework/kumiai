# Spec H slice 3 PR 2: chain transport Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plumb the hub chain through the transport: the hub-protocol wire, both stores, hub-server, the hub-client adapter, hub-tunnel, the rpc mux and journal, and mls-rpc verification. PR 5 can then activate bound groups without touching these layers again.

**Architecture:** Optional fields end to end.
- The wire gains transition metadata on fetch and receive, and node status on `chain/info`.
- The stores project metadata from the creating child node, in the same read.
- The adapter gains proof factories called per send attempt, bound pacing and, once Enkaku authenticates servers, a chain capability.
- The mux and the journal pass bytes through unchanged.
- mls-rpc binds the rotation to the committer, the sender and the arrival topic before persistence.

Unbound topics see no change.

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
- Existing hub error classes keep their names, constructors and `instanceof` identity. Unbound CAS (`HeadMismatchError` recognition in `rpc/src/commit.ts:61-65`) is unchanged.
- Every vitest step is paired with the package's `test:types` (vitest strips types).
- A test that already passes on unchanged code is a regression guard. Keep it, and say so in the report instead of claiming a red phase.
- Run repo scripts as `rtk proxy pnpm ...`. Lint with `rtk proxy pnpm run lint` before each commit.
- Prose in READMEs: British spelling, single spaced hyphen ` - `, never an em dash.
- Commit trailers on every commit:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01QNKrDfFoVDpZLtLyvPMoEo`

## Rulings made while planning

- **Hub identity (user ruling 2026-12-10).** Enkaku's client does not authenticate the server: `serverID` only sets `aud` on the client's signed requests (`enkaku/packages/client/src/client.ts:363-368`). The user chose to add server authentication in Enkaku, as the approved design requires. That is a separate Enkaku design and release. Task 12, the adapter's chain capability and audience, is blocked on it. Tasks 1-11 do not depend on it, and run first.
- **Sender source.** `CommitContext.senderDID` already carries the hub-set sender into `processCommit` (`rpc/src/peer.ts:1354-1359`). `applyCommit` receives it flattened as `params.senderDID` (`mls-rpc/src/apply-commit.ts:28-35`). `CommitTransition` therefore gains only `topicID`. The field stays optional for direct callers. A supplied transition without a sender is refused.
- **Factory errors keep their identity.** Initial `subscribe` rejects with the factory's own error, as the spec states. The adapter tags factory failures internally to tell them apart from network errors, and never exports a wrapper class.
- **Hanging factories are out of scope.** The adapter adds no timeout. A factory is local signing, and the caller owns its liveness. The contract covers factories that reject.
- **Changeset shape.** Per-package minor intents, the same shape as the existing `.changeset/commit-lifecycle-gaps.md`. The band move happens at the 0.14 release, not per PR.

## Review Focus

1. A proof factory that rejects while the connection stays healthy: subscribe must reject with that error, not wait for the next connection. If every retained topic's factory rejects on reconnect, the connection still opens (Task 6).
2. A bound fetch on recorded authority with no proof attached must still cost one pacer token (Task 5).
3. Sibling branches whose rotation messages share a parent node tag: each frame carries its own child's rotation, never the parent's or a sibling's (Task 2).
4. An accepted journal entry replayed after another member's proof adopted the child must return the original sequence. The journal must not be cleared as a head mismatch (Task 10).
5. DIDs in different textual forms for the same key: the committer, sender and delegation-requester checks normalise both sides (Task 7). So does the hub's proof audience check (Task 3).

---

### Task 1: hub-protocol wire, store types, retry kinds, and controllerIndex production

**Files:**
- Modify: `packages/hub-protocol/src/protocol.ts` (`hub/v1/chain/info` ~l.64, `hub/v1/topic/fetch` message items ~l.193, `hub/v1/receive` `receive` from l.236)
- Modify: `packages/hub-protocol/src/types.ts` (`StoredMessage` l.5, `GetChainParams`, `ChainInfo`)
- Modify: `packages/hub-protocol/src/errors.ts`
- Modify: `packages/hub-server/src/chain.ts` (chain/info reply type ~l.48-53 and reply ~l.428-435)
- Test: `packages/hub-protocol/test/protocol-chain.test.ts`, `packages/hub-protocol/test/errors.test.ts`, `packages/hub-server/test/handlers-chain.test.ts`

**Interfaces:**
- Produces:
  - `type StoredTransition = { rotation: Uint8Array; handover: Uint8Array | null; delegation: Uint8Array | null }` (types.ts, exported).
  - `StoredMessage.transition?: StoredTransition`.
  - `GetChainParams = { chainID: string; nodes?: Array<string> }`.
  - `type ChainNodeStatus = { nodeID: string; state: ChainNodeState | null; adoptedChild: string | null }`.
  - `ChainInfo` gains `nodes?: Array<ChainNodeStatus>`.
  - The wire message item schema gains an optional `transition: { rotation: string; handover?: string; delegation?: string }` (`additionalProperties: false`, `rotation` required) on fetch messages and on receive.
  - `hub/v1/chain/info`:
    - The param gains an optional `nodes: { type: 'array', items: topicIDSchema, maxItems: 2 }`.
    - The result gains a required `controllerIndex: { type: 'integer', minimum: 0 }`.
    - The result gains an optional `nodes: Array<{ nodeID; state: 'live' | 'superseded' | 'dead' | null; adoptedChild: string | null }>`.
  - hub-server replies `controllerIndex: info.handovers.length` in this task, so the wire stays valid after this commit. `nodes` comes in Task 3.
  - `type HubRetryKind = 'same' | 'refresh' | 'rebuild' | 'conditional'` and `hubRetryKind(code: HubErrorCode): HubRetryKind | null`:

    | Code | Kind |
    |---|---|
    | `HUB_RATE_LIMITED` | `'same'` |
    | `HUB_STALE_EPOCH`, `HUB_CONTROLLER_STALE` | `'refresh'` |
    | `HUB_HEAD_MISMATCH` | `'rebuild'` |
    | `HUB_NODE_UNKNOWN` | `'conditional'` |
    | every other code, including `HUB_SUPERSEDED` | `null` |

  - `class HubError extends Error` with a `code: HubErrorCode` getter. Every class `hubErrorFromCode` maps extends it and reports its own code. Names, constructors (`new X(message)`) and `instanceof` stay unchanged.

- [ ] **Step 1: Write failing tests.**
  - `protocol-chain.test.ts`:
    - The fetch and receive message schemas accept `transition` with only `rotation`, and with all three fields.
    - They reject `handover: null`.
    - `chain/info` accepts `nodes` of length 2 and rejects length 3.
    - The `chain/info` result requires `controllerIndex`.
  - `errors.test.ts`:
    - `hubRetryKind` matches the table for every code in `HUB_ERROR_CODES`.
    - `hubErrorFromCode` returns `.code` equal to its input, and the result is still `instanceof` its existing class.
    - `new HeadMismatchError('x')` keeps `name === 'HeadMismatchError'`.
  - `handlers-chain.test.ts`: `chain/info reports controllerIndex 0 at genesis`.
- [ ] **Step 2: Confirm the tests fail.** Run `rtk proxy pnpm --filter @kumiai/hub-protocol exec vitest run test/protocol-chain.test.ts test/errors.test.ts` and `rtk proxy pnpm --filter @kumiai/hub-server exec vitest run test/handlers-chain.test.ts`. Both FAIL.
- [ ] **Step 3: Implement.** Export the new names from the hub-protocol index.
- [ ] **Step 4: Verify.** Both commands pass, and repo-wide `rtk proxy pnpm turbo run test:types` passes.
- [ ] **Step 5: Commit** `feat(hub-protocol): chain transport wire fields and retry kinds`.

### Task 2: store projection and node status (both stores)

**Files:**
- Modify: `packages/hub-store/src/store.ts` (`fetchPending` ~l.1022-1058, `fetch` ~l.1065-1114, `fetchTopic` scoped reads ~l.1124-1289, `getChain` ~l.622-642)
- Modify: `packages/hub-server/src/memoryStore.ts` (`getChain` l.314, `fetchPending` ~l.604-628, `fetch` ~l.641-688, `fetchTopic` ~l.691-759)
- Test: `packages/hub-conformance/src/chain.ts` (new cases in `testHubChainConformance`, run for both stores by `hub-store/test/conformance.test.ts` and `hub-server/test/conformance.test.ts`)

**Interfaces:**
- Consumes: Task 1 types.
- Produces:
  - Every `StoredMessage` from `fetchTopic`, `fetch` and `fetchPending` carries `transition` when, and only when, the message created a node. That means a node in the message's chain has `acceptedSeq` equal to the message's `sequenceID`, and the message is on that chain's commit topic.
  - `transition` holds the child's `rotation`, `handover` and `delegation` as fresh copies. Mutating a returned buffer never changes a later read.
  - `getChain({ chainID, nodes })` returns `nodes` in request order. An unknown node ID gets `state: null` and `adoptedChild: null`.

Projection rules, pinned by the tests:
- Never join on the message's own node tag. A rotation message is tagged with its parent, so that join returns the parent's rotation.
- In hub-store, join the child in the same SQL statement as the message read. `fetchTopic` and `getChain` already run inside `readSnapshot`. `fetch` and `fetchPending` need only the same-statement join, not a new transaction.
- In the memory store, project and copy during the synchronous collection.

- [ ] **Step 1: Write failing conformance tests** in `chain.ts`. Build siblings with `rotationFixture` (l.121-132), following the existing example at l.1157-1184.
  - `fetchTopic projects each child's transition onto its own rotation frame`:
    - Set up rotation A at root, sibling B at root, and C under A's child.
    - Each rotation frame's `transition.rotation` equals the bytes published with it.
    - Each differs from its parent's and from its sibling's.
  - `transition survives supersession`:
    - A recipient has the losing sibling's frame queued before a witness proof adopts the other sibling.
    - That recipient's `fetchPending` still returns the losing frame with its own transition.
  - `member, inbox, rendezvous frames, tombstones and an empty liveHead result carry no transition`.
  - `fetch and fetchPending project the same transition as fetchTopic`.
  - `returned transition buffers are copies`: mutate one result, read again, and the bytes are unchanged.
  - `getChain reports node status in request order`: a live node, a superseded parent with `adoptedChild`, a dead sibling, and an unknown ID with `state: null`.
  - `getChain without nodes omits nodes`.
- [ ] **Step 2: Confirm the tests fail.** Run `rtk proxy pnpm --filter @kumiai/hub-server exec vitest run test/conformance.test.ts` and `rtk proxy pnpm --filter @kumiai/hub-store exec vitest run test/conformance.test.ts`. Both FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify.**
  - Both commands pass.
  - `test:types` passes for hub-store, hub-server and hub-conformance.
  - Whole-package `test:unit` passes for hub-store and hub-server. Projection touches every read path.
- [ ] **Step 5: Commit** `feat(hub-store): project transition metadata and node status`.

### Task 3: hub-server handlers and audience normalisation

**Files:**
- Modify: `packages/hub-server/src/handlers.ts` (fetch message encoder ~l.251-258, receive encoder ~l.647-652)
- Modify: `packages/hub-server/src/chain.ts` (chain/info `nodes`, proof audience check ~l.168)
- Test: `packages/hub-server/test/handlers-chain.test.ts`, `packages/hub-server/test/handlers-receive.test.ts`

**Interfaces:**
- Consumes: Task 1 wire schema, Task 2 store results.
- Produces:
  - Wire fetch and receive messages carry `transition` (base64, null fields omitted).
  - `chain/info` forwards `nodes` to `store.getChain` and replies with `nodes` when they are requested.
  - The proof check compares `normalizeDID(audience) === normalizeDID(serverDID)`, using the same normalisation Enkaku's access control uses.

- [ ] **Step 1: Write failing tests.**
  - `handlers-chain.test.ts`:
    - `controllerIndex stays 0 with an unadopted handover`.
    - `controllerIndex is 1 after a handover is adopted`.
    - `controllerIndex stays 1 after further adoptions without a handover`.
    - `chain/info returns requested node states`.
    - `topic fetch returns base64 transition for a rotation frame and none for a member frame`.
    - `a proof whose audience is an alias DID form of the hub is accepted`.
    - `a proof for another DID is refused`.
  - `handlers-receive.test.ts`: `receive pushes transition on a rotation frame`.
- [ ] **Step 2: Confirm the tests fail.** Run `rtk proxy pnpm --filter @kumiai/hub-server exec vitest run test/handlers-chain.test.ts test/handlers-receive.test.ts`.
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
  - `HubFetchTopicParams` gains `proof?: HubProofFactory`, `liveHead?: true` and `bound?: true`.
  - `type HubChainCapability = { audience: string; register; bind; prove; info; control }`.
    - Each method takes the matching `hub/v1/chain/{register,bind,prove,info,control}` param and returns its result.
    - In both, every base64 string field becomes `Uint8Array`, and every other field keeps its protocol type.
    - Names: `HubChain<Method>Params` and `HubChain<Method>Result`, except info, whose result is `HubChainInfo = { genesis: Uint8Array; controllerKey: Uint8Array | null; controllerSeq: number; controllerIndex: number; handovers: Array<Uint8Array>; nodes?: Array<ChainNodeStatus> }`.
  - `LogHub` gains `readonly chain?: HubChainCapability`.
  - `createSharedHub` forwards `chain` when present, and per-consumer views keep it.

- [ ] **Step 1: Write tests** in `shared-hub.test.ts`, using the existing fake hub fixture with a `chain` object.
  - `forwards the chain capability` (fails today): the view's `chain` is the same object.
  - `forwards new publish and fetch fields` (a regression guard; it already passes at runtime): `transition`, `proof`, `liveHead` and `bound` arrive unchanged.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/hub-tunnel exec vitest run test/shared-hub.test.ts`. The chain test FAILs.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest and repo-wide `rtk proxy pnpm turbo run test:types`.
- [ ] **Step 5: Commit** `feat(hub-tunnel): chain capability type and transport fields`.

### Task 5: hub-client adapter - publish and fetch fields, pacing, incoming metadata

**Files:**
- Modify: `packages/hub-client/src/hub-like-types.ts` (`HubReceiveMessage` l.29)
- Modify: `packages/hub-client/src/hub-like.ts` (`publish` l.544, `fetchTopic` l.569, receive mapping)
- Test: `packages/hub-client/test/client-chain.test.ts` (real `createHub` over in-process transports, as in its existing fixture at l.55-90)

**Interfaces:**
- Consumes: Task 4 types, Task 1 wire.
- Produces:
  - `publish` maps `transition` to the wire `rotation`, `handover` and `delegation` fields, omitting null. It calls `proof` inside the `pacedRequest` callback.
  - `fetchTopic` calls `proof` inside the callback and sends `liveHead`. It takes `tokens: params.bound === true ? 1 : 0`. It decodes `transition` on each message into `StoredMessage.transition`.
  - The receive path decodes `transition` the same way. `HubReceiveMessage` gains the wire `transition`.

- [ ] **Step 1: Write failing tests** in `client-chain.test.ts`. Register chains with `HubClient.registerChain` and build rotations with the chain fixtures already in this file.
  - `publish carries a signed rotation and fetch returns it as transition`.
  - `receive delivers transition on a rotation frame`.
  - `the proof factory is called once per attempt, including a rate-limit retry`: the store refuses the first publish with `RateLimitedError`, the factory is called twice, and the second proof reaches the hub.
  - `a bound fetch takes one pacer token without a proof, a liveHead bound fetch takes one, an unbound fetch takes none`. Assert this through a `RequestPacer` test instance (see `request-pacer.test.ts` for its observable surface).
  - `the proof factory runs after pacer admission`: with an exhausted pacer, the factory is not called until a token is granted.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/hub-client exec vitest run test/client-chain.test.ts`. The tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest, hub-client `test:types`, and the existing `hub-like.test.ts` and `hub-like-conformance.test.ts` (unbound behaviour unchanged).
- [ ] **Step 5: Commit** `feat(hub-client): transition fields and bound pacing`.

### Task 6: hub-client adapter - subscription proof factories and failure states

**Files:**
- Modify: `packages/hub-client/src/topic-subscriptions.ts` (`subscribe` l.71-133, `resubscribe` l.56, `#subscribeTopic`)
- Modify: `packages/hub-client/src/hub-like.ts` (subscribe l.594, connection opening ~l.280-289, reconnect replay ~l.303-358, `retryNow` ~l.530)
- Modify: `packages/hub-client/src/hub-like-types.ts` (`HubLikeEvent`)
- Test: `packages/hub-client/test/hub-like.test.ts`, `packages/hub-client/test/client-chain.test.ts`

**Interfaces:**
- Consumes: Task 4 `HubSubscribeOptions.proof`.
- Produces:
  - `HubLikeEvent` gains `{ type: 'subscriptionFailed'; topicID: string; error: unknown }`, where `error` is the factory's own rejection.
  - The factory is called inside the paced callback of `subscribe` and `resubscribe`, on every attempt, including subscriptions queued behind the per-topic operation queue.
  - Factory failures are tagged internally, never as an exported class, so they are told apart from `RequestError` and from network interruption:
    - Initial `subscribe` rejects with the factory's own error, and leaves no retained or armed topic.
    - A replayed subscription whose factory rejects emits `subscriptionFailed` and marks only that topic failed. It is retried on the next reconnect or `retryNow`, and success clears the state.
    - A connection whose retained topics all fail locally still counts as opened. The "no hub answered" path (`hub-like.ts:280-289`) does not fire for local failures.
    - A factory failure never reaches `onAccessDenied`, and never terminates the adapter.

- [ ] **Step 1: Write failing tests.**
  - `subscribe rejects with the factory's error while the connection stays healthy`. Use a test timeout guard, so a hang fails the test.
  - `a replayed subscription whose factory fails emits subscriptionFailed and leaves another topic subscribed`.
  - `a failed topic recovers on the next reconnect`, and `a failed topic recovers on retryNow`.
  - `a reconnect where every retained topic's factory fails still opens the connection`.
  - `a factory failure does not call onAccessDenied and the adapter stays active`.
  - `a queued subscription calls its factory when its turn comes, not when queued`.
  - In `client-chain.test.ts`, `a bound subscription replays with a fresh proof after 300 s`:
    - Create the hub with an injected `now` in seconds (`CreateHubParams.now`, `hub-server/src/hub.ts:43-45`).
    - Advance `now` past 300 s and force a reconnect.
    - Assert that the replayed subscribe sent a proof whose `issuedAt` is the advanced time (decode the factory's output), and that delivery continues.
    - Control: a factory that returns the first, now stale, proof makes the replay fail, and `subscriptionFailed` fires.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/hub-client exec vitest run test/hub-like.test.ts test/client-chain.test.ts`. The tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest and hub-client `test:types`. Then run the whole hub-client `test:unit`, because reconnect and subscription state are shared.
- [ ] **Step 5: Commit** `feat(hub-client): proof factories on subscriptions with per-topic failure`.

### Task 7: mls-rpc committer and topic binding

**Files:**
- Modify: `packages/rpc/src/crypto.ts` (`CommitTransition` l.207)
- Modify: `packages/rpc-conformance/src/group-mls.ts` (`ConformanceGroupMLSProcessCommitParams.transition` l.113-120, `ConformanceMLSGroup.buildCommit` l.210-213)
- Modify: `packages/mls-rpc/src/hub-transition.ts` (`VerifyCommitTransitionParams` l.41, checks ~l.78-92)
- Modify: `packages/mls-rpc/src/apply-commit.ts` (header read l.87-91, verify call l.135-146)
- Modify: `packages/mls-rpc/test/ports-conformance.test.ts` and `packages/mls-rpc/test/registry-ports-conformance.test.ts` (the conformance runners, ~l.228-248)
- Test: `packages/mls-rpc/test/hub-transition.test.ts`, `packages/rpc-conformance/src/group-mls.ts`

**Interfaces:**
- Produces:
  - `CommitTransition` and the conformance mirror type gain `topicID: string`, the arrival topic.
  - `VerifyCommitTransitionParams` gains `committerDID: string | null`, from the authenticated commit header, and `senderDID: string | undefined`, from `params.senderDID` in `applyCommit`.
  - New checks before persistence, run only when a transition is supplied. All of them compare `normalizeDID` values:
    - A missing `senderDID` is refused.
    - `rotation.committerDID === senderDID`.
    - A null `committerDID` is refused.
    - `rotation.committerDID === committerDID`.
    - `rotation.commitTopic === transition.topicID`.
    - The existing `delegation.requesterDID === rotation.committerDID` check is now normalised too.
  - A failure throws `HubTransitionError`, which `apply-commit.ts` already maps to `refusal: 'transition'`. Without a transition, behaviour is unchanged, and `senderDID` stays optional.
  - Conformance harness: `buildCommit` accepts `{ anchored?: true; topicID?: string }`, and returns `transition?: { rotation; handover; delegation; topicID }`. This is a transition signed by the real rotation signer, which both real runners already hold internally (`ports-conformance.test.ts:228-248`). A runner without a signer, such as a memory double, returns no transition, and the anchored cases skip it.

- [ ] **Step 1: Write failing tests.**
  - `hub-transition.test.ts`:
    - Refusals for a missing sender, a sender mismatch, a null committer, an MLS committer mismatch and a topic mismatch.
    - Acceptance when the committer and sender DIDs are in long form and the rotation's DIDs are in short form for the same key.
    - Acceptance for the same alias case on `delegation.requesterDID`.
  - `rpc-conformance/src/group-mls.ts`, on an anchored group:
    - Positive control: a real commit with its matching transition is applied.
    - Then five cases, each changing exactly one binding: sender, MLS committer (process as a member whose context names another committer where the harness allows, otherwise rely on the unit test), topic, missing sender, and delegated requester alias accepted.
    - Every refusal returns `refusal: 'transition'` and leaves the receiver's epoch unchanged.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/mls-rpc exec vitest run test/hub-transition.test.ts test/ports-conformance.test.ts test/registry-ports-conformance.test.ts`. The tests FAIL.
- [ ] **Step 3: Implement.** Update every existing construction of `CommitTransition` to pass `topicID`.
- [ ] **Step 4: Verify** vitest and repo-wide `rtk proxy pnpm turbo run test:types`.
- [ ] **Step 5: Commit** `feat(mls-rpc): bind rotation committer, sender and topic`.

### Task 8: rpc mux pass-through and peer forwarding

**Files:**
- Modify: `packages/rpc/src/hub-mux.ts` (`MuxPublishParams` l.68, `MuxFetchTopicParams` l.76, `HubMux` l.88, publish l.476-488, fetch l.492-502)
- Modify: `packages/rpc/src/peer.ts` (`processCommit` call l.1354)
- Modify: `packages/rpc/test/fixtures/memory-group-mls.ts` (record the last `processCommit` transition next to the existing `lastSender`)
- Test: `packages/rpc/test/hub-mux.test.ts`, `packages/rpc/test/peer-commit-lane.test.ts`

**Interfaces:**
- Consumes: Task 4 types, Task 7 `CommitTransition.topicID`.
- Produces:
  - `MuxPublishParams` gains `transition?: HubPublishTransition` and `proof?: HubProofFactory`.
  - `MuxFetchTopicParams` gains `proof?`, `liveHead?: true` and `bound?: true`.
  - `HubMux` gains `readonly chain: HubChainCapability | undefined`, read from the `LogHub`.
  - The peer passes `transition: { ...message.transition, topicID: message.topicID }` to `processCommit` when `message.transition` is present, and omits it otherwise.

- [ ] **Step 1: Write failing tests.**
  - `hub-mux.test.ts`: `publish and fetch forward chain fields unchanged`, and `chain is exposed from the hub`.
  - `peer-commit-lane.test.ts`:
    - `a commit frame with transition metadata reaches processCommit with its arrival topic`.
    - `a frame without metadata reaches processCommit without transition`. This one is a regression guard.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/rpc exec vitest run test/hub-mux.test.ts test/peer-commit-lane.test.ts`. The tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest and rpc `test:types`.
- [ ] **Step 5: Commit** `feat(rpc): forward chain fields through the mux and peer`.

### Task 9: journal transition bytes and exact replay

**Files:**
- Modify: `packages/rpc/src/commit.ts` (`JournalEntry` l.18)
- Modify: `packages/rpc/src/peer.ts` (replay publish l.1644-1650)
- Modify: `packages/rpc-conformance/src/commit-journal.ts`
- Modify: `packages/rpc/test/fixtures/journal.ts` and `packages/mls-rpc/test/fixtures/journal.ts`, if the contract needs them to change
- Test: `packages/rpc/test/peer-commit-replay.test.ts`, `packages/rpc/test/commit-journal-conformance.test.ts`, `packages/mls-rpc/test/fixtures-conformance.test.ts`

**Interfaces:**
- Produces:
  - `JournalEntry.transition?: HubPublishTransition`. Absent means none, so existing records need no migration.
  - Replay passes `transition` unchanged to `mux.publish`, together with the unchanged `publishID` and `expectedHead`. The peer passes no `proof` in this PR.
  - The commit-journal contract round-trips `transition` byte for byte, and returns entries without it unchanged.

- [ ] **Step 1: Write tests.**
  - `commit-journal.ts` contract, both regression guards (the in-memory fixtures already keep arbitrary fields):
    - `stores and returns transition bytes exactly, including after markAccepted`.
    - `an entry without transition reads back without it`.
  - `peer-commit-replay.test.ts`:
    - `replay republishes the journalled transition bytes and publish identity unchanged` (fails today).
    - `replay of an entry without transition publishes no chain fields` (regression guard).
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/rpc exec vitest run test/peer-commit-replay.test.ts test/commit-journal-conformance.test.ts` and `rtk proxy pnpm --filter @kumiai/mls-rpc exec vitest run test/fixtures-conformance.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Verify** vitest, then rpc and mls-rpc `test:types`, then the whole rpc `test:unit`.
- [ ] **Step 5: Commit** `feat(rpc): journal exact transition bytes for replay`.

### Task 10: integration over the wire

**Files:**
- Create: `tests/integration/test/chain-transport.test.ts`
- Reuse: the chain setup in `tests/integration/test/hub-chain-authority.test.ts`, and the signer in `packages/mls-rpc/src/hub-signing.ts` (`withRotationSigner`). Do not reuse `log-hub-over-wire.ts` unchanged: it rebuilds messages without the new fields. Use `createHub` with `createHubLike` over in-process transports instead.

**Interfaces:**
- Consumes everything above. This task adds no production code. If a test exposes a defect, fix it in the owning package and name the fix in the report.

- [ ] **Step 1: Write the tests.**
  - `a bound commit published through one mux is received through another with verified metadata`:
    - Two mls-rpc members share a chain, registered with `HubClient.registerChain`.
    - The committer signs the rotation with `withRotationSigner` and publishes through its mux.
    - The receiver gets the frame on live receive and on `fetchTopic`.
    - `processCommit` with the forwarded transition advances the epoch.
  - `controllerIndex matches hubController().index` after a handover commit is adopted.
  - `a joiner proves and subscribes over the wire and keeps receiving after a reconnect past 300 s`. The proof audience is the hub identity's DID.
  - The crash-replay table, through the rpc peer with a persistent `CommitJournal` and a real hub. Every row starts from an explicit seeded state:

    | Seeded state | Action | Expected |
    |---|---|---|
    | The hub accepted the publish; the journal entry has no `acceptedAs`; a witness proof then adopted the child | Restart the peer | Replay returns the original `sequenceID`, no new node, and the entry is marked accepted, not cleared |
    | An accepted `publishID`; the journal entry carries different rotation bytes, or the replay comes from another sender | Restart the peer | `InvalidStatementError` |
    | Never accepted; the parent is live; another member moved the head | Restart the peer | `HeadMismatchError`, and the entry is cleared |
    | Never accepted; the parent is superseded or dead | Restart the peer | `SupersededError` |

    To seed "accepted, no `acceptedAs`", publish through the mux, then write the entry without calling `markAccepted`. Give the committer recorded authority at the parent through a prove before publishing.
- [ ] **Step 2: Run** `rtk proxy pnpm --filter @kumiai/integration-tests exec vitest run test/chain-transport.test.ts` until the tests pass.
- [ ] **Step 3: Verify** integration `test:types`.
- [ ] **Step 4: Commit** `test(integration): chain transport over the wire`.

### Task 11: docs and changeset

**Files:**
- Modify: `packages/hub-client/README.md`, `packages/hub-tunnel/README.md`, `packages/hub-protocol/README.md`, `packages/rpc/README.md`
- Create: `.changeset/chain-transport.md`

- [ ] **Step 1: Document the surface only.**
  - hub-client: proof factories, `bound`, and `subscriptionFailed`.
  - hub-tunnel: the new `LogHub` and params fields.
  - hub-protocol: the wire fields, `controllerIndex`, `hubRetryKind` and `HubError`.
  - rpc: the mux fields, `HubMux.chain`, and `JournalEntry.transition`.
- [ ] **Step 2: Write the changeset.** Use minor intents for `@kumiai/hub-protocol`, `@kumiai/hub-store`, `@kumiai/hub-server`, `@kumiai/hub-client`, `@kumiai/hub-tunnel`, `@kumiai/hub-conformance`, `@kumiai/rpc`, `@kumiai/rpc-conformance` and `@kumiai/mls-rpc`. Copy the shape of `.changeset/commit-lifecycle-gaps.md`.
- [ ] **Step 3: Lint** with `rtk proxy pnpm run lint`.
- [ ] **Step 4: Commit** `docs: chain transport surface`.

### Task 12: adapter chain capability and authenticated audience (blocked on Enkaku server authentication)

**Blocked:** this task starts only after Enkaku ships server authentication (user ruling 2026-12-10) and kumiai adopts it through the catalog. Its exact interface is fixed by that Enkaku design. The outline below states only what PR 2 needs from it.

**Files:**
- Modify: `packages/hub-client/src/hub-like-types.ts` (`CreateHubLikeParams` l.15), `packages/hub-client/src/hub-like.ts` (`createHubLike` l.703)
- Test: `packages/hub-client/test/client-chain.test.ts`

**Outline:**
- The adapter exposes `chain` only when the Enkaku client has authenticated the hub as its `serverID`. `chain.audience` is that authenticated DID.
- A reconnect that authenticates a different DID is a terminal error.
- `register`, `bind`, `prove`, `info` and `control` round-trip bytes against a real hub.
- Tests:
  - `no chain capability without server authentication`.
  - `a server that cannot prove the configured DID is refused`.
  - `a reconnect to a different server identity is terminal`.
  - Round trips for all five chain methods, including `control`.

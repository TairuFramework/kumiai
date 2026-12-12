# Spec H slice 3 PR 4: delegated recovery - design

Short design. The slice 3 plan (`docs/agents/plans/next/2026-12-09-spec-h-slice-3-peer-integration.md`)
holds the rulings and decisions; this document settles what PR 4 builds and corrects the premises a
source survey disproved.

## Intent

A member that lost its epoch rejoins through an external commit. On a hub-anchored group the hub
accepts that commit only with a rotation from the live parent epoch `p`. The rejoiner cannot derive
`K_p`, so a current member delegates: it signs, with `K_p`, a short-lived permission for a key `J`
that the rejoiner holds. The rejoiner signs the rotation with `J`. PR 4 builds that exchange, makes
the recovery journal durable for every group, and handles restart, retry and expiry.

## Goals

- The recovery request carries `delegateKey` (`J_pub`). The responder's signed attestation carries
  the delegation and the parent epoch's public key, issued only after the requester checks pass.
- A rejoiner with rendezvous-only authority completes recovery: its only hub read is `chain/info`.
- `PendingRecovery` exposes the candidate's target key (`K_c` public key) and signs the rotation
  with `J`. `J` is zeroed after signing or on discard.
- The recovery record stores the exact signed rotation and delegation bytes. Live publication and
  restart replay send them unchanged.
- `RecoveryJournal` is required on the MLS-backed peer, with kumiai-owned content as opaque bytes.
- Expiry (decision 13) and head-mismatch retry are handled without ever discarding an attempt the
  hub might have accepted.

## Non-goals

- Enabling bound groups in the normal peer, registration, binding, proving after rejoin and the four
  bound lanes. PR 5 does all of that.
- Recovering a lost speculative handle (see decision B).
- A new hub error code. The one hub change is decision B's `head` field.

## Corrections to the plan

The survey found these premises wrong or incomplete. The design below follows the source.

1. **Requester checks run after the attestation today.** `sealGroupInfo` signs the attestation
   before the group and membership checks in `sealToRequest`. The checks move ahead of any signing,
   so no delegation is ever issued to a non-member.
2. **Restart does not replay first.** Recovery reconciliation fetches the successor frame before it
   republishes. A rejoiner with rendezvous-only authority cannot read commit frames, so it would
   stop there. Replay of the exact signed bytes moves first.
3. **An accepted attempt does not complete locally.** Restart recognises adoption only if the
   current handle matches the stored fingerprint. Otherwise the accepted publication is abandoned.
   This stays (decision B).
4. **Expiry has no wire code.** The hub reports an expired delegation, a wrong requester, chain or
   parent, a bad signature and a replay identity mismatch all as `HUB_INVALID_STATEMENT`. That code
   alone never clears an attempt (decision C).
5. **No read gives the delegated parent's head.** The hub compares `expectedHead` with the
   parent's own commit head (`pathHead` in `packages/hub-protocol/src/chain-rules.ts`). The
   responder's cursor is not that value, because accepting any child advances the parent's head.
   The `liveHead` fetch flag returns the head of the adopted tip, which differs when the parent is
   a live but unadopted node. The plan's attested `pathHead` is dropped.
8. **Recovery reads commit frames twice before it publishes**: `readCommitHead` and the commit
   reconciliation before the reply is applied. Neither works with rendezvous-only authority.
6. **Scope is wider than four packages.** rpc-testing, the rpc MLS double, mls-rpc-testing's
   independent bound author, integration fixtures and Kubun's wiring also change, and decision B adds
   one field to hub-protocol, hub-server, hub-store and hub-conformance.
7. **Kubun passes no recovery journal today.** Making it required breaks Kubun's build until it
   implements the port.

## Decisions

**A. Exchange shapes.**

- Request token payload: optional `delegateKey`, Ed25519 public key, multibase. Absent means today's
  behaviour, used for groups without a hub anchor.
- Attestation payload: optional `delegation` (the signed delegation container, base64url) and
  `parentKey` (the parent epoch's Ed25519 public key). Both are present exactly when the request
  carried `delegateKey` and the responder's group has a hub anchor. A rejoiner whose request carried
  `delegateKey` refuses a reply without both; any reply carrying one without the other, or either
  without a `delegateKey` in the request, is refused.
- The rejoiner cannot derive the parent's exporter key, so the parent rests on the responder's
  attestation, the same signature that already binds the GroupInfo. The opener derives the node ID
  from `chainID` and `parentKey`, and checks that the delegation verifies under `parentKey`, names
  that node as `parent`, names the GroupInfo's hub anchor chain, names its own DID as
  `requesterDID`, and carries its own `J_pub`. The hub verifies the same delegation against its
  stored parent key, so a lying responder gains nothing it did not already hold as a member.
- `notAfter` is the responder's clock plus 600 seconds. The hub accepts `now <= notAfter <= now +
  900`, so this tolerates a responder clock up to 300 seconds ahead of the hub, and up to 600
  seconds behind minus delivery time. Larger skew fails as an invalid statement and is not repaired
  by retrying. The README states the budget.
- The existing request-ID, GroupInfo digest, signer and genesis-anchor checks stay.

**B. The parent's head.** `ChainNodeStatus` in `chain/info` gains `head`: the node's commit head,
computed by `pathHead`, so exactly the value publication compares. It is set only for a caller
holding a recorded proof on the chain, epoch or rendezvous (the handler passes the authenticated DID
to `info`, which it does not today), and is null otherwise or for an unknown
node. Both stores and `hub-conformance` cover it. Before publishing, the rejoiner calls `chain/info`
for the delegation's parent, requires state `live`, and uses `head` as `expectedHead`. A parent
that is not live is refused like `HUB_SUPERSEDED` (decision D, step 3). The head can still move
before the publish lands; that yields `HeadMismatch` and a fresh attempt.

For an anchored group the rejoiner skips every frame read that needs epoch authority:
`readCommitHead` and both commit reconciliations before the reply is applied
(`packages/rpc/src/peer.ts:2288` and `:2326`). The local epoch and head checks before adoption
stay.

**C. Accepted but not locally adopted.** The speculative handle lives only in memory. If the process
stops after the hub accepts the commit but before local adoption, restart replays the exact bytes
and learns the position. With no stored fingerprint, or one the current handle does not match (the
existing comparison stays), there is no candidate to adopt, so it marks the record abandoned at that
position. Persisting the candidate handle would put fresh epoch secrets
into the journal. Decision 13's "completes" means the hub replay succeeds and the record learns its
position.

Local abandonment does not decide the hub branch. Two outcomes follow, and tests cover both:

- Nobody adopts the child. The parent stays live, its commit head has moved past the child, and the
  next attempt publishes a sibling against the new head.
- Another member applied the commit and proved at the child, which adopts it. The group moves on
  there, the old parent is superseded, and the rejoiner recovers again from a current member.

Both outcomes need a surviving member able to answer.

**D. Restart and retry order.** Replay always comes first.

1. Replay the exact signed bytes with the saved `publishID` and `expectedHead`. Accepted-operation
   replay returns the original position even after expiry or nonce use.
2. Success: mark published if a fingerprint exists, otherwise decision C.
3. `HeadMismatch` or `HUB_SUPERSEDED`: this exact attempt can never be accepted, because replay of
   an accepted one would have succeeded first. Clear it, keep the intent, start a fresh request with
   a fresh delegation.
4. `HUB_INVALID_STATEMENT`: call `chain/info` for `[parent, child]`. A null child means the hub has
   not accepted it: clear, keep the intent, start fresh. A non-null child may be this same attempt,
   landed by an earlier publish that was still in flight, so replay the exact bytes exactly once
   more, without re-entering this step. Success
   is step 2. A second `HUB_INVALID_STATEMENT` with the child present means the hub holds our node
   under other bytes: raise a blocking consistency error and keep the record. A failed lookup or
   any other replay failure keeps the record.
5. `NodeUnknown`, rate limits, timeouts and transport failures: keep the record and retry on the
   next pass.

`J` is zeroed after signing, and on every other exit: discard, request timeout, failed application,
replacement and disposal.

**Accepted risk: a late landing after a clear.** The hub checks expiry before the store transaction,
not inside it. A publish that passed that check and then stalled could still commit after the
rejoiner saw a refusal and a null child. The rejoiner then holds no record for a child the hub
accepted, and loses the abandoned identity decision C would have kept, so a later frame of that
commit is not recognised as its own. The fresh attempt either reads the parent's updated head and
proceeds, or its reading goes stale and it gets `HeadMismatch` (nobody adopted the late child) or
`HUB_SUPERSEDED` (another member did). Both refusals are step 3, and recovery continues from a
current member. Tests cover both. Fencing it fully would need an expiry
check inside every store's publish transaction and a status query under the same lock, a store
port change for a case that ends in a branch this member never adopts.

**E. Journal shape.** The host stores envelopes and never parses kumiai content.

```ts
type RecoveryRecord = {
  publishID: string
  identity: Uint8Array
  content: Uint8Array
  position: string | null
  fingerprint: Uint8Array | null
  abandoned: boolean
}
type AbandonedPublication = { position: string; identity: Uint8Array }
type RecoveryJournal = {
  get(): Promise<RecoveryRecord | null>
  put(params: { publishID: string; identity: Uint8Array; content: Uint8Array }): Promise<void>
  markPublished(params: { publishID: string; position: string; fingerprint: Uint8Array }): Promise<void>
  markAbandoned(params: { publishID: string; position: string }): Promise<void>
  clear(publishID: string): Promise<void>
  abandoned(): Promise<Array<AbandonedPublication>>
  forgetAbandonedBefore(params: { position: string }): Promise<void>
  getIntent(): Promise<Uint8Array | null>
  putIntent(intent: Uint8Array): Promise<void>
  clearIntent(): Promise<void>
}
```

`identity` is the commit digest, immutable with the record, and `markAbandoned` remembers it
atomically, as the current implementation does with `commitDigest`. `content` is a versioned rpc
codec holding `expectedHead`, the commit, the epoch, the request ID and request, `freshIn`, and for
anchored groups the signed rotation, delegation, child node ID and `notAfter`. The intent uses the
same codec style. A malformed record blocks recovery for the group and names `publishID`, like the
adoption store. The existing put, marker, abandonment, pruning and intent rules stay, restated over
bytes. The contract also states, as agreed with Kubun:

- Positions compare as plain strings and must sort in hub order. One journal holds positions from
  one hub only.
- `markAbandoned` does not close the record: `get()` returns it, abandoned, until `clear` or a
  `put` with a different `publishID`.
- Each write is atomic and durable before its promise resolves. No recovery journal write requires
  an atomic co-commit with a commit journal write: crash safety comes from order (record before publication, intent before
  local adoption, commit-journal replay before recovery reconciliation), pinned by crash tests.
- A host may delete all of a group's journal rows when the group is left or removed.
- The `chain/info` `head` checks in hub-conformance are skipped on the unsupported-chain path.

Exact names are the planner's; the shape goes to the milestone sync session before the PR
fixes it.

**F. Where the bound path is reachable.** The delegated path runs when the group has a hub anchor
(`hubAnchor()` is non-null; see amendment 1). No production group has one before PR 5, so PR 4 tests it through
bound fixtures, real handles and a rejoiner holding only rendezvous authority, and every other group
behaves as today.

## Tests

- mls: request and attestation round trips with and without delegation; tampered `delegateKey`,
  delegation and `parentKey` refused, including a delegation naming another node or chain; a non-member gets no delegation; a reply with half the fields
  refused.
- mls-rpc: target key equals the candidate's derived `K_c`; `J` signs a rotation the hub accepts;
  `J` is zeroed after signing and on discard. Both crypto paths.
- rpc: restart from the journal through every step of decision D, including restart after
  `notAfter`, a failed lookup that keeps the record, an invalid statement for a child the hub knows,
  a superseded parent, a late landing after a clear (both outcomes), and an invalid statement
  whose child turns out to be this attempt; both outcomes of decision C; `J` zeroed on
  every exit; a refused rejoin that does not strand the group; the required, opaque journal across both
  contract suites against the memory implementation and doubles.
- hub: `chain/info` `head` equals `pathHead` for a tip, for a live unadopted node after one of its
  children is accepted, and is null without a recorded proof; both stores.
- Integration: a rejoiner with only rendezvous authority recovers against the real hub, including
  from a live unadopted parent after an abandoned child;
  real-handle restore with accepted-operation replay; delegation skew at both bounds.

## Left to the planner

Exact field and error names, the content codec layout, and the task split. The survey's seams
(journal contract, exchange, signer, replay and expiry, integration) are a reasonable start.

## Amendments after approval (2026-12-12)

Planning against the source corrected three points. They change no approved behaviour or wire shape.

1. **The delegated path is selected by `hubAnchor()`, not `hubController()`.** A hub-anchored group
   created without a controller has a null `hubController()`, but its commits still need a rotation.
2. **A delegated attempt publishes to the bound commit topic.** Spec H defines the commit tag as
   today's commit topic ID, so the target is `deriveBoundTopicID({ chainID, tag: commitTopicID })`,
   and the rotation names that topic. The peer's ordinary commit lane stays on the unbound ID until
   PR 5 moves all four lanes. In PR 4, integration fixtures map one to the other.
3. **The mux needs no change in PR 4, but PR 5 needs two.** The mux refuses a publish on a topic whose
   subscription the hub refused. PR 4 publishes to the bound ID, which the peer never subscribed, so
   the refusal does not apply. Once PR 5 subscribes to the bound ID, a delegated publish must not
   require a working subscription, and the refused commit topic must be re-armed after the rejoiner
   proves at the child.

## Amendment: an unconfirmed recovery commit is replaced when its request key expires

Approved by the user on 2026-12-12. This one changes behaviour, for every group.

A requester that published a recovery commit keeps it and asks again until a member confirms it. Two
cases never end: a member that has moved past the commit's epoch cannot derive the confirmation key,
and a requester whose request key has expired cannot open a verdict. Requiring the journal removes
the old escape, which published a new commit on every retry.

- The requester holds its request key for a stated time: 120 seconds, or the recovery deadline if
  that is longer. The peer states this time to the port when it creates the request.
- When an attempt ends unconfirmed and that time has passed, the peer marks the record abandoned at
  its position, drops the candidate, and lets the next attempt request a fresh GroupInfo. The
  candidate was never adopted, so no local state is lost. The owed-entry intent is kept.
- A replacement is published only after a member answers with a fresh GroupInfo, and the old record
  is abandoned first, so at most one recovery commit is live. The log can still collect abandoned
  ones, at most one for each expiry.
- The limit of one fresh publication per session still applies after a superseded or refused
  confirmation in an unanchored group. It does not apply after an expiry.
- A commit whose position is unknown is never abandoned this way: it is published again under its
  own `publishID` first.
- A commit whose local adoption has started is never abandoned this way, even if that adoption is
  still being retried. Confirmation alone does not protect a commit. If the local handle moved before
  adoption started, the confirmed candidate can never be adopted, and keeping it would stall the
  requester for ever. Replacing it is safe, because no local state has changed yet.

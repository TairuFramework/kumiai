# ts-mls docs review against kumiai (2026-12-02)

> Research snapshot, 2026-12-02. `/private/tmp/...` paths name throwaway working copies (library clones, benchmark install) that no longer exist. The benchmark scripts were throwaway and are not kept. Full result tables are in `2026-12-02-ciphersuite-performance-tables.md`.


## Sources and scope

- **ts-mls docs:** clone `/private/tmp/claude-501/tsmls-eval/repo`, HEAD `1679353` (`v2.0.0-5-g1679353`).
  - `git diff v2.0.0 HEAD -- docs` is empty, and `git fetch` found nothing newer. So these are exactly the v2.0.0 docs.
  - I read every page linked from `docs/README.md` (01-20) and `migration-guide.md` in full, except the code blocks of 03 and 16-17 (their prose only).
  - For 07-10, 12, 13 and 18 I scanned the code blocks for API calls. They add nothing beyond the prose.
- **kumiai:**
  - The 2.0.0 worktree `kumiai.worktrees/ts-mls-2.0.0`, clean, HEAD `284163b4`. It moved from `c2fb18c0` while I was reading; every file:line below was re-checked at `284163b4`.
  - Its design and `eval.md`, the B4c design, and `docs/agents/architecture.md`.
  - `mls-hub/src`, `mls-rpc/src/{mls.ts,group-state-store.ts}`, `rpc/src/{peer.ts,crypto.ts}`.
  - Kubun `plugin-p2p/src`, read only to find callers.
- **ts-mls source,** read only to confirm doc claims: `src/processMessages.ts:157-200, 320-340, 562-598`, `src/validationTreeContext.ts:85-145`, `src/lifetime.ts:35-50`, `src/*Config.ts`, `src/crypto/implementation/noble/provider.ts`.
- **Nothing was run.**

## Summary

No page of the docs undoes a 2.0.0 decision or a B4c decision.

- **2.0.0 decisions, all supported or not touched by the docs:**
  - Refusing standalone Add/Update.
  - The codec v3 reset.
  - Retain-by-`oldCredential`.
  - The "no `newStateOnReject`" non-goal. kumiai's durable reserve/consume protocol is its own version of doc 11's rejection path.
- **What is actionable:**
  - Stale comments plus one cheap check, which can go in the 2.0.0 branch.
  - Auth work that 2.0.0 newly doubles.
  - Commit `consumed` that is never zeroed.
  - One acceptance test for B4c.
  - One latent generation-reuse hazard in an exported API that has no production caller.
  - Two port and docs gaps.

## Findings, ranked by impact

### 1. Auth work doubled per incoming commit under 2.0.0 (performance) - Follow-up

- kumiai processes every commit twice: a dry run that returns `'reject'`, then the real pass (`group-handle.ts:2411-2421`). ts-mls calls the callback synchronously, so the gate must judge ahead.
- In rc.13 the committer path leaf was authenticated *after* the callback (eval B11c), so the dry run skipped it.
- In 2.0.0 it is authenticated inside `applyProposals`, *before* the callback. Doc 20: all authentication goes through `validateCredentialBatch`.
- So the path-leaf `verifyLeafCredential` (controller-chain fold, capability checks) now runs in both passes, as inline Adds already did. The UpdatePath HPKE work was already doubled.
- Fix: memoize verdicts per (credential bytes, key, judging mode) for the life of one `processMessage` call. Measure first.

### 2. Stale or wrong comments, plus one cheap check - Adopt now (2.0.0 branch, trivial)

- **`group-context.ts:43`:** "one 32-byte secret, about 37 bytes encoded".
  - 2.0.0 keeps `{key, nonce}` per retained generation (migration guide :423; eval B3).
  - For the default `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (`group-context.ts:22`) that is about 34 bytes.
  - Re-measure the size figures at `:46-48`.
- **`group-handle.ts:1610`:** "rc.13: …".
- **`group-handle.ts:1705-1706`:** "ts-mls's own `processMessage` returns an application message's plaintext WITHOUT any sender".
  - 2.0.0 returns `senderLeafIndex` (end of the doc 01 example; doc 14 `getLeafNodeAt`).
  - The pre-open read stays: the lapsed check must run before the ratchet step. The comment should give that as the reason.
  - Also add `result.senderLeafIndex === leafIndex` after the open, so kumiai's hand-rolled sender-data decrypt (`sender-data.ts`) cannot silently diverge from ts-mls.
- **`group-handle.ts:2411`:** "Rejecting leaves the state as it was and consumes nothing".
  - Doc 11:183 and source `processMessages.ts:187-195, 333-340` say a rejected *private* frame still advances the receive ratchet in the returned `newState`.
  - The comment holds only because kumiai throws that `newState` away. Say so (see the No change item on doc 11:183).

### 3. A commit's own `consumed` is never zeroed (memory hygiene) - Follow-up

- Doc 01 ("Key Deletion"; "care must be taken to clean up … long running processes") and doc 11:189-190: on accept, zero `consumed`; on reject, zero `consumedOnReject`.
- kumiai zeroes `consumed` on every receive, encrypt and proposal path (`group-handle.ts:1453, 1749, 1805, 2114, 2458-2485`). It never does for `createCommit` (`group-commit.ts:472-510`; callers `group-device.ts`, `group-membership.ts`, `group-lifecycle.ts`).
- Today that is deliberate: the source handle stays alive for the reject path, and `consumed` can alias its buffers.
- The `consumed`/`consumedOnReject` split in 2.0.0 exists to make zeroing safe in both outcomes. It pairs naturally with `commitBuildFramed` / adoption in `mls-rpc/src/mls.ts:282-287` and `rpc/src/peer.ts:2200-2204`.
- Adopting this partially reverses the 2.0.0 non-goal on `newStateOnReject`. It is hygiene, not a correctness fix, so it belongs in a follow-up plan, not this branch.

### 4. B4c: adopting a commit candidate after further same-epoch opens - Follow-up (an acceptance test for B4c; no design change)

- Doc 11:192: "Serialize group operations while waiting for this decision … Its `newState` is a snapshot and must not be installed after further current-epoch operations."
- If the registry opens app frames on the source handle between the build (`peer.ts:2200-2203`) and adoption, the adopted state's `historicalReceiverData[oldEpoch].secretTree` predates those opens. Spent old-epoch keys would come back, so the frame could be reopened and forward secrecy weakens.
- `mergeReceiveSecretTree` (`group-state.ts:63`) merges only the *current* same-epoch tree, never historical receiver data.
- I did not trace whether the registry's group mutex already covers build-to-adoption. B4c ports that locking verbatim.
- Add a B4c test: build, open an app frame on the source, adopt, then reopen the frame. It must fail. If it reopens, hold the mutex or merge the old epoch's historical tree.

### 5. Handshake-generation reuse after a consumed reservation (latent) - Follow-up (low)

- Doc 11:187-192: a candidate commit spends the current handshake ratchet; continue from `newStateOnReject`.
- kumiai's reserve/consume (`group-handle.ts:1585-1682`) moves the ratchet to G, and the commit seals at G. Consume only sets `consumed: true`, leaving the tree at G. `advance-sender-generation.test.ts:577-596` shows this: the next *reserve* moves to G+1.
- Any handshake send that skips reserve then seals at G again. Only the reuse guard (RFC 9420 §6.3.2) separates the two frames.
- **The one such path today:** `proposeSelfRemoval` (`group-handle.ts:1431-1455`, exported via `group-lifecycle.ts:175`). I found no production caller in `mls-rpc`, `rpc` or Kubun `plugin-p2p/src`; Kubun's `leaveGroup` does local cleanup. All production commits go through `prepareCommitBuild`/`commitBuildFramed` (`rpc/src/peer.ts:2200-2204`; Kubun `group-mls.ts:204,274`).
- The same code is on main, so 2.0.0 did not cause this.
- Fix: in `proposeSelfRemoval`, when `handshakeReservation.consumed && generation === current`, step the handshake ratchet once first. Pin it with a test: reserve, build, consume, propose, then assert generation G+1.

### 6. `createDIDAuthenticationService` ignores `oldCredential` - Follow-up (low)

- Doc 20:10-12: when `oldCredential` is present, check that the new binding is a valid continuation. Branch joins rely on that.
- `authentication.ts:668-690` checks each binding on its own.
- kumiai's group paths are safe: continuity is enforced after apply (`lifecycle.ts:320-328` `identity-change`, reached via `postApply` `lifecycle.ts:872-883`).
- But the exported service is a general AS, and a consumer could pass it to raw ts-mls.
- Fix: enforce same DID, long form, key and controller when `oldCredential` is set, or state in the docs that it checks bindings only.

### 7. Persisted group state holds private keys; the port says nothing - Follow-up (port docs, B4c)

- Doc 15:102: serialized state holds private keys and secrets; store it encrypted.
- `mls-hub/src/pool-store.ts:23,45` already says this for key packages.
- The `GroupStateStore` port (`mls-rpc/src/group-state-store.ts:46-80`) and B4c's `saveOpened` do not.
- Add one line: rows hold HPKE and signature private keys and epoch secrets, so encrypt at rest. Note that a CAS overwrite does not erase old bytes from SQLite WAL or free pages (forward secrecy).

## No change (with reason)

- **Doc 11:183, "always adopt the returned `newState` and zero `consumed`" on reject:**
  - kumiai diverges: `group-handle.ts:2433-2441` throws without adopting.
  - Adopting would mean a persisted write on every rejection.
  - Cost of not adopting: the rejected frame's key stays held (persisted, re-openable). That is a minor forward-secrecy residue.
  - Redelivery stays idempotent (it is re-rejected).
  - It cannot be zeroed without adopting, because `consumed` aliases chain secrets of the state kept.
  - Keep as is, and fix the comment (finding 2).
- **`processKeyPackage`** (docs 01-18 build every Add with it):
  - An inline Add already gets `validateKeyPackage` and authentication inside `createCommit` (`validationTreeContext.ts:99-115`), plus kumiai's `validateEntry` (`group-commit.ts:442-461`).
  - `processKeyPackage` (`processMessages.ts:562-598`) would only authenticate a third time.
  - The 2.0.0 non-goal stands.
- **`leafNodePatch` / Update proposals:**
  - Doc 05 backs refusing Updates: after a by-reference Update is committed, the proposer must hand-patch `privatePath` with `updateLeafKey` (last block of `05-update.md`).
  - Credential rotation through a commit's `leafNodePatch` is a possible later feature, not needed now.
- **Refuse standalone Add/Update (2.0.0):** no page requires by-reference proposals. Doc 11 confirms that rejecting in the callback keeps a proposal out of `unappliedProposals`.
- **Codec v3 reset:**
  - `decodeClientStateV1` reads 1.x bytes only (migration guide :404-429), so no upstream path from rc.13 exists.
  - kumiai copies the body before decoding (`codec.ts:61`), which matches the warning that returned buffers may alias the input (migration guide :427).
- **Retain by `oldCredential` (2.0.0):** consistent with doc 20. Exact equality decides retain versus admit; real continuation is checked after apply (finding 6).
- **`validateLifetimeOnReceive: false`** (default):
  - Keep it. Turning it on makes catch-up of old commits and Welcome trees with old leaves fail on wall-clock time.
  - kumiai's own leaf and grant lifetimes cover expiry (`authentication.ts:183`, `group-handle.ts:2373-2380`).
  - The 120-day maximum check applies anyway, and the 31- and 91-day lifetimes pass it.
- **Ratchet tree extension:**
  - Used on invites and device adds (`group-commit.ts:727`, `group-device.ts:184`).
  - External GroupInfo uses `createGroupInfoWithExternalPubAndRatchetTree` (`group-info.ts:159`).
  - Right for small groups. Doc 01 notes that without it the tree must arrive over a secure channel.
- **Batch validation tuning:**
  - `batchAuthService` (`authentication.ts:650-665`) checks items one by one with `batchSize` 32. Verification is local, so batch size has no effect.
  - A Welcome checks every leaf twice: structural in the AS (`group-welcome.ts:86-93`), then in full in `validateWelcomeTree` (`lifecycle.ts:534-553`). That happens once per join, which is acceptable.
- **Key packages, last resort, deletion** (doc 01 deletion schedule, doc 14 unique HPKE keys per package):
  - `mls-hub` keeps the pool apart from the last-resort slot, refuses last-resort records in the pool, treats stores as secret storage, and deletes the private half after a join (`pool.ts:92-137`, `pool-store.ts:6-66`, `join.ts:14-60`).
  - That is consistent with the docs.
- **Custom extensions** (docs 12/13): leaf capabilities advertise the three control GroupContext extension types (`anchor.ts:140`, `group-credential.ts:73,112`), which meets doc 12's rule that all members must declare them.
- **Removal and self-remove:**
  - Doc 04 shows only a leaf-index Remove.
  - kumiai's removal and stale-leaf replacement (`group-commit.ts:722-725`) and its self-Remove proposals are outside what the docs cover. Nothing contradicts them.
- **Offline members:**
  - The docs give no guidance.
  - kumiai's retention 256/1/512 (`group-context.ts:54-58`) and the joiner-history limit (`architecture.md:104`) are deliberate.
- **PSK, branch, reinit, custom proposals:**
  - Unused.
  - Ledger IDs ride in commit AAD (`group-commit.ts:508`), which binds them to the transcript (doc 19).
  - Custom proposals would need every member to declare the capability first (doc 18), which costs a rollout and gains nothing.
- **Own noble crypto provider:**
  - Kept for kokuin's strict Ed25519 verification (`crypto.ts:525-528`) and Hermes (`crypto.ts:1-11`).
  - I did not check whether the built-in `nobleCryptoProvider`'s `makeHpke` still needs `crypto.subtle`. The kokuin reason alone is enough.
  - Doc 17: custom providers are not wrapped in `CryptoError`, which the eval already accounts for.
- **External join:** `externalCommitDID` gates it in policy (`policy.ts:275-307`), which goes beyond doc 07's "open group" model.
- **Undocumented throw behaviours** (doc 20 specifies only `{kind:'error'}`; doc 11 specifies only `'accept' | 'reject'`):
  - kumiai throws typed errors from the AS and from the callback.
  - Both are already pinned: `standalone-proposal.test.ts`, `group.test.ts`, and `LeafBindingError` assertions in `authentication-bound.test.ts`, `member-removal.test.ts`, `cascade-exemption.test.ts` and others.
- **Padding:** the default `padUntilLength: 256` is used. The docs say nothing about padding.

## Effect on in-flight decisions

- **2.0.0** (refuse standalone Add/Update, codec v3 reset, `oldCredential` retain, no `newStateOnReject`): none is contradicted.
  - Finding 2 is the only Adopt-now work.
  - Findings 3 and 5 are later reasons to revisit `newStateOnReject`, not blockers.
- **B4c:** no design change. Add the finding 4 acceptance test and the finding 7 port doc line.
- **Docs bug seen, not relevant:** in `05-update.md`, Bob's commit passes `state: aliceGroup`.

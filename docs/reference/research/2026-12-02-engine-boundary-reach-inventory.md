# Engine-boundary reach inventory (kumiai on ts-mls 2.0.0)

Recorded 2 December 2026 at kumiai 03995bb7 and Kubun main db4441f8. Line numbers drift; re-check before acting on one.

Read-only recon, 2026-12-02. No repository was edited.

## 0. Sources and stale premises

- **kumiai:** worktree `../kumiai.worktrees/ts-mls-2.0.0`, branch `feat/ts-mls-2.0.0` at `03995bb7`. It contains B4b (#112, `7705ec26`). `lib/` was rebuilt at 19:32, after the last `src/index.ts` change. Every `file:line` below is from this worktree unless it says otherwise.
- **ts-mls 2.0.0:** the clone named in the brief, `(session scratch, not kept)`, **no longer exists**. The installed package `node_modules/ts-mls/dist/src/` (`package.json` version `2.0.0`) is used instead. Cites such as `index.d.ts:N` point at that directory, as `.d.ts` or `.js` lines. The package `exports` map exposes only `"."` (`node_modules/ts-mls/package.json`), so a subpath import is impossible.
- **B4c:** read from the B4c group-handle registry design (an unmerged branch spec at commit `2b7d5045`).
- **Kubun:** `../kubun`, `main` at `db4441f8`. B4c ports from Kubun `af14a0a2` (spec line 13), so registry line numbers here can drift from the port source.
- **Prior research** (`docs/reference/research/2026-12-02-rust-mls-engines.md`) needs these corrections:
  - Its §1 line numbers predate this branch. For example, `clone` is now at `group-handle.ts:797-830`, not 793-817.
  - "195 Kubun source files import `@kumiai/mls`" is wrong. It is 197 files: **37 src and 160 test**. Two of the test files reach it only through a dynamic `import()`.
  - "No migration" needs a qualifier. ts-mls 2.0.0 does export `decodeClientStateV1` (`index.d.ts:4`, `clientStateMigration.d.ts`), but it reads only 1.x bytes. There is no path from rc.13 (`docs/reference/research/2026-12-02-ts-mls-docs-review.md:120`).

## 1. Reach inventory

**Legend:**

- **R** is a read of a field of the exported `ClientState` type (`index.d.ts:2`, shape at `clientState.d.ts:32-49`). It is structural coupling but legal.
- **W** writes, patches or synthesises engine state.
- **RI** reimplements a ts-mls function that is not exported.

**Coverage** says whether an exported ts-mls function covers the reach: yes, partly, or none.

### 1a. Writes, patches and synthetic states (the hard reaches)

| # | file:line | What it does | Why kumiai needs it | Coverage |
|---|---|---|---|---|
| W1 | `group-state.ts:58-72` (`mergeReceiveState`), using `secret-tree.ts:24-64` (`mergeReceiveSecretTree`) | Decodes the durable and volatile blobs and replaces `state.secretTree` with a merge of the two | Batched receive persistence. Receives are applied to the cached handle in memory and flushed later into a row that may have moved within the same epoch (see §2a). Exported as `index.ts:226` and `index.ts:410-411`. | **None.** `SecretTree` is exported as a type only (`index.d.ts:51`). No function merges trees. |
| W2 | `group-handle.ts:1505-1580` (`advanceSenderGeneration`), using `secret-tree.ts:85-107` (`advanceSendingRatchet`) | Rebuilds `secretTree.leafNodes[own].application` with the ratchet stepped to `target` | Restoring after a crash must not reuse a sending generation. Kubun's sender lease and HWM drive it (Kubun `group-handle-registry.ts:152-160`). | **None** for stepping (`consumeRatchet` and `ratchetToGeneration` exist at `secretTree.d.ts:42-43` but are not in `index.d.ts`). **Partly:** N discarded `createApplicationMessage` calls (`index.d.ts:9`) would land in the same state at O(N) AEAD cost (*unverified*: based on the doc comment at `group-handle.ts:1487-1488`, not run). |
| W3 | `group-handle.ts:1540-1552` | Runs one empty `createApplicationMessage` and discards the frame, to derive the own leaf secret | ts-mls does not export leaf derivation | Uses the public API, as a hack |
| W4 | `group-handle.ts:1587-1661` (`reserveHandshakeGeneration`) and `:1664-1684` (`consumeHandshakeReservation`) | Steps the own handshake ratchet by one (`:1639-1647`). Otherwise derives the leaf by building a throwaway Remove-own-leaf proposal (`:1622-1636`). Then writes `secretTree` and `handshakeReservation` onto the state. | Persists the handshake generation before a commit is built, so a crash cannot reuse a handshake key or nonce (doc at `:1580-1586`; caller in `mls-rpc/src/mls.ts:287`). | **None** directly. **Partly:** `CreateCommitResult.newStateOnReject` (`createCommit.d.ts:23`, built at `createCommit.js:88,123`) is the current-epoch state with the commit's handshake generation consumed. See §2b. |
| W5 | `codec.ts:13-15`, `:79`, `:87-111`; `group-handle.ts:1652,1681` | Adds a kumiai field, `handshakeReservation`, to the ts-mls `ClientState` object | Carries the reservation inside the durable blob | Not an engine concept. It survives only because ts-mls copies state with object spread (`createMessage.js:41,102`; `processMessages.js:52,72,188,225`). `createCommit` drops it (`createCommit.js:93-105`), which is harmless because the epoch changes. |
| W6 | `group-lifecycle.ts:339-340` | After a renewal commit, overwrites `newState.historicalReceiverData.get(epoch).ratchetTree` with the real pre-commit tree | The renewal fed `createCommit` a doctored state (W7), and ts-mls archived the doctored tree as history | **Partly:** `leafNodePatch` would remove the cause (§2c) |
| W7 | `group-lifecycle.ts:369-377`, `:442` (`commitState: { ...group.state, ratchetTree: tree }`), consumed at `group-commit.ts:323,471-493` | Clones the own leaf with `structuredClone`, rewrites `credential.identity` (new controller binding), and calls `createCommit` on a state whose ratchet tree is patched | Renews the leaf credential in place, so the UpdatePath re-signs the leaf with the new identity | **Candidate, untested:** `CreateCommitOptions.leafNodePatch.credential` (`createCommit.d.ts:27-34`, `leafNodePatch.d.ts:6-11`). It forces a path (`createCommit.js:48`), and the new leaf takes `patch.credential` (`updatePath.js:38-41`). |
| W8 | `group-welcome.ts:412-419` | Builds a synthetic `ClientState`, `{ ...newState, ratchetTree: beforeTree, groupContext: groupInfo.groupContext }`, for a throwaway "before" `GroupHandle` | Lifecycle predicates and `beforeBinding` need the pre-external-commit roster | **None needed.** The engine never sees this state. Only kumiai's control fold reads it, so it should take a kumiai tree view rather than a `ClientState`. |
| W9 | `group-handle.ts:797-830` (`clone`), with `structuredClone(this.#state)` at `:822` | Deep-copies the whole engine state | Copy-on-write working handles. Kubun calls it at `group-handle-registry.ts:476,1139,1157,1562,2532`, `commit-adoption.ts:346` and `group-mls.ts:761`. | **Partly:** an encode/decode round trip through `clientStateEncoder`/`Decoder` (`index.d.ts:2`) is engine-neutral. `structuredClone` relies on the state being plain data. |

### 1b. Reimplementations of ts-mls internals

| # | file:line | What it does | Coverage |
|---|---|---|---|
| RI1 | `sender-data.ts:1-127` (`readSenderLeafIndex`, `expandWithLabel`, `varLen`) | RFC 9420 §6.3.2 sender-data decrypt and `ExpandWithLabel`, built from `cipherSuite.kdf` and `hpke` | **None.** `decryptSenderData` exists (`privateMessage.d.ts:40`) but is not exported. So are `expandWithLabel` and `deriveTreeSecret` (`crypto/kdf.d.ts:9,11`). **Partly:** for application frames, open on the immutable state and read `ProcessMessageResult.senderLeafIndex` (`processMessages.d.ts:18-24`). See §2e. |
| RI2 | `secret-tree.ts:67-75` (`nextRatchetSecret`) | RFC `DeriveTreeSecret` step | **None** (see W2) |
| RI3 | `group-handle.ts:269-281` (`checkCanSendApplicationMessages`), throwing ts-mls's `UsageError` (`index.d.ts:6`) with the same messages | Reproduces the guard ts-mls runs before an application send, so a ratchet-only advance refuses the same cases | **None.** The original is at `clientState.d.ts:71` and is not exported. |
| RI4 | `group-handle.ts:245-267` (`zeroFreshSecrets`) | Walks `intermediateNodes`, `leafNodes` and `unusedGenerations` to zero the secrets of a discarded derivation | Exported types only |
| RI5 | `group-commit.ts:206-226` (`proposedTree`) | Applies Add, Update and Remove to a copy of the tree to preview the candidate roster | **None.** This is kumiai-side policy preview. It never feeds the engine, except through W7. |

### 1c. Reads of public-typed fields

- **`secretTree` reads** (outside W1-W4):
  - `group-handle.ts:1528-1529`, `:1598-1599`, `:1672-1673`: own generation.
  - **Kubun src:** `group-handle-registry.ts:140-176` (`senderGeneration`, `receiveGenerations`, `receiveUnusedGenerations`). These read `handle.state.secretTree` and are inside the B4c port scope.
  - **Coverage:** none. No exported generation accessor exists.
- **`keySchedule.exporterSecret`:**
  - `group-handle.ts:1414-1426`, passed to `mlsExporter` (`index.d.ts:58`).
  - **Coverage:** partly. `mlsExporter` is exported but takes the raw secret. No state-level exporter exists.
- **`keySchedule.senderDataSecret`, current epoch:**
  - `group-handle.ts:1734`, `:1783`, `:2275`, `:2333`, for RI1.
  - **Coverage:** none.
- **`historicalReceiverData` reads:**
  - `group-handle.ts:1730-1741`, `:1779-1790`, `:2330-2341`.
  - These read past-epoch `senderDataSecret`, `ratchetTree` and `groupContext.extensions`, for the lapse check before open.
  - **Coverage:** type only (`EpochReceiverData`, `index.d.ts:33`).
- **`privatePath.leafIndex`, own leaf index:**
  - `group-handle.ts:142,1435,1473,1525,1528,1598,1633,1673`, `group-commit.ts:334,419,424`, `group-lifecycle.ts:199,229,369,685`, `group-welcome.ts:108,384`, `lifecycle.ts:540`.
  - **Kubun src:** `group-handle-registry.ts:142`, `group-peer-manager.ts:2269`, `group-mls.ts:238`.
  - **Coverage:** partly. `getOwnLeafNode` (`index.d.ts:2`) returns the node but not its index.
- **`signaturePrivateKey`:**
  - `group-lifecycle.ts:235`, used to sign ledger entries with the leaf key.
  - **Coverage:** yes. `getOwnSignatureKeyPair` (`index.d.ts:2`).
- **`unappliedProposals`:**
  - `codec.ts:69`, `group-commit.ts:271-272,421`, `group-handle.ts:272,696,2314`, `group-lifecycle.ts:194-200`, `pending-proposals.ts:5-15`.
  - **Kubun src:** `group-handle-registry.ts:153`, `group-peer-manager.ts:2265`.
  - **Coverage:** type only (`index.d.ts:34`).
- **`groupActiveState`:**
  - `group-handle.ts:275,278,1592,1595`, `lifecycle.ts:866`.
  - **Kubun src:** `group-handle-registry.ts:153`.
  - **Coverage:** type only (`index.d.ts:32`).
- **`groupContext`** (epoch, treeHash, extensions):
  - `group-handle.ts:143,847,851,1741,1790,2341,2523`, `anchor.ts:160`, `head.ts:142`, `group-commit.ts:201`, `group-state.ts:70`, `recovery.ts:864`, `group-welcome.ts:302,309,359` (on `GroupInfo`).
  - **Kubun src:** `commit-adoption.ts:337-344`, which decodes the blob with `decodeClientState` to compare epoch and treeHash.
  - **Coverage:** type only (`index.d.ts:30`).
- **`ratchetTree`, about 45 sites:**
  - Roster iteration: `group-handle.ts:1296-1320`.
  - Registry tree bindings: `:710,1096,1253,2033,2151`.
  - Lifecycle and history: `lifecycle.ts:146,537-546,591,873-908,964-995`, `lifecycle-proof.ts:234-464`, `history.ts:67`, `stale-leaf.ts:73-98`, `recovery-verdict.ts:237`, `group-lifecycle.ts:434-462`, `group-commit.ts:210,700`.
  - **Kubun src:** `manager.ts:1060,1427`, which put the tree on the wire (see §3).
  - **Coverage:** partly. `getGroupMembers` loses leaf indices. `getLeafNodeAt` and `getCredentialFromLeafIndex` (`index.d.ts:2,48`) cover point lookups.
- **`clientConfig`** (`MlsContext`, a public type):
  - `group-handle.ts:735,816-817,1614,2543`, `group-context.ts:78-89`.
  - **Coverage:** yes. These are public config types.
- **Two-pass `processMessage` on one immutable state:**
  - `group-handle.ts:2363-2394`: a prejudge pass with a `'reject'` callback, then the real pass.
  - `group-handle.ts:2106-2134` (`#externalCommitAuthenticates`).
  - These are not field reaches. They rely on ts-mls being functional. The callback is synchronous (`incomingMessageAction.d.ts:6-12`), which forces the separate async prejudge pass.
- **Casts:**
  - `group-welcome.ts:100-104`: `as JoinGroupParams[...]`, at the `unknown` → ts-mls boundary.
  - `group-handle.ts:1746,1795,1963,2112,2308,2391`: `as MlsFramedMessage`.

### 1d. Import footprint and tests

- **`packages/mls/src`:** 29 files import `ts-mls`. They are: anchor, authentication, codec, credential, crypto, group-commit, group-context, group-create, group-credential, group-device, group-handle, group-info, group-lifecycle, group-membership, group-welcome, head, history, index, key-package-codec, lifecycle-proof, lifecycle, pending-proposals, policy, recovery, secret-tree, sender-data, stale-leaf, types, welcome-refs (`.ts`).
- **Other packages' src:** none.
- **`mls-rpc`:** ts-mls is only a devDependency (`mls-rpc/package.json` devDependencies), yet `mls-rpc/src/recovery.ts:5,38,48` types `ClientState['ratchetTree']` through `@kumiai/mls`. That type is not reachable from `mls-rpc`'s entry (confirmed by the §3 walk), but its emitted `lib/recovery.d.ts:38` holds `import("ts-mls")`.
- **Tests that import ts-mls:**
  - `packages/mls/test`: 59 files.
  - `mls-rpc/test`: 8 files.
  - `tests/integration`: 1 file (`test/fixtures/history-probe.ts:18`: `createCommit`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder`).
- **Tests that touch state fields:** 52 in `mls/test`, 9 in `mls-rpc/test`, 2 in `mls-hub/test`, 10 in `tests/integration`.

## 2. Minimal-surface options for the main reaches

### 2a. Secret-tree merge (`mergeReceiveState`)

**Who creates the volatile copy.** It is created in Kubun (`main`):

- `withReceiveHandle` (`group-handle-registry.ts:702-743`) decrypts on the live cached handle with `persist: false`. It counts `receiverDirty` and tracks spent and advanced generations by reading `handle.state.secretTree`.
- `#drainReceives` (`:791+`) flushes later.

**When the merge runs.** It runs only when the durable row moved within the same epoch:

- `:674`: the dirty flush after a staged open.
- `:1492`: the transaction row drifted from the expected version.
- `:1769`: CAS-loss retry in `#persist`.
- `:1808`: folding receives admitted during the save back into the live handle.

**Same-epoch row writers.** Besides the drain, these write the row within an epoch:

- the staged app-frame open (`saveOpenedAppFrame`, which becomes the port's `saveOpened` in B4c, spec lines 70-86);
- sender-lease reservations that store `senderState.mlsState` in place (`mls-rpc/src/group-state-store.ts:30-44`; Kubun `:1046-1058,1103-1122`);
- transaction intents.

**B4c does not make the merge unnecessary.** Kubun already serialises per group (`#runLocked`, `#withLockedHandle`) and still merges at four sites, because receive durability is deferred by design (batched flushes, `RECEIVE_FLUSH_FRAMES`). B4c ports the registry verbatim (spec lines 7-8, 165-167). The merge therefore moves into `mls-rpc` rather than disappearing.

**Options:**

- **(i) Keep and isolate.** Move `mergeReceiveSecretTree` behind the internal engine module as `engine.mergeReceive(durablePayload, volatilePayload)`. Stop exporting `mergeReceiveSecretTree` (`index.ts:410-411`). Keep `mergeReceiveState` as an envelope-level operation. This is ts-mls-specific: mls-rs has no equivalent (prior doc §2).
- **(ii) Replay journal.** This is a public-API-only option, and it is **untested**. Keep the received ciphertexts in memory until the flush. They are already effectively in memory, since the receives are volatile. On a moved row, restore the row and re-run `processMessage` (`index.d.ts:10`) on each pending frame, instead of merging trees. It works for any engine, because mls-rs can also process an incoming message on a loaded group.
  - **Cost:** re-decrypting each pending frame.
  - **Hazard:** a frame the other writer already consumed (for example, the staged open of the same frame) fails to open again. Treat "generation already consumed" as success, keyed by (leaf, generation). Kubun already tracks this (`receiverSpentGenerations`).
- **(iii) Persist each receive.** Engine-neutral, but it gives up batching (write amplification). That is a Kubun performance decision.

### 2b. Own-ratchet advance and handshake reservation

- **Advance (W2, W3).**
  - **Public-API form:** loop `createApplicationMessage` with an empty body `target - current` times and discard the frames. That reaches the same state as the documented semantics (`group-handle.ts:1487-1488`: "The resulting state is the one `target - current` empty encrypts would leave"). It costs one AEAD per step.
  - **Bound:** the advance is uncapped by default (`:1501-1504`). Kubun's lease sizes bound it in practice; the exact numbers were not checked here.
  - **Otherwise:** keep and isolate `advanceSendingRatchet`.
  - **For a Rust engine:** the lease or HWM scheme needs a design change, such as persisting before the ciphertext leaves, mirroring `decryptStaged`.
- **Handshake reservation (W4).** This is a candidate, **untested**:
  - Build the commit.
  - Persist `CreateCommitResult.newStateOnReject` durably before publishing. That state is the current epoch with the commit's handshake generation consumed (`createCommit.js:88,123`), together with the journalled commit.
  - Adopt `newState` on acceptance, or keep `newStateOnReject` on rejection.
  - This removes the reservation flag (W5), the Remove-proposal leaf derivation and the `HANDSHAKE_WINDOW_DIVISOR` arithmetic.
  - **Cost:** the commit is built before the persist. Today the reservation is persisted first (`group-commit.ts:548`, `mls-rpc/src/mls.ts:287`). Check that journal ordering still forbids publishing before persist.
  - kumiai does not use `newStateOnReject` today (negative grep of `packages/mls/src`).
- **B4c:** neither reach changes. Kubun's `advanceRestoredSender` (`group-handle-registry.ts:152-160`) and `senderGeneration` (`:140-144`) move into `mls-rpc` with the port.

### 2c. `historicalReceiverData` patch (W6) and renewal (W7)

- **Candidate fix, untested:**
  - Call `createCommit({ ..., leafNodePatch: { credential: renewed } })` on the real state.
  - Keep the patched tree only as a kumiai-side value for `proposedTree`, `historySize`, the preservation clock and `validateEntry` (`group-lifecycle.ts:395-440`).
  - ts-mls then archives the true pre-commit tree, so W6 disappears.
- **Verify before relying on it:**
  - whether ts-mls calls `authService` on the committer's own patched leaf at creation, with which `oldCredential`, and how kumiai's retain-or-admit split (`group-commit.ts:476-489`) sees it;
  - whether receivers judge it identically. They should, because the UpdatePath leaf is standard.
- **B4c:** no effect.

### 2d. `exporterSecret`

- Keep the read: it is a public-typed field.
- Isolate it as `engine.exportSecret(label, context, length)`, which maps onto `mlsExporter` (`index.d.ts:58`) and onto mls-rs `export_secret` (*recall, unverified*).
- This is the cheapest reach to hide.

### 2e. Sender-data and historical reads (RI1)

- **Application frames:** `processMessage` on the immutable state returns `senderLeafIndex` (`processMessages.d.ts:24`). Check lapse against it, then adopt or discard.
  - Discarding costs nothing durable, because the live state is unchanged. The returned `consumed` secrets must **not** be zeroed on discard, because the old state still references them.
  - This removes RI1, the `senderDataSecret` reads and the `historicalReceiverData` reads in `decrypt` and `decryptStaged`. The cost is decrypting the body before the lapse check.
  - The current code reads the sender before opening deliberately: a frame that fails to open has "cost nothing" (`group-handle.ts:1730-1731`). A functional discard should keep that property (*unverified*: the whole §2e substitution is untested).
- **`readCommitHeader`** (`group-handle.ts:2217-2280`) needs the committer without applying.
  - A `'reject'` callback does receive `senderLeafIndex` (`incomingMessageAction.d.ts:6-9`), but it runs full verification, including the async auth service.
  - Coverage is partial. Keep `sender-data.ts`, isolated, until upstream exports `decryptSenderData`. Upstream asks are out of scope here.

### 2f. `structuredClone` and dry-runs

- **Clone (W9):** replace `structuredClone(state)` with an engine round trip (`engine.clone(payload)`), which is the encode/decode pair.
- **Two-pass `processMessage`** (`group-handle.ts:2363-2394`) and `#externalCommitAuthenticates` (`:2106-2134`): these stay, behind the engine module, as `engine.dryRun(message)`.
  - ts-mls needs them because its callback is synchronous.
  - mls-rs's `Group` is `Clone`, per the prior doc §2, so it supports the same pattern.
- **B4c:** clone usage moves into `mls-rpc` along with the registry.

### 2g. Full `ClientState` codec

- Covered by exported `clientStateEncoder`/`Decoder` (`index.d.ts:2`).
- Keep the canonical re-encode check (`codec.ts:70-77`) inside the engine module.
- Move `handshakeReservation` (W5) out of the engine object into the envelope's kumiai section (§5).

### 2h. What B4c makes unnecessary

**None of the reaches.** Kubun already holds the per-group lock B4c ports, and still merges, advances and reserves.

What B4c does change:

- It **relocates** Kubun's `handle.state.*` reads (`group-handle-registry.ts:140-176`) and the merge calls into `@kumiai/mls-rpc`.
- Ported verbatim, that **spreads** engine reach into a second kumiai package.

**Recommendation:**

1. Before or inside B4c, add `GroupHandle` accessors: `senderGeneration()`, `receiveGenerations()`, `receiveUnusedGenerations()`, `canSend()` and `ownLeafIndex`.
2. Port the registry against those accessors, so `mls-rpc` never reads `ClientState`.

## 3. Public type leak

**Method.** A TypeScript-checker walk of each package's `lib/index.d.ts` exports, following kumiai-local aliases two levels deep. The script is `(session scratch script `leak.cjs`, not kept)` and its output is `(session scratch script `leak.txt`, not kept)`.

**Packages:**

- Every package exports only `"."`, so there are no subpath leaks.
- **@kumiai/mls:** 144 of 361 exports touch ts-mls.
- **mls-rpc:** 20 of 43, all through `GroupHandle`, `HandleAccess` or `MLSEncryptorRegistry`.
- **mls-hub:** 10 of 27, through `KeyPackageBundle`, `GroupOptions` and `ProcessWelcomeParams`.
- **rpc:** 0 of 162. rpc is already engine-free, which matches its role as the port seam.

### Root declarations (the 144 collapse to these)

| Root | Location | ts-mls types | Replacement |
|---|---|---|---|
| Direct re-exports | `index.ts:2-10` | `Capabilities`, `GroupContextExtension`, `IncomingMessageCallback`, `KeyPackage`, `Proposal`, `ProposalWithSender`; values `defaultCapabilities`, `defaultProposalTypes`, `makeCustomExtension` | Delete. Kubun needs three (§4). Replace them with a kumiai `CommitPolicy` callback type over a kumiai `IncomingChange` union (`{kind:'commit'\|'proposal', sender, proposals: KumiaiProposal[]}`) and a kumiai `ProposalKind` enum |
| `ClientState`, `decodeClientState`, `encodeClientState`, `sanitizeRatchetTree` | `index.ts:42-47`, `codec.ts:13` | `ClientState`, `RatchetTree` | Make internal. Export an opaque branded `EngineState` (bytes) plus header accessors (`readStateHeader(bytes) -> {epoch, treeHash, groupID, engine}`) for Kubun's `commit-adoption.ts:337` |
| `GroupHandle` members | `lib/group-handle.d.ts:72,82,101-109,152-153,178-184` | `state: ClientState`, `context: MlsContext`, `commitPolicy: IncomingMessageCallback`, `proposals: ProposalWithSender[]`, `processMessage(message: Uint8Array \| MlsFramedMessage)` | Remove `state` and `context` getters and replace them with narrow accessors (§2h). `processMessage` takes `Uint8Array` only. `GroupHandleParams` / `GroupHandle.create` and `restoreGroup` (`RestoreGroupParams.state`, `group-create.ts:222-223`) take `EngineState` |
| `GroupOptions` | `types.ts:17-50` | `cryptoProvider: CryptoProvider`, `extensions: GroupContextExtension[]`, `capabilities: Capabilities`, `commitPolicy` | A kumiai `GroupExtension {type: number; data: Uint8Array}`, a kumiai `LeafCapabilities`, and ciphersuite by name only. `cryptoProvider` becomes an engine-adapter option |
| `KeyPackageBundle`, `encode`/`decodeKeyPackage`, `encode`/`decodePrivateKeyPackage` | `types.ts:80-85`, `index.ts:267-270` | `KeyPackage`, `PrivateKeyPackage` | Branded bytes, `{publicPackage: KeyPackageBytes; privatePackage: PrivateKeyPackageBytes}`. These are RFC wire bytes for the public part and engine-private bytes for the private part |
| `ProcessWelcomeParams.welcome`, `welcomeKeyPackageRefs` | `group-welcome.ts:58`, `index.ts:414` | `Welcome` | `Uint8Array` only. `ratchetTree?: unknown` (`:60`) is already opaque, but see the wire leak below |
| Credential helpers | `didFromCredential`, `makeMLSCredential`, `DIDAuthenticationDependencies`, `createDIDAuthenticationService` (`index.ts:26-35,54,147`) | `Credential`, `AuthenticationService` | Make `createDIDAuthenticationService` internal to the engine module. `makeMLSCredential` and `didFromCredential` take or return kumiai `MLSCredentialIdentity` bytes |
| `createNobleCryptoProvider`, `nobleCryptoProvider` | `index.ts:61,63` | `CryptoProvider` | Engine-adapter option, not core API |
| `KUMIAI_KEY_RETENTION_CONFIG` | `index.ts:166` | `KeyRetentionConfig` | A kumiai `{retainGenerations, retainEpochs, maxForwardSteps}` |
| Extension builders | `buildGroupAnchorExtension`, `buildCurrentGroupAnchorExtension`, `buildLedgerHeadExtension`, `read*Extension`, `controlCapabilities`, `CommitPolicyContext` | `GroupContextExtension`, `Capabilities` | A kumiai `GroupExtension` |
| Policy | `defaultCommitPolicy` (`index.ts:315`), `CommitRejectedError.proposals` | `IncomingMessageAction`, `ProposalWithSender` | A kumiai `'accept' \| 'reject'` plus a kumiai proposal view |
| `mergeReceiveSecretTree`, `MergeReceiveSecretTreeParams` | `index.ts:410-411` | `SecretTree` | Delete from the public API (§2a) |
| `historySize`, `attestedTreeTime` | `index.ts:259,285` | `ClientState['ratchetTree']` | A kumiai `TreeView` (index → leaf credential, key, lifetime) |
| `DeserializedGroupState.state` | `group-state.ts:19-23` | `ClientState` | `EngineState` |

**Leaks the type walk cannot show:**

1. **Kubun puts a ts-mls `RatchetTree` JavaScript object on the wire.** `manager.ts:1060,1427` take `newGroup.state.ratchetTree`. `invite-payload.ts:51,55-57` serialises it with `JSON.stringify(payload, replacer)`. It comes back through `processWelcome({ratchetTree: unknown})`.
   - This is engine-specific JSON, not the RFC `ratchet_tree` encoding.
   - ts-mls exports no `ratchetTreeEncoder` (absent from `index.d.ts`).
   - Public-API alternatives are `CreateCommitOptions.ratchetTreeExtension` (`createCommit.d.ts:30`; already a `commitWithEntries` parameter, `group-commit.ts:278`), which puts the tree in the Welcome, or a GroupInfo with the tree (`createGroupInfoWithExternalPubAndRatchetTree`, `index.d.ts:8`).
2. **Callback arguments.** `commitPolicy` receives ts-mls `ProposalWithSender` objects, and Kubun inspects `'remove' in proposal` (`group-peer-manager.ts:2265-2270`, `group-mls.ts:135-140`).
3. **`processMessage` accepts a pre-decoded ts-mls framed message**, marked "legacy" (`group-handle.ts:2286-2288`).

## 4. Kubun usage

**Counts** (`main` at `db4441f8`; namespace, dynamic `import('ts-mls')` and re-export forms checked for `ts-mls`, none found):

- Files importing `ts-mls` directly: **9, all tests or fixtures, 0 src.** They are in `plugin-p2p/test` (8, including `support/pending-group-crypto-fixture.ts`) and `test-p2p-integration/test/admit-join-request.test.ts`.
- `package.json` lists `ts-mls` for `plugin-p2p:114` and `test-p2p-integration:89`.
- **Symbols used directly** (file counts):

  | Symbol | Files |
  |---|---|
  | `encode` | 4 |
  | `mlsMessageEncoder` | 4 |
  | `createProposal` | 3 |
  | `decode` | 2 |
  | `mlsMessageDecoder` | 2 |
  | `wireformats` | 2 |
  | `createApplicationMessage` | 1 |
  | `createCommit` | 1 |
  | `defaultProposalTypes` | 1 |
  | `generateKeyPackageWithKey` | 1 |
  | `protocolVersions` | 1 |
  | `joinGroupExternal` | 1 |
  | `nodeTypes` | 1 |
  | `defaultCredentialTypes` | 1 |
  | `isDefaultCredential` | 1 |

  These tests forge frames against `handle.state` and break if `state` becomes opaque. They do not break from the re-export removal alone.
- Files importing `@kumiai/mls`: **197 (37 src, 160 test).** Also, 129 files import `@kumiai/mls-rpc`, `@kumiai/mls-hub` or `@kumiai/rpc`.
- **Most-used `@kumiai/mls` symbols** (files, all):

  | Symbol | Files |
  |---|---|
  | `controlCapabilities` | 117 |
  | `createKeyPackageBundle` | 117 |
  | `ROLE_ENTRY_TYPE` | 36 |
  | `GroupHandle` | 34 |
  | `GroupAnchor` | 23 |
  | `commitInvite` | 22 |
  | `createInvite` | 22 |
  | `readGroupAnchor` | 20 |
  | `serializeGroupState` | 20 |
  | `createGroup` | 19 |

  The full list (90 names) is in `(session scratch script `kubun-kmls.txt`, not kept)`. Counts come from static `import {…} from` only; names pulled through `await import('@kumiai/mls')` (for example `serializeGroupState` in `plugin-p2p/test/own-agents-renewal.test.ts:1108,1484`) are undercounted.

### Break sets

**(a) Re-exports removed.**

- **Src, 2 files:**
  - `group-anchor.ts:1,22` (`GroupContextExtension`);
  - `group-mls.ts:8,10,135-140` (`defaultProposalTypes`, `IncomingMessageCallback`).
- **Tests, 4 more:** `defaultProposalTypes` in `commit-ingest-rejects-proposals`, `group-anchor`, `own-agents-leave` and `sender-ratchet-restore`; `ProposalWithSender` and `GroupContextExtension` in `group-anchor.test.ts`.
- `KeyPackage`, `Proposal`, `Capabilities`, `defaultCapabilities` and `makeCustomExtension` have **0** Kubun uses.

**(b) `GroupHandle.state` made opaque.**

- **Src, 5 files** (4 through `GroupHandle.state`; `commit-adoption.ts` breaks through `decodeClientState` instead and is also counted in (c)):
  - `group-handle-registry.ts:140-176` (secretTree, privatePath, groupActiveState, unappliedProposals);
  - `group-peer-manager.ts:2265-2269`;
  - `group-mls.ts:238`;
  - `manager.ts:1060,1427` (ratchetTree onto the wire);
  - `commit-adoption.ts:337-344` (`decodeClientState`, then `groupContext`).
- **Tests:** 18 files read `state.<field>`, 15 of them `state.ratchetTree`.
- B4c absorbs the registry part if the accessors from §2h land first.

**(c) Shape changes.**

- `SerializedGroupState`: 8 files (3 src: `commit-adoption.ts`, `group-handle-registry.ts`, `mls-state.ts`).
- `KeyPackageBundle`: 6 files (5 src: `context/join.ts`, `invite-payload.ts`, `join-request-identity.ts`, `manager.ts`, `own-agents.ts`), with 21 `publicPackage`/`privatePackage` lines in src.
- `decodeClientState`: 4 files (1 src). `encodeClientState`: 2 test files. `mergeReceiveState`: 1 src. `deserializeGroupState`: 1 test. `KUMIAI_KEY_RETENTION_CONFIG`: 1 test.
- If the §5 envelope keeps the `SerializedGroupState` field names and puts the envelope inside `mlsState`, (c) shrinks to the files that decode `mlsState` themselves: `commit-adoption.ts:337` plus the 3 test files.

## 5. Persisted state today and envelope options

### Today

**`SerializedGroupState`** (`group-state.ts:11-17`):

```
{ mlsState: Uint8Array, credential: string /*JSON MemberCredential*/, epoch: number, ledgerEntries: string /*JSON token array*/ }
```

- **Written by** `serializeGroupState` (`:44-52`).
- **`mlsState` uses codec v3** (`codec.ts:17-25,86-113`), big-endian:
  - `u8 version = 3`;
  - `u8 flags` (0 or 1);
  - if `flags = 1`: `u64 reservation.epoch`, `u32 reservation.generation`, `u8 consumed`;
  - `u32 bodyLength` (at most 64,000,000);
  - `body` = ts-mls `clientStateEncoder` TLS bytes.
- **Decode** (`:27-84`):
  - Any version other than 3 throws.
  - A malformed buffer returns `undefined`.
  - It rejects pending Add or Update proposals and enforces the canonical re-encode.
- **Restoring** refolds control state (roster, registry) from `ledgerEntries` (`group-state.ts:74-99`). Roster and registry are **not** persisted.

**`GroupStateStore` port (B4b)** (`mls-rpc/src/group-state-store.ts:1-74`):

- `StoredGroupState = {serialized, stateVersion, senderGenerationHWM}`, or a tombstone.
- Saves are CAS on `{epoch, stateVersion}`.
- `reserveSenderGenerations` can store `senderState.mlsState` in place without moving the version (`:30-44`). This is a **second bare-blob entry point**.
- The `rpc-conformance` suite treats `mlsState` as opaque bytes (`rpc-conformance/src/group-state-store.ts:52,95,297-312`), so an envelope inside `mlsState` is invisible to the port.
- **Kubun row** (`plugin-p2p/src/groups/mls-state.ts:8-36`): `mls_state`, `credential`, `epoch`, `ledger_entries`, `state_version`, plus `sender_generation_hwm` and `is_deleted`.

**Kumiai-owned data and where it lives:**

| Data | Where it lives |
|---|---|
| `credential` | column |
| `ledgerEntries` | column |
| `epoch` | column (duplicates `groupContext.epoch`) |
| `stateVersion` | port column |
| `senderGenerationHWM` | port column |
| `handshakeReservation` | **inside** the engine blob, as the v3 header flags. It is kumiai-owned |

### Envelope options

**E1: envelope inside `mlsState` (codec v4). Recommended as the minimum.**

```
u8  envelopeVersion = 4
u16 engineID            (1 = ts-mls)
u16 engineFormat        (ts-mls ClientState encoding generation; 2 = ts-mls 2.0.x)
kumiai section (TLS-style, length-prefixed):
  u64 epoch; opaque groupID<V>; opaque treeHash<V>
  optional reservation {u64 epoch; u32 generation; u8 consumed}
  (room for: own leaf index, sender generation, ...)
opaque enginePayload<V>   (ts-mls clientStateEncoder bytes today)
```

- **Pros:**
  - No port change and no Kubun column change.
  - v3 to v4 is a lossless rewrap: the payload is identical, so there is **no state reset**.
  - The header gives Kubun's `commit-adoption.ts:337` its epoch and treeHash without an engine decode.
  - `mergeReceiveState` and `senderState.mlsState` both parse one format.
- **Cons:** `credential` and `ledgerEntries` stay as JSON columns outside the envelope, so kumiai-owned data has two homes.

**E2: structured fields.**

- Add `engine: {id, format}` and a `kumiai` record to `SerializedGroupState`. `mlsState` then becomes the pure engine payload.
- This changes the `GroupStateStore` port and the Kubun schema: a new column and a migration. It breaks structural implementers (only Kubun's adapter today).

**E3: one envelope blob.**

- `SerializedGroupState` becomes `{state: EnvelopeBytes, epoch}`, with the credential, ledger tokens, reservation and engine payload all inside.
- The cleanest result, but the largest Kubun change.
- The ledger tokens are already rewritten on every save, so there is no new write cost.

**Rules for any option:**

- The engine payload is decoded only by the engine module.
- `serializeGroupState`, `restoreGroupState`, `mergeReceiveState` and the sender-state snapshot go through the envelope.
- The unsupported-version and unknown-engine errors stay distinguishable from a malformed row. `codec.ts:29-32` already does this for the version.

## 6. Standards mapping

ts-mls evidence below is a negative grep of `node_modules/ts-mls/dist/src` for `self_remove`, `selfRemove`, `safe_aad`, `app_data`, `component`, `last_resort` and `0x000a`. The only hits are `res.selfRemoved` (an internal flag) and `external_senders`.

- ts-mls default proposal types are 1-7 only (`defaultProposalType.d.ts`).
- Default extension types are 1-5 (`defaultExtensionType.d.ts`).

Draft-ietf-mls-extensions section numbers and codepoints are **not verifiable locally**. Where `docs/reference/reserved-namespaces.md:104-121` covers them they are cited. Everything else marked "recall" is unverified.

| kumiai addition | Current mechanism | Standard mapping | ts-mls 2.0.0 support |
|---|---|---|---|
| Genesis anchor | GroupContext extension `0xf100`, JSON `{creatorDID, version, controller?, leafLifetime?, trustedGrantLifetime?, app?}` (`anchor.ts:11,38-57,121`) | RFC 9420 private-use extension range `0xF000-0xFFFF` (recall: §17.3). Conformant today. Draft: an app component in `app_data_dictionary` (recall) | Custom extension: yes (`makeCustomExtension`, `index.d.ts:36`). `app_data_dictionary`: no |
| Ledger head | GroupContext extension `0xf101` (`anchor.ts:18`), advanced by a `group_context_extensions` proposal in each enacting commit (`group-commit.ts:405-408`) | Draft `AppDataUpdate` proposal plus `app_data_dictionary` component (recall). Under RFC 9420 alone: a GCE proposal (current) or a private-use custom proposal | GCE: yes. Custom proposal: yes. `ProposalCustom {proposalType, proposalData}` (`index.d.ts:1`, `proposal.d.ts:90-93`) is gated by leaf `capabilities.proposals` (`clientState.js:632-634`, `validationTreeContext.js:119-123`) and reaches the commit callback. Any custom type forces an UpdatePath (`clientState.js:375-379`). `AppDataUpdate`: no |
| Reserved slot | `0xf102`, advertised but empty (`anchor.ts:27`; `policy.ts:99-118` admits only an empty install) | Same as the anchor | Yes (custom extension) |
| Commit control envelope | Commit `authenticated_data` = JSON `{v:1, entries?, app?}` (`envelope.ts`; `group-commit.ts:494`) | Draft SafeAAD (component-tagged AAD items, recall), or carry the entry IDs in a custom or `AppDataUpdate` proposal | Raw `authenticatedData` only (`CreateCommitOptions.authenticatedData`, `createCommit.d.ts:32`). SafeAAD: no |
| App-frame AAD | `[u8 1][u8 intent][topicID utf8]` (`rpc/src/app-aad.ts:6-30`), checked before open (`group-handle.ts:1723-1727`) | Draft SafeAAD (recall) | Raw bytes only (`createMessage.d.ts:48`) |
| DID credential | Basic credential, `identity` = JSON `{v:1, id, longForm?, controller?}` (`credential.ts:44-49,83-97`; `group-credential.ts:29-45`) | RFC 9420 basic credential: the identity is application-defined, so this is conformant. An alternative is a private-use custom credential type | Basic: yes. Custom: types exported (`CredentialCustom`, `index.d.ts:74`; `credential.d.ts:19-22`). `createCustomCredential` is not exported, but it only builds a plain object |
| Controller and roster data | Controller binding inside the credential JSON. Roster and device registry folded from signed ledger tokens (`kumiai.*` types, `reserved-namespaces.md:10-21`), carried out of band and in invites | Application layer. No MLS equivalent. A draft component could carry the ledger head, as the head extension does now | n/a |
| Last-resort key packages | KeyPackage extension `0x000A` (`group-credential.ts:167,228-232`) | draft-ietf-mls-extensions `last_resort_key_package`: -05 extension `0x000A`; -08 MLS Component `0x00000004` in `app_data_dictionary` (`reserved-namespaces.md:104-121`) | Custom extension bytes only. No last-resort semantics in ts-mls (negative grep) |
| Self-remove | Standard Remove proposal of the sender's own leaf (`group-handle.ts:1433-1460`), committed by another member (`group-lifecycle.ts:188-220`). Recognised by `removed === senderLeafIndex` | Draft `SelfRemove` proposal, which allows a commit without a path and is by-reference (recall; codepoint unverified) | No. Emulating it as `ProposalCustom` would *require* a path (`clientState.js:375-379`), losing the draft's main property |
| Exporter labels | `kumiai/recovery/v1`, `kumiai/ledger-entries/v1`, `kumiai.rejoin-confirm` through MLS-Exporter (`reserved-namespaces.md:40-56`) | RFC 9420 exporter (recall: §8.5). Draft "safe exporter" with component-scoped labels (recall) | `mlsExporter` only (`index.d.ts:58`) |
| Recovery | HPKE-sealed GroupInfo, ledger and verdict with `kumiai/mls/*` domain separators (`reserved-namespaces.md:58-72`). Rejoin by external commit (`joinGroupExternal`) | Application layer plus standard external commit | `joinGroupExternal`: yes (`index.d.ts:8`) |
| Required capabilities | Leaves advertise `0xf100`-`0xf102` (`anchor.ts:148-155`; `group-context.ts:191-200`). The `required_capabilities` extension is **not** set (negative grep of `packages/mls/src`) | RFC 9420 `required_capabilities` could enforce support at Add time | Yes (`validation.js:38`) |
| Grease | `greaseExtensions({probabilityPerGreaseValue: 0.1})` (`group-credential.ts:226-229`) | RFC 9420 GREASE | Yes (`index.d.ts:49`) |
| Handshake reservation, sender HWM | Local persistence only | none (not on the wire) | n/a |

**Summary.** Everything kumiai puts on the wire is RFC 9420-conformant today: private-use extensions, a basic credential, opaque AAD and a standard Remove. Moving to draft-extensions mechanisms (components, `AppDataUpdate`, SafeAAD, `SelfRemove`) has **no ts-mls 2.0.0 support**. It would need either upstream work (excluded by the brief) or kumiai-side emulation through custom proposals and extensions, with semantic gaps (path required). The draft is also a moving target, as the -05 to -08 last-resort move shows.

## 7. Risks and open questions, ranked

1. **The invite path carries engine-specific data on the wire.** Kubun JSON-serialises a ts-mls `RatchetTree` object into invite payloads (`manager.ts:1060,1427`; `invite-payload.ts:51-57`). No engine boundary holds while this does. The fix (a ratchet-tree extension in the Welcome, or a GroupInfo with the tree) changes the wire and needs a dual-read period. *Open:* do any invites persist across releases?
2. **The merge, advance and reservation have no engine-neutral form.** The envelope alone does not make mls-rs feasible. Of the alternatives, the replay journal (§2a-ii) and `newStateOnReject` (§2b) use only the public API but are **untested**. *Open:* which concurrent same-epoch writers actually occur in Kubun production (staged opens, lease snapshots, other processes)? That decides whether replay is cheap enough.
3. **B4c sequencing.** A verbatim B4c port moves `handle.state.secretTree`, `privatePath`, `groupActiveState` and `unappliedProposals` reads into `@kumiai/mls-rpc` (Kubun `group-handle-registry.ts:140-176`). *Decide:* add `GroupHandle` accessors before B4c, or accept a follow-up.
4. **Auth timing in the renewal rewrite.** Replacing the W7 doctored `commitState` with `leafNodePatch` changes which tree the auth service and policy see. The 2.0.0 move showed this is where defects live. The rewrite needs mutation-checked tests for retain versus admit on the committer's own leaf.
5. **Functional-state reliance.** Two-pass `processMessage`, discard-to-dry-run and `structuredClone` assume immutable plain-data state. mls-rs has `Clone` (prior doc), but its semantics for a discarded processed message differ. Isolate all of them behind `engine.dryRun` and `engine.clone`.
6. **Band and breaking surface.** Removing the re-exports, making `GroupHandle.state` opaque and branding `KeyPackageBundle` are breaking changes: Kubun break sets (a) 6 files, (b) 5 src (one overlapping (c)) plus 18 test, (c) up to 8. They need a band move or a deprecation window. *Open:* fold them into the 0.14 band the ts-mls 2.0.0 move already takes?
7. **Envelope rollout.** v3 to v4 is lossless, but three readers must switch together: `decodeClientState`, `mergeReceiveState` and the `senderState` snapshot. Kubun's `commit-adoption.ts:337` decodes the blob itself. *Decide:* E1 now, and E2 or E3 only with a Kubun schema change.
8. **Sender-data stays.** `sender-data.ts` remains for `readCommitHeader`, because nothing exported covers it cheaply. It is a frozen RFC reimplementation and should be pinned by RFC test vectors.
9. **Draft drift.** Mapping to draft-ietf-mls-extensions now locks kumiai to a version ts-mls does not implement. Recommendation: document the mapping and keep the private-use codepoints until an engine supports the components.

### Unverified items (labelled)

- `leafNodePatch` auth behaviour.
- `newStateOnReject` as a reservation substitute.
- Replay-journal correctness.
- Every draft-ietf-mls-extensions codepoint and section number not quoted from `reserved-namespaces.md`.
- Kubun lease sizes.
- The §2e functional-discard substitution for RI1.
- The W2 claim that N empty encrypts equal the ratchet advance.
- mls-rs API names (`export_secret`, `Clone`), taken from recall or the prior doc.

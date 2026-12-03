# Should kumiai swap ts-mls for a Rust MLS engine (mls-rs or openmls)?

> Research snapshot, 2026-12-02. `/private/tmp/...` paths name throwaway working copies (library clones, benchmark install) that no longer exist. The benchmark scripts were throwaway and are not kept. Full result tables are in `2026-12-02-ciphersuite-performance-tables.md`.


Date: 2026-12-02. Read-only evaluation.

Sources:

- mls-rs `0.58.0` (tag dated 2026-11-18): shallow clone at `/private/tmp/claude-501/rust-mls-eval/mls-rs`.
- openmls `v0.9.2` (2026-10-22): shallow clone at `/private/tmp/claude-501/rust-mls-eval/openmls`.
- ts-mls `2.0.0`: `/private/tmp/claude-501/tsmls-eval/repo`.
- kumiai `main` at `b51db03a`, still pinned to ts-mls `2.0.0-rc.13`. The `feat/ts-mls-2.0.0` branch has the 2.0.0 move.
- Kubun and kokuin in the sibling repositories.

## Verdict

**Stay on ts-mls.** Do not start an engine migration now.

If a Rust engine is ever needed (for an audit requirement, native performance, or ts-mls stalling), **mls-rs is the candidate, not openmls**:

- openmls has no ReInit.
- openmls broke its storage format between 0.8 and 0.9.
- openmls has no public way to clone a group.

ts-mls is not technically superior. The reason to stay is that kumiai is built on *open, functional engine state*. kumiai edits ts-mls `ClientState` directly in roughly a dozen places, and neither Rust library exposes that state. A swap is therefore not a port. It means redesigning kumiai's concurrency, reservation and recovery model, then carrying three native binding targets.

The one thing the swap would solve is a durable state format across library versions. That is only partly solved even in mls-rs.

## 1. What kumiai actually takes from the engine

`ts-mls` is imported only by `packages/mls/src`: 30 files, 15,154 LOC in total. `mls-rpc` imports it only in tests.

The API used:

- **Group operations:** `createGroup`, `createCommit`, `createProposal`, `processMessage`, `joinGroup`, `joinGroupExternal`, `createApplicationMessage`, `createGroupInfoWithExternalPubAndRatchetTree`, `mlsExporter`, `generateKeyPackageWithKey`, `makeKeyPackageRef`.
- **Codecs:** `clientStateEncoder`/`Decoder`, `keyPackage*`, `privateKeyPackage*`, `mlsMessage*`, `encode`/`decode`.
- **Hooks:**
  - `AuthenticationService`. In 2.0.0 this is `validateCredentialBatch(batches)` with `oldCredential`, at `src/authenticationService.ts:4-17`.
  - `IncomingMessageCallback`, which returns accept or reject.
  - `CryptoProvider`/`CiphersuiteImpl`, supplied by kumiai as a pure-noble provider for Hermes (`crypto.ts:1-11`).
- **Configuration:** `KeyRetentionConfig`, lifetime, padding, capabilities, custom extensions, grease.

The hard dependency is **direct manipulation of `ClientState`**. These are counts of field accesses in `packages/mls/src`:

| Reach | Where | Purpose |
|---|---|---|
| `secretTree` (16) | `secret-tree.ts:24-63`, `group-state.ts:57-68` (`mergeReceiveState`) | Fold a volatile copy's receive ratchets into the durable row (Kubun CAS model) |
| own-ratchet advance | `secret-tree.ts:66-107`, `group-handle.ts:1520-1640` | Handshake-generation reservation (`handshakeReservation`, codec flag). It even builds a throwaway Remove proposal to derive a leaf, because ts-mls does not export leaf derivation (`group-handle.ts:1622-1632`). |
| `historicalReceiverData` | `group-lifecycle.ts:339-340` | Patches the archived ratchet tree after a renewal commit |
| `keySchedule.exporterSecret` | `group-handle.ts:1415` | Exporter derivation |
| `ratchetTree` (48), `privatePath` (18), `unappliedProposals` (8), `groupActiveState` (5) | throughout | Roster folds, lifecycle proofs, stale-leaf detection, pending-proposal guards |
| `structuredClone(state)` | `group-handle.ts:793-817` (`clone`) | Dry-runs, for example `#externalCommitAuthenticates` (`group-handle.ts:2101-2115`), which runs `processMessage` with a `'reject'` callback on the immutable state |
| sender-data decrypt | `sender-data.ts` (RFC 9420 §6.3.2 reimplemented) | Committer identity before open |
| full-state codec | `codec.ts` | Encodes the whole `ClientState` and re-encode-checks it as canonical |

`@kumiai/mls` re-exports ts-mls types and values (`index.ts:9-10`). `mls-rpc/src/recovery.ts:38` types against `ClientState['ratchetTree']`. Kubun has 195 source files importing `@kumiai/mls`, and 9 Kubun test files import `ts-mls` directly.

## 2. Feature parity

| kumiai need | mls-rs 0.58 | openmls 0.9.2 |
|---|---|---|
| Custom async credential check against external state | `IdentityProvider::validate_member(identity, timestamp, MemberValidationContext)`, async under `--cfg mls_build_async` (`mls-rs-core/src/identity/provider.rs:38-98`). Typed error: `type Error: IntoAnyError` is wrapped in `MlsError::IdentityProviderError(AnyError)` (`client.rs:44`). `AnyError::inner_dyn_error()` exposes the source (`mls-rs-core/src/error.rs:31-32`), and a downcast is possible in Rust only. | No hook. The app validates `StagedCommit::credentials_to_verify()` (`staged_commit.rs:943`; book `credential_validation.md`) between `process_message` and `merge_staged_commit`, and must do the same itself on Welcome/tree join. Typed errors are the app's own. |
| retain/admit by `oldCredential` | Not given to `validate_member`. It would move to `MlsRules::filter_proposals(direction, source, current_roster, context, proposals)` (`mls_rules.rs:142-170`), which sees the roster and can map each Update or path leaf to its predecessor. `valid_successor` covers only external-commit replacement (`provider.rs:90`). | Manual: look up the sender's leaf in the current tree before merging. |
| Veto commits and proposals | `filter_proposals` returns an error or a modified bundle. It can be async. | The app inspects the `StagedCommit` and drops it (book `discarding_commits.md`). |
| External join | `Client::commit_external` (`client.rs:683`) | `MlsGroup::join_by_external_commit` (`creation.rs:93`) |
| Self-leave (kumiai sends a standard Remove of its own leaf, `group-handle.ts:1629`) | `propose_remove` (`group/mod.rs:1086`). There is also draft `propose_self_remove` (`:1112`). | `leave_group` (`membership.rs:263`). There is also draft `leave_group_via_self_remove` (`:312`). |
| AAD read before open | `PrivateMessage` has `pub authenticated_data` (`framing.rs:296-306`), but `MlsMessage::description()` omits it for ciphertext (`framing.rs:384-388`). kumiai already parses AAD from wire bytes itself (`readMessageAAD`), so this works for either engine. | `PrivateMessageIn::aad()` (`framing/private_message_in.rs:65`) |
| Dry-run or clone state | `Group<C>` derives `Clone` (`group/mod.rs:259-260`) | `MlsGroup` derives `Clone` only under `test-utils` (`mls_group/mod.rs:244`). The workaround is to copy the storage provider. |
| Secret-tree merge, own-ratchet advance, reservation | No. `secret_tree` is `pub(crate)`. | No. |
| Retained generations | Fixed `MAX_RATCHET_BACK_HISTORY = 1024` (`secret_tree.rs:21`), behind the `out_of_order` feature. Past epochs are kept as storage `EpochRecord`s (in-memory `max_epoch_retention`). | `SenderRatchetConfiguration { out_of_order_tolerance, maximum_forward_distance }` (`tree/sender_ratchet.rs:36`), plus `max_past_epochs` |
| Key-package lifetime | `key_package_lifetime(Duration)`, default 365 days (`client_builder.rs:305,827`) | Configurable |
| Custom proposal policy | `MlsRules` plus `custom_proposal` feature | Custom proposals (book `custom_proposals.md`) |
| Ciphersuite (kumiai uses 1, X25519/AES128GCM/Ed25519, `group-context.ts:22`) | OpenSSL, AWS-LC, RustCrypto, CryptoKit: yes. WebCrypto: 2/5/7 only, experimental (README table). | RustCrypto and libcrux: yes |

## 3. ReInit (RFC 9420 §11.2)

**mls-rs** implements ReInit fully:

- `Group::propose_reinit` (`group/mod.rs:1188`) and `CommitBuilder::reinit` (`commit.rs:255`).
- After applying the commit, the old group goes to `pending_reinit`, and `CommitEffect::ReInit` is reported (`commit.rs:857-884`).
- `Group::get_reinit_client(new_signer?, new_identity?)` consumes the old group (`resumption.rs:116-160`). The new group is created with `ReinitClient::commit(new_key_packages, …)` or joined with `ReinitClient::join(welcome, …)` (`resumption.rs:212-245`).

What carries over:

- A resumption PSK (`usage = Reinit`, old group id plus epoch), injected into the new key schedule (`resumption.rs:161-170`).
- The same membership. `commit` "will fail if the number of members … is not the same as the prior group roster" (`resumption.rs:205-210`), checked against the old roster.

What changes:

- `group_id`, ciphersuite, protocol version and extensions take whatever the proposal sets.
- The epoch restarts. A new group's Welcome must be epoch 1 (`resumption.rs:248-250`).
- Every member needs fresh key packages.

mls-rs also covers ReInit in the interop harness (`test_harness_integration/configs/*reinit*`).

**openmls has no ReInit.**

- `Proposal::ReInit` exists only as a type. The constructor is `pub(crate)` (`messages/proposals.rs:339`).
- The proposal store ignores it: `// TODO #751: Only keep one ReInit` (`proposal_store.rs:608-610`).
- Its interop client returns `Status::unimplemented("Re-init is not implemented")` and `todo!()` for every reinit/branch call (`interop_client/src/main.rs:924-1445`).

**ts-mls already has ReInit:** `reinitGroup`, `reinitCreateNewGroup`, `joinGroupFromReinit`, `branchGroup` (`src/resumption.ts:24-270`, exported from `index.ts:90-92`). kumiai already handles `suspendedPendingReinit` (`group-handle.ts:269,1587`). It is interop-tested against MLS++ ("ReInit with changed ciphersuite, group ID, or extensions", `interop/README.md`).

ReInit is therefore not a differentiator. It also does not fix a persisted-state reset. ReInit is a *wire-level* group rebirth that all members must take part in, while a state reset is a *local* storage-format break. ReInit could carry a group across a ciphersuite or protocol upgrade. It cannot read a row the new library refuses to decode.

## 4. Storage and upgrades

**kumiai today:** one opaque blob per group (`SerializedGroupState { mlsState, credential, epoch, ledgerEntries }`, `group-state.ts:1-10`), written by the host with CAS. `codec.ts` wraps the ts-mls `ClientState` TLS encoding with a version byte (v2 on main, v3 on `feat/ts-mls-2.0.0`) and refuses any other version.

The ts-mls 2.0.0 move forced a reset because ts-mls changed its state layout and has no migration. See `docs/agents/plans/completed/` for the ts-mls 2.0.0 summary (decision: saved state reset).

**mls-rs** fits kumiai's model most closely:

- `GroupStateStorage` stores `state(group_id) -> blob`, plus per-epoch `EpochRecord`s and `max_epoch_id`. The `write(state, inserts, updates)` call is documented as a single atomic transaction (`mls-rs-core/src/group/group_state.rs:66-110`). It maps onto one blob plus a prior-epoch side table, and its async form fits a CAS host store. Note that mls-rs then holds the authoritative state, and kumiai's `mergeReceiveState` has no equivalent.
- The snapshot is MLS-codec encoded with a `version: u16` (`group/snapshot.rs:38-42`). A `LegacyPendingCommit` variant (`snapshot.rs:36,59,281`) shows the project has kept old pending-commit encodings readable, which is better than ts-mls. Pre-1.0 releases still break the API often: 0.54 through 0.58 shipped in 8 months. There is no written state-compatibility promise.
- Key packages and PSKs live in separate traits (`KeyPackageStorage`, `PreSharedKeyStorage`).

**openmls** is a poor fit:

- `StorageProvider<const VERSION: u16>` has about 75 fine-grained sync methods (`traits/src/storage.rs:8,29`). There is no blob. A blob model means running a memory provider per operation and then calling `MemoryStorage::serialize`/`deserialize` (`memory_storage/src/lib.rs:34,57`, `persistence` feature).
- Its upgrade record is worse than ts-mls's. 0.9.0 requires a self-describing serde format, and moving from 0.7.4 or 0.8.1 needs side-by-side old and new crates with `migration-export`/`migration-import` (book `migration.md`).
- #2034 fixed changed serde tags that had caused "incorrect deserializations" (CHANGELOG:51).
- openmls treats storage as trusted and does not re-validate on read (book `persistence.md`), while kumiai re-encode-checks every row.

## 5. JavaScript bindings and async callbacks

**Runtimes:**

- Kubun runs on Node.
- Kubun mobile runs Expo 58 and React Native 0.88 (new architecture, Hermes; kumiai's `crypto.ts` exists because Hermes lacks `crypto.subtle`), with `react-native-nitro-modules@0.37.1` (`kubun/apps/shopping-lists/package.json`).
- The browser is possible through `react-native-web`.
- Hermes has no WebAssembly (from the Hermes docs, not verified here), so React Native needs a native module. **The work becomes three binding targets:** napi-rs or wasm for Node, wasm for browsers, and Nitro/JSI or uniffi-bindgen-react-native for React Native.

**Prior art in this stack:** kokuin already ships Rust that way:

- `@kokuin/crypto-napi` (napi-rs with per-platform prebuilt packages).
- `@kokuin/crypto-native` (Nitro plus a prebuilt xcframework and `.so`, arm64/x86_64 only, an ABI version check).

Its README still says "the complete physical-device benchmark gate remains pending" and "Default integration routes remain noble". The pipeline exists, but no native route in the stack has yet passed a measured performance gate.

**mls-rs bindings:**

- It ships no JS bindings. `mls-rs-uniffi` (0.14.0) targets Swift, Kotlin and Python. It hard-codes `BasicIdentityProvider`, `DefaultMlsRules` and OpenSSL, and exposes only `GroupStateStorage` as a foreign trait (`mls-rs-uniffi/src/config.rs:60-99`, `lib.rs:340-370`). kumiai would write its own wrapper.
- The wasm build is CI-tested only through `wasm-pack test` (`.github/workflows/wasm_build.yml`, `RUSTFLAGS=--cfg mls_build_async`).
- Async is a crate-wide compile-time switch (`maybe_async`). On wasm the crypto traits are relaxed to `?Send` (`mls-rs-core/src/crypto.rs:139,164,312`). `IdentityProvider` and `GroupStateStorage` are **not** relaxed: they stay `Send + Sync` with Send futures (`provider.rs:38-40`). A `JsFuture`-backed auth or storage callback on wasm is therefore **unproven** and likely needs a `SendWrapper`-style workaround.
- On native, uniffi already proves async foreign storage callbacks, but only for Swift and Kotlin. Async callbacks through uniffi-bindgen-react-native were not verified here.
- Crypto:
  - wasm: RustCrypto (suite 1 OK). WebCrypto is experimental and lacks suite 1.
  - native: AWS-LC, OpenSSL or CryptoKit.

**openmls bindings:**

- The library is synchronous: there are 0 `async fn` in `openmls/src` and `traits/src`. For FFI this is an *advantage*: the async DID/ledger check runs in JS between `process_message` and `merge_staged_commit`, with no Rust-to-JS callback. The cost is that the app must re-implement every place the library would otherwise call the hook, including Welcome and tree validation.
- Storage must be synchronous, which rules out IndexedDB or SQLite-async without the memory-provider-plus-blob pattern.
- `openmls-wasm` is an unpublished demo (`publish = false`, in-memory only).
- RustCrypto or libcrux.

**Bundle size:**

- The only hard number is the openmls-wasm CI size gate: 2,000,000 bytes raw and 650,000 bytes compressed (`openmls-wasm/check-size.sh`).
- mls-rs wasm is probably similar (estimate: hundreds of KB to about 1 MB gzipped with RustCrypto).
- For comparison, `ts-mls-2.0.0.tgz` is 148 KB packed and 1.7 MB unpacked.
- On React Native, each ABI adds a native library to the app, comparable to kokuin's xcframework and `.so`.

## 6. Maturity

| | mls-rs | openmls | ts-mls |
|---|---|---|---|
| Latest | 0.58.0 (2026-11-18) | 0.9.2 (2026-10-22) | 2.0.0 |
| Cadence | 0.48 (2025-06) → 0.58 (2026-11): about 10 minors in 17 months, mostly breaking | 0.7 (2025-07) → 0.8 (2026-02) → 0.9 (2026-08) plus patches | RC series to 2.0.0 |
| Conformance and interop | Claims "100% RFC 9420 conformance". Test vectors plus the MLS WG runner, ReInit and external proposals included (`interop_tests.yml`) | KATs plus the MLS WG runner. ReInit and branch unimplemented | MLS WG runner against OpenMLS 0.8 (408 cases) and MLS++ (+792 extended, ReInit/branch) in CI (`interop/README.md`) |
| Audit | "validated for conformance … has not yet received a full security audit by a 3rd party" (README) | No audit mentioned in the repo (not checked on the web) | "has not undergone a formal security audit" (README:73) |
| Stewardship | awslabs. 264 stars, 42 open issues (GitHub API) | openmls org. 1,083 stars, 210 open issues | Single-maintainer project |
| Licence | Apache-2.0 OR MIT | MIT | MIT |
| Size | `mls-rs/src` about 47k LOC | `openmls/src` about 88k LOC | `src` about 12k LOC (counted by `cat \| wc`) |

None of the three is audited, so the audit argument does not favour a switch today.

## 7. Migration cost

- **Engine-touching code:** all 30 ts-mls-importing files in `packages/mls/src`. The heavy ones are `group-handle.ts` (2,538 lines), `recovery.ts`, `lifecycle.ts`, `group-commit.ts`, `group-lifecycle.ts`, `group-welcome.ts`, `authentication.ts`, `codec.ts`, `secret-tree.ts` and `sender-data.ts`.
- **Tests:** 87 test files (40,831 LOC) in `packages/mls/test`. Many build ts-mls state directly.
- **New code:** a Rust binding crate implementing `IdentityProvider` and `MlsRules` over JS callbacks, with three build targets and a prebuilt-binary release process like kokuin's. Expect several thousand lines of Rust and glue, plus CI.
- **Redesign, not port:**
  - `mergeReceiveState`, the handshake reservation, the own-ratchet advance and the `historicalReceiverData` patch have no public equivalent. Each needs a library fork (which breaks kumiai's no-internal-access rule) or a new design for Kubun's CAS and volatile-state flow.
  - Moving auth into `MlsRules` changes when judgement happens. The 2.0.0 move showed this is where security defects live: the referenced-proposal deny-plus-Add gap, and judging the committer path leaf by its old credential.
  - The kokuin Rust crates (`kokuin-token`, `kokuin-controller`) could in principle let auth run synchronously in Rust. kumiai's registry, ledger and member-root policy is TypeScript, about 2k LOC across `registry.ts`, `member-root.ts`, `ledger.ts` and `authentication.ts`, and would have to be ported too.
- **Rough size:** a multi-month, whole-band effort. It is larger than the ts-mls 2.0.0 move, which touched 25 files with +970/−388 lines and was already a band move. It also lands a second persisted-state reset on Kubun.

**Can both engines coexist?** Yes, at the right level only:

- `rpc`'s `GroupCrypto`/`GroupMLS` ports plus `@kumiai/rpc-conformance` are the real engine seam. A second implementation, `mls-rpc-rs`, could sit beside `mls-rpc` and pass the same suite.
- Below that seam, `@kumiai/mls` *is* ts-mls. Its public API leaks ts-mls types (`index.ts:9-10`, `ClientState` in `mls-rpc`), and Kubun's 195 importing files depend on it.

**Mixed groups during migration:**

- At the wire level this is plausible. RFC 9420 is the same format on both sides, ts-mls interop-tests against openmls, and mls-rs and ts-mls both pass the MLS WG runner with MLS++.
- At the semantic level it is risky. Both engines must accept and reject exactly the same commits (kumiai policy, custom extensions, the AAD layout, the ledger). If they diverge, the group forks. This would need a cross-engine conformance suite.
- Mixed groups also do not avoid the state reset. A device switching engines cannot import its ts-mls state: mls-rs has no import from a foreign state. It must re-join through Welcome, external commit or recovery.

## Recommendation

**Stay on ts-mls**, and finish the 2.0.0 move.

Reduce engine lock-in cheaply instead:

- Stop re-exporting ts-mls types from `@kumiai/mls`.
- Keep `GroupMLS`/`GroupCrypto` plus `rpc-conformance` as the engine boundary.
- Keep pushing the upstream asks in `docs/agents/plans/backlog/ts-mls-upstream.md` (`decryptSenderData`, leaf derivation and `signLeafNodeUpdate`). These would remove `sender-data.ts` and the Remove-proposal hack.

If a Rust engine is ever chosen, choose **mls-rs**:

- ReInit is implemented.
- It has async `IdentityProvider` and `MlsRules` hooks.
- Its blob-plus-epoch storage fits CAS.
- Its snapshot is versioned with a legacy path.
- It has a Clone-able `Group`.
- It is dual-licensed.

openmls trails on ReInit, cloning, its storage migration record and a sync-only storage trait. Its one advantage is that app-side validation needs no FFI callback.

## Top 3 risks of switching

1. **Closed state breaks kumiai's model.** The secret-tree merge, the handshake reservation and ratchet advance, the historical-tree patch and the full-state canonical codec all assume an open, immutable `ClientState`. Neither Rust library exposes it, so the swap becomes a fork or a redesign of Kubun's durability protocol.
2. **Async JS callbacks across three FFI targets on the hot path.** Auth hits a database. mls-rs `IdentityProvider` and `GroupStateStorage` are `Send` on wasm. Hermes has no wasm, so React Native needs a native module. The stack's existing native route (`@kokuin/crypto-native`) has not yet passed its performance gate.
3. **Cost and blast radius with no security gain.**
   - About 15k LOC of source and 41k LOC of tests touched.
   - 195 Kubun files depend on the API.
   - A second forced state reset.
   - Auth-timing changes, the historical source of kumiai's security defects.
   - None of the three engines is audited.

## Smallest de-risking spike (2–3 days, throwaway, under `/private/tmp`)

1. **One proof crate on two targets.** Write a Rust crate over mls-rs 0.58 with `--cfg mls_build_async`, built to wasm32 (wasm-bindgen, RustCrypto, suite 1) and run in Node. Implement `IdentityProvider::validate_member` and `MlsRules::filter_proposals` by awaiting JS promises, using SendWrapper if needed. Pass: it compiles, and a JS-side rejection surfaces as a typed reason.
2. **One group across engines.** A ts-mls 2.0.0 member and an mls-rs member share one group that uses kumiai's DID basic credential, its three custom extensions and its AAD layout. Run create, add, external join, Remove of own leaf, and application messages both ways. Pass: both sides agree on every epoch's `exportSecret`.
3. **Map every `ClientState` reach.** Take each reach in the section 1 table and write down how mls-rs would cover it: a public API, nothing, or a design change. Pass or fail is whether `mergeReceiveState` and the handshake reservation have a fork-free design.

If step 3 fails, the question is closed.

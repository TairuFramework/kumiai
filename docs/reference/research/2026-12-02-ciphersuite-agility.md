# Ciphersuite agility in kumiai: multi-suite support and group suite upgrade

> Research snapshot, 2026-12-02. `/private/tmp/...` paths name throwaway working copies (library clones, benchmark install) that no longer exist. The benchmark scripts were throwaway and are not kept. Full result tables are in `2026-12-02-ciphersuite-performance-tables.md`.


Research date 2026-12-02. Read-only on every repo. Paths are relative to `../kumiai`
unless prefixed. ts-mls refs are to `/private/tmp/claude-501/tsmls-eval/repo` (tag v2.0.0). mls-rs and
openmls refs are to shallow clones in `/private/tmp/claude-501/cs-eval/`. RFC 9420 quotes come from a
WebFetch summary of rfc-editor.org, so they are cited by section and paraphrased, not verbatim.

## TL;DR

- **Today, the suite is selectable on paper only.** The default is suite 1 (`MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`).
  - The provider implements suites 1 and 3 only.
  - The suite comes from `GroupOptions.ciphersuiteName` at every entry point, never from the group's own state.
  - `restoreGroupState` cannot even pass the option. A suite-3 group would restore with suite-1 primitives.
  - Nothing in kumiai or Kubun uses a non-default suite outside one mls-hub test.
- **kumiai runs ts-mls 2.0.0-rc.13, not 2.0.0.** See `pnpm-workspace.yaml:18` and `pnpm-lock.yaml:4814`.
  - rc.13 already has `reinitGroup`, `reinitCreateNewGroup` and `joinGroupFromReinit`, plus `branchGroup` / `joinGroupFromBranch`.
  - The PSK-usage and branch/reinit validation hardening landed between rc.19 and 2.0.0 (#924, #932, #935, 2026-11-27..29).
  - The X-Wing SHA-256 and ML-DSA-44/65 suites (0xf013..0xf018) are 2.0.0-only.
- **ReInit is refused today:**
  - In controller (lifecycle) groups by the default arm of the lifecycle gate (`packages/mls/src/lifecycle.ts:828`, "Unsupported lifecycle proposal").
  - In standard groups, an admin's ReInit is *accepted* (`packages/mls/src/policy.ts:233-235`), and nothing in kumiai builds the successor. The group would go `suspendedPendingReinit` (`packages/mls/src/group-handle.ts:269`) and be dead. This is a latent footgun.
- **What decides the design** is that everything kumiai authenticates is bound to the MLS `groupID` string:
  - the ledger entries;
  - the genesis head;
  - recovery bindings;
  - the recovery secret, and through it the commit and rendezvous topics;
  - every Kubun store.

  A suite change through RFC ReInit therefore means a new `group_id`, and a new `group_id` means a new kumiai group in every respect that matters. Capability and controller bindings are *not* group-bound, so device authority carries across cheaply.
- **Recommendation: a controller-mediated successor group** (option B-ii below).
  - Use the MLS ReInit plus resumption-PSK machinery as the cryptographic link, where it fits (B-i-lite).
  - Do not depend on it for liveness.
  - (ii) is not cheap: the successor's `seed` must carry the old group's floors, denials, tombstones and tree time. Option (i) restarts the ledger as well, so this does not change the ranking.
  - Do the cheap things now:
    - derive the suite from state;
    - advertise truthful capabilities;
    - make key-package inventory suite-aware on the hub;
    - give Kubun a logical group ID that is distinct from the MLS `group_id`;
    - close the standard-group ReInit footgun.
- **The PQ target that costs least is X-Wing + Ed25519** (`MLS_256_XWING_*_Ed25519`, 0xf00d/0xf00e/0xf013/0xf014). Ed25519 stays, so device DIDs, `did:key` leaf binding and capability grants are unchanged. Only HPKE changes.

---

## 1. kumiai today

### 1.1 Which suites, chosen where

| What | Evidence |
| --- | --- |
| Default suite constant `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` | `packages/mls/src/group-context.ts:22` |
| Suite resolved from `options.ciphersuiteName ?? DEFAULT`, then `getCiphersuiteImpl(name, options.cryptoProvider ?? createNobleCryptoProvider(...))` | `packages/mls/src/group-context.ts:149-158` |
| `ciphersuiteName?: string` is the only knob (untyped string, cast) | `packages/mls/src/types.ts:30-31` |
| The noble provider supports suite IDs 1 and 3 only; anything else throws `Unsupported ciphersuite ID` | `packages/mls/src/crypto.ts:502-544` |
| Signature is Ed25519 only, routed through kokuin's strict provider | `packages/mls/src/crypto.ts:117-120` |
| HPKE is X25519 only | `packages/mls/src/crypto.ts:247-250` |
| A custom `cryptoProvider` can replace all of it | `types.ts`, `GroupOptions.cryptoProvider` |

So the suite is not literally hard-coded, but it is resolved from *options* at every entry point rather than from the group:

- `createGroup`: `packages/mls/src/group-create.ts:161`.
- `restoreGroup`: `packages/mls/src/group-create.ts:233` calls `resolveMLSContext(params.options)`.
  - `restoreGroupState` (`packages/mls/src/group-state.ts:85-99`) passes only `crypto` and the ledger callbacks, so a persisted non-default-suite group is **restored with the default suite's primitives**.
  - ts-mls does not cross-check `context.cipherSuite.id` against `state.groupContext.cipherSuite` on restore. The only checks are KeyPackage-vs-group (`ts-mls src/clientState.ts:879`, `src/validationStructural.ts:109`) and the state migration (`src/clientStateMigration.ts:209`).
  - Suite 1 to suite 3 differs only in the AEAD. The expected result is AEAD failures at decrypt rather than a clean suite-mismatch error. This is untested.
- `processWelcome`: `packages/mls/src/group-welcome.ts:69`. `joinGroupExternal`: `group-welcome.ts:316`, and again at `:424`. Both use the options suite, not the Welcome or GroupInfo suite.
- `keyPackageRef`: `packages/mls/src/key-package-codec.ts:137-138` hashes with the *options* suite's hash.
  - Harmless while every supported suite is SHA-256.
  - Wrong refs once a SHA-384 or SHA-512 suite exists. Most ts-mls PQ suites use SHA-384 or SHA-512; the exceptions are X-Wing 0xf013 and 0xf014 and the ML-DSA-44/65 suites, which use SHA-256.
- Post-creation paths correctly reuse the live handle's suite:
  - `group-handle.ts:808`, `:1419`, `:2526`;
  - `mls-rpc/src/mls.ts:189-191`;
  - `recovery.ts:447/504/536/661`.
- Usage outside the core: only `packages/mls-hub/test/provisioner.test.ts:691` (suite 3) and `packages/mls/test/crypto.test.ts`. No Kubun call site sets a suite.

Suite-agnostic pieces that already exist:
- `packages/mls-rpc/src/crypto.ts:30-32` fixes the exporter output at 32 bytes "under any suite".
- Kubun has the same rule: `kubun/packages/plugin-p2p/src/groups/group-crypto.ts:29`.

### 1.2 Capabilities lie

- `buildLeafCapabilities` and `controlCapabilities` start from ts-mls `defaultCapabilities()`:
  - `packages/mls/src/group-context.ts:198`;
  - `packages/mls/src/anchor.ts:149`.
- That function advertises **every ts-mls suite**: `ciphersuites: Object.values(ciphersuites)` (`ts-mls src/defaultCapabilities.ts:11`). This includes P-256, X448, ML-KEM, X-Wing and ML-DSA, none of which kumiai's provider can run.
- `capabilities.ciphersuites` is the RFC's negotiation primitive. Today it carries no information.

### 1.3 Key packages and the hub

- Minting:
  - `packages/mls/src/group-credential.ts:107-117` uses the options suite, the identity's own Ed25519 key as the MLS signature key (`signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey }`), and `controlCapabilities()`.
  - The same direct use of the identity key is at group creation (`group-create.ts:182-186`).
- Provisioning:
  - `packages/mls-hub/src/pool.ts:29-30,113-120` and `provisioner.ts:31,133-138` thread one `GroupOptions`, and so one suite, per pool or provisioner.
  - Stored records carry `{kind, ref, keyPackage, privatePackage, notAfter}` with no suite field (`packages/mls-hub/src/records.ts:12-18`).
- Hub protocol (`packages/hub-protocol/src/protocol.ts:199-292`):
  - **Upload** takes opaque base64 strings (`maxLength: 16384`, at most 50 per batch), an optional `lastResort` flag and `notAfter`.
  - **Fetch** takes `{did, count}` and is destructive.
  - **Status** returns `{count, lastResort-digest}`.
  - Nothing is per-suite. There is one last-resort slot per DID.
  - `hub-store/src/store.ts:629-660` stores `owner_did, key_package, not_after`.
- The hub cannot tell suites apart, and a fetcher cannot ask for one.

### 1.4 Identity to signature-key binding

- **Algorithms in kokuin:**
  - `@kokuin/token` signature algorithms are `EdDSA` and `ES256` (`kokuin/packages/token/src/schemas.ts:4`).
  - The `did:key` multicodecs are `ed01` and `8024` (`kokuin/packages/token/src/did.ts:21-29`).
  - ES256 keys are 33-byte compressed.
  - The controller-log key algorithms are `EdDSA | X25519` (`kokuin/packages/controller/src/keys.ts:3`).
  - There is no ML-DSA, Ed448 or P-384/P-521 anywhere.
- **Floating-leaf binding:** `matchesLeafKey` (`packages/mls/src/authentication.ts:73-112`) requires the MLS `signaturePublicKey` to be byte-equal to:
  - the `did:key` public key; or
  - for `did:peer:4`, any `authentication` verification method whose multicodec kokuin recognises.

  It compares bytes, not algorithms.
- **Bound leaves** additionally require the capability grant's key to equal the leaf key:
  - `authentication.ts:194`, `:327`, `:493`;
  - member-rooted bindings too.

  So a grant authorises *one signature key*.

Consequences per suite family:

| Suite family | Signature | Identity impact |
| --- | --- | --- |
| 1, 3 (today) | Ed25519 | none |
| ML-KEM / X-Wing + Ed25519 (0xf007-0xf00e, 0xf013, 0xf014) | Ed25519 | **none**: same device DID, same grants |
| 2 (P-256) | ECDSA P-256 | RFC 9420 §5.1.1 says ECDSA keys use the uncompressed point and DER signatures. kokuin `did:key` ES256 is 33-byte compressed, and the browser identity signs compact (`kokuin/packages/browser/src/identity.ts:107`). The byte comparison in `matchesLeafKey` fails, so an encoding adapter plus a suite-aware binding check is needed. A device also needs a P-256 key, meaning a second DID or a `did:peer:4` auth VM. |
| ML-DSA (0xf00f, 0xf010, 0xf015-0xf018) | ML-DSA-44/65/87 | kokuin has no ML-DSA algorithm or codec. It would need a new algorithm in token/crypto/controller and a new DID or VM per device. Capability grants must be reissued to the new key. |
| X448/Ed448, P-384, P-521 | | kokuin has none of these. Out of scope. |

---

## 2. RFC 9420 mechanics (summarised)

- **Ciphersuite and version are fixed for a group's life.** `GroupContext.cipher_suite` is set at creation. Every KeyPackage, LeafNode, HPKE ciphertext and signature is suite-specific. A KeyPackage is valid only for a group with the same suite (ts-mls enforces this at `clientState.ts:879`).
- **ReInit proposal, §12.1.5:** `{group_id, version, cipher_suite, extensions}`. It is invalid if `version` is lower than the current version (ts-mls `validateReinit`, `src/validation.ts:178-181`, checks only this). A commit carrying a ReInit carries no other proposal (ts-mls `clientState.ts:519-521`).
- **§12.4.2:** after a commit with ReInit, a client MUST NOT send in the old group. ts-mls models this as `groupActiveState: suspendedPendingReinit` (`src/groupActiveState.ts:8`).
- **Reinitialization, §11.2:**
  1. A member proposes.
  2. A member commits.
  3. A member, possibly a different one, creates the new group with **the same members** (§12.4.1) and sends a Welcome.

  The Welcome's `version`, `cipher_suite`, `group_id` and `extensions` MUST equal the ReInit's, and its `epoch` MUST be 1. The Welcome MUST include a PSK of type `resumption` with usage `reinit`, naming the *old* `group_id` and the epoch after the ReInit commit. Reinit PSKs MUST NOT be used elsewhere.
- **Resumption PSK, §8.6:** `resumption_psk` is a per-epoch key-schedule output, injected as a PSK to carry entropy forward. The application SHOULD bound how many past epochs' values it keeps.
- **Branch, §11.3:** a subset of the members forms a new group with the **same version and suite**, using a resumption PSK with usage `branch` and a random `psk_nonce`. Every new LeafNode must match a leaf in the old group. Branch cannot change the suite.
- **group_id:** §11 says IDs SHOULD be collision-resistant. §12.4.3 says new members MUST verify the `group_id` is unique among groups they currently participate in. The RFC does not say a reinit `group_id` must differ. But the suspended old group is still held, and kumiai keys everything by `groupID`, so in practice the ID must be new.

### What carries across, and the security properties

- **Carried:**
  - the resumption PSK, binding the new group's key schedule to the old group's final epoch;
  - the member set, which must be identical for reinit;
  - the application-chosen extensions named in the ReInit.
- **Not carried:**
  - the tree, the epoch secrets and the transcript;
  - leaf keys, which need fresh KeyPackages in the new suite for every member;
  - any proposals or pending state;
  - application state such as kumiai's ledger.
- **Property:**
  - Joiners learn that the new group's creator knew the old group's last-epoch resumption secret, so it was a member at that epoch. The PSK proves group continuity, not identity continuity.
  - Confidentiality of the new group rests on the new suite's KEM plus the PSK. The PSK adds old-group entropy, which matters only if the new KEM fails.
  - Moving to X-Wing gives the new group PQ confidentiality for future traffic. Old traffic, including traffic harvested earlier, keeps the old suite's (non-PQ) protection.
  - Identity continuity across a signature-scheme change is entirely the authentication service's job. mls-rs makes the application supply a new signer and signing identity whose `identity()` equals the old one (`mls-rs/mls-rs/src/group/resumption.rs:110-115`).

---

## 3. ts-mls support

### Ciphersuites (`src/crypto/ciphersuite.ts:18-43`)

| ID | Notes |
| --- | --- |
| 1-7 | All the RFC suites: X25519, P-256, X448, P-521, P-384. |
| 0xf007-0xf00c | ML-KEM-512/768/1024 + Ed25519. |
| 0xf00d, 0xf00e, 0xf013, 0xf014 | X-Wing + Ed25519. 0xf013 and 0xf014 (SHA-256) are 2.0.0-only. |
| 0xf00f, 0xf010 | ML-KEM-1024 + ML-DSA-87. |
| 0xf011, 0xf012 | X-Wing + ML-DSA-87. |
| 0xf015-0xf018 | X-Wing + ML-DSA-44/65. 2.0.0-only. |

- The `0xf0xx` IDs are private-use code points, not IANA-registered. Treat them as unstable until the IETF PQ-suites draft is assigned.
- **Backends.** The default provider loads PQ pieces lazily, from optional peer dependencies:
  - `@hpke/ml-kem` for ML-KEM and `@hpke/hybridkem-x-wing` for X-Wing (`src/crypto/implementation/default/makeDhKem.ts:32-69`);
  - `@noble/post-quantum` ML-DSA for signatures (`.../default/makeNobleSignatureImpl.ts:167-176`);
  - peer dependency pins at `package.json:25-47`.
- There is also a `noble` provider directory.
- kumiai deliberately uses **its own** provider (`packages/mls/src/crypto.ts`), so it can route Ed25519 through kokuin's strict verifier. Adopting X-Wing means either:
  - extending that provider's `makeHpke` with X-Wing; or
  - composing it, with ts-mls's HPKE from the default provider plus kumiai's signature.

### ReInit, resumption and branch (`src/resumption.ts`, exported at `src/index.ts:88-93`)

- **`reinitGroup({context, state, groupId, version, cipherSuite, extensions})`** (`:24-50`) builds a commit carrying only the ReInit proposal.
- **`reinitCreateNewGroup({... keyPackage, privateKeyPackage, memberKeyPackages, groupId, cipherSuite, extensions, provider})`** (`:53-114`):
  - creates the successor;
  - adds every member;
  - adds a `resumption`/`reinit` PSK built from the suspended state.

  Traps:
  - `groupId`, `cipherSuite` and `extensions` are parameters, *not* read from the suspended ReInit. The creator side does not check them; only joiners do (`clientState.ts:836-850`).
  - `provider` defaults to `defaultCryptoProvider` (`:82`), which bypasses kokuin's strict Ed25519 unless kumiai passes its own.
- **`joinGroupFromReinit({context, suspendedState, welcome, keyPackage, privateKeyPackage, ratchetTree, provider})`** (`:270-298`):
  - requires the suspended state to be `suspendedPendingReinit`;
  - checks the PSK `group_id` and epoch, `epoch == 1`, and that the new `group_id`, version, suite and extensions equal the ReInit's (`clientState.ts:826-850`).

  Gaps:
  - There is **no same-roster check**. mls-rs refuses a member-count mismatch (`resumption.rs:206-209`). openmls hands member credentials to the receiver (`openmls/src/group/mls_group/reinit.rs:64-66`).
  - It also defaults to `defaultCryptoProvider` (`:284`).
- **`branchGroup` / `joinGroupFromBranch`** (`:137-267`) use the same suite and version, and do run the authentication service's successor check (`validateCredentialBatch` with `oldCredential`). That check arrived in #623 and was hardened in #935.
- **Extension equality is strict** (`extensionsEqual`, `clientState.ts:849`). The successor's epoch-1 GroupContext extensions must equal the ReInit's byte-for-byte. kumiai's anchor (0xf100) and ledger head (0xf101) are GroupContext extensions, so the ReInit must already contain the *successor's* anchor and genesis head. That is workable but must be computed before the ReInit commit.
- **The resumption PSK needs the suspended state at exactly the ReInit epoch** (`clientState.ts:829`). A member who missed the ReInit commit cannot use `joinGroupFromReinit`.

### Comparison

| | ts-mls 2.0.0 | mls-rs | openmls |
| --- | --- | --- | --- |
| Propose ReInit | `reinitGroup` | `Group::propose_reinit` (`mls-rs/mls-rs/src/group/mod.rs:1188`) | proposal API (`openmls/src/group/mls_group/proposal.rs:717`); commit builder `reinit` is `pub(crate)` (`commit_builder.rs:456`) |
| Create successor | `reinitCreateNewGroup`; parameters are free arguments, not bound to the proposal | `get_reinit_client(new_signer, new_signing_identity)` then `ReinitClient::commit`; the builder takes the group ID, version, suite and extensions *from the proposal* (`resumption.rs:116-198`) | `MlsGroupBuilder::reinit(ReInitInfo)` builds from the proposal (`builder.rs:110-125`) |
| Same-members check | none on reinit join | count enforced (`resumption.rs:206-209`) | `ReInitInfo.member_credentials` for the receiver (`reinit.rs:64-66`) |
| New signature key on suite change | caller supplies a new KP | explicit `new_signer` + identity, with `identity()` equality required | via the builder's credential |
| Branch | yes | `branch` / `join_subgroup` | yes |

Conclusion: ts-mls has the primitives, but kumiai would have to add the guards mls-rs builds in:
- bind the successor parameters to the suspended ReInit;
- check the same roster;
- force kumiai's crypto provider.

---

## 4. What follows a `group_id` change in kumiai and Kubun

`groupID` is the caller-chosen string that becomes the MLS `group_id` (`group-create.ts:30-32,190`). It is bound into:

| Binding | Evidence | Effect of a new group_id |
| --- | --- | --- |
| Ledger entries are signed over `groupID` | `packages/mls/src/ledger.ts:27-34,59-71`; fold rejects a mismatch at `envelope-fold.ts:92` | Old entries do not fold into the successor. The ledger restarts with a fresh `seed`. |
| Ledger genesis head `SHA256(DOMAIN ‖ groupID)` | `packages/mls/src/head.ts:72-75`, `group-create.ts:172-173` | New head chain |
| Recovery requests and bindings | `packages/mls/src/recovery.ts:491,724,764` | Must be re-issued |
| Recovery secret `KDF.extract(groupID, anchor)` with the suite's KDF | `packages/mls-rpc/src/mls.ts:189-195` | **Commit and rendezvous topics change** (`packages/rpc/src/topic.ts:88-100`) with the ID. With the same ID they also change whenever the suite's KDF hash changes; SHA-256 suites such as 0xf013 and 0xf014 keep it. |
| App and inbox topics, derived from the per-epoch exporter | `rpc/src/topic.ts:48-78` | Change anyway, since they rotate every epoch |
| rpc's name for a group | `AppWindowPruned.groupID` is "its commit topic" (`packages/rpc/src/app-cursor.ts:55-59`), plus `RecoveryVerdict`/`StrandObservation.groupID` (`rpc/src/crypto.ts:163`, `peer-types.ts:128`) | New name |
| `GroupStateStore` rows | `packages/mls-rpc/src/group-state-store.ts:18-56`; Kubun `getMLSState(groupID, deviceID)` (`kubun/packages/plugin-p2p/src/groups/group-state-store.ts:33-46`) | New row. The old row must be kept until the successor is confirmed. |
| Kubun per-group stores and semantics | AnchorStore and AppCursorStore keyed by `groupID` (`kubun/.../anchor-store.ts:17`, `app-cursor-store.ts:19`); group kind `ownAgents`/`standard` (`group-kind.ts:4`, `broadcast.ts:344,403`); circles (`circle-projection.ts:298`); catalog exposure and custody (`catalog-exposure.ts:253`, `engine/src/catalog-custody.ts:224`) | All of it is keyed on the MLS ID |
| Anchor `app` payload: Kubun's recovery seed | `packages/mls/src/anchor.ts:47-52` | Must be copied into the successor anchor, or rotated |

**Not group-bound, and so carried for free:**
- controller identity and the `ControllerLog`;
- capability and member bindings: `member: {add, g}`, where `g` is a *generation*, not a group (`capability.ts:106,126`);
- device DIDs.

A device's bound leaf credential is therefore valid in the successor, provided its signature key is unchanged (Ed25519 suites) and the successor anchors the same `controller`.

**Is a logical group ID needed? Yes, for Kubun, and optionally in kumiai.**
- Reusing the MLS `group_id` across a reinit is not forbidden by the RFC. But it collides with the still-held suspended state (§12.4.3), with ts-mls's PSK `pskGroupId` semantics, and with every `groupID`-keyed store.
- The clean split:
  - **Logical ID:** stable, what apps, Kubun records and circles reference.
  - **MLS group_id:** per incarnation, for example `logicalID + "/" + n` or random.
- **Do not put the link in the anchor.**
  - `decodeGroupAnchor` rebuilds the anchor from known fields only (`anchor.ts:72-110`), so it strips any unknown `predecessor` or `lineage` field.
  - `deriveRecoverySecret` re-encodes the *decoded* anchor (`mls-rpc/src/mls.ts:189-191`). A build that does not know the field therefore derives a different recovery secret, and so different commit and rendezvous topics: a silent mixed-build split.
  - Bumping the anchor `version` instead makes older builds drop `app`, which holds Kubun's recovery seed (`anchor.ts:64-68`).
- **Better slots for the link:**
  - a `kumiai.*` ledger entry in the successor's genesis, next to `seed`;
  - the reserved extension `0xf102` (`docs/reference/reserved-namespaces.md:88-102`), which every leaf already advertises;
  - Kubun-side, inside its opaque `anchor.app`.
- **Caveat for ledger entries:** the envelope fold fails closed on an unknown `kumiai.*` type (`reserved-namespaces.md:19-21`). Any new entry type, here or in the *old* group, needs a release that recognises it to be deployed to every member before first use. Otherwise old-build members reject the commit and fork.

---

## 5. (A) Multi-suite support

1. **Make each group self-describing.** Resolve the suite from `state.groupContext.cipherSuite` on restore, from the Welcome's GroupInfo on join, and from GroupInfo on external join. Take the *provider* from options, but never the suite. `keyPackageRef` should hash with `keyPackage.cipherSuite`. This is a bug fix independent of the rest.
2. **Truthful capabilities.** Build `capabilities.ciphersuites` from what the configured provider actually implements: probe `getCiphersuiteImpl` or expose a `supportedSuites()`. A creator or inviter can then intersect the members' capabilities.
3. **Key-package inventory per suite.**
   - mls-hub: one pool and one last-resort provisioner per configured suite. Records gain a `suite` field.
   - Hub protocol: optional `suite` on upload, fetch and status. Fetch becomes `{did, suite?, count}`; status returns per-suite counts and a per-suite last-resort digest. Without a suite, behaviour stays exactly as today.
     - The param schemas are `additionalProperties: false`, so an old hub *rejects* a new client that sends `suite`.
     - The rollout must therefore be hub-first: deploy hubs, then clients.
   - The hub still stores opaque blobs and takes the uploader's word, as it already does for `lastResort` (`protocol.ts:211-218`).
   - Size: upload items cap at 16384 base64 characters, about 12 KB raw (`protocol.ts:207`).
     - An X-Wing + Ed25519 KeyPackage (two 1216-byte KEM keys, Ed25519) is about 2.6 KB plus the credential. The credential size was not measured, but it should fit.
     - ML-DSA-87 + ML-KEM-1024 (2592-byte public key, two 4627-byte signatures, two 1568-byte KEM keys) is about 15 KB raw before the credential, so it **exceeds the cap**.
     - ML-DSA-44 is about 8.6 KB raw plus the credential: borderline.
   - Welcome and commit frames cap at 1 MiB base64 (`protocol.ts:38`). A ratchet tree with ML-DSA-87 leaves (about 9 KB each) exceeds that at roughly 90-100 members.
4. **Negotiation.**
   - The group creator picks the strongest suite in the intersection of the intended members' advertised suites and the policy allowlist.
   - When inviting a device that lacks the group's suite, there is no RFC remedy. That device cannot join until it ships the suite.
   - kumiai should fail the invite with a typed error, `suite-unsupported`, rather than fetch a wrong-suite package. ts-mls would reject it anyway at `validationStructural.ts:109`, but late and opaquely.
5. **`required_capabilities`.** It is the RFC's way to pin "members must support X". kumiai's GroupContext-extension policy rejects any decoded-object extension in the positional compare (`packages/mls/src/policy.ts:166-171`, with the comment "no group here anchors one today"). Using it means extending that compare. It is low value for suite agility, since the suite itself is already the hard requirement, so skip it.
6. **Signature key per suite per device.**
   - Ed25519 suites: none needed.
   - P-256: an encoding adapter (compressed to uncompressed, compact to DER) and a P-256 device key.
   - ML-DSA: a new kokuin algorithm. Either:
     - a second DID per device, which breaks "one DID per device" for registry, deny sets and wake; or
     - `did:peer:4` with multiple `authentication` VMs, which `matchesLeafKey` already supports once kokuin knows the codec.

     Capability grants bind a leaf key, so each additional key needs its own grant or a grant naming several keys.
   - This is the costliest part of "multi-suite", and the reason to restrict agility to Ed25519-signature suites for now.

---

## 6. (B) Upgrading an existing group

### (i) Pure MLS ReInit with a resumption PSK

**Flow:**
1. An admin or controller commits a ReInit `{newGroupID, version, newSuite, extensions}`. The extensions must already contain the successor's anchor and genesis ledger head.
2. Every member's handle goes `suspendedPendingReinit`.
3. One member fetches fresh new-suite KeyPackages for *every* member from the hub, calls `reinitCreateNewGroup`, and publishes the Welcome.
4. Members join with `joinGroupFromReinit`.

| Aspect | Assessment |
| --- | --- |
| Trigger | An admin (standard group) or a controller-authorised member. The lifecycle gate must learn a new allowed proposal shape (`lifecycle.ts:828`). |
| Offline members | They must process the ReInit commit to hold the suspended state at that exact epoch, then the Welcome. Within the 28-day log window this works. <br><br>Beyond it, the member holds a pre-ReInit state the PSK cannot use. kumiai's external join is only a *rejoin* that replaces an existing leaf (`mls-lifecycle.md:131`; `Missing replacement target`, `group-welcome.ts:410-415`). Such a member is in the successor's tree only if the creator added it from a new-suite KeyPackage, for example its last-resort package. Even then it cannot process that Welcome, because ts-mls requires `resumingFromState` for a resumption PSK (`clientState.ts:827`). It stays stranded until it is removed and re-added by a later Add that carries no PSK. |
| Missing KeyPackages | One member without a new-suite KP blocks the whole successor: the same-members rule, which mls-rs enforces and ts-mls does not. Meanwhile the old group is *already suspended* and nobody can send. **This is the decisive liveness problem.** |
| Rollback | None. After the ReInit commit the old group is closed by the RFC (§12.4.2). A failed successor leaves the group unusable except through recovery. |
| Ledger and authorisation continuity | The ledger restarts (it is groupID-bound). A carried `seed` re-installs the controller log. Roles in standard groups must be re-enacted. The PSK proves group continuity cryptographically. |
| Cost in kumiai | High. It touches the suspended-state handling in GroupHandle, the commit journal, the AnchorStore advance, the lifecycle gate, policy, mls-rpc's GroupMLS port and the rpc-conformance clauses, plus hub KP inventory. Two-phase atomicity also spans Kubun stores. |

### (ii) Controller-mediated successor group (application-level migration)

**Flow:**
1. An authorised member (a controller holder or admin):
   - creates a fresh group in the new suite with a new MLS `group_id`;
   - puts `predecessor: {groupID, epoch, tag}` in its anchor, where `tag` is an exporter value from the old group (for example `exportSecret('kumiai/successor/v1')`), proving that the creator was a member at that epoch;
   - re-seeds the ledger from the same `ControllerLog`;
   - adds members as their new-suite KeyPackages become available.
2. A signed `successor` ledger entry in the *old* group announces `{successorGroupID, suite, anchorDigest}`. This is a new entry type and an ordinary commit, so the old group stays live.
3. Members join through the normal `processWelcome` path.
4. Laggards keep using the old group until they join.
5. Once the successor's roster covers the old one, or a deadline passes, a final `retire` entry freezes the old group. Optionally the members self-remove.

| Aspect | Assessment |
| --- | --- |
| Trigger | Controller or admin policy. It can be automated, for example "all members advertise X-Wing". |
| Offline members | Best case. The successor's creator Adds every member from its new-suite KeyPackage, normally the per-suite last-resort slot. The member processes that Welcome whenever it returns; Welcomes sit in the mailbox, and a last-resort package is reusable. <br><br>A member with no new-suite package stays in the old group until it publishes one and someone Adds it. External rejoin does not help, because it only replaces an existing leaf (`mls-lifecycle.md:131`). |
| Missing KeyPackages | Not blocking. That member stays in the old group until upgraded. |
| Rollback | Trivial. Abandon the successor (a `retire` entry on the *successor*) and keep the old group. |
| Ledger and authorisation continuity | Controller-rooted authority carries over: the `ControllerLog`, capability bindings and device DIDs. Group-local ledger state does not, because the ledger is groupID-bound. <br><br>The successor's `seed` already installs "log, generation floor, denials and removed-member tombstones atomically" (`mls-lifecycle.md:7`), so those must be populated from the old group's registry, not only from the bare ControllerLog. Tree-time floor and pinned-key attestations need an explicit `clock` carry, or tree time regresses and lapsed leaves revive. <br><br>Standard groups need roles and device entries re-enacted by an old-group admin. Getting this right is the main cost of (ii). |
| Security | Without the MLS PSK, the link is an application-level exporter tag plus the signed successor entry. That is authenticated, but the successor's key schedule does not absorb old entropy. This is acceptable: the KEM upgrade is the point. A dual-delivery window means some traffic stays in the old suite until retirement. |
| Cost in kumiai | Moderate, and reuses existing machinery: createGroup, Welcome and external join. It needs: <br>• the anchor `predecessor` field; <br>• `successor` and `retire` ledger entry types (reserved `kumiai.` namespace); <br>• a GroupMLS or host-level "lineage" view; <br>• suite-aware KP fetch; <br>• Kubun mapping logical ID to its current MLS ID. |

### (iii) Other options

- **B-i-lite (hybrid):** do (ii), but when every member is online and has KPs, the creator *also* injects an `external`/`branch`-style PSK.
  - A branch PSK cannot change the suite (§11.3), and a reinit PSK requires the suspension, so the only RFC-clean way to inject old entropy without suspending is an **external PSK** derived by kumiai from the old group's exporter.
  - ts-mls supports `externalPsks` on the context (`group-handle.ts:813` copies it). Today the lifecycle gate refuses PSK proposals too (`lifecycle.ts:828`), so this needs a gate change.
  - This gives PSK-style binding with (ii)'s liveness. It is optional polish.
- **Same group_id with a suite change:** impossible. The suite is immutable for a `group_id`'s life.
- **Protocol-version upgrade:** only `mls10` exists (`ts-mls src/defaultCapabilities.ts:10`). A future version upgrade follows the same successor pattern, since ReInit is the only RFC tool and it carries `version` too.

---

## Recommendation

1. **Design the upgrade as (ii), a controller-mediated successor group with a logical group ID.**
   - Keep RFC ReInit refused in all groups. Add the standard-group refusal now.
   - Optionally add an exporter-derived external PSK (iii) later.
   - Reasons:
     - kumiai already binds everything to `groupID`, so a ReInit is a new group anyway.
     - ReInit's all-or-nothing suspension conflicts with kumiai's offline, 28-day, recovery-heavy design.
     - Controller-rooted authority already survives a group change.
     - It reuses existing creation, join and recovery paths, and has a real rollback.
2. **Limit multi-suite to Ed25519-signature suites:** 1, 3, and X-Wing/ML-KEM + Ed25519. Prefer **X-Wing 0xf013 or 0xf014 (SHA-256)**: their KDF hash matches today's, so `keyPackageRef` and the recovery-secret extract keep their shape.
   - This gets PQ confidentiality (X-Wing) with zero identity, credential or capability change.
   - Defer P-256 and ML-DSA until kokuin has the algorithms and the hub size caps are revisited.

## Do now (cheap, keeps the door open)

1. **Bug fix:** resolve the suite from the group, not from options.
   - `restoreGroup` (`group-create.ts:233`) and `restoreGroupState` (`group-state.ts:85`): the restored state carries `groupContext.cipherSuite`.
   - `processWelcome` and `joinGroupExternal`: read the suite from the Welcome and GroupInfo, or at least assert equality.
   - `keyPackageRef`: hash with the KP's own suite.
   - Add an assertion in `GroupHandle.create` that `context.cipherSuite.id === state.groupContext.cipherSuite`.
2. **Close the footgun:** reject `reinit` in `policy.ts:233-235` for standard groups too, matching the lifecycle gate, until a successor path exists. Consider `psk` as well.
3. **Truthful leaf capabilities:** `ciphersuites` = the suites the configured provider implements.
4. **Type the knob:** use `ciphersuiteName?: CiphersuiteName`, or a kumiai allowlist type, instead of `string` with a cast (`types.ts:31`, `group-context.ts:153`).
5. **Make the hub key-package protocol suite-aware (additive, optional field), and add `suite` to mls-hub records.** This is a protocol change. Doing it before more hosts ship avoids a migration.
6. **Introduce a logical group ID in Kubun,** so records and circles don't hard-reference the MLS `group_id`.
   - Do *not* add an anchor field: unknown fields are stripped and change the recovery secret (section 4).
   - Reserve the `kumiai.` ledger entry types `successor`, `retire` and `lineage` in `docs/reference/reserved-namespaces.md`. Ship recognition (even if it only refuses) one release before first use, because the fold fails closed.
7. **Move ts-mls from 2.0.0-rc.13 to 2.0.0** before any reinit, branch or PSK work. The PSK-usage and branch/reinit validation fixes (#932, #935) and suites 0xf013-0xf018 are 2.0.0-only.

## Open questions for the user

1. **Driver:** is the driver PQ confidentiality (X-Wing + Ed25519 is enough), or also PQ *authentication* (ML-DSA, which drags in kokuin, new DIDs and hub size limits)?
2. **Uncontrolled groups:** should standard groups get an upgrade path at all, given the "all groups get a controller" direction? (ii) is much simpler if it is controller-only.
3. **Successor link:** is an application-level successor link (exporter tag plus signed ledger entry) acceptable instead of an RFC resumption PSK, or is the cryptographic PSK binding a requirement?
4. **Where the logical ID lives:** in kumiai (the anchor `lineage` field, with rpc exposing it as the group's name), or only in Kubun?
5. **Dual-group window:** how long may the old and successor groups coexist, who retires the old one, and is a deadline-forced retirement (stranding non-upgraded devices) acceptable?
6. **Hub suite labels:** should the hub learn suite labels (additive protocol change), or should clients filter fetched blobs, wasting destructive fetches?
7. **Experimental code points:** are private-use suite IDs (0xf0xx) acceptable in persisted groups, given they may be renumbered when IANA assigns PQ suites?

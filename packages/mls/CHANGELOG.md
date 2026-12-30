# @kumiai/mls

## 0.14.0

### Breaking changes

- All members must upgrade together. Groups stored by 0.13 cannot be opened: delete them and join again.
- X-Wing (ML-KEM-768 and X25519) with AES-256-GCM is the only ciphersuite.
- Key derivation now follows RFC 9180, so messages from older versions cannot be opened.
- Operations that sign ledger entries need a three-key identity with `signAuthorityToken`.
- `ts-mls` types are no longer public. Use `serializeGroupState`, `restoreGroupState`, `readGroupStateSummary`, `mergeReceiveState`, `members()` and `GroupHandle.clone`. Key packages, Welcomes and messages are bytes.
- `validateMemberCredential` replaces `createDIDAuthenticationService`, and the `crypto` option replaces `cryptoProvider`.
- Most errors have a `KM` code and a reason in `MLSErrors`. The earlier `reason` of commit, leaf and revoke proof errors is in `.detail`.
- Credentials name the controller head instead of carrying the chain. Controller groups need `resolveControllerChain` for heads that are not recorded.
- Standalone Add and Update proposals are refused.
- Ledger entries, the anchor and registry records read from a handle are frozen.

### Added

- Groups anchored to a hub chain, with recovery by a short-lived permission from a member.
- Controller groups: leave requests, lasting removal of management devices, and `directGrantsOnly`.
- Creator-managed groups, with `creatorManaged` in the group anchor.
- `GroupHandle.hub` and the `kumiai.hub` ledger entry, which record the hub of a group.
- `openTunnel` and `readTunnelOpen` for encrypted sessions between two members.
- A random salt in the anchor of new groups without hub keys, so their topics cannot be computed from the group ID.

### Changed

- `GroupHandle.clone` no longer copies the ledger and controller history.

## 0.13.7

### Patch Changes

- Adopt the Sozai package split and centralise byte helpers. Move to @kokuin/token 0.8.

## 0.13.6

### Patch Changes

- Add the persisted group-state codec, ported from Kubun: `serializeGroupState`, `deserializeGroupState`, `mergeReceiveState` and `restoreGroupState`, with the `SerializedGroupState`, `DeserializedGroupState`, `RestoreGroupStateParams`, `LedgerEntryResolver` and `LedgerEntrySink` types. All additions; existing exports are unchanged.

## 0.13.6

### Patch Changes

- Add `decryptFramed`, which opens an application frame and throws when the authenticated leaf has
  no nameable sender, so `senderDID` is always a string. Add `foldAdminRoster` and
  `selectRoleEntries`: the admin set folded from a handle's ledger, optionally as it stood at a
  ledger position, with positions indexing the whole ledger. Handle operations now serialize through
  `@sozai/async` `createMutex` (^0.4.6); ordering is unchanged.

- Use the public Kokuin identity types when embedding peer:4 long forms in MLS credentials, preserving refusal for identities without a long form.

- `openSealedGroupInfo` and `openRecoveryGroupInfo` now refuse a recovery reply whose GroupInfo was not signed by the key that signed the responder attestation (`SealedGroupInfoError`, reason `unauthenticated`).
  They also refuse a GroupInfo that is not canonically encoded (nonminimal length prefixes, trailing bytes), or that fails to re-encode, as `malformed`.
  Before, a responder that passed the membership check could vouch for a GroupInfo signed by another leaf, so the membership and eligibility checks judged one leaf while the join trusted another.

- Add `MLSEncryptor` to `@kumiai/mls-rpc`, a port of Kubun's hub-tunnel `Encryptor` over MLS. It reads
  groups through the `MLSEncryptorRegistry` port. It rejects a redelivered frame with
  `DuplicateFrameError`, and a frame whose key has expired with `ExpiredFrameError`. A stale or
  nameless frame opens only as the dialer's outstanding reply. A frame from a removed peer closes the
  tunnel. Add `isGenerationExpired` to `@kumiai/mls`.

## 0.13.5

### Patch Changes

- Run the added-leaf author-time check inside `commitWithEntries` again, after the ledger fold and admission gate, so an invitee leaf lapsed at tree time rejects with `LeafLapsedError` instead of the generic authoring-time error. `commitWithEntries` takes the clock as `now`, required when its proposals carry an Add.

## 0.13.4

### Patch Changes

- Require an injected `now: Now` clock (from `@sozai/runtime`) wherever MLS and key-package APIs read the current time; none falls back to `Date.now()` or `createRuntime()`.
  `createGroup`, `joinGroupExternal`, `renewLeaf`, `commitInvite`, `addDevice`, `assertRecoveryBinding`, `createKeyPackageBundle`, `createLastResortKeyPackageBundle`, `mintLeafCapability`, `mintTrustedGrant`, `attestTreeTime` and `recoverySignerEligible` take `now`, and so do the mls-hub key-package pool and last-resort provisioner.
  `recoverySignerEligible` takes a millisecond clock instead of seconds, `attestTreeTime` takes `now` instead of `time`, and `assertBindingAuthorTime` takes a `{ controller, nowSeconds }` object.
  mls-rpc `createRecoveryBindingState` and `createVerdictJudge` take a required clock.
  hub-store, hub-tunnel and hub-server no longer export their own `Now` aliases and use the one from `@sozai/runtime`.

## 0.13.3

### Patch Changes

- `createNobleCryptoProvider`'s `randomBytes` option now supplies every secret key, not only `rng.randomBytes`.
  Ed25519 signature keygen, HPKE `generateKeyPair` and the HPKE seal ephemeral key draw 32 bytes from it.
  Before, these three called noble's own `randomSecretKey()` and ignored the injected source.

- Read MLS and hub wall timestamps and local deadlines from injected clocks.

## 0.13.2

### Patch Changes

- Add an optional per-call `yield` policy to MLS ledger application, bootstrap, restoration, commit reception and builders.
  Pass `yield: false` to skip cooperative timer pauses inside host write transactions.
  The default remains enabled, with validation and persist ordering unchanged.
  Forward the option through `applyCommit` in `@kumiai/mls-rpc`.

## 0.13.1

### Patch Changes

- Route MLS Ed25519 signing and verification through the kokuin provider (GroupOptions.crypto, or NobleCryptoProviderOptions.crypto). Verification is now strict on every backend, so small-order and non-canonical signatures that lenient noble accepted are refused.

## 0.13.0

### Minor Changes

- Adopt kokuin 0.7, enkaku 0.23 and teikyo 0.5.

  Controller log folds are asynchronous in kokuin 0.7, which changes these contracts:

  - `GroupHandle` is built with `await GroupHandle.create(params)`, and `deriveGroup` returns a promise.
  - `foldChain`, `foldControllerLog`, the registry and member-root helpers, `treeTime`, `isLapsed` and
    `recoverySignerEligible` return promises.
  - `HandleAccess.replace` takes a guard returning a promise, and implementations must await it.
  - `PendingRecovery.judgeVerdict` returns a promise.
  - `DIDMethodResolver.resolveMember` takes `{ subject, member }`.

  `GroupHandle.registry` and `sendAdmission()` stay synchronous. Control state is computed first and
  published together, so readers never observe a partial update.

  Hosts can pass a kokuin `crypto` provider through `GroupOptions`, `GroupHandleParams` and
  `CreateHubParams`. Verification caches are kept per provider. MLS cryptography is unchanged.

  A crypto provider failure now rejects from `verifyLedgerEntry`, and from the ledger paths that call it, with the provider's own error. It used to read as an invalid token, so `applyLedgerEntries` silently dropped an authentic entry.

- Exported functions, constructors, methods and contract members with two or more parameters now take one flat params object, with options folded into it. `AppFrameStorageError` keeps the `Error` shape of `(message, options)`, and `precedesSequenceID` stays positional as a comparator.

### Patch Changes

- `attestedTreeTime` and `leafExpiry` reuse one fold per recorded controller log instead of re-verifying every signature in it on each frame.

## 0.12.4

### Patch Changes

- Every kumiai MLS context now carries `KUMIAI_KEY_RETENTION_CONFIG` (exported): 256 retained skipped keys per sender ratchet, one retained past epoch, and a 512-generation forward window, in place of ts-mls's 10, 4 and 200. One sender ratchet is spent across several lanes a receiver drains independently, so after a reconnect a newer frame on one lane could open first and move the ratchet past a backlog on another; every backlog frame beyond the 10th then failed with "Desired gen in the past" and was lost. A handle built on a context without a client config gets the same retention, and so does the handle a commit derives. In a group of three or more, frames a sender seals for the other peers fill each receiver's window, so steady-state persisted receiver state is about 42 KB for 3 members, 82 KB for 5 and 181 KB for 10.

## 0.12.3

### Patch Changes

- Add `GroupHandle.clone()`, an independent in-process copy of a group handle that skips serialization, ledger replay and signature verification. Use it in place of a serialize-and-restore round trip to get a private copy of a live handle.

## 0.12.1

### Patch Changes

- `revokeWithProof` proves an incarnation removal from the settled chain when the settlement keeps the removed incarnation as a tombstone. This uses kokuin controller 0.2.4 snapshot `u`, the `snapshotOf` default. The proof keeps the existing `{ chainIndex }` reference. An epoch proof or a drop index is still preferred whenever one exists, so 0.12.0 receivers keep accepting every removal they could prove before. A 0.12.0 member refuses a tombstone-only proof, so a host may stop capturing `removalEvidence` only once every member of its lifecycle groups runs 0.12.1 or later. Evidence is still needed when a settlement drops the tombstone. As in 0.12.0, seeding a registry from a log learns no removal from tombstones alone.

  Attest clocks are attributed only to an effective management member. A removed or denied incarnation sharing the issuer's DID no longer counts.

  Note missing from 0.12.0: a `holderGrant` on a direct (non-chained) controller leaf is refused with `holder-evidence-mismatch`. 0.11 accepted one without verifying it. Attach holder grants only to chained leaves.

## 0.12.0

### Minor Changes

- Introduce the breaking 0.12 management tier across all fourteen packages. Lifecycle groups require registry-seeding controller logs and support membership and member-rooted capability bindings. ControllerLog proofs carry exact denial, removal and reset effects, with survivor grants and retained removal evidence. Effective-member quorum time, admission-only epoch caps and recovery knowledge retention replace the previous lifecycle contracts. Wire shapes, persisted projections, adapters and conformance doubles follow the new surface.

  Recheck lifecycle knowledge atomically when adopting recovery candidates, including adoption retries.

  Reject log events authored by tombstoned member incarnations after stale root settlements.

  Reject unauthenticated no-op log updates and bound replay and effect-claim verification work.

  Verify lifecycle envelopes in order so renewal and attestation can share a commit.

  Cascade chained leaves when their required holder grant loses member authority.

  Use one effective-member clock predicate and skip attestations beyond the author’s lease.

  `HandleAccess.replace(next, guard)` requires a guard that implementations run on the live handle under the replacement lock. New `retainsKnownEffects` and `guardedReplace`; recovery adoption and revoke replace through them, and hosts adopt authored commits through `guardedReplace`.

## 0.11.0

### Minor Changes

- Adopt `@kokuin/controller` 0.2.1, `@kokuin/capability` 0.5.1 and `@kokuin/token` 0.6.1 for the 0.11 band.
  Wire and persisted formats remain unchanged: `prefix`, `proof` and `recordedLog` still carry signed-event arrays.
  Device revokes now use non-reset rotates whose state snapshots newly deny the device DID. Member-issued grants remain unsupported.

  `@kumiai/mls-rpc` and `@kumiai/mls-hub` inherit the `@kumiai/mls` behaviour change.
  `no-rev` means no revoking rotate for the subject.

## 0.10.9

### Patch Changes

- `GroupMember` gains optional `admission`: the leaf's HPKE key while the leaf still holds the KeyPackage leaf node it was Added with (until its own path or Update replaces it). A value that appears across a commit means the commit Added a leaf, including a stale-leaf replacement of the same DID.

  Upgrade `@kumiai/mls`, `@kumiai/mls-rpc` and `@kumiai/rpc` together. The rotation record is persisted before an advance and resolved after it, possibly after a restart: a record written while the port reported no admissions (rpc 0.10.9 over mls-rpc < 0.10.4 or mls < 0.10.9) holds `admissionsBefore: []`, and if it resolves after the port is upgraded, every leaf still holding its KeyPackage looks newly Added and the peer rotates on an ordinary commit while the rest of the group keeps the anchor.

## 0.10.8

### Patch Changes

- In lifecycle groups, `commitInvite` for a DID that still holds a leaf now replaces that stale leaf: the commit carries a Remove of the old leaf with the Add of the new key package. Every receiver's lifecycle gate accepts such a Remove only when the same commit adds exactly one key package for the removed leaf's DID, that DID holds no other leaf and is not denied, the removed leaf is not the committer's, and the added leaf passes the normal admission checks as a replacement of the old one (same DID and signature key, same controller, a controller binding strictly newer than the old one by capability `iat`, so a key package published under the leaf's current binding cannot replace it). More than one leaf for the admitted DID is refused with the new `DuplicateMemberLeafError`. Non-lifecycle groups and every other Remove authorisation are unchanged.

## 0.10.5

### Patch Changes

- Add `GroupHandle.advanceSenderGeneration(target, { maxSteps? })`: move this member's own application ratchet so the next `encrypt` uses generation `target`, at one KDF step per skipped generation instead of one empty encrypt each. The resulting state is the one the same number of empty encrypts leaves (retired chain secrets zeroed, epoch and other members untouched); a target at or below the current generation is a no-op, it refuses exactly where `encrypt` does, and `maxSteps` optionally bounds the distance. A failed advance leaves the handle unchanged.

## 0.10.4

### Patch Changes

- Restrict tree binding projection to lifecycle groups and skip unparseable leaf identities during reset re-admission projection.

## 0.10.3

### Patch Changes

- Allow reset-removed devices to rejoin with valid post-reset binding evidence while keeping subject and cascade revocations terminal.

## 0.10.2

### Patch Changes

- Require controller-signed holder evidence for chained leaf capabilities and preserve it through credential parsing and renewal. Evidence must be valid when the leaf capability is issued. Refuse empty invite recipient credential IDs.

  Chained leaves without holder evidence are now refused in every group, including lifecycle and non-lifecycle groups. An existing member with such a leaf has its next commit refused, and a Welcome containing such a leaf fails. Members must renew their chained leaves with evidence before upgrading.

- In lifecycle groups, revoking a trusted agent no longer cascades to a child leaf that carries its holder's own valid controller grant. Such a child stays valid for commits and Welcomes with its unchanged credential, while new capabilities from the revoked agent are still refused. A direct controller capability may replace a leaf issued by an agent the group recorded revoked, even when the current leaf's capability is newer.

- Update the `@kokuin/capability` dependency range to `^0.4.0`.

- Export didFromCredential and mergeReceiveSecretTree.

- Add self-removal proposal and commit helpers that preserve authenticated proposal senders and ignore stale proposals.

## 0.10.1

### Patch Changes

- Bound-leaf lifecycle and durable epoch-change log delivery.

  These patches break API and wire contracts. Kubun is the only consumer. The anchor version and `HANDSHAKE_VERSION` both stay at 1.

  Release order:
  - Release the kokuin capability child-expiry patch first.
  - Deploy hubs before or with peers.
  - Every lifecycle peer must run this release.

  **Lifecycle (`@kumiai/mls`)**
  - Groups can carry a controller. Its agents hold bound leaves that are verified against tree time, not a wall clock.
    - Genesis adds `controller`, `leafLifetime` and `trustedGrantLifetime`.
    - Creation, key packages and external joins accept a `ControllerBinding`.
    - `Invite.recipientDID` binds an invite to its recipient.
  - New lifecycle operations: `renewLeaf`, `removeLapsedLeaves`, `revokeWithProof` and `revocationOf`.
    - Helpers return speculative handles.
    - `confirmAdopted()` emits their control events once.
    - Ledger revocations are permanent.
  - `HISTORY_HORIZON` is 393,216 bytes. A commit passes only when its size after the commit is within the horizon or no larger than before it.
  - `assertFrameFits` and `FrameTooLargeError` bound every final frame.
  - New typed errors: `LeafBindingError`, `LeafLapsedError`, `RevokeProofError` and `InviteRecipientMismatchError`.
  - `foldEnvelope` takes a single `FoldEnvelopeParams` object.

  **Recovery (`@kumiai/mls-rpc`, `@kumiai/rpc`)**
  - A recovery is adopted only after counted confirmation through signed verdicts. This adds new rendezvous kinds.
  - Binding renewal uses `recoveryBinding` and `prepareRecovery`.
  - `applyRecovery` can return `{ renewalRequired: true }`.
  - `PendingRecovery` adds `epoch`, `confirmationKey`, `judgeVerdict` and `markBindingUnusable()`.

  **Durable log delivery (`@kumiai/rpc`)**
  - `GroupPeerMLSParams` requires an `AppOutbox` and `appOutboxLimit`.
  - Log dispatch resolves at durable acceptance. Delivery is at least once and in per-sender order, across epoch changes and restarts.
  - Hosts persist a commit cursor `{ position, epoch, stranded? }` through `getCommitCursor()` and `putCommitCursor()`.
  - `AnchorStore` holds `{ anchor, pending }`, a one-advance rotation record that is repaired at startup.
  - `HandleAccess.admission()` publishes a lock-free send snapshot.
  - `GroupPeer.commit` adds `holdLogSends`.
  - `publishRevokeProof` takes one `{ peer, mls, input, options }` object, with a host `serializeJournal` in `options`.
  - One live peer per group owns the outbox, the journal and the anchor store. To hand over, call `dispose()`, await `drained()`, then start the replacement.

  **Hub**
  - Every fetch result requires `gap: boolean`.
  - Log purge removes only a prefix of each topic, by position.
  - `AppWindowPruned.oldest` may be `null`.
  - New `retention-gap` strand kind.

  Full contracts: `docs/reference/` (mls-lifecycle, app-lane, lanes-and-retention, group-protocols).

## 0.10.0

### Minor Changes

- Ship in the 0.10 release band for acknowledged durable app-frame delivery. `@kumiai/rpc`
  adds opt-in at-least-once delivery of retained events, a pending-record port, handler frame
  identity, and retry and operator-drop behavior. `@kumiai/mls` adds staged decrypt and cleartext
  AAD reading; `@kumiai/mls-rpc` implements the atomic durable-open port. The conformance suite
  covers the new contract, and the remaining packages move together in the shared version band.

  **Breaking:** all app frames now use versioned AAD carrying authenticated log intent. 0.9 and
  0.10 peers cannot exchange app frames; a frame with the older bare-topic AAD is refused. Consumers
  implementing `GroupCrypto` must provide `frameAAD` and support the new `unwrap` options. Hosts opting in to
  durable delivery must atomically persist consumed-key state with each pending record, order
  handle saves, reject stale same-epoch writes, and avoid holding a database transaction while
  awaiting a peer or handle operation.

- **Breaking (types only):** `GroupHandle.processMessage` takes `Uint8Array | MlsFramedMessage`, and
  `processWelcome`'s `welcome` and `welcomeKeyPackageRefs` take `Uint8Array | Welcome` (ts-mls types).
  The old `Uint8Array | unknown` parameters collapsed to `unknown` and accepted anything at compile
  time. Runtime behaviour is unchanged. Callers that pass wire bytes need no change; a caller holding
  an untyped value (for example a Welcome decoded from JSON) must check it is a `Uint8Array` first.

### Patch Changes

- `decodeClientState` no longer aliases its input. ts-mls decoded secrets as views into the encoded bytes, and ratcheting zeroes consumed secrets in place, so a host that kept the bytes it restored from (a cache, or a retry after a failed transaction) found them corrupted by the next decrypt. Also exports `readCommitEntryIDs`, which reads the ledger-entry IDs a private Commit names without processing it.

- Expose commit strand observations and recovery lifecycle callbacks. `started` is dispatched asynchronously when the attempt begins, before its terminal event and while a port call may still be pending. Recovery attempts are single-flight, and `recover()` may drain re-enact entries left by an earlier automatic heal. Future-version handshake frames with unknown kinds now trigger healing, failed request publishes throw instead of timing out, and a ledger bootstrap completed later returns the owed re-enact entries. Disposal waits for ledger bootstraps already in progress.

  `@kumiai/mls` persists accepted received commits and proposals, plus ledger bootstrap, before notifications; this option does not persist application-message receive ratchets. Persist must write atomically and must not call back into the same handle while its mutex is held. A rejection restores prior in-memory state and must leave storage unchanged. Host callback errors do not undo a durable advance.

  `@kumiai/mls-rpc` persists recovery handles before adoption; if adoption throws, a restart loads the new stored handle. It uses the MLS handle persistence boundary for commits and ledger bootstrap, reports durable advances even if a host callback throws, and expires and zeroes recovery request keys on timers without requiring another request.

## 0.9.0

### Minor Changes

- Add authenticated-data (AAD) binding to the group application-message cryptographic layer. The `GroupHandle.encrypt()` and `GroupHandle.decrypt()` methods now accept an optional AAD parameter, and the `@kumiai/rpc` `GroupCrypto` port's `wrap()` and `unwrap()` operations now accept AAD and `expectedAAD` respectively. Each application message and directed frame is now cryptographically bound to the topicID on which it is published; a frame sealed for one topic cannot be opened on another. The AAD comparison is performed before the message is decrypted, preventing a wrong-topic frame from consuming a ratchet generation.

  **Breaking change:** Pre-upgrade retained application history is invalidated on upgrade. The upgrade drain now enforces the topic AAD constraint and advances the durable cursor past legacy empty-AAD frames. There is no legacy-acceptance code path for frames without AAD.

  This change does not modify topic-ID derivation logic or the durable commit and recovery-topic infrastructure.

## 0.8.0

### Minor Changes

- Align the shared pre-1.0 version band to 0.8.0. The twelve packages move as one minor band
  (AGENTS.md); the `topicID` schema narrowing (`@kumiai/hub-protocol`) raises the band, so the
  remaining packages take a no-op minor to keep every package on the same minor. No functional change
  in these packages.

## 0.7.0

### Minor Changes

- did:kokuin device verification: an MLS leaf can opt in to being a device of a `did:kokuin:` controller (profile). Adds the bound-leaf verify path (zero-I/O synchronous validation), the group-folded device registry and `kumiai.device` ledger entries (register/add/revoke/label with terminal revocation and `authority = controllerOf ?? id`), and observability surfaces over a `@sozai/event` emitter (`revokedDevices()`, `deviceRevoked`, `controllerBeaconChanged`, `announceControllerBeacon`, the advisory controller-log beacon). New deps `@kokuin/capability` and `@sozai/event` via the workspace catalog. Purely additive; floating `did:key`/`did:peer:4` leaves are unchanged.

## 0.6.0

### Minor Changes

- **Breaking (`@kumiai/mls`):** `GroupOptions.cache`, `GroupOptions.resolver`, the matching
  `GroupHandle` params and getters, and the exported `populateCacheFromCredential` are gone. Nothing
  in the package ever read or wrote either one, so a consumer passing a cache was getting a
  passthrough that would report a miss for a document it had been told would be there.

  `GroupMember` now carries `longForm`, the resolvable form of `id` — the leaf's long form for
  did:peer:4, `id` itself for did:key — and `GroupHandle.findMemberLongForm(id)` looks it up by
  either form. That is what a consumer needing a member's DID document should use: it reads the
  signed leaf rather than an unsigned copy beside it.

  The rest of the band takes the minor because all eleven packages share one pre-1.0 version band.

## 0.5.0

### Minor Changes

- Key-package provisioning: last-resort slot, pool replenishment, and drain defence.

  **Security.** An authorized attacker within quota could drain a victim's key-package pool, after
  which the victim could not be added to any group until they re-uploaded. Closed on four fronts: a
  per-DID last-resort slot that is never consumed and sits outside the storage cap; per-DID caps
  (`maxKeyPackagesPerDID` 100, `maxSubscriptionsPerDID` 1000) that reject rather than evict; a
  per-target consumption quota (`maxPerTargetConsumed`, 60/window) so minting throwaway requester DIDs
  no longer amplifies a drain; and automatic provisioning in the new `@kumiai/mls-hub`, without which
  no DID had a slot at all.

  `@kumiai/hub-conformance` gains a clause that one owner's last-resort package is never served for
  another. **An existing store may now fail it**: every other clause exercises a single DID, so a read
  missing `AND owner = ?` passed them all. A fetch for BOB returning ALICE's package Welcomes ALICE,
  who derives the epoch secrets, while the ledger grants the role to BOB.

  **Breaking.**
  - `HubStore.countKeyPackages(ownerDID)` is a **new required method**. `storeKeyPackage` takes an
    optional `notAfter`; an expired entry must be neither served, counted, nor charged against the cap.
  - `KeyPackagePool.ensureStocked()` and `LastResortProvisioner.ensureProvisioned()` return an
    `AsyncResult` from `@sozai/result`. Read `.value`, or branch on `result.isError()` to carry on
    through an outage. A transient condition returns `HubRetryableError`; a settled refusal throws
    `HubRefusedError` with its wire code.
  - `@kumiai/mls-hub`'s pool and last-resort records carry `kind: 'ordinary'` or `kind: 'last-resort'`.
    `KeyPackagePoolStore` and `LastResortStore` were structurally assignable, so a host wiring one
    store to both got no diagnostic on the wrong half — under which a single-use ordinary package
    could be installed in the hub's reusable last-resort slot. The discriminant makes them mutually
    unassignable, and both callers re-check `kind` on every read since a store adapter rebuilding
    records from its own columns can drop the field where no compiler sees it. **A store MUST persist
    `kind` and return it unchanged.**

  **Added.** `@kumiai/mls`: `createLastResortKeyPackageBundle` (extension `0x000A`, explicit 90-day
  lifetime — ts-mls's ~15-day default made the slot read healthy while every join through it failed),
  `LAST_RESORT_LIFETIME_DAYS`, `encodeKeyPackage`/`decodeKeyPackage` and the private-half equivalents,
  `keyPackageRef`. `@kumiai/mls-hub`: `createLastResortProvisioner`, `createKeyPackagePool`,
  `processWelcomeFromSources`. `@kumiai/hub-protocol`: `hub/v1/keypackage/status` (caller's own depth
  only, takes no `did`), a `lastResort` upload flag, and four coded errors —
  `HUB_AUTHORIZATION_DENIED`, `HUB_KEYPACKAGE_QUOTA`, `HUB_SUBSCRIPTION_QUOTA`,
  `HUB_KEYPACKAGE_FETCH_LIMIT`. `@kumiai/hub-client`: `uploadLastResortKeyPackage`.

  **Host obligations**, silent if missed: retain a last-resort bundle's `privatePackage` across a
  Welcome, and re-upload before its lifetime elapses. The `LastResortStore` port holds secret key
  material and MUST scope every method by owner DID.

- Bind MLS membership to the roster on both sides of an invite, and enforce `GroupAnchor.version`.

  **Security.** Membership could disagree with the roster: `commitInvite` handed whatever key package
  it was given to the Add proposal, and `defaultCommitPolicy` accepted an Add from an admin sender
  without looking at the added leaf — so a Welcome could reach an identity the roster granted nothing
  to, and no receiver could see the disagreement.

  `commitInvite` now throws the new `InviteRecipientMismatchError` when the key package's credential
  DID is not the identity the invite's last enacted `kumiai.role` entry grants a role to, and
  `defaultCommitPolicy` rejects an Add whose leaf credential names a DID holding no role in the
  commit's candidate roster.

  **Narrowings** — non-breaking for callers using `createInvite`, which produces exactly the required
  shape:
  - An invite enacting no `kumiai.role` entry for the group is refused. This includes an invite whose
    `ledgerEntries` equal the committer's own log.
  - A key package carrying a non-`basic` credential, or a `basic` credential whose identity bytes do
    not parse, is refused rather than accepted unread.
  - For a hand-assembled invite the invitee's grant must be the **last** `kumiai.role` entry. That
    ordering is now load-bearing.
  - MLS membership implies a roster grant: an Add absorbed by a commit that enacts no grant for the
    added DID is dropped by the committer and rejected by receivers. Commit the grant first, then let
    a later commit absorb the Add.

  Rejection is a plain `'reject'` with no new error type — `defaultCommitPolicy` returns ts-mls's
  `IncomingMessageAction`, which carries no reason; read the Add off `CommitRejectedError.proposals`
  to distinguish.

  `decodeGroupAnchor` now withholds the opaque `app` payload when an anchor's `version` exceeds
  `CURRENT_VERSION`, returning the structural anchor so a member still joins. Non-breaking —
  `CURRENT_VERSION` is the only value ever written. The contract this rests on is now stated: a
  `version` bump means `app` semantics changed and nothing else; any future control-relevant field
  belongs in a new GroupContext extension, never in the anchor.

- The group moves to the 0.5 band. Every publishable package shares one meaningful version — the minor
  while pre-1.0, the major after. Trailing segments still diverge freely: a package taking a patch
  release on its own does not move anyone else.

  `@kumiai/mls-hub` publishes for the first time in this release, at the band version.

  **Breaking.** Two dead exports removed while the band break makes it cheap, both unreachable in
  practice:
  - `@kumiai/mls` no longer exports the `GroupSyncScope` type — referenced by nothing, here or in any
    consumer.
  - `HubClient` no longer exposes the `rawClient` getter. `HubClient` now has one method per
    `HubProtocol` procedure, and a caller needing the underlying `Client<HubProtocol>` already holds
    it — `HubClientParams` takes it in.

## 0.4.0

### Minor Changes

- `GroupHandle.exportSecret(label, context, length)` — the RFC 9420 §8.5 exporter over this
  epoch's exporter secret. Per-epoch by construction, which is the only thing that cuts a removed
  member off from a name derived from it.

- `GroupHandle.decrypt(bytes)` — the counterpart to `encrypt`: opens an application message and
  returns the AEAD-authenticated sender's DID, which ts-mls's own `processMessage` does not
  surface.

- Forward-compatibility surface:
  - A third GroupContext extension type, `0xf102`, is reserved and advertised on every member
    leaf, so a future control extension can be installed into a live group without re-admitting
    every member.
  - `decodeClientState` throws a message-bearing error for an unknown version instead of returning
    `undefined` indistinguishably from a truncated read. Other decode failures are unchanged.
  - `MLSCredentialIdentity` gains `v?: 1`. An absent `v` reads as `1` **permanently** — a
    credential is baked into a leaf and covered by its signature, so identities written before
    this release live in leaves that can never be rewritten.

- Reserved namespaces now name kumiai: ledger entry types move from `group.*` to `kumiai.*`, and
  topic labels from `enkaku/*` to `kumiai/*`. `group.*` is freed for application entry types.

  **The type checker will not tell you.** `ROLE_ENTRY_TYPE`, `COMMIT_LABEL`, `INBOX_LABEL`,
  `RENDEZVOUS_LABEL` and `RECOVERY_REQUEST_TYPE` keep their names while their values move, so
  existing ledgers fold to a different head (recreate groups; no migration) and topics move
  (upgrade every peer together, or they partition silently).

### Patch Changes

- `bootstrapLedger` now fires `onLedgerEntries` for the entries it installs, deduped against what
  the handle already held. The commit path surfaced accepted entries while bootstrap replaced the
  whole ledger silently, so a host consuming that callback as an event stream was permanently
  unaware of everything enacted while it was away.

## 0.3.0

### Minor Changes

- Add the sealed recovery and ledger-gather surface (additive):
  - `createRecoveryRequest`, `sealGroupInfo`/`openSealedGroupInfo`, `sealLedger`/`openSealedLedger`
    and `processWelcomeOnce`.
  - A recovery reply carries a signed responder membership attestation and is authorized against
    the requester's own last-known roster leaf — HPKE base mode authenticates no responder, so the
    seal alone cannot tell a member's reply from an observer's forgery.
  - `sealLedger` seals only the responding handle's own ledger; a corrupt retained ephemeral key
    raises a distinct loud error rather than masquerading as "not for me".

## 0.2.0

### Minor Changes

- Enforce group permissions from a signed control ledger, and retire the capability chain.

  Authority is now a roster folded from a signed, anchor-rooted control ledger and enforced as a
  receiving-side commit policy: every peer independently refuses a commit whose author lacks the
  permission for it, on both the PrivateMessage and external-join (PublicMessage) paths. Breaking
  (pre-1.0):
  - `GroupPermission` narrows to `'admin' | 'member'`; `'read'` is removed. It was unenforceable —
    a group member holds the epoch secrets and derives the same application keys as anyone else.
  - The capability chain is gone. `Invite` becomes `{ groupID, inviterID, ledgerEntries }`;
    `MemberCredential` becomes `{ id, groupID }`; `restoreGroup`, `GroupHandle` and every
    construction site drop `rootCapability`. `createGroupCapability`, `delegateGroupMembership`
    and `validateGroupCapability` are removed. `GroupPermission` now lives in `roster.ts`.
  - An invite carries the full ordered ledger plus the invitee's signed role entry, and the joiner
    verifies the group-context ledger-head before folding, so a truncated or reordered ledger is
    rejected (`LedgerIncompleteError`).
  - A commit that enacts ledger entries advances the group-context ledger-head extension; a
    commit's `authenticatedData` carries a structured `ControlEnvelope { v, entries?, app? }`,
    whose `app` slot is opaque to the library.

- Serialize `GroupHandle` state mutations, zero retired secrets, and consolidate the receive path.

  Every async operation that reads-then-writes a handle's state now runs through one FIFO mutex
  per handle, so concurrent operations can no longer clobber a secret-tree advance or a
  key-schedule deletion. Synchronous getters stay synchronous. Breaking (pre-1.0):
  - `encrypt(plaintext)` returns framed wire `Uint8Array` instead of `{ message, consumed }`.
    Callers no longer need ts-mls encoders to put an application message on the wire, and retired
    secrets never cross the public boundary.
  - `decrypt` is removed. `processMessage` is the single receive path: an application message
    yields its plaintext bytes, an accepted handshake yields `null`, and a rejected commit throws
    `CommitRejectedError` with the state unchanged — erasing `decrypt`'s mutate-then-throw bug.
  - Retired `consumed` secret buffers are zeroed on the state-advancing paths, and deliberately
    not on the commit-producer path, where they alias still-live source key material.
  - `applyLedgerEntries` now runs on the handle mutex like the other state-mutating operations.

  Permission enforcement is also hardened against an authenticated-griefing stall: a received
  standalone proposal is judged by the same commit policy, and the commit producers filter the
  pending-proposal set against that policy before committing. Without both, any single member
  could permanently stall the group, including blocking an admin's attempt to evict them. A
  `group_context_extensions` commit must now also reproduce the group-context extension list
  exactly, with only `ledger_head` moved.

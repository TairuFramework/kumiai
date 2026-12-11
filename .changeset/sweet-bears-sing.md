---
"@kumiai/mls": minor
"@kumiai/mls-rpc": minor
"@kumiai/mls-hub": minor
"@kumiai/hub-client": minor
"@kumiai/rpc-conformance": minor
"@kumiai/rpc": minor
---

For the upcoming coordinated 0.14 release, move the MLS implementation behind packages/mls/src/engine and replace public ts-mls types with kumiai-owned APIs. This intent supplements the existing 0.14 band intent; no release is published by this change.

WIRE BREAK: kumiai's DHKEM ExtractAndExpand used extract label 'shared_secret' instead of RFC 9180 'eae_prk' since the 2026-06-21 setup. This is now fixed, and X25519 private keys are clamped at serialisation. Peers on old and new builds cannot open each other's Welcomes or HPKE-sealed recovery replies. All peers must upgrade together. Kumiai now interoperates with stock ts-mls.

Persisted state uses the v4 engine envelope (engine ID 1, format 1). A v3 row raises UnsupportedStateVersionError. Old persisted groups do not restore: drop affected state and recover or rejoin. There is no legacy reader, compatibility path, rewrap or dual-read, per the no-legacy-data rule. This supersedes the earlier pending 0.14 intent's v3 codec description. GroupStateStore columns remain unchanged.

Remove GroupHandle.state/context/create, raw-state restoreGroup, ClientState, encodeClientState/decodeClientState, sanitizeRatchetTree and mergeReceiveSecretTree. Use serializeGroupState, restoreGroupState, readGroupStateSummary, mergeReceiveState, clone and the public state accessors. processMessage accepts bytes only; DeserializedGroupState no longer exposes engine state.

Use members(): TreeView for roster snapshots and recovery sourceTree values, GroupExtension { type, data } and numeric LeafCapabilities in place of vendor tree, extension and capability types. CommitPolicy receives IncomingChange with kind-discriminated proposals; CommitRejectedError.proposals uses IncomingProposal. Remove the vendor Proposal, ProposalWithSender, IncomingMessageCallback, defaultProposalTypes, defaultCapabilities and makeCustomExtension exports. GroupOptions.cryptoProvider, the ciphersuites provider option and the noble provider exports are removed; use the kokuin crypto option. Ciphersuite descriptor exports remain available.

KeyPackageBundle contains branded publicPackage/privatePackage bytes and ownerDID. Replace the four key-package string codecs with keyPackageBytes/privateKeyPackageBytes, application base64 encoding where needed, and readKeyPackageInfo for identity, leaf signature public key, ciphersuite and lifetime; a non-basic credential throws UnsupportedCredentialError with its credentialType. Welcome inputs and welcomeKeyPackageRefs take bytes. Remove invite side-channel ratchet trees: Welcomes embed the tree, and Add commits require ratchetTreeExtension. GroupInfo retains its tree extension.

makeMLSCredential returns identity bytes; didFromCredential accepts them. Replace createDIDAuthenticationService and its dependency types with validateMemberCredential. KUMIAI_KEY_RETENTION_CONFIG renames retainKeysForGenerations to retainGenerations (256), retainKeysForEpochs to retainEpochs (1), and maximumForwardRatchetSteps to maxForwardSteps (512).

Biome restricts ts-mls imports in packages/*/src/** to packages/mls/src/engine/**, with four exact-file exemptions for independent peer fixtures in private testing packages; tests outside mls may use ts-mls only for independent peers, never kumiai engine state.

Internal test infrastructure: add private unpublished @kumiai/mls-testing and @kumiai/rpc-testing packages, the published @kumiai/mls-rpc-testing package, plus a repo-wide test forbidding cross-package relative test imports.

RPC conformance hosts must provide createBoundAdmission separately from createBoundRecovery. ConformanceBoundAdmission owns buildAdmission; ConformanceBoundRecovery no longer includes it, preserving independent admission authors and real recovery receivers.

Self-removal proposal authoring requires a persist callback. It durably reserves and consumes its handshake generation before returning the frame.

Rename the ciphersuite descriptor types to the stack abbreviation casing: KemDescriptor, KemKeyPair, KemEncapParams, KemEncapResult and KemDecapParams become KEMDescriptor, KEMKeyPair, KEMEncapParams, KEMEncapResult and KEMDecapParams.

Functions with three or more parameters take one named parameters object. Changed public signatures:

- `@kumiai/hub-client` publishWithin: `(sent, timeoutMs, peerDID, operation?)` -> `({ sent, timeoutMs, peerDID, operation? }: PublishWithinParams<T>)`, with PublishWithinParams exported.

Export named type DecodedHandshakeFrame from @kumiai/rpc.

## Atomic opened-frame persistence

Add `GroupStateStore.saveOpened` to atomically save the expected group state and an opened application frame.
Extend storage conformance coverage for successful saves, stale versions and duplicate frame IDs.
Move `createMemoryGroupStateStore` and `MemoryGroupStateStore` from `@kumiai/rpc-conformance` to the `@kumiai/mls-rpc-testing` package.
The memory store supports listing and completing opened frames, with copied payloads.

## Group state transaction scopes

Add the `GroupStateScopes` port and its reusable conformance suite.
The private memory world shares the memory store's cells and supports transaction overlays, group write locks and lock timeouts.

## Group handle registry

Add `GroupHandleRegistry` to `@kumiai/mls-rpc` over `GroupStateScopes` and `GroupStateStore`.
Expose save, seed and delete hooks, a replacement precondition, and explicit `settled` and `refresh` operations.
Preserve sender reservations, receive batching, staged opens and commit-time publication.

## Registry handle access and group crypto

Add `createRegistryHandleAccess` and `createRegistryGroupCrypto` to `@kumiai/mls-rpc`.
Support replacement preconditions, custom handle adoption, generic access refusals and a `beforeWrap` hook.
Run the crypto, pending-frame and GroupMLS conformance suites over the registry and memory world.

## Registry ports and scoped persistence

`@kumiai/mls-rpc` exports `GroupHandleRegistry<TScope>`, `createRegistryHandleAccess` and `createRegistryGroupCrypto`.
The registry errors are `MissingGroupMLSStateError`, `GroupHandleConflictError`, `GroupStateUncertainError` and `NoPublishedAdmissionError`.
`DisplacedGroupHandleError` reports crypto access after a handle's lineage changes.
The host ports are `GroupStateScopes<TScope>`, `GroupStateHooks<TScope>` and `GroupStatePrecondition<TScope>`.
Hook arguments use `GroupStateSaveInfo`, `GroupStateSeedInfo`, `GroupStateSeededInfo` and `GroupStateDeleteInfo`.

BREAKING: `GroupStateStore` requires `saveOpened`, which atomically saves state and its opened pending record.
A known frame ID keeps its first record.
BREAKING: `GroupStateStoreConformanceParams<TStore>` is generic over the store and requires `listOpened`.
`ConformanceGroupStateStore` requires `saveOpened`.
BREAKING: `createMemoryGroupStateStore` and `MemoryGroupStateStore` are available from the `@kumiai/mls-rpc-testing` package instead of `@kumiai/rpc-conformance`.
The memory store exposes `listOpened` and `completeOpened`.

`GroupHandleRegistryParams<TScope>` accepts a `logger` with host context already bound and has no `deviceID` parameter.
Registry methods take params objects: `readHandle({ groupID, fn, scope? })`, `withHandle({ groupID, fn, scope? })`,
`withHandleReplacing({ groupID, fn, scope? })`, `withHandleReplacingInTransaction({ groupID, scope, fn, options? })`,
`replaceHandle({ groupID, handle, scope?, requireNewerEpoch?, precondition?, guard? })`,
`deleteHandle({ groupID, scope, expected?, authoritativeHandle? })`, `isPersistedEpoch({ groupID, epoch, scope })`
and `seed({ groupID, handle, scope, replace? })`.
The access factory's optional `adoptHandle({ handle, guard, precondition? })` callback also takes a params object.

`@kumiai/rpc-conformance` exports `testGroupStateScopesConformance` with `concurrentBaseReads` and `concurrentTransactions` switches.
`@kumiai/mls-rpc` depends on `@kokuin/crypto`, `@sozai/event` and `@sozai/log`.

Registry final-review fixes:

- `seed` refuses a handle at the same or an older epoch than the group's tombstone.
- Delete preserves the store method receiver and publishes a tombstone only after a successful delete.
- A `withReceiveHandle` callback that finishes after disposal starts rejects with the exported `GroupHandleRegistryDisposedError` and does not deliver its decrypt result. Its message is `Group handle registry is disposed`.
- The scopes conformance suite requires read-your-writes. A transaction sees its just-written value, and the base scope sees it after commit. Base isolation during the transaction is checked only for stores with concurrent base reads.

Classify malformed commit companions with MalformedCommitCompanionError and propagate local handle failures without advancing the commit cursor. Export sealCommitCompanion for every commit publisher. External joins always prune the replaced leaf closure, and restored historical token sets reject uncited extras.

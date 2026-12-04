# Kubun adoption of the kumiai engine boundary

Prepared 4 December 2026 for the upcoming coordinated 0.14 release. No publish is part of this work.
Adopt the public API changes in `@kumiai/mls`, `@kumiai/mls-rpc` and `@kumiai/mls-hub` together.

Kubun file:line references below come from the "Kumiai milestone sync" session's 4 December 2026
report. All Kubun references are **verify before editing**. This work did not inspect Kubun's checkout.
The durable design is [Engine boundary slices 2 and 3](2026-12-03-engine-boundary-slices-2-3.md).

## Coordinated wire and persisted-state cut

**WIRE BREAK:** kumiai's DHKEM ExtractAndExpand used extract label `shared_secret` instead of
RFC 9180 `eae_prk` since the 2026-06-21 setup. This is now fixed, and X25519 private keys are clamped
at serialization. Peers on old and new builds cannot open each other's Welcomes or HPKE-sealed
recovery replies. **Kubun and Yosura must upgrade together.** Kumiai now interoperates with stock
ts-mls. Regenerate invitations and key-package inventory for the coordinated upgrade rather than
assuming old artifacts remain usable.

Persisted groups use the **v4 engine envelope**, with engine ID `1` and engine format `1` for ts-mls
2.0.x. A v3 row raises `UnsupportedStateVersionError`. Old persisted groups do not restore - drop
and recover or rejoin after upgrading. There is no legacy reader, compatibility path, rewrap or
dual-read, per the no-legacy-data rule. This supersedes the v3 description in the earlier pending
0.14 change intent. `SerializedGroupState.mlsState` remains opaque bytes; `GroupStateStore` columns
and the separate credential, epoch and ledger fields remain unchanged. Unknown engine IDs or formats
raise `UnsupportedEngineError`; malformed state is a separate failure.

## Removed API and replacements

| Removed or changed surface | Kubun replacement |
| --- | --- |
| `GroupHandle.state`, `GroupHandle.context`, `ClientState` | Public accessors: `ownLeafIndex`, `senderGeneration()`, `receiveGenerations()`, `receiveUnusedGenerations()`, `canAdvanceSender`, `pendingProposals()`, `members()` and `extensions()` |
| `GroupHandle.create`, `GroupHandleParams`, `restoreGroup`, `RestoreGroupParams`, `DeserializedGroupState.state` | Create/join through public group operations; restore through `restoreGroupState({ serialized, ...options })` |
| `encodeClientState`, `decodeClientState`, `sanitizeRatchetTree` | `serializeGroupState`, `restoreGroupState`, full validated `readGroupStateSummary`; `clone()` for independent handles |
| `mergeReceiveSecretTree`, `MergeReceiveSecretTreeParams` | `mergeReceiveState(durable, volatileBytes)` for checkpoints of the same member, lineage and epoch |
| Pre-decoded `processMessage` input | Pass framed `Uint8Array` bytes |
| Raw ratchet-tree reads and parameters | `members(): TreeView`, including MLS-RPC recovery `sourceTree`, `historySize` and `attestedTreeTime` |
| `GroupContextExtension`, `makeCustomExtension` | `GroupExtension` with `{ type: number, data: Uint8Array }` |
| `Capabilities`, `defaultCapabilities` | `LeafCapabilities` with numeric `versions`, `ciphersuites`, `extensions`, `proposals`, `credentials`; omit optional capabilities for defaults |
| `Proposal`, `ProposalWithSender`, `IncomingMessageCallback`, `defaultProposalTypes` | `CommitPolicy`, `IncomingChange`, `IncomingProposal`, `PendingProposal`, `ProposalSender`; delegate to `defaultCommitPolicy({ incoming: change, context })` |
| `GroupOptions.cryptoProvider`, `createNobleCryptoProvider`, `nobleCryptoProvider`, `NobleCryptoProviderOptions` | The kokuin `crypto` option; the engine constructs its MLS provider |
| Object-valued `KeyPackage` and `KeyPackageBundle` halves | `KeyPackageBytes`, `PrivateKeyPackageBytes`, `readKeyPackageInfo` |
| `encodeKeyPackage`, `decodeKeyPackage`, `encodePrivateKeyPackage`, `decodePrivateKeyPackage` | Already-byte bundles; validate/copy external bytes with `keyPackageBytes` and `privateKeyPackageBytes`, base64 encode/decode only at text storage or transport boundaries |
| Object-valued Welcome and `ProcessWelcomeParams.ratchetTree` | Welcome bytes only; `welcomeKeyPackageRefs` also takes bytes |
| `createDIDAuthenticationService`, `DIDAuthenticationDependencies`, `DIDAuthenticationDependenciesMayKeepDeniedIssuerParams` | `validateMemberCredential` and `ValidateMemberCredentialParams` |
| Engine credential objects | `makeMLSCredential` returns identity bytes; `didFromCredential` accepts identity bytes |

`TreeView` snapshots one epoch. `leafCount` includes blanks, `leaf(index)` returns null for blanks
and throws `RangeError` outside the view, and `leaves()` yields occupied leaves in ascending order.
Leaves carry `leafIndex`, identity bytes, signature public key and a lifetime or null for commit/update
leaves. Returned bytes are copies. Generation map keys retain their existing tree-node-index meaning.

Recheck `group-handle-registry.ts:140-179`, `group-mls.ts:238`, `group-peer-manager.ts:2265-2269`
and `commit-adoption.ts:337-344` for residual raw-state reads after the accessor migration.
Use `readGroupStateSummary` for group ID, epoch and tree hash rather than decoding engine bytes.
It performs full validated decoding, including the persisted epoch check.

## Key packages and invite path

`KeyPackageBundle` is `{ publicPackage: KeyPackageBytes; privatePackage: PrivateKeyPackageBytes;
ownerDID: string }`. Public bytes are RFC 9420 wire bytes. Private bytes are an engine-private payload
inside a version `1`, engine ID `1`, format `1` envelope. Never parse that payload in Kubun.
`readKeyPackageInfo(bundle.publicPackage)` returns `ciphersuite`, `notBefore`, `notAfter`,
identity bytes and the leaf `signaturePublicKey`. Own-agents admission passes that key to
`assertJoinBinding`. A non-basic credential makes `readKeyPackageInfo` throw `UnsupportedCredentialError`, whose
`credentialType` field carries the type. Lifetime values are bigint seconds. Constructors copy and validate input bytes.
Hub records still store canonical base64 strings.

Migrate `context/join.ts`, `invite-payload.ts`, `manager.ts`, `own-agents.ts` and
`join-request-identity.ts` to bytes and `readKeyPackageInfo`. Preserve `ownerDID` and obtain credential
identity from the accessor instead of reading a leaf object.

Hard cut the invite payload's side-channel ratchet tree at `manager.ts:1060,1096,1427`,
`context/group.ts:1169,1254`, and `join.ts:129` (the `context/join.ts` forwarder).
Remove the field, its JSON representation, types and every forwarder, including
`invite-payload.ts:51-57`. There is no compatibility reader. Both `commitInvite` and `addDevice`
embed the ratchet tree in the Welcome. Add commits require `ratchetTreeExtension: true`.
GroupInfo retains its tree extension for external joining and recovery.

## Policy, credential validation and retention

Update `group-mls.ts` and `group-peer-manager.ts` to `(change, context)` policy callbacks.
Switch on `change.kind`: commits expose `change.proposals` and `change.committer`, which is null
when absent; standalone proposals expose `change.proposal`. Switch on `proposal.kind` rather than
using `'remove' in proposal`. A Remove's target is `proposal.removed`. Self-removal is
`proposal.sender.kind === 'member' && proposal.removed === proposal.sender.leafIndex`.
`ProposalSender` is a member leaf index or `{ kind: 'nonMember' }`. `CommitRejectedError.proposals`
contains kumiai `IncomingProposal` values. Mandatory credential/lifecycle gates precede caller policy.
Standalone Add/Update proposals remain refused.

At `own-agents-handoff.ts:358`, replace authentication-service construction and the vendor credential
wrapper with `validateMemberCredential({ identity, signaturePublicKey, ...dependencies })`.
The supported dependencies are `crypto`, `yield`, `deviceDenySet`, `leafLifetime` and
`trustedGrantLifetime`. Preserve the current deny/lifetime callbacks. A `LeafBindingError` yields
false through this public validator.

Update retention reads and the comment at `ratchet-window-recovery.ts:7`:

| Previous key | New key | Value |
| --- | --- | --- |
| `retainKeysForGenerations` | `retainGenerations` | `256` |
| `retainKeysForEpochs` | `retainEpochs` | `1` |
| `maximumForwardRatchetSteps` | `maxForwardSteps` | `512` |

## Tests and enforcement

Migrate all **9 Kubun test files importing ts-mls** to independent peers: eight under
`plugin-p2p/test` (including `support/pending-group-crypto-fixture.ts`) and
`test-p2p-integration/test/admit-join-request.test.ts`. Re-enumerate the exact nine files before
editing; the local inventory does not preserve all nine names. Known related migration sites include
`own-agents-leave.test.ts:520-569` and the policy/re-export tests `commit-ingest-rejects-proposals`,
`group-anchor`, `own-agents-leave` and `sender-ratchet-restore`.

Independent peers generate and own stock ts-mls state from genesis or join through real key packages
and Welcomes. They author hostile frames as themselves. Keep the authenticated sender, claimed sender,
target leaf and original refusal/state-preservation assertions. Never decode kumiai snapshots or
transfer kumiai engine secrets to a peer. Use public lifecycle operations or an owned port fake for
higher-level setup; move engine-specific assertions to the owner package. Keep stock providers so
these scenarios continue to demonstrate interoperability.

The ts-mls lint rule restricts imports in `packages/*/src/**` to `packages/mls/src/engine/**`.
Its diagnostic is `Only packages/mls/src/engine may import ts-mls.` Four exact-file exemptions support
independent peer fixtures: `mls-testing/src/sender-data-oracle.ts` and
`mls-rpc-testing/src/{bound-author,independent-peer,real-group}.ts`, all under `packages/`.
Tests outside MLS may import root `ts-mls` only for independent peers, never kumiai engine state.
No ts-mls subpath imports or public testing exports are introduced.

RPC conformance hosts also supply separate `createBoundAdmission` and `createBoundRecovery` factories.
`ConformanceBoundAdmission` owns `buildAdmission`, which leaves `ConformanceBoundRecovery`.
Include `@kumiai/rpc-conformance` when updating custom contract hosts.

Internal test infrastructure: private unpublished `@kumiai/mls-testing`, `@kumiai/rpc-testing` and `@kumiai/mls-rpc-testing`, plus a repo-wide test forbidding cross-package relative test imports.

Validate the coordinated adoption with type checks and the migrated nine tests, byte key-package/hub
round trips, Welcome joins from both producers without side trees, v3 restore refusal and recovery,
policy self-removal/refusal behavior, and stock-peer Welcome/application interoperability.

## Self-removal persistence

Both `GroupHandle.proposeSelfRemoval` and the group-lifecycle `proposeSelfRemoval` entry point
now require a `persist` callback and throw without one. Persist the updated group before
publishing the proposal, including its consumed handshake reservation.

Update `packages/plugin-p2p/src/groups/own-agents.ts:757` and tests passing
`proposeSelfRemoval` to `withHandle` or `readHandle`: `access-default-ownership.test.ts`,
`own-agents-admission.test.ts`, `own-agents-handoff.test.ts` and `own-agents-leave.test.ts`.
These supplied Kubun references remain verify-before-editing; this task did not inspect Kubun.

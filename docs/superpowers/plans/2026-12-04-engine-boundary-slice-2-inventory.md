# Engine-boundary inventory

Verified against the current source tree. No files were written, no Git writes were made, and no subagents were used.

References below are repository-relative. Abbreviations:

| Prefix | Directory |
|---|---|
| `M/` | `packages/mls/src/` |
| `R/` | `packages/mls-rpc/src/` |
| `H/` | `packages/mls-hub/src/` |
| `MT/` | `packages/mls/test/` |
| `RT/` | `packages/mls-rpc/test/` |
| `HT/` | `packages/mls-hub/test/` |
| `IT/` | `tests/integration/test/` |

## A. Src symbol table

There are **29 source files with actual imports from `ts-mls`**, all in `packages/mls/src`. The barrel additionally re-exports from `ts-mls`.

“Public” means the file contributes exports reachable through `M/index.ts`. The leaking exports from those files are enumerated in B, including signatures that reach ts-mls through `GroupHandle`, `GroupOptions`, or another kumiai declaration.

| File:first import | Lines | Type-only imports | Value imports | Public |
|---|---:|---|---|---|
| `M/anchor.ts:1` | 200 | `Capabilities`, `GroupContextExtension` | `defaultCapabilities`, `makeCustomExtension` | Yes; B |
| `M/authentication.ts:27` | 684 | `AuthenticationService`, `Credential`, `CredentialBatchItem` | `defaultCredentialTypes` | Yes; B |
| `M/codec.ts:2` | 115 | `ClientState as MLSClientState`, `RatchetTree` | `clientStateDecoder`, `clientStateEncoder`, `encode` | Yes; B |
| `M/credential.ts:3` | 204 | `Credential` | `defaultCredentialTypes`, `isDefaultCredential` | Yes; `didFromCredential` |
| `M/crypto.ts:23` | 547 | `CiphersuiteImpl`, `CryptoProvider`, `Hash`, `Hpke`, `Kdf`, `Rng`, `Signature` | — | Yes; `createNobleCryptoProvider`, `nobleCryptoProvider` |
| `M/engine/proposals.ts:1` | 35 | `UnappliedProposals` | `isDefaultProposal` | No |
| `M/group-commit.ts:4` | 734 | `ClientState`, `DefaultProposal`, `GroupContextExtension`, `KeyPackage`, `LeafIndex`, `ProposalWithSender`, `UnappliedProposals` | `createCommit`, `defaultCredentialTypes`, `defaultProposalTypes`, `encode`, `isDefaultCredential`, `isDefaultProposal`, `mlsMessageEncoder`, `nodeTypes` | Yes; B |
| `M/group-context.ts:2` | 201 | `Capabilities`, `CiphersuiteName`, `ClientConfig`, `GroupContextExtension`, `KeyRetentionConfig`, `MlsContext` | `defaultCapabilities`, `defaultKeyPackageEqualityConfig`, `defaultLifetimeConfig`, `defaultPaddingConfig`, `getCiphersuiteImpl` | Yes; `KUMIAI_KEY_RETENTION_CONFIG` |
| `M/group-create.ts:4` | 245 | `ClientState` | `generateKeyPackageWithKey`, `createGroup as mlsCreateGroup` | Yes; B |
| `M/group-credential.ts:3` | 245 | `Credential`, `CustomExtension`, `Lifetime` | `defaultCredentialTypes`, `defaultLifetime`, `generateKeyPackageWithKey`, `greaseExtensions`, `makeCustomExtension` | Yes; B |
| `M/group-device.ts:3` | 295 | `DefaultProposal`, `KeyPackage` | `defaultCredentialTypes`, `defaultProposalTypes`, `encode`, `isDefaultCredential`, `mlsMessageEncoder` | Yes; B |
| `M/group-handle.ts:12` | 2587 | `IncomingMessageAction`, `IncomingMessageCallback`, `LeafNode`, `MlsContext`, `MlsFramedMessage`, `ProcessMessageResult`, `ProposalWithSender`, `SecretTree` | `contentTypes`, `createApplicationMessage`, `createProposal`, `decode`, `defaultCredentialTypes`, `defaultKeyRetentionConfig`, `defaultProposalTypes`, `encode`, `isDefaultCredential`, `isDefaultProposal`, `leafNodeSources`, `mlsExporter`, `mlsMessageDecoder`, `mlsMessageEncoder`, `processMessage as mlsProcessMessage`, `nodeTypes`, `senderTypes`, `UsageError`, `wireformats` | Yes; B |
| `M/group-info.ts:1` | 170 | `MlsGroupInfo` | `contentTypes`, `createGroupInfoWithExternalPubAndRatchetTree`, `decode`, `encode`, `mlsMessageDecoder`, `mlsMessageEncoder`, `protocolVersions`, `wireformats` | Yes; `ExportGroupInfoParams`, `exportGroupInfo` |
| `M/group-lifecycle.ts:15` | 711 | `ClientState`, `DefaultProposal` | `defaultProposalTypes`, `encode`, `isDefaultProposal`, `mlsMessageEncoder`, `nodeTypes` | Yes; B |
| `M/group-membership.ts:1` | 66 | `DefaultProposal` | `defaultProposalTypes`, `encode`, `mlsMessageEncoder` | Yes; B |
| `M/group-welcome.ts:3` | 455 | `ClientState`, `Credential`, `LeafIndex`, `Welcome` | `contentTypes`, `decode`, `defaultCredentialTypes`, `defaultProposalTypes`, `encode`, `generateKeyPackageWithKey`, `isDefaultCredential`, `isDefaultProposal`, `joinGroup as mlsJoinGroup`, `joinGroupExternal as mlsJoinGroupExternal`, `mlsMessageDecoder`, `mlsMessageEncoder`, `nodeTypes`, `proposalOrRefTypes`, `wireformats` | Yes; B |
| `M/head.ts:4` | 205 | `GroupContextExtension` | `makeCustomExtension` | Yes; B |
| `M/history.ts:8` | 97 | `ClientState` | `defaultCredentialTypes`, `isDefaultCredential`, `nodeTypes` | Yes; `HistorySizeParams`, `historySize` |
| `M/key-package-codec.ts:2` | 139 | `KeyPackage`, `PrivateKeyPackage` | `encode`, `keyPackageDecoder`, `keyPackageEncoder`, `makeKeyPackageRef`, `privateKeyPackageDecoder`, `privateKeyPackageEncoder` | Yes; B |
| `M/lifecycle-proof.ts:4` | 494 | `LeafNode` | `defaultCredentialTypes`, `isDefaultCredential`, `nodeTypes` | No |
| `M/lifecycle.ts:5` | 995 | `ClientState`, `GroupContextExtension`, `IncomingMessageCallback`, `LeafNode`, `ProposalWithSender`, `RatchetTree` | `defaultCredentialTypes`, `defaultProposalTypes`, `isDefaultCredential`, `isDefaultProposal`, `nodeTypes` | Yes; B |
| `M/pending-proposals.ts:1` | 15 | `UnappliedProposals` | `defaultProposalTypes`, `isDefaultProposal` | No |
| `M/policy.ts:3` | 371 | `GroupContextExtension`, `IncomingMessageAction`, `Proposal`, `ProposalWithSender` | `defaultProposalTypes`, `isDefaultProposal` | Yes; B |
| `M/recovery.ts:14` | 1002 | `GroupInfo` | `decode`, `encode`, `mlsMessageDecoder`, `mlsMessageEncoder`, `wireformats` | Yes; B |
| `M/secret-tree.ts:1` | 107 | `GenerationSecret`, `KeyAndNonce`, `MlsContext`, `SecretTree` | — | Yes; `MergeReceiveSecretTreeParams`, `mergeReceiveSecretTree` |
| `M/sender-data.ts:2` | 116 | `MlsContext` | — | No |
| `M/stale-leaf.ts:2` | 136 | `ClientState`, `LeafNode`, `ProposalWithSender` | `defaultCredentialTypes`, `defaultProposalTypes`, `isDefaultCredential`, `isDefaultProposal`, `nodeTypes` | Yes; its barrel exports do not name ts-mls types |
| `M/types.ts:3` | 96 | `Capabilities`, `CryptoProvider`, `GroupContextExtension`, `IncomingMessageCallback`, `KeyPackage`, `PrivateKeyPackage` | — | Yes; `GroupOptions`, `KeyPackageBundle` |
| `M/welcome-refs.ts:2` | 27 | `Welcome` | `decode`, `mlsMessageDecoder`, `wireformats` | Yes; `welcomeKeyPackageRefs` |
| `M/index.ts:2` — **re-exports, not imports** | 426 | `Capabilities`, `GroupContextExtension`, `IncomingMessageCallback`, `KeyPackage`, `Proposal`, `ProposalWithSender` | `defaultCapabilities`, `defaultProposalTypes`, `makeCustomExtension` | Public barrel |

No other `packages/*/src` file imports `ts-mls`.

## B. Public leak list

The following inventory follows current source declarations and their public signature dependencies. Implementation-only uses are excluded. Transitive wrappers are listed separately from their root declarations so that every affected barrel export is named.

### State and restore

| Declaration | Current reference | Leak |
|---|---|---|
| `ClientState` | `M/codec.ts:14` | Intersection with ts-mls `ClientState` |
| `decodeClientState` | `M/codec.ts:28` | Returns kumiai `ClientState` |
| `encodeClientState` | `M/codec.ts:84` | Takes kumiai `ClientState` |
| `sanitizeRatchetTree` | `M/codec.ts:113` | Returns `RatchetTree` |
| `GroupHandle` | `M/group-handle.ts:671` | Public engine state, context, policy and framed-message signatures |
| `GroupHandle.create` | `M/group-handle.ts:697` | Takes `GroupHandleParams` |
| `GroupHandle.state` | `M/group-handle.ts:890` | Returns kumiai `ClientState` |
| `GroupHandle.context` | `M/group-handle.ts:894` | Returns `MlsContext` |
| `GroupHandleParams` | `M/group-handle.ts:608` | `state: ClientState`, `context: MlsContext`, `commitPolicy?: IncomingMessageCallback` |
| `GroupHandleProcessMessageParams` | `M/group-handle.ts:664` | `message: Uint8Array \| MlsFramedMessage`; callback |
| `RestoreGroupParams` | `M/group-create.ts:222` | `state: ClientState`; `GroupOptions` |
| `restoreGroup` | `M/group-create.ts:230` | Takes `RestoreGroupParams`; returns `GroupHandle` |
| `DeserializedGroupState` | `M/group-state.ts:43` | `state: ClientState` |
| `deserializeGroupState` | `M/group-state.ts:119` | Returns `DeserializedGroupState` |
| `MergeReceiveSecretTreeParams` | `M/secret-tree.ts:18` | Two `SecretTree` fields |
| `mergeReceiveSecretTree` | `M/secret-tree.ts:24` | Takes and returns `SecretTree` |

`SerializedGroupState`, `GroupStateSummary`, `readGroupStateSummary`, and `mergeReceiveState` have engine-free public signatures. Their implementations still use engine state.

### Tree

| Exported names | Current references | Leak |
|---|---|---|
| `HistorySizeParams`, `historySize` | `M/history.ts:66,72` | `ClientState['ratchetTree']` |
| `AttestedTreeTimeParams`, `attestedTreeTime` | `M/lifecycle.ts:88,95` | `ClientState['ratchetTree']` |
| `PreservationClockParams`, `preservationClock` | `M/group-lifecycle.ts:240,246` | `candidateTree: ClientState['ratchetTree']` |
| `JoinGroupExternalResult`, `joinGroupExternal` | `M/group-welcome.ts:248,262` | `sourceTree: ClientState['ratchetTree']` |

The `JoinGroupExternalResult.sourceTree` root is not explicitly covered by the replacement list in design §3. It is public despite its `@internal` comment.

In `mls-rpc`, `VerdictJudgeParams.sourceTree` and `RecoveryCandidate.sourceTree` are at `R/recovery.ts:38,48`. Those names are **not re-exported by `R/index.ts`**, but their module declarations still name the engine tree.

### Commit policy

| Exported names | Current references | Leak |
|---|---|---|
| `IncomingMessageCallback`, `Proposal`, `ProposalWithSender` | `M/index.ts:5,7,8` | Direct ts-mls re-exports |
| `defaultProposalTypes` | `M/index.ts:10` | Direct ts-mls value re-export |
| `CommitRejectedErrorParams`, `CommitRejectedError` | `M/group-handle.ts:292,300` | `Array<ProposalWithSender>` |
| `CommitRejectedError.proposals` | `M/group-handle.ts:317` | Returns `Array<ProposalWithSender>` |
| `DefaultCommitPolicyParams`, `defaultCommitPolicy` | `M/policy.ts:299,318` | Local `IncomingMessage` projection and `IncomingMessageAction` |
| `GroupOptions` | `M/types.ts:17` | `commitPolicy?: IncomingMessageCallback` |
| `GroupHandleParams` | `M/group-handle.ts:608` | Callback |
| `GroupHandleProcessMessageParams` | `M/group-handle.ts:664` | Callback |

`defaultProposalTypes` is an engine-owned direct re-export, but its literal object declaration does not itself name another ts-mls type.

### Extensions and capabilities

| Exported names | Current references | Leak |
|---|---|---|
| `Capabilities`, `GroupContextExtension` | `M/index.ts:3,4` | Direct re-exports |
| `defaultCapabilities`, `makeCustomExtension` | `M/index.ts:10` | Return `Capabilities` / `CustomExtension` |
| `GroupOptions` | `M/types.ts:17` | `extensions`, `capabilities` |
| `buildGroupAnchorExtension` | `M/anchor.ts:119` | Returns `GroupContextExtension` |
| `buildCurrentGroupAnchorExtension` | `M/anchor.ts:132` | Returns `GroupContextExtension` |
| `controlCapabilities` | `M/anchor.ts:148` | Returns `Capabilities` |
| `readGroupAnchorExtension` | `M/anchor.ts:174` | Returns `GroupContextExtension \| null` |
| `readGroupAnchor` | `M/anchor.ts:189` | Takes `Pick<GroupHandle, 'state'>` |
| `buildLedgerHeadExtension` | `M/head.ts:135` | Returns `GroupContextExtension` |
| `readLedgerHeadExtension` | `M/head.ts:154` | Returns `GroupContextExtension \| null` |
| `readLedgerHead` | `M/head.ts:165` | Takes `GroupHandle` |
| `CommitPolicyContext` | `M/policy.ts:28` | `currentExtensions: Array<GroupContextExtension>` |

`BuildCurrentGroupAnchorExtensionParams` itself does not name a ts-mls type.

### Crypto

| Exported names | Current references | Leak |
|---|---|---|
| `GroupOptions` | `M/types.ts:17,27` | `cryptoProvider?: CryptoProvider` |
| `createNobleCryptoProvider` | `M/crypto.ts:522` | Returns ts-mls `CryptoProvider` |
| `nobleCryptoProvider` | `M/crypto.ts:547` | ts-mls `CryptoProvider` |
| `GroupHandle.context`, `GroupHandleParams` | `M/group-handle.ts:894,608` | `MlsContext` |

`NobleCryptoProviderOptions` does not itself name a ts-mls type.

### Key packages

| Exported names | Current references | Leak |
|---|---|---|
| `KeyPackage` | `M/index.ts:6` | Direct re-export |
| `KeyPackageBundle` | `M/types.ts:80` | `KeyPackage`, `PrivateKeyPackage` |
| `encodeKeyPackage`, `decodeKeyPackage` | `M/key-package-codec.ts:27,61` | `KeyPackage` |
| `encodePrivateKeyPackage`, `decodePrivateKeyPackage` | `M/key-package-codec.ts:91,103` | `PrivateKeyPackage` |
| `KeyPackageRefParams`, `keyPackageRef` | `M/key-package-codec.ts:122,133` | `KeyPackage`; also `GroupOptions` |
| `CommitInviteParams`, `commitInvite` | `M/group-commit.ts:595,625` | `keyPackage: KeyPackage` |
| `AddDeviceParams`, `addDevice` | `M/group-device.ts:125,140` | `keyPackage: KeyPackage` |
| `CreateKeyPackageBundleParams`, `createKeyPackageBundle` | `M/group-credential.ts:139,145` | `GroupOptions`; bundle result |
| `CreateLastResortKeyPackageBundleParams`, `createLastResortKeyPackageBundle` | `M/group-credential.ts:193,215` | `GroupOptions`; bundle result |

### Welcome

| Exported names | Current references | Leak |
|---|---|---|
| `ProcessWelcomeParams`, `processWelcome` | `M/group-welcome.ts:53,69` | `Welcome \| Uint8Array`, bundle, options |
| `ProcessWelcomeOnceParams`, `processWelcomeOnce` | `M/group-welcome.ts:182,207` | `ProcessWelcomeParams` |
| `welcomeKeyPackageRefs` | `M/welcome-refs.ts:13` | Takes `Welcome \| Uint8Array` |
| `ProcessWelcomeResult` | `M/group-welcome.ts:48` | `GroupHandle` |

The side tree is typed `unknown`, so it is a runtime engine-object leak rather than a named ts-mls type leak.

### Credentials and retention

| Exported names | Current references | Leak |
|---|---|---|
| `DIDAuthenticationDependenciesMayKeepDeniedIssuerParams` | `M/authentication.ts:114` | `Credential` |
| `DIDAuthenticationDependencies` | `M/authentication.ts:119` | Callback using the preceding params |
| `createDIDAuthenticationService` | `M/authentication.ts:659` | Returns `AuthenticationService`; credential callback |
| `didFromCredential` | `M/credential.ts:191` | Takes `Credential` |
| `makeMLSCredential` | `M/group-credential.ts:29` | Returns `Credential` |
| `KUMIAI_KEY_RETENTION_CONFIG` | `M/group-context.ts:54` | Annotated `KeyRetentionConfig` |

### Additional exported wrappers through the preceding roots

Every name below is exported by `M/index.ts` and reaches a preceding root through its public parameters or result. This completes the affected export list without repeating the root entries above.

| Declaration file | Exported names and current declaration lines |
|---|---|
| `M/frame.ts` | `decryptFramed:12` |
| `M/group-commit.ts` | `CreateInviteParams:95`, `createInvite:113`, `CommitLedgerEntriesResult:523`, `CommitLedgerEntriesParams:531`, `commitLedgerEntries:555`, `CommitInviteResult:580` |
| `M/group-create.ts` | `CreateGroupResult:29`, `CreateGroupParams:34`, `createGroup:43` |
| `M/group-device.ts` | `DeviceWriteResult:20`, `RegisterDeviceParams:33`, `registerDevice:45`, `LabelDeviceParams:82`, `labelDevice:92`, `RevokeDeviceParams:201`, `revokeDevice:214`, `AnnounceControllerBeaconParams:252`, `announceControllerBeacon:264` |
| `M/group-handle.ts` | `RegistryAtParams:162`, `registryAt:167`, `GroupHandleBootstrapLedgerParams:629` |
| `M/group-info.ts` | `ExportGroupInfoParams:146`, `exportGroupInfo:156` |
| `M/group-lifecycle.ts` | `CommitResult:64`, `ControllerLogDeltaParams:66`, `controllerLogDelta:71`, `PublishControllerLogParams:130`, `publishControllerLog:135`, `proposeSelfRemoval:175`, `commitSelfRemovals:188`, `RevokeBuildResult:222`, `AttestTreeTimeParams:279`, `attestTreeTime:284`, `RenewLeafParams:350`, `renewLeaf:358`, `RemoveLapsedLeavesResult:448`, `removeLapsedLeaves:454`, `SurvivorTargetsParams:518`, `survivorTargets:523`, `RevokeWithProofParams:561`, `revokeWithProof:563` |
| `M/group-membership.ts` | `RemoveMemberResult:7`, `RemoveMemberParams:18`, `removeMember:37` |
| `M/group-state.ts` | `serializeGroupState:68`, `restoreGroupState:129` |
| `M/group-welcome.ts` | `JoinGroupExternalParamsBeforeBindingParams:223`, `JoinGroupExternalParams:228` |
| `M/lifecycle.ts` | `AssertRecoveryBindingParams:945`, `assertRecoveryBinding:954` |
| `M/recovery.ts` | `CreateRecoveryRequestParams:392`, `createRecoveryRequest:418`, `SealGroupInfoParams:542`, `sealGroupInfo:568`, `OpenSealedGroupInfoParams:596`, `openSealedGroupInfo:775`, `openRecoveryGroupInfo:788`, `SealLedgerParams:916`, `sealLedger:948`, `OpenSealedLedgerParams:959`, `openSealedLedger:983` |
| `M/recovery-verdict.ts` | `ConfirmationKeyParams:58`, `confirmationKey:64`, `SealRecoveryVerdictParams:108`, `sealRecoveryVerdict:116`, `openRecoveryVerdict:141`, `RecoverySignerEligibleParams:175`, `recoverySignerEligible:183` |
| `M/registry.ts` | `RevocationOfParams:772`, `revocationOf:778` |

### `@kumiai/mls-rpc` barrel

These **24 exported names** reach ts-mls through `GroupHandle`, `HandleAccess`, registry callbacks or related kumiai declarations.

| File | Names and declaration lines |
|---|---|
| `R/access.ts` | `HandleAccessReplaceParams:6`, `HandleAccessOpenParams:11`, `HandleAccess:16`, `retainsKnownEffects:31`, `GuardedReplaceParams:44`, `guardedReplace:54`, `SimpleHandleAccessParams:67`, `simpleHandleAccess:73` |
| `R/apply-commit.ts` | `ApplyCommitParams:17`, `applyCommit:63` |
| `R/crypto.ts` | `DeriveEntryKeyParams:54`, `deriveEntryKey:59`, `GroupCryptoParams:107`, `createGroupCrypto:144` |
| `R/encryptor.ts` | `MLSEncryptorRegistry:28`, `MLSEncryptorParams:45`, `MLSEncryptor:103` |
| `R/mls.ts` | `GroupMLSParams:95`, `deriveRecoverySecret:189`, `createGroupMLS:223` |
| `R/revoke.ts` | `RevokeJournalOptions:13`, `PublishRevokeResult:18`, `PublishRevokeProofParams:22`, `publishRevokeProof:29` |

### `@kumiai/mls-hub` barrel

These **10 exported names** reach the bundle, options, Welcome or handle roots.

| File | Names and declaration lines |
|---|---|
| `H/join.ts` | `BundleSource:18`, `ProcessWelcomeFromSourcesParams:23`, `ProcessWelcomeFromSourcesResult:27`, `processWelcomeFromSources:49` |
| `H/pool.ts` | `KeyPackagePoolParams:23`, `KeyPackagePool:46`, `createKeyPackagePool:71` |
| `H/provisioner.ts` | `LastResortProvisionerParams:24`, `LastResortProvisioner:46`, `createLastResortProvisioner:75` |

## C. Test break sites

Counts are **distinct source lines per category**, including imports of the named helpers. Multiple occurrences on one line count once. Categories overlap.

`S` excludes `DeserializedGroupState.state`; those accesses appear under `K`. `T` includes named `ratchetTree` fields in engine-peer tests and test fixtures as well as kumiai Welcome parameters.

| Code | Category | Files | Lines |
|---|---|---:|---:|
| S | `.state` on `GroupHandle` | 96 | 637 |
| C | `.context` on `GroupHandle` | 39 | 143 |
| D | `encodeClientState`, `decodeClientState`, `sanitizeRatchetTree` | 24 | 180 |
| R | Calls to `restoreGroup` or `GroupHandle.create` | 40 | 82 |
| P | `cryptoProvider`, `createNobleCryptoProvider`, `nobleCryptoProvider` | 4 | 22 |
| T | `ratchetTree` fields/parameters | 65 | 224 |
| B | Bundle object fields or key-package encode/decode helpers | 87 | 446 |
| F | Handle `processMessage` with a pre-decoded frame | 2 | 5 |
| K | Merge/retention helpers and deserialized engine state | 7 | 27 |
| X | Listed removed symbols imported from `@kumiai/mls` | 0 | 0 |

### Per-file sites

Each entry has the form `file: category=line numbers`. Prefixes are defined at the start of this inventory.

```text
MT/advance-sender-generation.test.ts:
 S=101,109,145,146,236,252,262,266,287,296,331,334,343,351,353,369,371,379,423,432,440,453,461,479,528,562,565,578,593,595,598,605,608,612,628,629,634,637,639,642,671,699,701,703,705,707,718,723,736,742,746,752,759,768,784,790,793,796,802,811,813
 C=136,139,140,526,530,537,558,571,578,593,604,639,667,674,685,718,736,752
 D=24,109,236,252,262,266,287,296,369,371,379,423,432,440,453,461,465,479,562,565,595,598,616,629,634,642,645,699,703,710,742,746,759,784,790,796,802
 R=112,114,425,455,464,647,712,761
 P=25,188,429,459,468,765; T=101; B=93

MT/anchor.test.ts: B=256
MT/app-message.test.ts: S=58; T=58; B=50
MT/authentication-bound.test.ts: S=819; C=955,959,1233,1242; T=819; B=783,1222
MT/cascade-exemption.test.ts: S=248,264; T=264; B=442
MT/codec.test.ts:
 S=84,90,92,104,114,124,145,163,179,190,202,205,224,244,256,272,287,302,319,356,378,436
 C=204
 D=15,16,17,25,32,38,47,84,85,104,112,129,144,162,179,181,191,193,211,224,227,246,255,260,271,276,288,293,304,309,342,369,380,392,422,436,442,452
MT/commit-header.test.ts: B=43,75,136,167,318
MT/commit-path-leaf.test.ts: S=109; T=30; B=161,217
MT/commit-rejected-payload.test.ts: S=74; T=74; B=66,111,159
MT/controller-log-entries.test.ts:
 S=68,294,389,393,445,530,661,667,756,758,760
 C=52,100,105; R=704,737; T=68,294,445,667,668,760,761
 B=253,272,333,356,372,391,447,687,700,701,720,733,734,805,813,824,861,869
MT/credential-controller.test.ts: S=87,92; T=87,92; B=169
MT/crypto-provider.test.ts: S=189,215; R=188,214; B=593
MT/crypto.test.ts:
 P=27,29,41,451,452,457,463,476,505,600
 T=95,133,206,277,576
 B=68,69,79,93,94,111,112,123,131,132,185,186,197,204,205,256,257,268,275,276,554,555,566,574,575
MT/decrypt-staged.test.ts:
 S=58,95,100,101,111,125,141,152,166,181,188,189,201
 C=96,142; D=5,66,95,111,125,141,152,181,188,189; R=68
 T=58,166,201; B=50
MT/device-attacks.test.ts: B=75
MT/device-authority.test.ts: S=187,222; R=187,222
MT/device-events.test.ts: S=59,68,178,188,366,430,523; R=61,177,187,365,429,522
MT/device-write.test.ts:
 S=118,430,436,477
 C=57,79,85,86,87,88,89,92,106,124,127,134,140,281,435,476
 B=266,353
MT/epoch-cap.test.ts: B=222,245,268,290,329,378,391
MT/exporter.test.ts: S=68; T=68; B=60
MT/external-rejoin.test.ts:
 S=204,277,340,423,465,529,603,631,786; C=790
 T=204,277,340,423,465,529,603,631,786
 B=196,221,332,359,415,457,521,595,622,651
 F=260,389,682,683

MT/fixtures/device-harness.ts: S=126; T=126; B=117,199
MT/fixtures/lifecycle-ledger.ts: S=117,166,172; C=116,165; R=131; B=120,128,129
MT/fixtures/lifecycle-pipeline.ts:
 S=219,220,236,261,367,386,399,447
 C=217,270,392,398,446; R=307,336; T=219,220,240,387
 B=286,304,305,333,334,374,375,415
MT/fixtures/lifecycle-scenario.ts: S=59; C=56; R=58
MT/frame.test.ts: S=57; T=57; B=49
MT/group-clone-bench.test.ts: S=36,58; D=5,36,39,58; R=41
MT/group-clone.test.ts:
 S=78,105,119,121,129,145,146,147,149,150,151,154,155,158,159,160,161,163,170,175,179,182,186,188,192,194,204,221,294,302,326
 C=235,241,242,245,252,253,255,262,267,268,269,270,296,300,301,304,310,316,318
 D=13,105,119,154,163,170,175,179,182,186,188,192,194,204,221
 R=107,293; T=78; B=70,256,258,263,264
MT/group-context.test.ts: S=51; T=51; B=43; K=11,61
MT/group-lifecycle.test.ts:
 S=111,112,120,121,123,124,125,193,198,212,225,228,311,319,328,359,416,478,487,488,578,592,656,664,665,771,786,846,879,963,973,1224,1227
 T=111,121,125,126,311,319,328,359,416,478,487,578,592,656,664,665
 B=601,1280
MT/group-state-merge.test.ts:
 S=58,276,277; D=4,78; T=58; B=50,109
 K=76,125,137,147,159,171,187,209,229
MT/group-state-summary.test.ts:
 S=51,62,105,106,121,124,131,132,135; D=104; T=51; B=43
MT/group-state.test.ts:
 S=61,130,156,159,174; C=129,158; D=5,134; R=162; T=61; B=53
 K=138,140,169

MT/group.test.ts:
 S=150,185,228,272,309,330,371,442,499,594,674,839,880,898,948,985,1031,1124,1194,1356,1476,1478,1479,1509,1552,1584,1589,1919,1928,2329,2383,2436,2502,2556,2664,2724,2800,2859,2988,3073,3125,3482,3521,3602,3754,3763,3770,3773,3781,3786,3790,3802,3805,3904
 C=1583,3552,3753,3769,3786,3801,3922
 D=25,1919,1928; R=1485,1508,2555,3481,3903
 T=150,185,228,272,309,330,371,442,499,594,674,839,880,898,907,948,985,993,1031,1124,1194,1339,1340,1552,2329,2383,2436,2502,2664,2724,2800,2859,2988,3073,3125,3521,3602
 B=137,177,220,263,301,322,363,390,420,459,491,514,562,618,666,690,725,763,783,830,872,894,940,962,981,1022,1064,1078,1116,1142,1187,1237,1275,1320,1455,1544,1667,1698,1716,1995,2015,2108,2156,2201,2228,2282,2309,2375,2428,2453,2494,2549,2602,2656,2716,2758,2792,2851,2980,3057,3107,3511,3554,3555,3594,3616,3755,3803

MT/groupcontext-extension.test.ts: S=84,116,210; C=209; B=104,137,194,249,275,307,331,362
MT/history-size.test.ts: S=100,112,125,132; T=100,112,125,132; B=234
MT/holder-evidence.test.ts: B=84,119,205,295,348,468
MT/inspect-group-info.test.ts: S=91; T=91; B=50,83
MT/invite-recipient-binding.test.ts:
 B=80,111,125,152,197,226,266,285,318,363,372,405,407,453,479,484
MT/key-package-codec.test.ts:
 S=128; T=128
 B=13,14,15,16,28,34,40,50,51,61,66,70,75,76,103,139,140,145,146,154,157,164,169,173,178,179,188,189,190,196,200,206
MT/kubun-helpers.test.ts: K=5,65,83,84,103
MT/last-resort-keypackage.test.ts:
 S=105,160,188; T=105,160,188; B=23,34,51,97,152,180,211,219,262,273,275
MT/leaf-key-rotation.test.ts:
 S=105,118,119,143,155,169,176,177,198; C=49,58; T=25,105; B=97,135,191
MT/ledger-bootstrap.test.ts: S=85,220,263,344,358,372; R=219,262,343; T=85; B=74
MT/ledger-memo.test.ts: S=21,50,208,228; D=4,21,228; R=23,230; T=208; B=199
MT/lifecycle-invite.test.ts:
 S=269,397,476,488,518,526,536,541,542,547,573,575,588,590,594,604,620,649,867
 T=269,397,518,526,536,542,547,564,575,587,588,620,649,867
 B=84,107,116,163,169,214,230,239,247,255,482,558,599,619,820,893
MT/lifecycle-pipeline.test.ts:
 S=121,126,156,159,170,197,198,221,225,333,336,390,398,428,433,438,454,458,493,514,726,730,766,822,834,865,869,877,884,903,996,1085,1089,1123,1338
 C=492,1329; T=197,198,333,336,564,766,822,834,876,877,884,903
 B=352,600,861,902,985; F=496
MT/lifecycle-proof.test.ts: S=484,489,619,648,701,917,951,958,1494; R=488,647,950
MT/member-long-form.test.ts: S=75; T=75; B=66
MT/member-removal.test.ts: S=432,640,680,795,1097; R=431; T=640,795,1097; B=451,481,859
MT/ordinary-keypackage-lifetime.test.ts: B=12,33,34
MT/out-of-order-retention.test.ts:
 S=59,123,134,156; C=154,162; D=4,123,134; R=122,133,155
 T=59; B=51; K=14,90,106,162
MT/pending-proposals.test.ts: S=26,131,143; C=25; R=29; B=192,199
MT/persist-boundary.test.ts:
 S=40,101,117,130,184,188,193,199,232,237,240,244,250,251,255,292
 C=187,236; R=41,53; T=101,184,232,292; B=92,176,224,284
MT/read-message-aad.test.ts: S=78; T=78; B=69
MT/receive-prejudge.test.ts: S=54,80,85,94; C=84; T=54; B=46,68
MT/recovery-forgery.test.ts:
 S=129,629; C=246,295,298,337,340,393,396,631
 R=268; T=129; B=118,200,201,296,338,394
MT/recovery-ledger.test.ts: S=81,206,217,225; C=163,246,683,745; T=81; B=70
MT/recovery-verdict.test.ts: S=95; T=95
MT/recovery.test.ts: S=86,234,244,255,624,625,626; C=264,490; T=86,121; B=75,610
MT/registry-log.test.ts: S=754,757
MT/reset-readmission.test.ts:
 S=103,498; C=157,191,223,341,531,591
 B=100,138,163,165,188,192,219,224,348,349,356,371,391,444,463,515,554,597
MT/retention-state-size.test.ts: S=52,78,87; C=78; D=5,87; T=52; B=43; K=14,68
MT/self-removal.test.ts:
 S=32,34,42,44,45,52,67,73,86,87,92,93,119,120,124,130,132,133,143,145,150,151,156,159,169,173,176,177,184,192,196,204,210,212,214,238,240,256,264,272
 C=155,191
MT/stale-leaf-replacement.test.ts:
 S=116,144,152,282,286,311,318,324,333,340,347,353,365,407,416,424,426,480
 C=121; T=116,144,152,424,426,480
 B=53,136,145,154,190,239,277,313,322,342,351,395,412,434,441,498,512
MT/standalone-proposal.test.ts:
 S=52,61,67,78,90,91,100,101,145,149,152,155,156,163
 C=60,66,112,144,151; D=19,20,121; R=110,123; T=52; B=44,69
MT/state-accessors.test.ts:
 S=56,66,67,74,79,82,107,120,136,145,166,168,176,184,185,191,192,200,201
 C=175; R=179; T=56; B=48
MT/tree-binding-projection.test.ts: S=27; R=41; T=29,34
MT/tree-time.test.ts: S=71,74; T=71,74; B=49,240,294
MT/ts-mls-spike.test.ts:
 P=23,40; T=55,115,160,285,381
 B=77,78,96,113,114,136,137,150,158,159,234,235,236,242,243,262,263,276,283,284,341,342,355,379,380
MT/welcome-keypackage-refs.test.ts: B=29,32
MT/welcome-redelivery.test.ts: S=74,105,173,221,300; T=74,105,173,221,300; B=65,92,164,212,245,289
MT/yield-policy.test.ts:
 S=83,168,181,198,206,215,251,304,356,369,383
 R=82,167,180,303,355,368,382; B=136,237

HT/bundles.test.ts: S=240,292; T=240,292; B=7,8,74,111,112,113,124,232,284
HT/join.test.ts:
 S=79
 T=41,79,92,93,122,128,148,154,173,187,210,216,244,250,282,288,332,338,370,379
 B=7,8,50,88,107
HT/pool.test.ts: B=355
HT/provisioner.test.ts: P=6,709,730,741; B=4,751
HT/store-ports.test.ts: B=4,5,73,74

RT/apply-commit.test.ts: S=221; R=220
RT/commit-cas-generation.test.ts:
 S=51,72,73,79,91,102,187,258,267,274,276,337
 C=52,70,78,337
 D=3,4,91,102,117,187,199,258,267,276,345,370
 R=119,201,226,349,372
RT/commit-topic-proposal.test.ts: S=16,35,69; C=15
RT/crypto.test.ts: S=68,105; T=68,105; B=60,97
RT/durable-save-order.test.ts: S=24,100,104; D=1,24,100,104,105; R=107
RT/encryptor-duplicate.test.ts: S=45,52; K=7,97
RT/fixtures/encryptor-group.ts: S=48; T=48; B=39
RT/fixtures/real-group.ts: S=320; T=320; B=112,127,307,358
RT/fixtures/transactional-access.ts: S=51,160,164,174; D=2,3,51,109,160,164,174; R=111
RT/persist-boundary.test.ts: S=65; R=64
RT/ports-conformance-transactional.test.ts: S=96,127,131,139; D=1,96,123,126,127,131; T=139
RT/ports-conformance.test.ts: S=108,163,166,173; D=1,108,134,163,166; R=136; T=173
RT/recovery-attester.test.ts: C=57
RT/recovery-holder-evidence.test.ts: S=255,293,305; D=12,13,255,260; R=266; T=293,305; B=81,108
RT/recovery-knowledge.test.ts: S=674,697; B=462
RT/sender-data-oracle.test.ts: S=22,36,44,64,84,90,99; C=27,37,52,56,65,84,91
RT/standalone-helpers.test.ts: C=138
RT/transactional-access.test.ts: S=225,305; D=1,225,305
RT/yield-policy.test.ts: S=52,57,66; R=51

packages/hub-client/test/buffered-peer-hub-view.test.ts: B=56

IT/anchor-rotation-recovery.test.ts: S=84; T=84; B=75,96
IT/app-lane-delivery.test.ts:
 S=153,242,264,411,527,642,739,886
 T=153,242,264,411,527,642,739,886
 B=76,92,233,255,402,518,633,730,877
IT/app-lane-e2e.ts: S=104,143; D=9,10,104,143,265,302; R=268,303; T=462,470; B=379
IT/directed-lane.test.ts: S=67,136,218; T=67,136,218; B=58,127,209
IT/epoch-log-delivery.test.ts: S=104; T=104; B=96
IT/fixtures/history-frames.ts: C=253
IT/fixtures/history-probe.ts: S=69,77; C=68,91; R=88; B=73
IT/history-frame-size.test.ts: S=115; D=2,115
IT/lifecycle-admission.test.ts: S=168; D=5,6,136,168; R=141
IT/lifecycle-recovery.test.ts: S=855; C=856; R=854; B=120
IT/lifecycle-verdict.test.ts: S=441,521; C=442,522; R=440,520; B=76
IT/mls-permissions.test.ts: S=136,304; T=136,304; B=128,172,296
IT/proven-revoke-run.test.ts: S=96; T=96; B=72,86
IT/recovery-confirmation.test.ts: S=848; C=849; R=847; B=125,159,467,663
IT/recovery-known-registry.test.ts: B=73,134
IT/recovery-ledger-preservation.test.ts: S=282; D=8,9,282; R=284; B=96
IT/shared-receive-lane.test.ts: S=74; T=74; B=66
```

The integration calls at `IT/recovery-ledger-preservation.test.ts:305,316,327` pass bytes from fixture helpers, not pre-decoded frames. `MT/fixtures/lifecycle-pipeline.ts:289` encodes `rawAdd`’s message.

The five pre-decoded handle calls are:

- `MT/external-rejoin.test.ts:260,389,682,683`: `MlsPublicMessage`.
- `MT/lifecycle-pipeline.test.ts:496`: `MlsFramedMessage`.

### Direct ts-mls imports per test file

There are **60 files with static imports in `mls/test`**, **8 in `mls-rpc/test`**, and **1 integration fixture**. No `mls-hub` test imports ts-mls directly.

Here, `type` marks an explicitly type-only import.

| File:import line | Symbols |
|---|---|
| `MT/advance-sender-generation.test.ts:3` | type `ClientConfig`, type `CryptoProvider`, `clientStateEncoder`, `createCommit`, `createProposal`, `decode`, `defaultKeyPackageEqualityConfig`, `defaultKeyRetentionConfig`, `defaultLifetimeConfig`, `defaultPaddingConfig`, `defaultProposalTypes`, `encode`, type `GenerationSecret`, `mlsMessageDecoder`, `mlsMessageEncoder`, `wireformats` |
| `MT/anchor.test.ts:2` | `makeCustomExtension` |
| `MT/authentication-bound.test.ts:15,16` | type `Credential`; `defaultCredentialTypes`, `nodeTypes` |
| `MT/authentication.test.ts:3` | `defaultCredentialTypes` |
| `MT/cascade-exemption.test.ts:9` | `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |
| `MT/codec.test.ts:4` | `clientStateDecoder`, `clientStateEncoder`, `createProposal`, `defaultProposalTypes`, `encode` |
| `MT/commit-header.test.ts:2` | `decode`, `encode`, `mlsMessageDecoder`, `mlsMessageEncoder`, `wireformats` |
| `MT/commit-path-leaf.test.ts:1,2` | type namespace `Mls`; `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |
| `MT/commit-rejected-payload.test.ts:2` | `createCommit`, `defaultProposalTypes`, `encode`, type `IncomingMessageCallback`, `mlsMessageEncoder` |
| `MT/controller-log-entries.test.ts:17` | `defaultProposalTypes`, `encode`, `joinGroup`, `mlsMessageEncoder`, `nodeTypes` |
| `MT/credential-controller.test.ts:2` | `nodeTypes` |
| `MT/credential.test.ts:3` | type `Credential`, `defaultCredentialTypes` |
| `MT/crypto-provider.test.ts:14` | type `AuthenticationService` |
| `MT/crypto.test.ts:5` | type `ClientState`, type `Credential`, `createApplicationMessage`, `createCommit`, `createGroup`, type `DefaultProposal`, `defaultCredentialTypes`, `defaultProposalTypes`, `generateKeyPackage`, `getCiphersuiteImpl as getImpl`, `joinGroup`, type `MlsContext`, type `MlsWelcomeMessage`, `mlsExporter`, type `PrivateKey`, `processMessage`, `unsafeTestingAuthenticationService` |
| `MT/decrypt-staged.test.ts:2` | `nodeTypes` |
| `MT/device-events.test.ts:3` | `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |
| `MT/device-write.test.ts:2` | `createCommit`, `defaultCredentialTypes`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |
| `MT/epoch-cap.test.ts:10` | `encode`, `mlsMessageEncoder` |
| `MT/external-rejoin.test.ts:3` | `decode`, `defaultExtensionTypes`, `encode`, `makeCustomExtension`, `mlsMessageDecoder`, `mlsMessageEncoder`, `nodeTypes`, `protocolVersions`, `wireformats` |
| `MT/fixtures/authentication.ts:1` | type `AuthenticationService`, type `CredentialWithKey` |
| `MT/fixtures/client-policy.ts:1` | type `ClientConfig`, type `MlsContext` |
| `MT/fixtures/device-harness.ts:2` | `defaultCredentialTypes`, `generateKeyPackageWithKey` |
| `MT/fixtures/leaf-capability.ts:7,8` | type `Credential`; `defaultCredentialTypes` |
| `MT/fixtures/lifecycle-ledger.ts:10` | `createCommit`, `defaultProposalTypes`, `encode`, `joinGroup`, `mlsMessageEncoder` |
| `MT/fixtures/lifecycle-pipeline.ts:13` | `createApplicationMessage`, `createCommit`, `createGroupInfoWithExternalPubAndRatchetTree`, `createUpdateProposal`, type `DefaultProposal`, `decode`, `defaultProposalTypes`, `encode`, `generateKeyPackageWithKey`, `joinGroup`, `joinGroupExternal`, `mlsMessageDecoder`, `mlsMessageEncoder`, `nodeTypes`, `processMessage`, `unsafeTestingAuthenticationService`, `wireformats` |
| `MT/group-clone.test.ts:3` | type `AuthenticationResult`, `defaultKeyPackageEqualityConfig`, `defaultKeyRetentionConfig`, `defaultLifetimeConfig`, `defaultPaddingConfig`, `getOwnLeafNode` |
| `MT/group-lifecycle.test.ts:16` | `defaultProposalTypes`, `encode`, `mlsMessageEncoder`, `nodeTypes` |
| `MT/group-state.test.ts:2` | `createProposal`, `defaultProposalTypes` |
| `MT/group.test.ts:2` | `createCommit`, `createProposal`, `createUpdateProposal`, `decode`, `defaultProposalTypes`, `encode`, type `GroupContextExtension`, `joinGroupExternal as mlsJoinGroupExternal`, `mlsMessageDecoder`, `mlsMessageEncoder`, type `NodeLeaf`, `nodeTypes`, `wireformats` |
| `MT/groupcontext-extension.test.ts:2` | `createCommit`, `defaultProposalTypes`, `encode`, type `IncomingMessageCallback`, `makeCustomExtension`, `mlsMessageEncoder` |
| `MT/head.test.ts:2` | `makeCustomExtension` |
| `MT/history-size.test.ts:7` | `nodeTypes` |
| `MT/holder-evidence.test.ts:4` | `defaultCredentialTypes`, `encode`, `mlsMessageEncoder` |
| `MT/invite-recipient-binding.test.ts:2,3` | type `KeyPackage`; `defaultCredentialTypes` |
| `MT/kubun-helpers.test.ts:1,2` | type `Credential`, type `GenerationSecret`, type `SecretTree`; `defaultCredentialTypes` |
| `MT/last-resort-keypackage.test.ts:2` | `decode`, `encode`, `greaseValues`, `keyPackageDecoder`, `keyPackageEncoder` |
| `MT/leaf-key-rotation.test.ts:2` | type `ClientState`, `nodeTypes` |
| `MT/lifecycle-invite.test.ts:5` | `defaultProposalTypes`, `encode`, `mlsMessageEncoder`, `nodeTypes` |
| `MT/lifecycle-pipeline.test.ts:12` | `createProposal`, `defaultProposalTypes`, `encode`, type `LeafIndex`, `mlsMessageEncoder`, `nodeTypes` |
| `MT/member-removal.test.ts:21` | `defaultProposalTypes`, type `LeafIndex` |
| `MT/pending-proposals.test.ts:2` | `createProposal`, `defaultProposalTypes`, `leafNodeSources`, `makeCustomExtension`, type `Proposal`, type `ProposalWithSender`, type `UnappliedProposals` |
| `MT/persist-boundary.test.ts:2` | `createCommit`, `createProposal`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder`, `wireformats` |
| `MT/policy.test.ts:2,3` | type `Credential`, type `GroupContextExtension`, type `Proposal`, type `ProposalWithSender`; `defaultCredentialTypes`, `defaultProposalTypes`, `makeCustomExtension` |
| `MT/read-message-aad.test.ts:2` | `decode`, `encode`, `mlsMessageDecoder`, `mlsMessageEncoder`, `wireformats` |
| `MT/receive-prejudge.test.ts:2` | `decode`, `mlsMessageDecoder`, `processMessage`, `wireformats` |
| `MT/recovery-forgery.test.ts:10` | type `ClientState`, `createCommit`, `createGroupInfoWithExternalPubAndRatchetTree`, `defaultProposalTypes`, `encode`, type `GroupContextExtension`, `generateKeyPackageWithKey`, type `KeyPackage`, type `MlsContext`, `makeCustomExtension`, `createGroup as mlsCreateGroup`, `mlsMessageEncoder`, `protocolVersions`, `wireformats` |
| `MT/recovery-ledger.test.ts:3` | type `ClientState` |
| `MT/recovery-verdict.test.ts:3` | `nodeTypes` |
| `MT/recovery.test.ts:3` | type `ClientState`, `nodeTypes` |
| `MT/reset-readmission.test.ts:10` | `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |
| `MT/retention-state-size.test.ts:2` | `createCommit`, `encode`, `mlsMessageEncoder` |
| `MT/self-removal.test.ts:1` | `createProposal`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |
| `MT/stale-leaf-replacement.test.ts:3` | type `DefaultProposal`, `defaultProposalTypes`, `encode`, `generateKeyPackageWithKey`, type `KeyPackage`, `mlsMessageEncoder`, `nodeTypes` |
| `MT/standalone-proposal.test.ts:2` | `createProposal`, `createUpdateProposal`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder`, `createCommit as rawCommit`, `processMessage as rawProcess` |
| `MT/state-accessors.test.ts:2` | `createProposal`, `defaultProposalTypes` |
| `MT/tree-binding-projection.test.ts:1` | `nodeTypes` |
| `MT/tree-time.test.ts:13` | type `ClientState`, `nodeTypes` |
| `MT/ts-mls-spike.test.ts:2` | type `ClientState`, type `Credential`, `createApplicationMessage`, `createCommit`, `createGroup`, type `DefaultProposal`, `decode`, `defaultCapabilities`, `defaultCredentialTypes`, `defaultLifetime`, `defaultProposalTypes`, `encode`, `generateKeyPackage`, `generateKeyPackageWithKey`, `getCiphersuiteImpl as getImpl`, `joinGroup`, type `MlsContext`, type `MlsWelcomeMessage`, `mlsMessageDecoder`, `mlsMessageEncoder`, `nobleCryptoProvider`, `nodeTypes`, `processPrivateMessage`, `protocolVersions`, `unsafeTestingAuthenticationService`, `wireformats` |
| `MT/welcome-keypackage-refs.test.ts:2` | `decode`, `mlsMessageDecoder`, type `Welcome`, `wireformats` |
| `MT/yield-policy.test.ts:6` | `encode`, `mlsMessageEncoder` |
| `RT/commit-cas-generation.test.ts:22` | `createCommit`, `decode`, `defaultKeyRetentionConfig`, `encode`, `mlsMessageDecoder`, `mlsMessageEncoder`, `wireformats` |
| `RT/commit-topic-proposal.test.ts:1` | `createUpdateProposal`, `encode`, `mlsMessageEncoder` |
| `RT/fixtures/real-group.ts:19` | `decode`, `encode`, `mlsMessageDecoder`, `mlsMessageEncoder`, `wireformats` |
| `RT/fixtures/sender-data-oracle.ts:1` | type `CiphersuiteImpl`, type `PrivateMessage` |
| `RT/ports-conformance-transactional.test.ts:8` | `nodeTypes` |
| `RT/ports-conformance.test.ts:15` | `nodeTypes` |
| `RT/recovery-holder-evidence.test.ts:18` | `nodeTypes` |
| `RT/sender-data-oracle.test.ts:1` | `contentTypes`, `createApplicationMessage`, `createCommit`, `createProposal`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder`, type `PrivateMessage`, `wireformats` |
| `IT/fixtures/history-probe.ts:18` | `createCommit`, `defaultProposalTypes`, `encode`, `mlsMessageEncoder` |

Additional module-type/mock references:

- `MT/recovery-encoding.test.ts:6,7`: `vi.mock('ts-mls', …)` and `typeof import('ts-mls')`.
- `MT/group.test.ts:64,65`: the same module mock/type pattern, in addition to its static import.
- `MT/commit-path-leaf.test.ts:24`: ts-mls module mock, in addition to its namespace and named imports.

All other test files have no direct static ts-mls import.

## D. Re-verified design references

### Current locations

| Design reference | Current tree |
|---|---|
| Reservation reuse authorisation, old `1601–1608` | `M/group-handle.ts:1633–1640`: same epoch, generation equal to current, and not consumed; persists before returning |
| Consumption-write-failure comment, old `1681–1683` | `M/group-handle.ts:1713–1715`: consumed evidence remains in memory when persistence rejects |
| `commitInvite` Welcome tree | `M/group-commit.ts:713`: `ratchetTreeExtension: true` |
| `addDevice` Welcome tree | `M/group-device.ts:184`: `ratchetTreeExtension: true` |
| Recovery `ClientState['ratchetTree']` | `R/recovery.ts:38,48`; unchanged |
| GroupInfo ratchet-tree extension | `M/group-info.ts:159–169`; calls `createGroupInfoWithExternalPubAndRatchetTree` |
| Crypto-provider resolver | `M/group-context.ts:149–158`; provider selection at `:156` |
| Kokuin crypto option | `M/types.ts:29`; engine provider option at `:27` |
| Sender-generation provider factory | `MT/advance-sender-generation.test.ts:183–207`; unchanged |
| Sender-generation failure injection | Restore/injection calls at `MT/advance-sender-generation.test.ts:425–429,455–459,464–468` |
| Reservation failure provider injection | `MT/advance-sender-generation.test.ts:756–779`; injection at `:765` |
| Hub ciphersuite passthrough | `HT/provisioner.test.ts:684–755`; probe provider `:705–711`, injections `:730,741`, decoded suite assertion `:751` |
| Recovery credential rewrite | `RT/recovery-holder-evidence.test.ts:293–298`; unchanged |
| Handle clone | `M/group-handle.ts:799`; engine state uses `structuredClone(this.#state)` at `:824`; credential at `:825`; context external PSKs at `:820` |

### Current codec

`M/codec.ts:18–26` defines **v3**, not v4:

```text
u8 version = 3
u8 flags
if flags == 1:
  u64 reservation epoch
  u32 reservation generation
  u8 consumed
u32 body length
ts-mls client-state body
```

All integers are big-endian.

| Check/behaviour | Reference |
|---|---|
| Empty input returns `undefined` | `M/codec.ts:29` |
| Unsupported version throws distinctly | `M/codec.ts:31–33` |
| Flags restricted to 0 or 1 | `M/codec.ts:34–35` |
| Reservation length and consumed flag checked | `M/codec.ts:39–47` |
| Body length present, at most 64,000,000, exactly remaining bytes | `M/codec.ts:49–61` |
| Payload copied before decoding, including Buffer inputs | `M/codec.ts:63–64` |
| Decoder must consume the complete body | `M/codec.ts:67–68` |
| Pending Add/Update refusal | `M/codec.ts:70` |
| Canonical re-encode comparison | `M/codec.ts:71–75` |
| Trailing-byte rejection | `M/codec.ts:76` |
| Reservation attached to decoded engine state | `M/codec.ts:77` |
| Decode exceptions become `undefined` | `M/codec.ts:79–80` |
| Encoder validates reservation integer ranges | `M/codec.ts:84–96` |
| Encoder writes v3 reservation and payload layout | `M/codec.ts:97–110` |

The codec itself does **not** validate reservation epoch equality or its relationship to the own handshake generation. It has no engine ID/format fields, and encode does not drop earlier-epoch reservations.

### Slice 1 implementation

| File | Already implemented |
|---|---|
| `M/engine/state-facts.ts:3–8` | Own leaf index and own application-sender generation |
| `M/engine/state-facts.ts:11–29` | Receive-generation and unused-generation snapshots, keyed by tree node index |
| `M/engine/state-facts.ts:32–35` | Sender may advance only while active with no unapplied proposals |
| `M/engine/proposals.ts:5–35` | Projects proposals to kumiai `PendingProposal`; member/non-member sender; Remove, group-context extensions, PSK, ReInit, ExternalInit, fallback `other` |
| `M/engine/proposals.ts:18–21` | Copies byte extension data; structured extension data falls back to `other` |
| `M/engine/reservation.ts:6–7` | Reads own handshake generation |
| `M/engine/reservation.ts:24–36` | Ignores absent/other-epoch reservations; rejects reservation ahead of its own ratchet; keeps higher generation; ORs consumption at equal generation; drops reservation behind merged generation |
| `M/group-state.ts:84–117` | Decodes both checkpoints; checks group ID, epoch, tree hash and own leaf; merges secret trees and reservation; re-encodes into durable metadata |
| `M/group-state.ts:28–40` | Summary validates serialized epoch as a safe integer matching payload epoch and copies returned bytes |

The **ratchet and monotonic reservation merge rules are already implemented on v3**:

- `M/secret-tree.ts:6–15` selects the maximum generation and retains skipped keys only when neither side spent them.
- `M/secret-tree.ts:37–47` merges application and handshake ratchets, including the own leaf.
- `M/engine/reservation.ts:30–36` implements higher-generation selection, consumption OR and stale-reservation removal.
- `M/group-state.ts:90–102` checks group/context/member compatibility.

The complete §4 validation contract is **not** implemented on v3:

- No engine ID/format exists to validate.
- Merge does not validate `durable.epoch` against the payload.
- General deserialize/restore does not perform the safe-integer epoch check used by `readGroupStateSummary`.
- Other-epoch reservations are ignored during merge rather than rejected by full decode.
- Reservation/ratchet relationship checks occur during merge, not every decode.
- Clone still uses `structuredClone`, not the envelope round trip.

## E. Biome

Installed version: **2.6.4**, at `node_modules/@biomejs/biome/package.json:3`.

The root configuration only declares its schema and extends `@kigu/dev/biome.json`: `biome.json:2–3`.

The installed shared configuration:

- Declares the 2.6.4 schema: `node_modules/@kigu/dev/biome.json:2`.
- Enables VCS ignore handling: `:4`.
- Excludes the lockfile, workspace YAML and `.changeset`: `:5–6`.
- Enables the linter with the recommended preset: `:41–45`.
- Adds style rules beginning at `:46`.
- Defines neither `noRestrictedImports` nor `overrides`.

The installed configuration schema establishes:

| Question | Finding | Schema reference |
|---|---|---|
| Rule group | **`style.noRestrictedImports`**, not nursery | `node_modules/@biomejs/biome/configuration_schema.json:17447,17668` |
| Per-import-path options | Supported: `paths` is a map whose values are messages or `PathOptions` | `:6075–6082`, `:9539–9570` |
| Per-path member restrictions | `importNames`, `allowImportNames`, `message` | `:9539–9559` |
| Pattern restrictions | `patterns` supported | `:6083–6087` |
| File overrides | Supported at root through `overrides` | `:62` |
| Override rule configuration | Override linter has `rules` | `:9436–9454` |
| Override file selection | Override `includes` glob list | `:9497–9500` |
| Overlapping overrides | Last matching single-value setting takes precedence | `:9534–9537` |
| Type-only imports | Module restriction applies to imports, including `import type`; no type-only exemption option exists in this schema | `:17668–17674`, `:6075–6089`, `:9539–9559` |

The rule’s installed schema describes it as restricting specified modules loaded by import or require. Its per-path options do not include `allowTypeImports`.

## F. Ordering hazards

The following clusters share declarations being removed or reshaped. A commit that changes one side must update its typed consumers in the same commit, or retain a compiling intermediate signature. The repo-wide gate is `pnpm exec turbo run test:types`; `package.json` also exposes it as `pnpm test:types`. `turbo.json` makes that task depend on local and dependency `build:types`.

| Shared removed/changed type | Files coupled by the change |
|---|---|
| `ClientState`, `GroupHandle.state`, raw construction | `M/codec.ts`, `group-handle.ts`, `group-create.ts`, `group-state.ts`, `group-commit.ts`, `group-lifecycle.ts`, `group-welcome.ts`, `group-device.ts`, `group-membership.ts`, `group-info.ts`, `anchor.ts`, `head.ts`, `history.ts`, `lifecycle.ts`, `stale-leaf.ts`, `recovery.ts`, `recovery-verdict.ts`, `registry.ts`, engine helpers and barrel; all S/D/R/K test sites |
| `MlsContext`, `GroupHandle.context` | `M/group-context.ts`, `group-handle.ts`, `group-create.ts`, `group-commit.ts`, `group-welcome.ts`, `group-lifecycle.ts`, `group-info.ts`, `secret-tree.ts`, `sender-data.ts`; all C sites and engine-peer fixtures |
| `RatchetTree` / `ClientState['ratchetTree']` | `M/codec.ts`, `history.ts`, `lifecycle.ts`, `lifecycle-proof.ts`, `group-lifecycle.ts`, `group-welcome.ts`, `group-commit.ts`, `group-handle.ts`, `stale-leaf.ts`; `R/recovery.ts:38,48`; `JoinGroupExternalResult` producers and consumers; all T sites |
| `IncomingMessageCallback`, `ProposalWithSender`, policy input/action | `M/types.ts`, `group-handle.ts`, `policy.ts`, `lifecycle.ts`, `group-commit.ts`, `stale-leaf.ts`, `group-context.ts`, `group-create.ts`, `group-welcome.ts`, `index.ts`; policy, proposal, rejection-payload, lifecycle and forged-commit tests |
| `GroupContextExtension`, `Capabilities` | `M/types.ts`, `anchor.ts`, `head.ts`, `policy.ts`, `lifecycle.ts`, `group-context.ts`, `group-create.ts`, `group-commit.ts`, `group-welcome.ts`, `index.ts`; extension/capability and lifecycle fixtures |
| ts-mls `CryptoProvider` | `M/crypto.ts`, `types.ts`, `group-context.ts`, `index.ts`; sender-generation fault-injection tests, crypto tests and `HT/provisioner.test.ts` |
| `KeyPackage`, `PrivateKeyPackage`, `KeyPackageBundle` fields | `M/types.ts`, `group-credential.ts`, `key-package-codec.ts`, `group-commit.ts`, `group-device.ts`, `group-create.ts`, `group-welcome.ts`, `index.ts`; `H/join.ts`, `pool.ts`, `provisioner.ts`; all B sites, including hub-client and integration fixtures |
| `Welcome` and side-tree parameter | `M/group-welcome.ts`, `welcome-refs.ts`, `group-commit.ts`, `group-device.ts`, `index.ts`; `H/join.ts`; Welcome/join tests and T sites supplying a side tree |
| `Credential`, `AuthenticationService` | `M/authentication.ts`, `credential.ts`, `group-credential.ts`, `group-context.ts`, `group-create.ts`, `group-commit.ts`, `group-welcome.ts`, `group-device.ts`, `lifecycle.ts`, `lifecycle-proof.ts`, `index.ts`; authentication, credential-forging and recovery-holder-evidence fixtures |
| `KeyRetentionConfig`, `SecretTree`, reservation state | `M/group-context.ts`, `secret-tree.ts`, `codec.ts`, `engine/reservation.ts`, `group-state.ts`, `group-handle.ts`, `index.ts`; retention, merge, sender-generation, staged-decrypt and sender-data-oracle tests |
| `MlsFramedMessage` overload | `M/group-handle.ts` and the five F call sites |
| v3 state layout / reservation placement | `M/codec.ts`, `engine/reservation.ts`, `group-state.ts`, `group-handle.ts`; codec, clone, merge, summary, persistence, sender-generation tests and every D site that manufactures or inspects bytes |
| Public `GroupHandle` propagation | All affected `mls-rpc` declarations listed in B, even where their own source never imports ts-mls; higher-level test fixtures returning or accepting those handles |
| Import restriction | Every actual importer in A must satisfy the engine-directory restriction when the rule becomes active; `M/index.ts`’s direct ts-mls re-exports also remain outside that directory |

The type gate was not executed during this read-only inventory: its declared build dependencies write generated declarations.

Codex session ID: 01a24068-5385-70d3-bf1c-ee2927209af0
Resume in Codex: codex resume 01a24068-5385-70d3-bf1c-ee2927209af0

---
"@kumiai/hub-chain": minor
"@kumiai/mls": minor
"@kumiai/mls-rpc": minor
"@kumiai/rpc": minor
"@kumiai/rpc-conformance": minor
---

Add `@kumiai/hub-chain`, the hub chain primitives: chain, node and bound-topic identifiers, rendezvous and controller key derivation, and a strict Ed25519 codec for the seven chain statements. Group anchors may carry `hubGenesis` and `hubInitialController` keys, and the current hub controller key lives in a new `0xf104` GroupContext extension that members change only by appending one verified handover in a commit (`commitHubHandover`, `readHubControllerKey`). `CommitPolicyContext` gains `epoch`. `GroupCrypto` gains `hubEpochKey`, `signHubProof` and `signHubDelegation`, `GroupMLS` gains `hubAnchor`, and every mls-rpc pending commit offers `signRotation`. Both mls-rpc crypto paths refuse the `kumiai/hub-epoch-key/v1` exporter label. Hosts that implement `GroupCrypto` or `GroupMLS` themselves must add the new members. `publishRevokeProof` now takes any peer with `commit`. Groups carrying the hub anchor fields cannot include members on earlier versions, which drop the fields and derive a different recovery secret.

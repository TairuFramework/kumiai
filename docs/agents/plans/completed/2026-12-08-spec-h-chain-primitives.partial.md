# Spec H chain primitives

Status: partial. This is slice 1 of 4 of hub authorization by epoch-key chains, shipped in PR #141. Slices 2-4 remain: hub enforcement, peer integration, and wake, discovery and defaults. The design for those slices is in `docs/agents/plans/next/2026-12-08-spec-h-hub-authorization.md`.

## Goal

The hub must enforce MLS membership without learning the roster. Members derive a signing key from the MLS exporter each epoch. Each accepted commit carries the next epoch's public key, signed by the current key. This slice builds the primitives and ports. It changes no behaviour for groups without hub fields.

## What was built

- `@kumiai/hub-chain`, a new package with no `@kumiai/*` or `@enkaku/*` dependency. Both the hub side and the MLS side import it, and neither depends on the other.
  - It derives chain, node and bound-topic identifiers, and the rendezvous and controller keys.
  - It encodes, signs and verifies the seven statements: genesis, rotation, proof, delegation, rendezvous proof, controller adoption and controller handover.
  - It uses strict Ed25519 verification. Every statement carries an algorithm byte, so a post-quantum scheme can follow later.
- `mls`:
  - The group anchor holds two new immutable fields: the hub genesis key and the initial controller key.
  - The hub epoch key is derived from the MLS exporter with the reserved label `kumiai/hub-epoch-key/v1`.
  - GroupContext extension `0xf104` holds the controller handover chain. Its append rule is enforced in commit policy and checked at join time.
- `mls-rpc`:
  - It signs proofs, delegations and rotations with the epoch key.
  - Every `PendingCommit` carries a rotation signer, used through `signRotation`.
  - Both crypto paths refuse the reserved exporter labels.
- `rpc` ports: `GroupCrypto` gains the hub epoch-key members, and `GroupMLS` exposes the anchor's hub keys.
- `rpc-conformance` gains clauses for epoch-key agreement, label refusal, signer binding and the controller extension.

## Decisions

- **Controller rule.** In a controlled group, any member may commit a controller change, provided the handover carries a valid signature by the current controller key. The design said admin only. Controlled groups have no admin registry, so every admin check failed. In an uncontrolled group, only an admin may commit a change. The user kept this rule on 2026-12-08. `docs/reference/mls-lifecycle.md` documents it.
- **Handover cap.** The handover list is capped at 64 entries. A commit and its Welcome then stay within the hub publish limit.
- **Hardening.**
  - Signers refuse a group without a hub anchor, and a chain ID that does not derive from the anchor's genesis key.
  - Recovery secrets must be at least 32 bytes, the size rendezvous key derivation needs.
  - Mixed-order Ed25519 public keys are rejected.
  - Derived seeds are zeroed after use.
- **Test doubles.** The doubles are at least as strict as the real code. Examples: the reserved labels, signer binding, and a rotation signer that closes once its commit is accepted.

## Follow-on work

- `docs/agents/plans/next/2026-12-08-spec-h-follow-ups.md`: a discard path for rejected commits' rotation signers, a remove commit carrying a handover, and the 1-based handover position.
- `docs/agents/plans/next/2026-12-08-spec-h-hub-authorization.md`: the design for slices 2-4.
- Performance: the mixed-order key check costs about 0.75 ms per key. Re-verifying the controller chain costs more on top of that. A handle with a full 64-entry chain takes about 170 ms to build, so slices 2-4 should cache verified chains.
- `docs/agents/plans/backlog/2026-12-08-load-sensitive-test-timing.md`.

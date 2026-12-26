# Spec H slice 3 PR 3: durable controller adoption

PR 3 of Spec H slice 3 makes a controller's adoption of a rotation survive restarts. A commit that rotates a hub-anchored group leaves the parent epoch live on the hub until the controller adopts the child. The committer records that duty before it publishes, and a coordinator keeps it until the hub shows that it is settled. The slice 3 design, its decisions and the remaining PRs are in `docs/agents/plans/completed/2026-12-09-spec-h-slice-3-peer-integration.complete.md`.

## What was built

- `@kumiai/rpc`:
  - `createAdoptionCoordinator`, one per group. No peer constructs it yet: PR 5 wires it in.
  - Host ports `AdoptionObligations` (durable records) and `ControllerSigner` (controller keys stay with the host).
  - `onSecurityNotice` with a discriminated `kind`, and the typed errors `AdoptionProtocolError`, `AdoptionSignerError`, `ControllerMismatchError` and `RollbackSuspectedError`.
- `@kumiai/rpc-conformance`: contract suites for the obligation store and the controller signer.
- Integration: `tests/integration/test/controller-adoption.test.ts` runs the coordinator with real MLS handles and a real hub.

## Design decisions

- **Evidence before signatures.** Every pass compares the records with the commit journal, MLS history and the hub before it asks for a signature or clears a record. A failed lookup never clears one.
- **Signing happens outside the peer lane.** A controller may need a person to approve. The coordinator checks again after the signature arrives and before it submits.
- **One open signer request per group**, lowest parent epoch first. A signer that cannot answer soon returns `null`, and `hostRequest` asks again after approval.
- **An outdated request is replaced at once.** When the hub's sequence or the controller key changes, the open request is aborted and one fresh request follows. A pass never loops on a hub that keeps changing.
- **Security blocks are sticky.** Only a successful startup, reconnect or adopted-rotation check lifts one. Timers and `hostRequest` cannot.
- **A malformed stored record blocks its group.** Kumiai never clears it, because dropping a duty can leave a removed member's epoch live on the hub. The host repairs its storage, then runs a lifecycle check.
- **Records belong to one hub.** A record for another hub is kept, skipped and reported as `otherHub`.
- **Retries back off from one minute to one hour.** Unknown nodes use a short burst first. Only a fired timer advances the delay.

## Follow-on work

PR 5 owns the wiring. Its section in the slice 3 plan lists the ordering rules that the coordinator relies on, including `AnchorSlot.proved` and peer `reconcileAdoptions()`.

## Status

Complete. PRs 4 and 5 of slice 3 remain.

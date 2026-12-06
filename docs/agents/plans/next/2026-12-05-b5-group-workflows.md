# B5 - group workflows

**Priority:** next.
**Trigger:** start after the post-quantum step 2b PRs merge. Step 2b changes the same commit, Welcome and join code, and the `@kumiai/rpc` commit types.

## Goal

Port the generic group-workflow mechanics that Kubun's `plugin-p2p` still holds, then delete them from Kubun. This is the last Path B slice. It is a port, not a redesign.

## Scope

A recon of Kubun `5a0272fb` found that `packages/plugin-p2p/src/groups/` holds about 19,400 lines. Most of it is host code, which stays in Kubun:
- custody;
- catalogs;
- delegation;
- projections;
- consent;
- onboarding handoff.

The generic part is about 600-900 source lines, spread through mixed files such as `manager.ts` and `group-peer-manager.ts`. Host behaviour stays in Kubun behind callbacks. Kubun's `WorkflowAPI` RPC is an unrelated application feature.

## Slices (user ruling, 5 December 2026: three pairs)

Each slice is one kumiai PR plus one Kubun adoption PR that deletes the replaced code.

| Order | Slice | Kubun source | Destination | Approximate size (source / test lines) |
| --- | --- | --- | --- | --- |
| 1 | Retry, lost-work and recovery driver | `group-peer-manager.ts` (commit wrapper, lost invite or remove, reenact, recover-once) and `ratchet-window-recovery.ts` | `@kumiai/rpc` if the driver needs only ports, otherwise `@kumiai/mls-rpc`. `rpc` never imports `mls`. | 230-300 / 750-1,050 |
| 2 | Pending-commit builders and lifecycle publishers, split into 2a and 2b below | `manager.ts` and `group-peer-manager.ts` | `@kumiai/mls-rpc`, following the `publishRevokeProof` shape | 250-400 / 700-1,000 |
| 3 | Group creation and Welcome intake | `manager.ts` | `@kumiai/mls-rpc`, plus a pure credential helper in `@kumiai/mls` | 100-350 / 350-650 |

Slice 2a - ledger, invite and remove pending-commit builders.
Slice 2b - renewal and lapse publishers.

## Behaviour to preserve

Each item below is a known way the port could turn into a redesign.

- Welcome intake accepts a newer-epoch Welcome for a group the host already holds. `processWelcomeOnce` and `processWelcomeFromSources` cannot replace it unchanged.
- Private join material is released only after the host has finished the join, not at crypto success.
- The direct transactional invite path keeps its current semantics, and does not become asynchronous.
- Standard leave (advisory, with self-demotion) and lifecycle durable self-removal stay separate.
- The random recovery secret in the group anchor stays as it is. An exporter-derived default would change topic derivation.
- After a recovery-required error, the recovery driver loads the anchor. It gathers and retries once only when the anchor has no pending work. A pending anchor skips both actions. Each call recovers at most once, and a recovery hold prevents recovery. Held, rejected or nonadvancing recovery rethrows the original error. A recovery-required gather-retry error yields to recovery. Other errors propagate unchanged. Recovery reenact runs before checking advance. Token reissue filters against a held-ledger snapshot by token ID, preserving order and duplicates. Empty survivors return false without committing. Otherwise, reissue uses the build retry loop, ignores the nested result and returns true. Housekeeping processes lost work before reenact within one catch. A failure skips remaining housekeeping, reports to the observer and returns the original result. Observer calls remain unguarded.
- Journal bytes, at-least-once adoption, rollback atomicity and commit-hub rules stay unchanged.
- Kubun names (`group.settings`, circles, `ownAgents.*` entries, capability records, the handoff format) stay out of kumiai.

## Gates

- Port Kubun's mechanics tests with generic fixtures. Host persistence and GraphQL assertions stay in Kubun.
- A changed port runs both contract suites against the real implementation and the doubles.
- Each kumiai PR passes the repo-wide gate under the heavy-run protocol.

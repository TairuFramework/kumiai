# Spec I: identity and group model

Date: 2026-11-17. Umbrella: `2026-10-08-client-messaging-e2e-design.md` (Group model, client flows).
Lands on the integration branch `feat/spec-p-phase-2` after Spec P phase 2 completes there, and
ships in the same breaking release (0.14) with one Kubun migration.

## Intent

A group member is a person, not a device. A person is a `did:kokuin` controller. Their root key
stays cold: it only adds and revokes management devices (`did:peer` members of the person's
kokuin log). Those managers do the day-to-day work: they add and remove the person's other
agents, and when the person holds an admin role, they sign group-admin actions. Every group,
whether a personal device-sync group or a multi-person messaging group, decides what it accepts
from authenticated per-owner state it holds itself, never from bytes a hub served.

Today mls has two group kinds with two rule sets:

- Anchored groups (`anchor.controller` set): one owner. They hold that owner's `recordedLog`,
  managers, removal tombstones, epoch-event cap (32, settle at 24) and tree time via member
  quorum, all through the shared 0.12 management-tier functions.
- Unanchored groups: roles in `kumiai.role`, device add/revoke through management capabilities
  (root-signed, or device-issued per `device-proof.ts`; capability-based adds are allowed only
  here), and no per-owner log state.

Spec I replaces both with one model keyed by owner.

## Goals

- One group model. Every group holds per-owner state; a single-owner group is the case with one
  allowed owner and roles off.
- Membership and roles attach to the controller DID. All of a person's leaves count as one
  member.
- Managers act day to day; the root is touched only to change the manager set (or to recover).
- Any member can relay removal and revocation evidence. The group accepts it only when it extends
  the log the group has recorded for that owner.
- An invite adds one person: one role grant plus every valid key package that person's devices
  published, in one commit.
- Leases and grant expiry are judged against a group time the group derives itself and that no
  single owner can advance far.

## Non-goals

- Migrating existing device-keyed groups or persisted data. Not supported (no legacy compat);
  Kubun re-creates its groups on 0.14.
- Standalone devices with no controller. Not supported anywhere.
- A manager-signed device list that the hub must serve. Key packages are enough; the hub can
  delay an invite by withholding one, which is accepted.
- Changing the kokuin log format or the did:kokuin method.

## Anti-goals (failure even if it works)

- Any acceptance decision read from hub-delivered bytes instead of the group's own applied state.
- A second copy of the owner logic (one for single-owner, one for multi-owner groups).
- A path where a single device, or a single owner, can unilaterally push group time forward past
  the cap, or bring a removed leaf back.
- Root key use needed for routine work (adding or removing a laptop, renewing an agent grant).

## Constraints

- Builds on the kokuin 0.12 management tier: root cold, managers are log members (`did:peer`),
  agents bound by holder grants (`packages/mls/src/credential.ts` holder grant, lines ~39 and
  ~131-167), member-rooted credentials allowed only where the group has the owner's recorded
  log.
- Breaking API inside the 0.14 band move; all fourteen packages move together. Ports that change
  run both contract suites against the real implementation and the doubles.
- A double may be stricter than its port, never more permissive.
- Implementation starts after Spec P phase 2 completes on the integration branch (both rewrite
  mls group code).

## Approaches considered

1. **Extend unanchored groups** with per-owner log state and manager-signed actions, leaving
   anchored groups on their one-owner code. Lowest risk to existing device-sync groups; duplicates
   all owner logic, the pattern behind several past review defects.
2. **New messaging group type** alongside both. With no legacy compat the old unanchored groups go
   away anyway, so this collapses into 1. Dropped.
3. **Unify into one per-owner-keyed model** (chosen by the user). Generalise the 0.12 state from
   one owner to many; the single-owner group is the one-owner case. One acceptance path, one test
   matrix. Bigger mls change, touches device-sync groups, needs the band move and Kubun group
   re-creation, both already planned for 0.14.

## Decisions (user)

- **Membership = person.** A member is a `did:kokuin` controller. Roles live on the controller
  DID. Only managers sign group-admin actions: invite, remove a person, change roles, change
  admin control.
- **Managers own their person's agents.** A manager adds or removes its own owner's agents with no
  group admin involved.
- **Every device has a controller.** `createDevice` requires one; the `controller ?? device`
  fallback is removed. Bots and servers get their own controller.
- **Removal and revocation evidence:** any member may relay it. Accepted only if it extends the
  group's recorded log for that owner; checked against that recorded state, never against hub
  bytes.
- **Invite:** each device publishes its own key package under its controller on the hub. The
  invite commit adds every valid package for that person at once. The person decides which
  devices exist by publishing packages.
- **Clock:** group time with a cap (defined under My calls).
- **No migration** of device-keyed groups.

## Consequences of the decisions

- Removing a person removes all their leaves and clears their role in one commit.
- "Last admin" protection counts people, not leaves.
- Removal protection and Welcome checks resolve a leaf to its controller before checking.
- Per-owner state replaces the single `recordedLog`: for each owner the group records the log
  prefix it has verified, the manager set derived from it, removal tombstones keyed by add digest,
  and the epoch-event budget.

## My calls (reviewed with the user)

- **Removal is terminal per enrolment.** A tombstone is keyed by the add digest. A manager can
  re-add the same device only as a new enrolment (new add digest).
- **Recovery.** Lost all managers: the root adds a new manager. Lost the root too: a group admin
  removes the person and re-invites their new identity.
- **Grant renewal.** A manager issues a fresh holder grant; the agent updates its own leaf.
- **Root reset or rotation** is relayed like removal evidence: any member, accepted only if it
  extends the recorded log.
- **Invite scope.** An invite grants a role to exactly one person and adds only that person's
  provable leaves (closes backlog item 1 in
  `docs/agents/plans/backlog/mls-roster-grants-and-revocation.md`).
- **Group time (user-confirmed 2026-11-17).** Each owner's time is the second-newest of that
  owner's manager attestations, or the newest when the owner has only one manager, so one of
  several managers cannot move its owner's time alone. Group time is the newest owner time, never more than 7
  days past the second-newest owner time, and monotonic. A single-owner group uses its owner time.
  Leases and grant expiry are judged against group time. Accepted cost: if every other owner goes
  quiet, time stalls 7 days past them. Expiries stop firing, nobody is locked out, and removal
  evidence still works.
- **Manager revocation cascades (user-confirmed 2026-11-17).** The commit that applies evidence
  revoking manager M also removes every leaf holding a holder grant M issued. The owner's other
  managers re-grant the agents they want to keep.
- **Withheld key packages only delay.** No manager-signed device list.
- **Authority is the signed entry, not the sender.** A manager-signed ledger entry (admin action,
  agent add/remove) is valid whichever member's commit carries it, like relayed evidence. A
  person with no manager leaf in the group can still act through a manager-signed entry.
- **Root iat feeds group time** as that owner's attestation, as `rootTime` does today.
- **First recorded log.** Each key package carries its owner's log prefix, which authenticates
  itself through the did:kokuin genesis. The invite records the longest prefix, provided every
  other package's prefix is a prefix of it. If they diverge (a fork), the invite is refused.
- **"Change admin control"** means changing which roles may perform admin actions (today the role
  checks in `policy.ts`). It is an admin action recorded in group state. The genesis anchor and
  the pinned-extension rule (`policy.ts:109-180`) stay as they are.
- **Allowed owners.** A single-owner group fixes its owner in the immutable genesis anchor and
  never admits a second. In a multi-person group, "allowed" means currently invited.
- **Root-signed capability adds are removed.** Recovery goes through the kokuin log: the root adds
  a manager there, and that manager then adds devices on the normal path.
- **rpc identity stays the device leaf.** `iss` and directed lanes still name the device. The
  controller can be resolved from context for UI and policy.
- **The Kubun migration is a separate plan** in the Kubun session. This spec delivers the 0.14 API
  and a migration note: `createDevice` requires a controller, and groups are re-created.

## Review resolutions (Codex review, 2026-11-17)

These refine the calls above. Where they conflict, this section wins.

- **Group time bounds.**
  - Root iat is one vote among that owner's attestations, not an independent maximum (today's
    `rootTime` max in `lifecycle.ts` goes away).
  - With one manager, that manager alone sets its owner's time. This is accepted: a manager can
    already remove its own owner's agents, so expiring their leases gives it nothing new. Across
    owners the 7-day cap bounds it.
  - Group time = max(previous group time, min(newest owner time, second-newest owner time + 7
    days)). The cap limits advancement only. It never pulls time back, so removing an owner or a
    manager cannot conflict with monotonicity.
  - Voters are the owners and managers current in group state at the commit being applied. An
    owner with no attestation yet does not vote.
- **First recorded log comes from full log evidence, not the key-package chain.** The invite
  commit carries each invitee's log evidence: the chain plus the events since settlement, verified
  against the did:kokuin genesis. The group records the merged log. Packages carrying chains that
  diverge are refused. Accepted limit: genesis proves authenticity, not freshness. A first contact
  may record stale history, and later relayed evidence corrects it, as the umbrella's revocation
  guarantees already acknowledge.
- **An invite covers an explicit set.** The invite commit names the exact packages it adds, and
  receivers verify that set, never "every package the hub has". A withheld package means a device
  joins later, added by its own manager.
- **Removal protection splits three ways.**
  1. Removing or demoting a person is an admin action, and the last-admin check counts people.
  2. A manager removing its own owner's leaf is always allowed, even an admin's last leaf. The
     person keeps their role with zero leaves, and their managers can add leaves back.
  3. A revocation cascade always applies, even when it takes the last admin's last leaf.
- **Manager-signed entries: authorization and order.** Within a commit, evidence (log extensions,
  revocations) applies first, in log order per owner, then manager-signed actions in proposal
  order. Each action is checked at its apply point: the signer is a current manager of the owner,
  holds the needed role, and the entry is bound to this group and an epoch window. A signer
  revoked by evidence earlier in the same commit, or in any earlier commit, fails. Failed actions
  are reported to the sender for retry against the new state (umbrella Scenario 6).
  Concurrent controller events from the same owner do not merge: the group accepts only an
  extension of its recorded log, and a fork is refused.
- **Agent enrolment identity.** An agent's enrolment is keyed by (owner, agent leaf signature key,
  digest of its first holder grant). A renewal is a new grant for the same key and keeps the
  enrolment. A new key is a new enrolment. Tombstones and recorded logs are kept per owner after a
  person is removed, so re-inviting cannot bring back a tombstoned enrolment or roll back history.
  Signed invites carry an epoch window, so a stale signed invite expires.
- **Cap and cascade.**
  - The cap of 32 still counts the owner's applied controller epoch events.
  - Revocation evidence and its cascade are never refused for saturation: they count toward the
    cap and force settlement. Other events, re-grants included, wait for settlement as they do
    today.
  - The cascade overrides the existing holder and survivor substitutes (`member-root.ts`): every
    leaf whose grant came from the revoked manager is removed.

## Left to the builder

- Data layout of per-owner state in the group context and persistence, and how the existing
  ledger kinds (`kumiai.role`, `kumiai.device` register/add/revoke/label/beacon/reset/clock/log/
  seed, `kumiai.recovery-*`) map onto it; which kinds merge, split or go away.
- Where the per-owner epoch-event budget sits relative to the group-wide cap (32, settle at 24).
- Wire shape of time attestations and how they ride commits.
- How the single-owner case switches roles off (config flag versus derived from allowed-owner
  count).
- API shape for invite (resolve controller, fetch packages, build one commit) and for
  manager-side agent add/remove.
- Task ordering, and how the rpc and mls-rpc ports and both contract suites change.

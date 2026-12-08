## Hub authorization (Spec H)

The hub's allow-any default is not acceptable for this stack. Spec H designs a membership
`authorize` policy and must answer:

- **Action/topic matrix.** One row per action (publish, subscribe, fetch, `receive`,
  `receive/deliver`, key packages, wake) and topic kind (public discovery, commit, rendezvous, app
  topics across rotation, inbox topics). Group-derived topics require current membership.
- **Discovery topics.** They carry pre-group Welcome rendezvous and are enumerable by design.
  Subscribe, fetch and delivery on `discoveryTopic(did)` are restricted to the device owning `did`.
  Publishing needs sender and target quotas or invitation authorization (Welcome spam). The hub's
  key-package RPCs are a separate path with their own target-aware authorization and destructive
  consumption; Spec H states their quotas, relying on the existing requester/target limits and the
  last-resort fallback against exhaustion.
- **Unseen devices.** Authentication proves only control of a DID; the authorize request carries no
  controller binding or grant. Spec H defines how a new device registers its controller evidence
  with the hub, and how that evidence stays fresh.
- **Device validity on every delivery.** `receive` is checked only at channel open, so validity is
  checked again immediately before each frame is written, after any backpressure wait
  (`writer.ready`), not only when the frame is queued. The bound is defined at write initiation:
  no frame **starts** being written later than the bound after the policy update. Data already
  handed to the transport is accounted for separately and may still arrive.
- **Admission ordering.** Denied frames are not retried when policy changes; the hub requires a
  reconnect, which also discards the channel-local deny cache. A newly admitted member reconnects
  and refetches after the hub adopts the new roster (client-side only), or waits for an adoption
  acknowledgement (needs an ingestion/ack contract). Spec H picks one.
- **Responsibilities.** Spec H lists, per requirement, what is `authorize` policy and what needs a
  hub change:

  | Requirement | Where |
  |---|---|
  | Discovery owner restriction | Policy: compare the DID against `discoveryTopic(did)`; topic classification is policy state. |
  | Unseen-device registration | New evidence-ingestion path: a host endpoint, or a hub RPC (protocol and server change). |
  | Validity after `writer.ready` | `hub-server` change: the gate runs before backpressure today. |
  | Admission by reconnect | Client only. |
  | Admission by acknowledgement | Ingestion/ack contract. |
- **Genesis trust and topic binding.** How the hub learns that a topic belongs to a group and who
  its founding authority is.
- **Membership evidence.** What a member presents so the hub can adopt a new roster: accepted-commit
  evidence, not merely an authentic statement. Authentic-but-unauthorized and stale statements are
  rejected; forks and revisions have a defined outcome.
- **Revocations.** How controller revocations reach the hub and when they take effect. The 5 s
  receive cache bound starts when the policy state updates, not when the revocation is published,
  and it bounds write initiation only (see above); backpressure can delay an already-authorized
  frame indefinitely.
- **Durability.** Policy state survives a hub restart (`hub-store`).

Until phase 4 the e2e hub fixture runs with allow-any and the gap is documented in the suite.

## `@kumiai/messaging`

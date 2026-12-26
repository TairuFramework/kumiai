---
"@kumiai/mls-rpc": minor
---

`createRegistryHandleAccess` returns a `TransactionalHandleAccess` with `withPrecondition(next, precondition)`. The precondition runs in the transaction that installs that handle, after the guard and the host's own precondition. A registration belongs to that access object and stays until it is released.

A precondition that returns `false` now rolls back the access's own transaction. The replacement still rejects with `GROUP_STATE_PRECONDITION_REFUSED`. With a precondition, a handle behind the held one rejects with the new reason `GROUP_HANDLE_BEHIND`. The access of `@kumiai/device` rejects with `GROUP_REPLACEMENT_REFUSED` in both cases.

If the replacement rejects after the added precondition passed, an access with its own transaction waits until the registry has dropped its cached state. In a caller's transaction, the caller decides about the rollback and reloads. See the README of `@kumiai/mls-rpc` for the rules on transactions and `adoptHandle`.

`HandleAccess` takes an optional scope type and has `withPrecondition` as an optional member. `recoverySnapshotOf` and `RecoverySnapshot` are new exports.

---
"@kumiai/mls-rpc": minor
---

`createRegistryHandleAccess` returns a `TransactionalHandleAccess` with `withPrecondition(next, precondition)`. The precondition runs in the transaction that installs that handle, after the guard and the host's own precondition. If the replacement rejects after it passed, the access waits until the registry has dropped its cached state.

`HandleAccess` takes an optional scope type and has `withPrecondition` as an optional member. `recoverySnapshotOf` and `RecoverySnapshot` are new exports.

# B4c - Kubun registry adoption

**Status:** complete

## Goal

Kubun replaces its own group handle registry, handle access and crypto fast path with `GroupHandleRegistry` from `@kumiai/mls-rpc` (kumiai#125). Per the milestone rule, a slice is done when a merged Kubun PR deletes the replaced code.

## Outcome

- kubun#265 merged on 5 December 2026 as Kubun commit `5a0272fb`, built against kumiai main `1ba08f90`. It also carries kubun#266, which fixes test failures from kubun#262 and a capability-record visibility gap for shared catalogs.
- Kubun keeps its host behaviour in port adapters over its database and a thin wrapper around `GroupHandleRegistry`. The package root exports are the only kumiai surface it uses.
- The SQLite and Postgres stores pass the `GroupStateStore` and `GroupStateScopes` conformance suites. The 8 skipped clauses are the SQLite clauses gated on concurrent base reads.

## Decisions made during adoption

- The scopes conformance suite read the base scope inside a transaction. That read deadlocks a single-connection store such as SQLite. kumiai#126 dropped it and kept base isolation under the `concurrentBaseReads` gate.
- The `GroupStateStore` contract returns a plain `Uint8Array`. The Postgres adapter copies the driver's `Buffer` into one, and the suite stays strict.
- `@kumiai/mls-rpc-testing` is a Kubun development dependency through the workspace catalog.

The registry module split (kumiai#128) followed with no API change, so the adoption needs no update for it.

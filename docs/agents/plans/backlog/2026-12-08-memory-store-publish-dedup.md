# Align unbound publish deduplication across hub stores

Stage: backlog

## Current behaviour

The memory store deduplicates unbound publishes by publish ID globally across topics.
The SQL store deduplicates them by topic and publish ID.
Reusing one publish ID on two unbound topics therefore produces different outcomes.
Memory returns the first topic's sequence as a duplicate and stores no second frame.
SQL accepts a separate publish on the second topic.

This difference matters when development uses memory and production uses SQL.
Cross-topic ID reuse can suppress messages in memory while producing both messages in production.
A double can therefore hide application assumptions about publish ID scope.
Callers should use distinct publish IDs across topics until the stores share a contract.

Accepted rotations have a separate identity: chain and publish ID, checked against signed rotation bytes and the authenticated issuer.
That identity must remain unchanged.

## Proposed work

1. Choose and document the unbound publish ID scope on `HubStore`.
2. Align memory and SQL implementations with that contract.
3. Add a shared conformance case publishing one ID to two unbound topics.
4. Verify retries on one topic still return the original sequence after frame deletion.
5. Run hub and RPC contract suites against real implementations and doubles after changing the port contract.

## Acceptance

Memory, frozen memory through the reaping decorator, SQLite and Postgres agree on cross-topic ID reuse.
The shared case checks stored frames, returned sequences and deduplication outcomes.
Same-topic retry, head comparison, retention and accepted-rotation replay retain their documented behaviour.

# Topic fetch: let the store fill a page in one read

**Priority:** backlog. Not urgent. Take it up when a deployment shows the cost.

## Problem

The `topic/fetch` handler in `packages/hub-server/src/handlers.ts` keeps each reply under a byte
budget below the HTTP client's 16 MiB response limit. The store port cannot select by bytes, so the
handler reads at most 16 messages per `store.fetchTopic` call and stops when the budget is spent.
One batch therefore loads at most 16 payloads, whatever came before.

Each SQL store read is its own repeatable-read transaction of several queries. A full page of 500
small messages takes 32 reads instead of one.

## Measurements

The Kubun milestone session measured its Postgres hub store on 2026-12-11 (postgres:18 in Docker
Desktop on a loaded Mac, 500-message topic, median):

| Page | One read | Batches of 16 |
| --- | ---: | ---: |
| 500 messages, 1 KiB payloads | 23 ms | 608 ms |
| 100 messages, 1 KiB payloads | 24 ms | 128 ms |
| 500 messages, 8 KiB payloads | 35 ms | 640 ms |

Most of the gap appeared to come from Docker port forwarding, not from Postgres. A read of 4
messages took about 2 ms, so the store's own cost is an estimated 65 ms for 32 batches. That cost
grows with network latency to the database. Native Postgres was not measured.

## Proposed fix

Add an optional byte limit to the store's `fetchTopic`, so one transaction stops at the budget. The
handler then needs one read per page, and the memory bound holds.

Rejected: sizing the next batch from the average frame size so far. A run of small frames followed
by maximum frames would make one read load hundreds of large payloads.

## Scope

- `HubStore.fetchTopic` gains the limit. Every store implements it: the memory store, the SQL store
  (SQLite and PostgreSQL) and Kubun's hub store.
- The handler passes the remaining budget and drops its batching loop.
- The store conformance suite covers the limit, including that one available message is always
  returned.
- This is a port change, so run both contract suites against the real implementations and the
  doubles.

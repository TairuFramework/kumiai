# Registry module split

**Status:** complete

## Goal

Keep every `@kumiai/mls-rpc` module under 1,000 lines. `group-handle-registry.ts` was about 2,440 lines after the registry port, almost all of it one class.

## What was built

`GroupHandleRegistry` stays the public facade in `group-handle-registry.ts`. Internal collaborator classes now hold the rest:

| Module | Contents |
|---|---|
| `registry-core.ts` | shared entries, generations and the disposal flag |
| `registry-types.ts` | exported parameter types, errors and constants |
| `registry-sender-lease.ts` | sender handle access and lease renewal |
| `registry-receive.ts` | receive batching and flushing |
| `registry-snapshots.ts` | control snapshots, publication and events |
| `registry-durable-open.ts` | staged and uncertain opens |
| `registry-mutations.ts` | durable mutations and locked handle access |
| `registry-lifecycle.ts` | replace, delete, seed, load and persist |

The largest module is under 600 lines. The exported API is unchanged, and the internal modules are not exported from the package root.

## Key decisions

- Pure refactor. An independent review matched every original method body step for step, and the existing tests pass unchanged.
- Host-supplied callbacks still receive the registry as `this`. A first cut passed a collaborator instead, and two regression tests now pin the receiver.
- Forwarding methods on the facade are plain functions that return the collaborator's promise. Only code that inspects `method.constructor.name` can tell the difference from the earlier `async` methods.

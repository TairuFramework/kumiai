---
"@kumiai/broadcast": patch
"@kumiai/rpc": patch
---

Check the replies of a group against the protocol. `BroadcastClient` `request` and `gather` take `acceptReply(value)`: a refused reply is ignored, so another device can still answer, and it does not count towards a `quorum`. The group peer passes the `result` schema of the called procedure. A suppressible handler stays silent only for an accepted reply to the same procedure.

`createDirectedClient` takes `definition`, the protocol its replies are checked against. A wrong reply rejects that call with `INVALID_REPLY`. The clients of `to()` pass it.

A group handler answers a request that does not match its schema with `Invalid input`. Logs, spans and events carry fixed messages and no text of the request.

A commit whose publish gets a wrong reply rejects with `COMMIT_OUTCOME_UNKNOWN` while the journal holds it, and its replay is tried again with backoff. A lookup with a wrong reply counts as unanswered and is repeated.

`BroadcastClient` takes a `logger` and writes one debug line with the procedure for a refused reply.

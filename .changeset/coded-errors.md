---
"@kumiai/hub-chain": patch
"@kumiai/hub-client": patch
"@kumiai/hub-conformance": patch
"@kumiai/hub-http": patch
"@kumiai/hub-protocol": patch
"@kumiai/hub-server": patch
"@kumiai/hub-store": patch
"@kumiai/hub-tunnel": patch
"@kumiai/mls": patch
"@kumiai/mls-hub": patch
"@kumiai/mls-rpc": patch
"@kumiai/rpc": patch
"@kumiai/rpc-conformance": patch
---

Remote hub refusals now arrive as Enkaku `RequestError` instances with a `KM` category code and the exact reason in `data.reason`. Local stores still throw the hub error classes. When a host hook or store throws a public hub error class, its message now reaches the caller. Keep private details in the cause.

In `@kumiai/hub-protocol`, replace `HUB_ERROR_CODES`, `HubErrorCode`, `hubErrorCodeOf`, `hubErrorFromCode` and `HubErrorFromCodeParams` with `HubErrors`, `HubErrorReason` and `getHubErrorReason`. Pass a reason to `hubRetryKind`. For example, `HubErrors.isDirect(error, 'HEAD_MISMATCH')` identifies a publish that needs rebuilding.

In `@kumiai/hub-client`, replace `rateLimitCode(error)` with the boolean `isRateLimited(error)`. It matches `RATE_LIMITED` and returns false for `EK01`. An HTTP failure from a proxy no longer counts as an answer from the hub. Peer retries count a closed connection as unanswered.

In `@kumiai/mls-hub`, `HubRetryableError` and `HubRefusedError` lose their `code` property. The original hub error is available through `cause`.

In `@kumiai/mls` and `@kumiai/rpc`, use `detail` for the previous `reason` value on `CommitRejectedError`, `LeafBindingError`, `LeafLapsedError`, `RevokeProofError` and `SendNotAdmissibleError`. Their `reason` now identifies the coded error. MLS also exports `isCommitRejectionReason` to validate commit rejection details.

---
'@kumiai/hub-protocol': minor
'@kumiai/hub-server': minor
'@kumiai/hub-client': minor
'@kumiai/hub-tunnel': minor
---

Expose the authenticated hub-client chain capability with a pinned connection audience, byte conversions and connection replacement checks.
Forward server reply signing and HTTP client verification, and export the protocol-derived request selector.
Require host approval for hub identity changes and preserve subscription recovery for local reply authentication failures.
Document live audience forwarding and the unsigned receive channel.

`createHubLike` accepts either `CreateHubLikeParams`, which keeps its `createClient` form, or the new `CreateAuthenticatedHubLikeParams`.
Hosts supplying their own client with `verifyReply` enabled also get the new authentication-error handling.
Local `EK09 REPLY_IDENTITY_MISMATCH` errors count as access denials. Direct subscribe rejects authentication errors immediately, retaining the topic for reconnect or `retryNow()`.
Call `unsubscribe` to drop a retained topic when no other subscriber holds it.

Only a connection with a verified reply establishes the identity baseline and consumes its earlier approval.
An approval granted after that connection's denial survives. Failed and unverified candidates preserve approval.
The unsigned receive channel can still close the adapter or invoke `onAccessDenied` through an unverified refusal.
Returning `true` permits whatever DID `getHubDID` returns until a connection verifies. Hosts must check the new DID themselves.
Recovery hosts must repair `createClient` credentials or check the DID supplied by `authenticatedHub.getHubDID`.

After a drop, `chain.audience` retains the last connection's DID until the next connection starts.
Interrupted chain calls can reject with a connection-replaced error, a transport error or an abort error, without replay.

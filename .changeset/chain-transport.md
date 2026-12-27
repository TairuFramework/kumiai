---
'@kumiai/hub-protocol': minor
'@kumiai/hub-store': minor
'@kumiai/hub-server': minor
'@kumiai/hub-client': minor
'@kumiai/hub-tunnel': minor
'@kumiai/hub-conformance': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
'@kumiai/mls-rpc': minor
---

Add chain transport fields across hub and group RPC surfaces.

Carry signed rotation, handover and delegation transitions through storage, delivery and commit journals.
Add proof factories for adapter publish, subscribe and fetch requests, including retries and subscription restoration.
Define optional chain capability types in hub-tunnel. The hub-client adapter exposes the capability through its authenticatedHub parameter.
Expose controller indexes and node status queries.
Add hub error retry classification, subscription failure events and bound-fetch pacing hints.

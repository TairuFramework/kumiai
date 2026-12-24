---
"@kumiai/hub-protocol": minor
"@kumiai/hub-server": minor
"@kumiai/hub-store": minor
"@kumiai/hub-client": minor
"@kumiai/hub-conformance": minor
---

Add hub chain authority and migration `3-hub-chain` for persistent chain state, bindings, proofs, rotations and controller adoption. `HubStore` gains ten required chain methods, a port change that hosts implementing `HubStore` must support. Add `hub/v1/chain/register`, `hub/v1/chain/bind`, `hub/v1/chain/prove`, `hub/v1/chain/info` and `hub/v1/chain/control`, with corresponding `HubClient` methods. Publish accepts optional `rotation`, `handover`, `delegation` and `proof` fields. Subscribe and topic fetch accept optional `proof`. Add `KM06 CHAIN_EXISTS`, `KM06 TOPIC_IN_USE`, `KM06 STALE_EPOCH`, `KM06 SUPERSEDED`, `KM05 NODE_UNKNOWN`, `KM06 CONTROLLER_STALE`, `KM02 EPOCH_KEY_MISMATCH`, `KM02 PROOF_REQUIRED` and `KM02 INVALID_STATEMENT`, all non-terminal in the hub-client adapter. Bound topics bypass the host `authorize` hook and use chain authority. Unbound topics retain existing authorisation and deduplication behaviour. Add `testHubChainConformance` for implementations and doubles.

`createHandlers` now requires `serverDID` for proof audience verification. Migration `3-hub-chain` includes `hub_chain_heads` for collation-independent path heads and nullable node delegation bytes. Custom stores must preserve `ChainNodeRecord.delegation` and recheck publish and subscribe bindings atomically. Bound subscriptions pass `SubscribeParams.chain` with the authorised chain and topic kind.

All five chain procedures consume the shared per-DID rate-limit budget before statement processing. Accepted rotation replays bypass limiters. Bound publishes, subscriptions and topic fetches consume their limits before chain authorisation. Unbound publish and subscribe retain host-first authorisation and existing limiter messages. Unbound topic fetch remains unthrottled.

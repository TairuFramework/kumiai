---
'@kumiai/broadcast': minor
'@kumiai/hub-chain': minor
'@kumiai/hub-client': minor
'@kumiai/hub-conformance': minor
'@kumiai/hub-http': minor
'@kumiai/hub-protocol': minor
'@kumiai/hub-server': minor
'@kumiai/hub-store': minor
'@kumiai/hub-tunnel': minor
'@kumiai/hub-wake': minor
'@kumiai/mls': minor
'@kumiai/mls-hub': minor
'@kumiai/mls-rpc': minor
'@kumiai/mls-rpc-testing': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Replace bound member and commit read authority with cumulative exact-node possession. This breaking change to the 0.13.x declared-node and read contracts joins the coordinated 0.14 release: bound member publications must name the node that sealed their bytes, normal fetch supports exact-node or union reads, and fetch/receive envelopes carry stored node tags. Metadata follows the same authority, with permanent per-topic/node removal maxima and revision-checked read snapshots. Binding accepts any live proved node; ordinary publication retries recover their original receipt after node/proof checks and before liveness.

Retain unproved pending rows without automatic acknowledgement until existing deletion policy removes them. Later proof releases only surviving rows, with no hard recipient storage quota. Mailboxes keep live completion or expiry.

The hub contracts and caller-node forwarding do not activate bound peers. Peer activation still requires sealing-node capture, log-source-qualified app/commit cursors, anchored node-filtered drains and status-based sibling handling. Unbound traffic, rendezvous authority, explicit-parent rotation CAS, accepted rotation replay, witness eligibility and controller authority retain their existing rules.

Hub stores must start fresh; there is no migration or old-schema reader. Do not open existing stores with the changed schema. This intent records a minor bump for all 16 public packages without applying versions or publishing.

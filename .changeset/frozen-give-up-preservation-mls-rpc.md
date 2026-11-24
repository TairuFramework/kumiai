---
'@kumiai/mls-rpc': minor
---

For the 0.14 breaking host migration, preserve durable give-up exemptions independently of notice acknowledgement, refuse new decisions for adopted transitions, and keep registry source-abandonment capture inert when the source peer is disposed during acceptance. Hosts must continue to await peer drainage when transferring source ownership.

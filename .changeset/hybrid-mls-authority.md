---
'@kumiai/mls': patch
---

Use composite device authority keys for leaf capabilities, ledger entries and recovery payloads while retaining Ed25519 MLS framing.

Require an explicit authority-capable identity matching the own member DID for lifecycle and commit operations that can author ledger entries, including preservation clocks and hub handovers. Authority keys remain outside persisted MLS state.

---
'@kumiai/mls': patch
---

Add table-driven MLS ciphersuite, KEM and signature-scheme descriptors and an optional
`ciphersuites` provider configuration. Export `MLS_LEAF_KEY_ALGORITHM` and use it
when issuing and validating capability confirmation keys.

No new algorithm or suite is enabled, and shipped suite and KEM behaviour is unchanged.

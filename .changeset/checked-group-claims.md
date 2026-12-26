---
"@kumiai/mls": patch
---

Check the claims of received capabilities, ledger entries, recovery requests and recovery attestations. A capability needs numbers in `iat` and `exp`, and `nbf` and `capDigest` of the right shape when present. In a capability without `capDigest`, `mbr` needs the right shape too; beside a `capDigest` it is not read. A capability in which one of these claims has another shape is `capability-invalid`. A recovery request whose `delegateKey` is not text is `malformed`.

`deserializeGroupState` and the restore functions check the stored credential. Errors of credentials, control envelopes, capability tokens and stored columns carry fixed messages and no text of the input.

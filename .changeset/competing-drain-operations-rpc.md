---
'@kumiai/rpc': minor
---

Kubun hosts can progress source retirement and control admission together in the 0.14 band. Completed drains no longer hide other pending work from status, skip or recovery, and retrying app delivery promptly resumes every pending drain. Abandoning control work leaves a concurrent source drain running. Failed drains stay recoverable until replaced or adopted.

Source recovery give-up targets only the matching source operation, preserving concurrent pending control work regardless of selection order.

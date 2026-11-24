---
'@kumiai/rpc': patch
---

A retrying drain no longer stalls when its timer or another wake arrives before the retry deadline, including initialization, yielding and fence refusal.
The remaining delay is rearmed automatically, without requiring new ingress or a host retry.
Ships with the 0.14 band.

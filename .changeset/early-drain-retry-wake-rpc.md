---
'@kumiai/rpc': patch
---

A retrying drain no longer stalls when its timer fires slightly before the retry deadline.
The remaining delay is rearmed automatically, without requiring new ingress or a host retry.
Ships with the 0.14 band.

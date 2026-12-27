---
"@kumiai/hub-tunnel": patch
"@kumiai/mls-rpc": patch
---

Reject a past-epoch reply or session end for a request the dialer aborted or a session it retired with `RetiredFrameError`, and drop it as `retired-session` instead of reporting a decrypt failure.

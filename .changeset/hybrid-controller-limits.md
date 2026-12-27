---
'@kumiai/mls': patch
'@kumiai/hub-protocol': patch
'@kumiai/hub-http': patch
---

Raise the limits so that a controller with 10 members and 50 rotations can pair with hybrid signatures.
The group history horizon is now 2,379,223 bytes and a published payload can hold 5,471,232 characters. The RPC frame guard and the hub HTTP request and session limits follow the payload limit.

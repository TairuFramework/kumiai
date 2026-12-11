---
"@kumiai/mls-hub": patch
---

Split a large KeyPackage top-up into sequential uploads, each within the hub's 50-package and payload caps. A `target` above 50 now works.

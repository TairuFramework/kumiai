---
"@kumiai/device-conformance": patch
"@kumiai/device": patch
---

The conformance suite accepts a storage that makes a second writer wait for a row lock, as well as one that finds the conflict at commit. `detachSource` must refuse a group with no source, and no longer has to conflict with another write to the group record.

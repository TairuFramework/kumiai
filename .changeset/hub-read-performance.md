---
"@kumiai/hub-server": patch
"@kumiai/hub-store": patch
"@kumiai/hub-conformance": patch
---

Answer `chain/info` node lookups from the versioned chain view cache, and open purge transactions only for topics that have expired frames. The conformance suites now pin node statuses to the chain version and cover purge selection.

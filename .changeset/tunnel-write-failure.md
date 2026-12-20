---
'@kumiai/hub-client': patch
'@kumiai/hub-tunnel': patch
'@kumiai/rpc': patch
---

Close tunnels on failed writes and retry a failed session-end once on reconnect. Replace closed directed clients on the next lookup.

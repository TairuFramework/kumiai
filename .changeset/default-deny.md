---
"@kumiai/hub-server": minor
"@kumiai/hub-http": minor
---

Refuse publish, subscribe, topic fetch and frame delivery on unbound topics when no authorisation hook is supplied. Other actions remain allowed. Hosts requiring open topics can supply `authorize: () => true`.

---
"@kumiai/hub-server": patch
---

Stop the receive handler from writing a frame twice when a publish notification arrives after the backlog drain already delivered that frame. Each channel remembers the frames it wrote before switching to live delivery, so a late notification never repeats one and never hides a frame the channel has not written.

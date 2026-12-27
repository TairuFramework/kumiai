---
'@kumiai/mls': minor
'@kumiai/device': minor
---

Record controller group leave requests and close them with membership changes. Expose `leave`, `removeLeaving` and `snapshot.leaving`, and pass the final group snapshot to `forgotten` in the deletion transaction. Preserve leave history through recovery and report lost requests without replaying lifecycle entries alone.

All members of a controller group must upgrade together before the first leave.

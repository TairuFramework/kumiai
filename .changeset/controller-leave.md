---
'@kumiai/mls': minor
'@kumiai/device': minor
---

Record controller group leave requests and close them with membership changes. Expose `leave`, `removeLeaving` and `snapshot.leaving`, and pass the final group snapshot to `forgotten` in the deletion transaction. Keep a closed wish closed through recovery, and report lost requests without replaying lifecycle entries alone.

`GroupSnapshot.leaving` and `DeviceRegistry.leaves` are required fields, and `DeviceCommitNotice.kind` can be `leave`. `forget` deletes MLS state before it clears the membership stores.

All members of a controller group must upgrade together before the first leave.

---
'@kumiai/device': minor
'@kumiai/rpc-conformance': minor
---

Create groups that are managed by their creator with `createGroup({ anchored: false, creatorManaged: true })`. Only the creator invites, changes roles and changes the hub. A manager removes a member for good with `remove(did, { permanent: true })`, and `snapshot().removedDIDs` lists the devices removed that way. A device that may have missed a commit refuses commands with `GROUP_STATE_UNPROVEN` and recovers first. A device that a recovery moves to another place in the group no longer treats itself as removed. The `AppOutbox` conformance suite now checks that a commit cursor keeps its `unproven` mark.

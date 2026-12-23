---
'@kumiai/mls': minor
---

Groups without a controller can be managed by their creator. Pass `creatorManaged: true` to `buildCurrentGroupAnchorExtension` when creating the group. Then only the creator signs role and hub entries, adds members, uses `psk` and `reinit` proposals and hands over the hub controller, and nobody can remove the creator. Groups without the setting behave as before.

In such a group, another admin removes a member with a signed `kumiai.removal` note in the same commit. That removal is final: nobody can add the DID again. A removal by the creator needs no note and bans nobody. A custom `commitPolicy` cannot skip these rules.

`GroupHandle.removedDIDs` returns the devices with a note. `processWelcome`, `joinGroupExternal` and `createInvite` throw `RemovedMemberError` for a device with a note. `processWelcome` also refuses a device to which the creator gave no role. `sealGroupInfo` includes the ledger in its reply for these groups, as it does for groups with a controller. Other new exports: `REMOVAL_ENTRY_TYPE`, `RemovalValue`, `isRemovalValue`, `EnactedRemoval`, `isGroupCreator`, `checkCreatorRule` and `checkCreatorManagedChange`.

`foldEnvelope` now requires `anchor` and `baseRemoved` and returns `removed`, and `foldControl` returns `removed`. `selectRoleEntries` also returns removal notes, and `foldRoster` and `foldAdminRoster` accept them. `CommitPolicyContext` gains `removedDIDs`, `enactedRemovals` and the optional `creatorDID`: code that builds one must supply the first two.

Members on a release without the note ignore the setting and refuse a commit that carries a note, so update every member before creating such a group.

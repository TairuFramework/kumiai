---
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
---

A group with a controller can state that only direct grants count. `createGroup({ directGrantsOnly: true })` stores the setting in the group anchor, where it is fixed. In such a group a binding counts only if it rests on a membership or on a grant that the controller or one of its management devices signed for the device itself. The rule applies to creation, invites, joins, renewals, external rejoins and recovery. Groups without the setting keep their behaviour.

Hosts that call `validateMemberCredential` supply the new required member `directGrantsOnly: () => boolean`, read from the anchor of the group.

---
'@kumiai/mls': patch
---

Add `decryptFramed`, which opens an application frame and throws when the authenticated leaf has
no nameable sender, so `senderDID` is always a string. Add `foldAdminRoster` and
`selectRoleEntries`: the admin set folded from a handle's ledger, optionally as it stood at a
ledger position, with positions indexing the whole ledger. Handle operations now serialize through
`@sozai/async` `createMutex` (^0.4.6); ordering is unchanged.

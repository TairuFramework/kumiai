---
'@kumiai/rpc': minor
'@kumiai/device': minor
'@kumiai/rpc-conformance': minor
'@kumiai/device-conformance': minor
---

A peer reads the log before it publishes a stored commit again. A commit that the log holds is installed, and one that another commit overtook is lost. Only when the log lacks the commit does the peer ask the host, which can refuse it. A refused commit is not published.

For hosts of `@kumiai/rpc`:

- `CommitJournal` requires `readmit({ publishID })`, which resolves with `admitted` or `refused`, and throws if the host cannot decide. The entry then stays and the peer asks again later. `CommitJournalStore` is the storage part without it.
- `LaneResultHandlers` requires `onRefused`. The lost commit it receives has `refused: true` and no tokens.
- `clear` can receive the outcome `refused`.
- Run the new suite `testCommitReadmissionConformance` next to `testCommitJournalConformance`.

For apps on `@kumiai/device`:

- `admitCommit` can be called again for the same `publishID` and must accept that. If the repeated call throws, `commitLost` reports the commit once. If it throws an error of the category `unavailable`, the device keeps the commit and asks again later.
- A stored `CommitReceipt` can have the outcome `refused`.
- `DeviceStorage` supplies a `CommitJournalStore`, so existing storage needs no new method.

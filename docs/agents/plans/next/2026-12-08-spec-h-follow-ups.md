# Chain-primitives follow-ups

## Peer integration slice

`PendingCommit` needs a discard path, for example `onDiscarded`. The peer must call it on
head mismatch or abandon, and it must close the rotation signer. Add a regression test that
retains a rejected pending commit and shows that its `signRotation` refuses.
`withRotationSigner` currently closes the signer only in `onAccepted`, so an abandoned
commit's signer stays usable. This requirement must be implemented before the peer starts
using rotation signatures.

A remove commit carrying a controller handover is not reachable yet. The peer integration
slice must add that path so removing a device that holds the controller key can carry a
handover in the same commit.

## Hub enforcement slice

The handover list position is 1-based. The first handover has index 1, and each next entry's
index equals its position. Hub enforcement must use the same convention as MLS verification.

# Recovery durability follow-ups

The `RecoveryJournal` port makes an rpc peer's recovery heal survive a restart. These items remain for the second recovery durability PR. Each item names the accepted behaviour and the open question.

## Trimmed hub history parks the device

When hub retention removes the commit after the record's `expectedHead`, the successor lookup cannot prove the outcome. The record stays open, and every later commit on that peer is blocked. Nothing inside kumiai clears it. A restart test pins this behaviour.

Decide on a way out: for example, abandon the record once retention passes `expectedHead`, then let the device recover again.

## Owed entries are delivered at most once

A crash after the completion write and before host delivery loses the owed entries. This is accepted for now. Revisit it if a host needs exactly-once delivery.

## A publish crash can leave two recovery commits

A crash between the hub publish and `markPublished` republishes the stored commit on restart, then publishes one fresh commit. The hub log then holds two recovery commits from one attempt. A crash-boundary test pins this count.

## Unchanged intent rewrites

`drainedOwedIntent` rewrites an unchanged intent on every drain. This happens while a recovery record is open, and while abandoned entries wait in `inFlight` for the next heal. The writes stop once the intent clears. Skip the write when nothing changed.

## Pruning while the cursor is null

Abandoned identities are pruned only once the durable commit cursor passes them. While the cursor is null, the list grows by one entry per abandoned attempt.

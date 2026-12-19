# Recovery durability follow-ups

The `RecoveryJournal` port makes an rpc peer's recovery heal survive a restart. These behaviours are accepted. No work is planned unless a host needs it.

## Owed entries are delivered at most once

A crash after the completion write and before host delivery loses the owed entries. This is accepted for now. Revisit it if a host needs exactly-once delivery.

## A publish crash can leave two recovery commits

A crash between the hub publish and `markPublished` republishes the stored commit on restart, then publishes one fresh commit. The hub log then holds two recovery commits from one attempt. A crash-boundary test pins this count.

## Pruning while the cursor is null

Abandoned identities are pruned only once the durable commit cursor passes them. While the cursor is null, the list grows by one entry per abandoned attempt. Pruning earlier would be wrong: the walk still has to pass those positions and needs the identities to recognise its own abandoned commits.

Anchored peers do not use the list. They keep only the latest entry.

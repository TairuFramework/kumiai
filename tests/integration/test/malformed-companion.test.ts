import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import { createGroupCrypto, createLedgerEntrySlot, simpleHandleAccess } from '@kumiai/mls-rpc'
import {
  commitTopic,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { makeMember } from './app-lane-e2e.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'
import { createWireHub } from './log-hub-over-wire.js'

type CommitPublication = { commit: Uint8Array; sealedEntries: Uint8Array }

test.each(['garbage ciphertext', 'undecodable plaintext'])(
  'peer refuses a member commit with %s and receives the next valid frame',
  async (kind) => {
    const f = await createDelegatedGroup()
    const hub = createWireHub({ authorize: () => true })
    const entrySlot = createLedgerEntrySlot()
    const receiver = makeMember({
      hub,
      identity: f.creator,
      group: f.source.clone({ resolveLedgerEntries: entrySlot.resolve }),
      entrySlot,
    })
    const sender = hub.connect(f.identity)
    const crypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => f.member, adopt: () => {} }),
    })
    const process = vi.spyOn(receiver.mls, 'processCommit')
    const cursorWrites = new Map<string, PromiseWithResolvers<void>>()
    const cursorWritten = (position: string): PromiseWithResolvers<void> => {
      let notice = cursorWrites.get(position)
      if (notice == null) {
        notice = Promise.withResolvers<void>()
        cursorWrites.set(position, notice)
      }
      return notice
    }
    const saveCursor = receiver.appOutbox.putCommitCursor.bind(receiver.appOutbox)
    vi.spyOn(receiver.appOutbox, 'putCommitCursor').mockImplementation(async (cursor) => {
      await saveCursor(cursor)
      if (cursor?.position != null) cursorWritten(cursor.position).resolve()
    })
    try {
      await receiver.peer.resync()
      const epoch = receiver.handle().epoch
      const topicID = commitTopic(await receiver.mls.exportRecoverySecret())
      const token = await signLedgerEntry({
        identity: f.identity,
        entry: { groupID: f.member.groupID, type: 'note', subject: f.identity.id, value: kind },
      })
      const built = await commitLedgerEntries({
        identity: f.identity,
        group: f.member,
        tokens: [token],
      })
      const publish = ({ commit, sealedEntries }: CommitPublication) =>
        sender.publish({
          senderDID: f.identity.id,
          topicID,
          retain: 'log',
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit, sealedEntries }),
          }),
        })
      const malformed = new Uint8Array([255, 1, 2])
      const rejected = await publish({
        commit: built.commitMessage,
        sealedEntries:
          kind === 'garbage ciphertext' ? malformed : (await crypto.sealEntries(malformed)).sealed,
      })
      await cursorWritten(rejected.sequenceID).promise
      await expect(receiver.peer.resync()).resolves.toBeUndefined()
      expect(receiver.handle().epoch).toBe(epoch)
      expect(await receiver.appOutbox.getCommitCursor()).toMatchObject({
        position: rejected.sequenceID,
        unproven: true,
      })
      expect(await receiver.peer.catchUpCommits()).toBe('stranded')
      expect(await process.mock.results[0]?.value).toMatchObject({
        advanced: false,
        refusal: 'binding',
      })
      const nextToken = await signLedgerEntry({
        identity: f.identity,
        entry: {
          groupID: f.member.groupID,
          type: 'note',
          subject: f.identity.id,
          value: `${kind}: valid next commit`,
        },
      })
      const next = await commitLedgerEntries({
        identity: f.identity,
        group: f.member,
        tokens: [nextToken],
      })
      const accepted = await publish({
        commit: next.commitMessage,
        sealedEntries: (
          await crypto.sealEntries(
            encodeLedgerEntries({ entries: [nextToken], tokens: next.carriedTokens }),
          )
        ).sealed,
      })
      await cursorWritten(accepted.sequenceID).promise
      await receiver.peer.resync()
      expect(await process.mock.results[1]?.value).toMatchObject({ advanced: true })
      expect(receiver.handle().epoch).toBe(epoch + 1n)
      expect(process).toHaveBeenCalledTimes(2)
      expect(await receiver.peer.catchUpCommits()).toBe('stranded')
    } finally {
      await receiver.peer.dispose()
      await receiver.disconnect()
      await sender.disconnect()
      await hub.dispose()
    }
  },
)

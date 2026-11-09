import type { HubPublishParams } from '@kumiai/hub-tunnel'

import { digestAppliedCommit } from '../../src/classify.js'
import { decodeCommitFrame, encodeCommitFrame } from '../../src/commit-frame.js'
import type { GroupMLS } from '../../src/crypto.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../../src/handshake.js'
import { encodeLedgerEntries } from '../../src/ledger-entries.js'
import { encodeRecoveryConfirmRequest, type RecoveryConfirmRequest } from '../../src/recovery.js'
import { commitTopic } from '../../src/topic.js'
import { createFakeCrypto } from './fake-crypto.js'
import {
  encodeMemoryCommit,
  type MemoryGroupMLS,
  memoryAuthenticator,
  memoryEntryID,
  memoryLedgerHead,
} from './memory-group-mls.js'

type PublishingHub = { publish: (params: HubPublishParams) => Promise<{ sequenceID: string }> }

export type PublishCommitParams = {
  hub: PublishingHub
  /** Who hands the frame to the hub. The hub authenticates this, and nothing else about it. */
  senderDID: string
  /**
   * Who AUTHORED the commit, inside the commit's own bytes, where MLS signs it. Defaults to
   * the transport sender, because in an honest group they are the same member — and they are
   * separable here because the whole point is that a peer must never confuse them.
   */
  committerDID?: string
  authenticator: Uint8Array
  recoverySecret: Uint8Array
  /** The epoch this Commit is framed at — the epoch every member that can apply it is at. */
  epoch: number
  /** The signed tokens it enacts. They ride the frame, sealed under `epoch`. */
  entries?: Array<string>
  /**
   * The tokens the group's ledger ALREADY holds, in order. A commit that enacts entries
   * carries the head folded over the committer's whole ledger, so an off-stage admin
   * committing onto a non-empty ledger has to say what was under it — a head folded over the
   * new entries alone is a head no receiver's ledger reproduces.
   */
  ledgerBefore?: Array<string>
  /**
   * The roster op this Commit enacts on the receiver's tree when it advances: DIDs to add, DIDs
   * to remove. A Commit carrying both models the Add+Remove-in-one-commit case. Omitted, the
   * Commit touches no membership.
   */
  adds?: Array<string>
  removes?: Array<string>
  /** An external commit: the committer is rejoining, and its leaf replaces any it still had. */
  external?: boolean
  /**
   * Forge: publish a commit that CLAIMS `committerDID` but is signed by somebody else. A publisher
   * who observed a frame can rewrite the field naming its author and cannot re-sign it, so this is
   * what a forged commit looks like on the wire.
   */
  signerDID?: string
  /** Override the commit bytes (an empty commit is a no-op the receiver cannot apply). */
  commit?: Uint8Array
  /**
   * The head this publish is conditional on. Omitted, the frame is appended unconditionally —
   * fine for an admin off-stage in a test that is not about the race. Given, it is a real
   * compare-and-set, and TWO publishes naming the same head are what a hub has to break its
   * own contract to accept.
   */
  expectedHead?: string | null
}

function encodePublishedCommit(params: PublishCommitParams): Uint8Array {
  const { senderDID, epoch, entries = [], ledgerBefore = [] } = params
  const committerDID = params.committerDID ?? senderDID
  const entryIDs = entries.map(memoryEntryID)
  return (
    params.commit ??
    encodeMemoryCommit(epoch, committerDID, entryIDs, {
      authenticator: params.authenticator,
      ...(entryIDs.length > 0
        ? { head: memoryLedgerHead([...ledgerBefore.map(memoryEntryID), ...entryIDs]) }
        : {}),
      ...(params.adds != null ? { adds: params.adds } : {}),
      ...(params.removes != null ? { removes: params.removes } : {}),
      ...(params.external === true ? { external: true } : {}),
      ...(params.signerDID != null ? { signerDID: params.signerDID } : {}),
    })
  )
}

/**
 * A member that is not a peer in the test — an admin off-stage — publishing a commit
 * frame, exactly as a peer's `commit()` builds one: `[commit][sealEntries(bodies)]`, with the
 * bodies sealed under the pre-commit epoch secret.
 */
export async function publishCommit(params: PublishCommitParams): Promise<{ sequenceID: string }> {
  const { hub, senderDID, recoverySecret, epoch, entries = [] } = params
  const crypto = createFakeCrypto({ epoch, localDID: senderDID })
  const commit = encodePublishedCommit(params)
  const { sealed } = await crypto.sealEntries(encodeLedgerEntries(entries))
  return hub.publish({
    senderDID,
    topicID: commitTopic(recoverySecret),
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
    }),
    retain: 'log',
    ...(params.expectedHead !== undefined ? { expectedHead: params.expectedHead } : {}),
  })
}

/** Publish an offline history using the exact state produced by its preceding commit. */
export async function publishNextCommit(
  source: MemoryGroupMLS,
  params: Omit<PublishCommitParams, 'authenticator'>,
): Promise<{ sequenceID: string }> {
  const authored = { ...params, authenticator: memoryAuthenticator(source) }
  const commit = encodePublishedCommit(authored)
  const result = await publishCommit({ ...authored, commit })
  const applied = await source.processCommit({
    commit,
    context: {
      sealedEntries: await sealDeliveredEntries(source.epoch(), params.entries ?? []),
    },
  })
  if (!applied.applied) throw new Error('Offline source refused its authored commit')
  return result
}

/**
 * The digest a peer's applied-commit record holds a published commit by, read back off the wire.
 *
 * Unwraps both layers the lane unwraps — handshake frame, then commit frame — because the record is
 * keyed on the COMMIT's bytes, not the frame's: the sealed entry blob riding a frame is derived and
 * re-sealing it is legal.
 */
export function publishedCommitDigest(
  hub: { published: Array<{ sequenceID: string; payload: Uint8Array }> },
  sequenceID: string,
): string {
  const message = hub.published.find((m) => m.sequenceID === sequenceID)
  if (message == null) throw new Error(`no published frame at ${sequenceID}`)
  const commitFrame = decodeCommitFrame(decodeHandshakeFrame(message.payload).payload)
  return digestAppliedCommit(commitFrame.commit)
}

export function publishedCommitBytes(
  hub: { published: Array<{ sequenceID: string; payload: Uint8Array }> },
  sequenceID: string,
): Uint8Array {
  const message = hub.published.find((row) => row.sequenceID === sequenceID)
  if (message == null) throw new Error(`no published frame at ${sequenceID}`)
  return decodeCommitFrame(decodeHandshakeFrame(message.payload).payload).commit
}

export async function encodeSignedRecoveryConfirmation(
  port: Pick<GroupMLS, 'verifyRecoveryRequest' | 'signRecoveryConfirmation'>,
  value: Omit<RecoveryConfirmRequest, 'signature'>,
): Promise<Uint8Array> {
  const verified = await port.verifyRecoveryRequest(value.request)
  if (verified == null) throw new Error('Invalid fixture request')
  const signature = await port.signRecoveryConfirmation({
    groupID: verified.groupID,
    requestID: value.requestID,
    position: value.position,
    commitDigest: value.commitDigest,
  })
  return encodeRecoveryConfirmRequest({ ...value, signature })
}

export async function sealDeliveredEntries(
  epoch: number,
  entries: Array<string>,
): Promise<Uint8Array> {
  return (await createFakeCrypto({ epoch }).sealEntries(encodeLedgerEntries(entries))).sealed
}

import { deriveBoundTopicID, deriveChainID, encodeSignedHubStatement } from '@kumiai/hub-chain'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { toB64 } from '@sozai/codec'

import { digestAppliedCommit } from '../../src/classify.js'
import { decodeCommitFrame, encodeCommitFrame } from '../../src/commit-frame.js'
import type { HubAnchorKeys } from '../../src/crypto.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../../src/handshake.js'
import { encodeLedgerEntries } from '../../src/ledger-entries.js'
import { commitTopic } from '../../src/topic.js'
import { createFakeCrypto, signFakeRotation } from './fake-crypto.js'
import { encodeMemoryCommit, memoryEntryID, memoryLedgerHead } from './memory-group-mls.js'

type PublishingHub = { publish: (params: HubPublishParams) => Promise<{ sequenceID: string }> }

export type PublishCommitParams = {
  hub: PublishingHub
  hubAnchor?: HubAnchorKeys | null
  senderDID: string
  committerDID?: string
  recoverySecret: Uint8Array
  epoch: number
  entries?: Array<string>
  ledgerBefore?: Array<string>
  adds?: Array<string>
  removes?: Array<string>
  external?: boolean
  signerDID?: string
  commit?: Uint8Array
  expectedHead?: string | null
}

export async function publishCommit(params: PublishCommitParams): Promise<{ sequenceID: string }> {
  const { hub, senderDID, recoverySecret, epoch, entries = [], ledgerBefore = [] } = params
  const committerDID = params.committerDID ?? senderDID
  const crypto = createFakeCrypto({ epoch, localDID: senderDID })
  const entryIDs = entries.map(memoryEntryID)
  const commit =
    params.commit ??
    encodeMemoryCommit({
      epoch,
      committerDID,
      entryIDs,
      options: {
        ...(entryIDs.length > 0
          ? { head: memoryLedgerHead([...ledgerBefore.map(memoryEntryID), ...entryIDs]) }
          : {}),
        ...(params.adds != null ? { adds: params.adds } : {}),
        ...(params.removes != null ? { removes: params.removes } : {}),
        ...(params.external === true ? { external: true } : {}),
        ...(params.signerDID != null ? { signerDID: params.signerDID } : {}),
      },
    })
  const { sealed } = await crypto.sealEntries(encodeLedgerEntries({ entries: entries, tokens: [] }))
  const tag = commitTopic(recoverySecret)
  const topicID =
    params.hubAnchor == null
      ? tag
      : deriveBoundTopicID({ chainID: deriveChainID(params.hubAnchor.genesisKey), tag })
  const rotation =
    params.hubAnchor == null
      ? null
      : signFakeRotation({
          hubAnchor: params.hubAnchor,
          epoch,
          childEpoch: epoch + 1,
          transcript: {
            chainID: deriveChainID(params.hubAnchor.genesisKey),
            committerDID,
            commitTopic: topicID,
            expectedHead: params.expectedHead ?? null,
            publishID: `incoming-${epoch}-${committerDID}`,
          },
        })
  return hub.publish({
    ...(rotation == null
      ? {}
      : {
          publishID: `incoming-${epoch}-${committerDID}`,
          expectedHead: params.expectedHead ?? null,
          proof: async () =>
            toB64(
              encodeSignedHubStatement(
                (
                  await createFakeCrypto({
                    epoch,
                    localDID: senderDID,
                    hubAnchor: params.hubAnchor,
                  }).signHubProof({
                    audience: 'scripted-hub',
                    requesterDID: senderDID,
                    chainID: deriveChainID(params.hubAnchor?.genesisKey ?? new Uint8Array()),
                    issuedAt: Math.floor(Date.now() / 1000),
                  })
                ).signed,
              ),
            ),
          transition: {
            rotation: encodeSignedHubStatement(rotation.signed),
            handover: null,
            delegation: null,
          },
        }),
    senderDID,
    topicID,
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
    }),
    retain: 'log',
    ...(params.expectedHead !== undefined ? { expectedHead: params.expectedHead } : {}),
  })
}

export function publishedCommitDigest(
  hub: { published: Array<{ sequenceID: string; payload: Uint8Array }> },
  sequenceID: string,
): string {
  const message = hub.published.find((m) => m.sequenceID === sequenceID)
  if (message == null) throw new Error(`no published frame at ${sequenceID}`)
  const commitFrame = decodeCommitFrame(decodeHandshakeFrame(message.payload).payload)
  return digestAppliedCommit(commitFrame.commit)
}

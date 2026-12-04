import { deriveTopicID } from '@kumiai/broadcast'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U } from '@sozai/codec'

export const APP_TOPIC_LABEL = 'kumiai/app-topic/v1'

export const INBOX_LABEL = 'kumiai/inbox/v1'

export const COMMIT_LABEL = 'kumiai/commit/v1'

export const RENDEZVOUS_LABEL = 'kumiai/rendezvous/v1'

const DISCOVERY_PREFIX = 'kumiai/discovery/v1'
const SEP = '\0'

const RESERVED_LABEL_PREFIX = 'kumiai/'

export type ProtocolTopicParams = {
  secret: Uint8Array
  epoch: number
  protocol: string
  scope?: string
}

export function protocolTopic({
  secret,
  epoch,
  protocol,
  scope = '',
}: ProtocolTopicParams): string {
  if (protocol.startsWith(RESERVED_LABEL_PREFIX)) {
    throw new Error(
      `protocolTopic: protocol must not use the reserved "${RESERVED_LABEL_PREFIX}" namespace`,
    )
  }
  return deriveTopicID({ secret, epoch, label: protocol, scope })
}

export type InboxTopicParams = {
  secret: Uint8Array
  epoch: number
  memberDID: string
}

export function inboxTopic({ secret, epoch, memberDID }: InboxTopicParams): string {
  return deriveTopicID({ secret, epoch, label: INBOX_LABEL, scope: memberDID })
}

export function commitTopic(recoverySecret: Uint8Array): string {
  return deriveTopicID({ secret: recoverySecret, epoch: 0, label: COMMIT_LABEL })
}

export function rendezvousTopic(recoverySecret: Uint8Array): string {
  return deriveTopicID({ secret: recoverySecret, epoch: 0, label: RENDEZVOUS_LABEL })
}

export function discoveryTopic(memberDID: string): string {
  if (!memberDID.isWellFormed()) {
    throw new Error('discoveryTopic: memberDID must be well-formed UTF-16 (no lone surrogates)')
  }
  return toB64U(sha256(fromUTF(`${DISCOVERY_PREFIX}${SEP}${memberDID}`)))
}

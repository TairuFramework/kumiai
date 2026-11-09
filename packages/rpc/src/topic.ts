import { deriveTopicID } from '@kumiai/broadcast'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U } from '@sozai/codec'

import { isWellFormedUTF16 } from './well-formed.js'

/**
 * The label the app-lane anchor is exported under — the one `GroupCrypto.exportSecret` call in
 * this package, made once per anchor capture (`captureAnchor` in `peer.ts`, on init and every
 * roster-changing commit). Fixed rather than per-protocol: the secret it produces is not itself
 * a topic, it is what {@link protocolTopic} and {@link inboxTopic} derive every app-lane topic
 * FROM, so one label covers every protocol a host defines and `protocol`/`scope` do the
 * discriminating below it.
 *
 * Chosen by and internal to this package alone — `GroupCrypto.exportSecret` takes `label` as a
 * required argument with no default (see that method's doc in `crypto.ts`), so a conforming
 * implementation is label-agnostic by construction: it passes whatever label its caller supplies
 * straight to the underlying exporter and closes over none of its own. `@kumiai/mls-rpc`'s
 * `createGroupCrypto` is exactly that — a pass-through. No implementation should hardcode this
 * string or any other; the only caller that is allowed to know it is this package's own peer.
 * Changing it changes every topic ID this package has ever derived.
 */
export const APP_TOPIC_LABEL = 'kumiai/app-topic/v1'

/** Reserved label for per-member unicast inbox topics. */
export const INBOX_LABEL = 'kumiai/inbox/v1'

/** Reserved label for the non-rotating MLS commit topic. */
export const COMMIT_LABEL = 'kumiai/commit/v1'

/** Reserved label for the non-rotating recovery-rendezvous topic. */
export const RENDEZVOUS_LABEL = 'kumiai/rendezvous/v1'

const DISCOVERY_PREFIX = 'kumiai/discovery/v1'
const SEP = '\0'

/** Framework label namespace. Host protocols may not derive topics under it — see {@link protocolTopic}. */
const RESERVED_LABEL_PREFIX = 'kumiai/'

export type ProtocolTopicParams = {
  secret: Uint8Array
  epoch: number
  protocol: string
  scope?: string
}

/**
 * Group-scoped broadcast/multicast topic for an application protocol. Opaque to
 * the hub; derivable only by members holding the epoch secret. `scope`
 * discriminates a subgroup (e.g. an ephemeral room) sharing the protocol.
 */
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

/**
 * Group-scoped personal inbox topic for unicast/directed RPC to `memberDID`.
 * Opaque; derivable only by fellow members. Uses the reserved {@link INBOX_LABEL};
 * {@link protocolTopic} enforces the separation from application protocols by
 * rejecting the `kumiai/` namespace.
 */
export function inboxTopic({ secret, epoch, memberDID }: InboxTopicParams): string {
  return deriveTopicID({ secret, epoch, label: INBOX_LABEL, scope: memberDID })
}

/**
 * The non-rotating commit topic: MLS Commits only, retained as a log, read by pull. Derived
 * from the epoch-independent recovery secret (epoch fixed at `0`), so it is stable for the
 * group's life and a member stranded on any epoch can still derive it. Opaque to the hub.
 *
 * Separate from {@link rendezvousTopic}: the commit lane is a log whose head every commit
 * moves, the rendezvous lane is a mailbox whose frames must never move a head.
 */
export function commitTopic(recoverySecret: Uint8Array): string {
  return deriveTopicID({ secret: recoverySecret, epoch: 0, label: COMMIT_LABEL })
}

export function checkpointTopic(recoverySecret: Uint8Array): string {
  return deriveTopicID({
    secret: recoverySecret,
    epoch: 0,
    label: 'kumiai/checkpoint/v1',
    scope: '',
  })
}

/**
 * The non-rotating recovery-rendezvous topic: recovery request/reply, published
 * unconditionally and pushed. Derived from the same epoch-independent recovery secret, so a
 * stranded peer always shares it with the live group. Mailbox semantics: a requester
 * subscribes before it asks, so it cannot miss its own reply. Opaque to the hub.
 */
export function rendezvousTopic(recoverySecret: Uint8Array): string {
  return deriveTopicID({ secret: recoverySecret, epoch: 0, label: RENDEZVOUS_LABEL })
}

/**
 * Public, secretless pre-group rendezvous topic (invite / keypackage / Welcome).
 * `b64url(SHA-256(DISCOVERY_PREFIX ‖ SEP ‖ memberDID))` — intentionally
 * enumerable from the DID alone; the published domain-separation tag makes it
 * nothing-up-my-sleeve.
 */
export function discoveryTopic(memberDID: string): string {
  if (!isWellFormedUTF16(memberDID)) {
    throw new Error('discoveryTopic: memberDID must be well-formed UTF-16 (no lone surrogates)')
  }
  return toB64U(sha256(fromUTF(`${DISCOVERY_PREFIX}${SEP}${memberDID}`)))
}

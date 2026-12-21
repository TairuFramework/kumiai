import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U } from '@sozai/codec'

const DISCOVERY_PREFIX = 'kumiai/discovery/v1'
const SEP = '\0'

export function discoveryTopic(memberDID: string): string {
  if (!memberDID.isWellFormed()) {
    throw new Error('discoveryTopic: memberDID must be well-formed UTF-16 (no lone surrogates)')
  }
  return toB64U(sha256(fromUTF(`${DISCOVERY_PREFIX}${SEP}${memberDID}`)))
}

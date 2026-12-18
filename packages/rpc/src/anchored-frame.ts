import { type CommitFrame, decodeCommitFrame } from './commit-frame.js'
import {
  type DecodedHandshakeFrame,
  decodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from './handshake.js'

export type AnchoredFrame =
  | { commit: CommitFrame; undecodable?: undefined }
  | { commit?: undefined; undecodable: Error }

const undecodable = (message: string, cause?: unknown): AnchoredFrame => ({
  undecodable: new Error(message, cause === undefined ? undefined : { cause }),
})

export function decodeAnchoredFrame(payload: Uint8Array): AnchoredFrame {
  let frame: DecodedHandshakeFrame
  try {
    frame = decodeHandshakeFrame(payload)
  } catch (cause) {
    return undecodable('Anchored commit has an undecodable handshake frame', cause)
  }
  if (frame.version !== HANDSHAKE_VERSION)
    return undecodable(`Anchored commit has an unsupported handshake version: ${frame.version}`)
  if (frame.kind !== HANDSHAKE_KIND.commit)
    return undecodable(`Anchored commit has a non-commit handshake kind: ${frame.kind}`)
  try {
    return { commit: decodeCommitFrame(frame.payload) }
  } catch (cause) {
    return undecodable('Anchored commit has an undecodable commit frame', cause)
  }
}

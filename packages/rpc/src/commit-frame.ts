export const COMMIT_FRAME_VERSION = 1

const VERSION_BYTES = 1
const COMMIT_LENGTH_BYTES = 4
const HEADER_BYTES = VERSION_BYTES + COMMIT_LENGTH_BYTES

export type CommitFrame = {
  commit: Uint8Array
  sealedEntries: Uint8Array
}

export type EncodeCommitFrameParams = {
  commit: Uint8Array
  sealedEntries: Uint8Array
}

export function encodeCommitFrame({ commit, sealedEntries }: EncodeCommitFrameParams): Uint8Array {
  const frame = new Uint8Array(HEADER_BYTES + commit.length + sealedEntries.length)
  frame[0] = COMMIT_FRAME_VERSION
  new DataView(frame.buffer).setUint32(VERSION_BYTES, commit.length, true)
  frame.set(commit, HEADER_BYTES)
  frame.set(sealedEntries, HEADER_BYTES + commit.length)
  return frame
}

export class UnsupportedCommitFrameVersionError extends Error {
  #version: number

  constructor(version: number) {
    super(`unsupported commit frame version: ${version}`)
    this.name = 'UnsupportedCommitFrameVersionError'
    this.#version = version
  }

  get version(): number {
    return this.#version
  }
}

export function isUnsupportedCommitFrameVersion(error: unknown): boolean {
  return error instanceof UnsupportedCommitFrameVersionError
}

export function decodeCommitFrame(frame: Uint8Array): CommitFrame {
  if (frame.length < HEADER_BYTES) {
    throw new Error('commit frame is too short')
  }
  const version = frame[0]
  if (version === undefined) {
    throw new Error('commit frame is too short')
  }
  if (version !== COMMIT_FRAME_VERSION) {
    throw new UnsupportedCommitFrameVersionError(version)
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  const commitLength = view.getUint32(VERSION_BYTES, true)
  const blobStart = HEADER_BYTES + commitLength
  if (frame.length < blobStart) {
    throw new Error('commit frame is truncated: the commit runs past the end of the frame')
  }
  return {
    commit: frame.subarray(HEADER_BYTES, blobStart),
    sealedEntries: frame.subarray(blobStart),
  }
}

import type { GroupHandle } from './group-handle.js'

export type DecryptFramedParams = { message: Uint8Array; expectedAAD?: Uint8Array }

export type DecryptedFrame = { payload: Uint8Array; senderDID: string }

/**
 * Open an application frame and require a nameable sender. `GroupHandle.decrypt` omits
 * `senderDID` when the authenticated leaf holds no parsable credential; any placeholder
 * would pass an unnamed author off as an authenticated one, so this throws instead.
 */
export async function decryptFramed(
  handle: GroupHandle,
  params: DecryptFramedParams,
): Promise<DecryptedFrame> {
  const { payload, senderDID } = await handle.decrypt(params)
  if (senderDID == null) {
    throw new Error('MLS application message opened at a leaf with no nameable sender')
  }
  return { payload, senderDID }
}

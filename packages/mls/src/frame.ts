import type { GroupHandle } from './group-handle.js'

export type DecryptFramedParams = { message: Uint8Array; expectedAAD?: Uint8Array }

export type DecryptedFrame = { payload: Uint8Array; senderDID: string }

export async function decryptFramed(
  handle: Pick<GroupHandle, 'decrypt'>,
  params: DecryptFramedParams,
): Promise<DecryptedFrame> {
  const { payload, senderDID } = await handle.decrypt(params)
  if (senderDID == null) {
    throw new Error('MLS application message opened at a leaf with no nameable sender')
  }
  return { payload, senderDID }
}

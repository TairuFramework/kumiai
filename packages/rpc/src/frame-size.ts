import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'

export class FrameTooLargeError extends Error {
  override name = 'FrameTooLargeError'

  constructor(params: { rawBytes: number }) {
    super(
      `Frame of ${params.rawBytes} raw bytes exceeds the ${MAX_PAYLOAD_LENGTH.toLocaleString('en-GB')}-character base64 limit`,
    )
  }
}

export function assertFrameFits(payload: Uint8Array): void {
  if (4 * Math.ceil(payload.length / 3) > MAX_PAYLOAD_LENGTH) {
    throw new FrameTooLargeError({ rawBytes: payload.length })
  }
}

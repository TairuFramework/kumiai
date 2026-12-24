import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import { CodedError } from '@sozai/error'

import { PeerErrors } from './error-registry.js'

export class FrameTooLargeError extends CodedError {
  override name = 'FrameTooLargeError'

  constructor(params: { rawBytes: number }, options?: ErrorOptions) {
    super(
      PeerErrors.params('FRAME_TOO_LARGE', {
        ...options,
        message: `Frame of ${params.rawBytes} raw bytes exceeds the ${MAX_PAYLOAD_LENGTH.toLocaleString('en-GB')}-character base64 limit`,
      }),
    )
  }
}

export function assertFrameFits(payload: Uint8Array): void {
  if (4 * Math.ceil(payload.length / 3) > MAX_PAYLOAD_LENGTH) {
    throw new FrameTooLargeError({ rawBytes: payload.length })
  }
}

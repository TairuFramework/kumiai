import { expect, test } from 'vitest'

import { FrameTooLargeError } from '../src/frame-size.js'
import {
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from '../src/handshake.js'
import {
  decodeRecoveryConfirmRequest,
  decodeRecoveryVerdict,
  encodeRecoveryConfirmRequest,
  encodeRecoveryVerdict,
} from '../src/recovery.js'

test('confirmation requests and verdicts round trip with fixed handshake kinds', () => {
  const request = {
    signature: new Uint8Array([5, 6]),
    requestID: 'request',
    request: new Uint8Array([1, 2]),
    position: 'position',
    commitDigest: 'digest',
    commit: new Uint8Array([3, 4]),
  }
  expect(decodeRecoveryConfirmRequest(encodeRecoveryConfirmRequest(request))).toEqual(request)
  const longPosition = { ...request, position: 'p'.repeat(512) }
  expect(decodeRecoveryConfirmRequest(encodeRecoveryConfirmRequest(longPosition))).toEqual(
    longPosition,
  )
  const sealed = new Uint8Array([3, 4])
  expect(decodeRecoveryVerdict(encodeRecoveryVerdict({ requestID: 'request', sealed }))).toEqual({
    requestID: 'request',
    sealed,
  })
  expect(HANDSHAKE_VERSION).toBe(1)
  expect(HANDSHAKE_KIND.recoveryConfirmRequest).toBe(5)
  expect(HANDSHAKE_KIND.recoveryVerdict).toBe(6)
  expect(
    decodeHandshakeFrame(
      encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryVerdict,
        payload: encodeRecoveryVerdict({ requestID: 'request', sealed }),
      }),
    ).kind,
  ).toBe(6)
  expect(() =>
    encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryVerdict,
      payload: encodeRecoveryVerdict({ requestID: 'request', sealed: new Uint8Array(786_432) }),
    }),
  ).toThrow(FrameTooLargeError)
  const payload = encodeRecoveryConfirmRequest(request)
  for (let length = 0; length < payload.length - request.commit.length + 1; length++) {
    expect(() => decodeRecoveryConfirmRequest(payload.subarray(0, length))).toThrow()
  }
})

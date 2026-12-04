import { describe, expect, test } from 'vitest'

import {
  decodeLedgerReply,
  decodeLedgerRequest,
  decodeRecoveryRequest,
  encodeLedgerReply,
  encodeLedgerRequest,
  encodeRecoveryRequest,
} from '../src/recovery.js'

describe('rendezvous codecs', () => {
  test('a recovery request round-trips its id and the signed request it carries', () => {
    const request = new Uint8Array([1, 2, 3, 4])
    const decoded = decodeRecoveryRequest(encodeRecoveryRequest({ requestID: 'req-1', request }))
    expect(decoded.requestID).toBe('req-1')
    expect(Array.from(decoded.request)).toEqual([1, 2, 3, 4])
  })

  test('rejects an over-long requestID', () => {
    expect(() =>
      encodeRecoveryRequest({ requestID: 'x'.repeat(200), request: new Uint8Array() }),
    ).toThrow(/requestID/)
  })

  test('rejects a truncated request buffer', () => {
    const valid = encodeRecoveryRequest({ requestID: 'req-1', request: new Uint8Array([9]) })
    expect(() => decodeRecoveryRequest(valid.subarray(0, 3))).toThrow()
  })

  test('a ledger gather carries a signed request, and a sealed reply', () => {
    const request = new Uint8Array([7, 7, 7])
    const decodedRequest = decodeLedgerRequest(encodeLedgerRequest({ requestID: 'req-2', request }))
    expect(decodedRequest.requestID).toBe('req-2')
    expect(Array.from(decodedRequest.request)).toEqual([7, 7, 7])

    const sealed = new Uint8Array([1, 2, 3, 4, 5])
    const decodedReply = decodeLedgerReply(encodeLedgerReply({ requestID: 'req-2', sealed }))
    expect(decodedReply.requestID).toBe('req-2')
    expect(Array.from(decodedReply.sealed)).toEqual([1, 2, 3, 4, 5])
  })
})

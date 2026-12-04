import { Buffer } from 'node:buffer'
import { randomIdentity } from '@kokuin/token'
import { equalBytes } from '@sozai/bytes'
import {
  clientStateDecoder,
  clientStateEncoder,
  createProposal,
  defaultProposalTypes,
  encode,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import {
  type ClientState,
  decodeClientState,
  encodeClientState,
  sanitizeRatchetTree,
} from '../src/codec.js'
import { decodeEnvelope, encodeEnvelope } from '../src/engine/codec.js'
import { createGroup } from '../src/group.js'
import {
  ClientStateReservationError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../src/index.js'

describe('sanitizeRatchetTree', () => {
  test('converts null entries to undefined', () => {
    const tree = [{ nodeType: 1, leaf: {} }, null, { nodeType: 2, parent: {} }] as Array<unknown>
    const result = sanitizeRatchetTree(tree)
    expect(result).toEqual([{ nodeType: 1, leaf: {} }, undefined, { nodeType: 2, parent: {} }])
    expect(result[1]).toBeUndefined()
  })

  test('preserves undefined entries', () => {
    const tree = [{ nodeType: 1, leaf: {} }, undefined] as Array<unknown>
    const result = sanitizeRatchetTree(tree)
    expect(result).toEqual([{ nodeType: 1, leaf: {} }, undefined])
    expect(result[1]).toBeUndefined()
  })

  test('handles empty tree', () => {
    const result = sanitizeRatchetTree([])
    expect(result).toEqual([])
  })

  test('handles tree with no blank nodes', () => {
    const nodes = [
      { nodeType: 1, leaf: {} },
      { nodeType: 2, parent: {} },
    ] as Array<unknown>
    const result = sanitizeRatchetTree(nodes)
    expect(result).toEqual(nodes)
  })
})

/** Build framing independently so malformed inputs do not depend on the encoder. */
function frame(state: ClientState): Uint8Array {
  const body = encode(clientStateEncoder, state)
  const out = new Uint8Array(10 + body.length)
  out[0] = 4
  new DataView(out.buffer).setUint16(1, 1)
  new DataView(out.buffer).setUint16(3, 1)
  new DataView(out.buffer).setUint32(6, body.length)
  out.set(body, 10)
  return out
}

function proposals(state: ClientState): ClientState {
  const proposal = { proposalType: 3 as const, remove: { removed: 0 } }
  return {
    ...state,
    unappliedProposals: {
      'eg==': { proposal, senderLeafIndex: 0 },
      'YQ==': { proposal, senderLeafIndex: 0 },
      YWJzZW50: { proposal, senderLeafIndex: undefined },
      'b3RoZXI=': { proposal, senderLeafIndex: 1 },
    },
  }
}

describe('encodeClientState / decodeClientState', () => {
  test('encodes the v4 layout', async () => {
    const alice = randomIdentity()
    const { group } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'codec-round-trip',
    })

    const encoded = encodeClientState(group.state)
    const decoded = decodeClientState(encoded)

    expect(decoded).toBeDefined()
    expect(encoded[0]).toBe(4)
    expect(encoded[5]).toBe(0)
    const view = new DataView(encoded.buffer)
    expect(view.getUint16(1)).toBe(1)
    expect(view.getUint16(3)).toBe(1)
    expect(view.getUint32(6)).toBe(encoded.length - 10)
    expect(encoded).toEqual(frame(group.state))
    expect(decoded?.handshakeReservation).toBeUndefined()
    expect(decoded?.groupContext.groupId).toEqual(group.state.groupContext.groupId)
  })

  test.each([false, true])(
    'v4 round trip preserves reservation evidence (consumed: %s)',
    async (consumed) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'codec-reservation-round-trip',
      })
      await group.reserveHandshakeGeneration(() => {})
      const reservation = { epoch: group.epoch, generation: 1, consumed }
      const encoded = encodeClientState({ ...group.state, handshakeReservation: reservation })

      expect(encoded[0]).toBe(4)
      expect(encoded[5]).toBe(1)
      const view = new DataView(encoded.buffer)
      expect(view.getBigUint64(6)).toBe(reservation.epoch)
      expect(view.getUint32(14)).toBe(reservation.generation)
      expect(encoded[18]).toBe(Number(consumed))
      const decoded = decodeClientState(encoded)
      expect(decoded?.handshakeReservation).toEqual(reservation)
      expect(decoded?.groupContext.groupId).toEqual(group.state.groupContext.groupId)
    },
  )

  test.each([1, 3])('refuses a v%s blob before decoding its body', async (version) => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-unsupported',
    })
    const body = encode(clientStateEncoder, group.state)
    const encoded = new Uint8Array((version === 1 ? 1 : 14) + body.length)
    encoded[0] = version
    encoded.set(body, version === 1 ? 1 : 14)

    expect(() => decodeClientState(encoded)).toThrow(
      expect.objectContaining({
        name: 'UnsupportedStateVersionError',
        version,
        code: 'UNSUPPORTED_STATE_VERSION',
      }),
    )
  })

  test.each([1n << 64n, -1n, 0, '0', undefined])(
    'rejects an invalid reservation epoch %s with a typed error',
    async (epoch) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'codec-invalid-epoch',
      })

      expect(() => {
        encodeClientState({
          ...group.state,
          handshakeReservation: { epoch: epoch as bigint, generation: 0, consumed: false },
        })
      }).toThrowError(ClientStateReservationError)
    },
  )

  test.each([2 ** 32, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined])(
    'rejects an invalid reservation generation %s with a typed error',
    async (generation) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'codec-invalid-generation',
      })

      expect(() => {
        encodeClientState({
          ...group.state,
          handshakeReservation: { epoch: 0n, generation: generation as number, consumed: false },
        })
      }).toThrowError(ClientStateReservationError)
    },
  )

  test.each([{ epoch: 0n, generation: 0, consumed: false }])(
    'preserves reservation boundaries $epoch / $generation',
    async (reservation) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'codec-reservation-boundaries',
      })
      const encoded = encodeClientState({ ...group.state, handshakeReservation: reservation })

      expect(decodeClientState(encoded)?.handshakeReservation).toEqual(reservation)
    },
  )

  test('preserves exact leaf-zero senders without a side table', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-proposals',
    })
    const state = proposals(group.state)
    const encoded = encodeClientState(state)
    expect(encoded).toEqual(frame(state))
    expect(decodeClientState(encoded)?.unappliedProposals).toEqual(state.unappliedProposals)
  })

  test('a leaf-0 pending self-remove round-trips', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-leaf-zero',
    })
    expect(group.state.privatePath.leafIndex).toBe(0)
    const { newState } = await createProposal({
      context: group.context,
      state: group.state,
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
    })
    const pending = Object.values(newState.unappliedProposals)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.senderLeafIndex).toBe(0)
    expect(decodeClientState(encodeClientState(newState))?.unappliedProposals).toEqual(
      newState.unappliedProposals,
    )
  })

  test.each([false, true])(
    'decoded secrets do not alias stored bytes (Buffer: %s)',
    async (buffer) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'codec-no-alias',
      })
      const bytes = encodeClientState(group.state)
      const encoded = buffer ? Buffer.concat([Buffer.alloc(7), bytes]).subarray(7) : bytes
      const copy = new Uint8Array(encoded)
      const decoded = decodeClientState(encoded)
      if (decoded == null) throw new Error('decode failed')

      // Decrypt zeroes consumed secrets in place; that must not reach bytes a host still holds.
      decoded.keySchedule.exporterSecret.fill(0)
      decoded.keySchedule.senderDataSecret.fill(0)

      expect(new Uint8Array(encoded)).toEqual(copy)
    },
  )

  test.each([2, 255])('bad flags %s return undefined', async (flags) => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-flags',
    })
    const encoded = frame(group.state)
    encoded[5] = flags
    expect(decodeClientState(encoded)).toBeUndefined()
  })

  test.each([2, 255])('bad consumed byte %s returns undefined', async (consumed) => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-consumed',
    })
    const encoded = encodeClientState({
      ...group.state,
      handshakeReservation: { epoch: 0n, generation: 0, consumed: false },
    })
    encoded[18] = consumed
    expect(decodeClientState(encoded)).toBeUndefined()
  })

  test.each([false, true])(
    'every truncated prefix returns undefined (reservation: %s)',
    async (reserved) => {
      const { group } = await createGroup({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'codec-truncated',
      })
      const encoded = encodeClientState({
        ...proposals(group.state),
        handshakeReservation: reserved ? { epoch: 0n, generation: 0, consumed: true } : undefined,
      })
      for (let length = 1; length < encoded.length; length++) {
        expect(decodeClientState(encoded.subarray(0, length)), `prefix ${length}`).toBeUndefined()
      }
    },
  )

  test('rejects trailing bytes outside and inside the body', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-trailing',
    })
    const encoded = frame(group.state)
    expect(decodeClientState(new Uint8Array([...encoded, 0]))).toBeUndefined()
    const view = new DataView(encoded.buffer)
    const bodyLength = view.getUint32(6)
    const inside = new Uint8Array([...encoded.subarray(0, 10 + bodyLength), 0, 0, 0, 0, 0])
    new DataView(inside.buffer).setUint32(6, bodyLength + 1)
    expect(decodeClientState(inside)).toBeUndefined()
  })

  test('rejects a non-canonical optional tag in the body', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-optional-tag',
    })
    const encoded = frame({ ...group.state, treeHashCache: [undefined] })
    const bodyLength = new DataView(encoded.buffer).getUint32(6)
    expect(decodeClientState(encoded)?.treeHashCache).toEqual([undefined])
    expect(encoded[10 + bodyLength - 1]).toBe(0)

    encoded[10 + bodyLength - 1] = 2

    expect(decodeClientState(encoded)).toBeUndefined()
  })

  test('rejects an inner vector truncated before an absent sender tag', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-inner-truncation',
    })
    const state = {
      ...group.state,
      unappliedProposals: {
        'eg==': {
          proposal: { proposalType: 3 as const, remove: { removed: 0 } },
          senderLeafIndex: undefined,
        },
      },
    }
    const encoded = frame(state)
    // Nine-byte vector: one-byte ref "z", remove proposal, then absent sender tag.
    const vector = new Uint8Array([9, 1, 0x7a, 0, 3, 0, 0, 0, 0, 0])
    const start = encoded.findIndex((_, index) => {
      return equalBytes(encoded.subarray(index, index + vector.length), vector)
    })
    expect(start).toBeGreaterThan(6)
    const truncated = new Uint8Array([
      ...encoded.subarray(0, start + 9),
      ...encoded.subarray(start + 10),
    ])
    truncated[start] = 8
    const bodyLength = new DataView(encoded.buffer).getUint32(6) - 1
    new DataView(truncated.buffer).setUint32(6, bodyLength)
    expect(clientStateDecoder(truncated.subarray(10), 0)).toBeUndefined()
    expect(decodeClientState(truncated)).toBeUndefined()
  })

  test('rejects duplicate record entries accepted by the upstream decoder', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-duplicate',
    })
    const proposal = {
      proposal: { proposalType: 3 as const, remove: { removed: 0 } },
      senderLeafIndex: 0,
    }
    const encoded = frame({
      ...group.state,
      unappliedProposals: { 'eg==': proposal, 'eQ==': proposal },
    })
    const entry = [1, 0x79, 0, 3, 0, 0, 0, 0, 1, 0, 0, 0, 0]
    const start = encoded.findIndex((_, index) =>
      entry.every((byte, inner) => encoded[index + inner] === byte),
    )
    expect(start).toBeGreaterThan(6)
    encoded[start + 1] = 0x7a
    const upstream = clientStateDecoder(encoded.subarray(10), 0)
    expect(upstream).toBeDefined()
    expect(upstream?.[1]).toBe(encoded.length - 10)
    expect(Object.keys(upstream?.[0].unappliedProposals ?? {})).toEqual(['eg=='])
    expect(decodeClientState(encoded)).toBeUndefined()
  })

  test('an oversized body length returns undefined', async () => {
    const { group } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'codec-lengths',
    })
    const encoded = frame(group.state)
    new DataView(encoded.buffer).setUint32(6, 0xffffffff)
    expect(decodeClientState(encoded)).toBeUndefined()
  })

  test('refuses a v3 row as an unsupported version', () => {
    expect(() => decodeEnvelope(new Uint8Array([3, 0, 0, 0, 0, 0]))).toThrow(
      UnsupportedStateVersionError,
    )
    expect(() => decodeEnvelope(new Uint8Array([3]))).toThrow(
      expect.objectContaining({ version: 3 }),
    )
  })

  test('an unknown version byte is refused', async () => {
    const alice = randomIdentity()
    const { group } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'codec-unknown-version',
    })

    const encoded = encodeClientState(group.state)
    expect(encoded[0]).toBe(4)

    const tampered = encoded.slice()
    tampered[0] = 9

    expect(() => decodeClientState(tampered)).toThrow(expect.objectContaining({ version: 9 }))
  })

  test('an empty buffer is a truncated read, not a version from the future', () => {
    // The two diagnoses stay apart. Without the length guard `encoded[0]` is `undefined` here and
    // the version branch reports "unsupported client-state version undefined" — an empty or
    // never-written store described as a format this build is too old to read, which is the one
    // wrong thing that byte exists to stop it saying.
    expect(decodeClientState(new Uint8Array())).toBeUndefined()
  })
})

test('refuses an unknown engine', async () => {
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'engine',
  })
  for (const [offset, value, field] of [
    [1, 2, 'engineID'],
    [3, 9, 'engineFormat'],
  ] as const) {
    const bytes = encodeEnvelope(group.state)
    new DataView(bytes.buffer).setUint16(offset, value)
    expect(() => decodeEnvelope(bytes)).toThrow(UnsupportedEngineError)
    expect(() => decodeEnvelope(bytes)).toThrow(
      expect.objectContaining({ [field]: value, code: 'UNSUPPORTED_ENGINE' }),
    )
  }
})

test('returns undefined for malformed rows', async () => {
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'malformed',
  })
  const bytes = encodeEnvelope(group.state)
  new DataView(bytes.buffer).setUint32(6, 0)
  expect(decodeEnvelope(bytes)).toBeUndefined()
})

test('returns undefined for a body exceeding 64,000,000 bytes', async () => {
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'oversized',
  })
  // Both sizes use a four-byte TLS vector length, keeping the framing overhead constant.
  const state = { ...group.state, confirmationTag: new Uint8Array(16_384) }
  const overhead = frame(state).length - 10 - state.confirmationTag.length
  state.confirmationTag = new Uint8Array(64_000_001 - overhead)
  const bytes = frame(state)
  expect(new DataView(bytes.buffer).getUint32(6)).toBe(64_000_001)
  expect(bytes.length - 10).toBe(64_000_001)
  expect(decodeEnvelope(bytes) === undefined).toBe(true)
})

test.each([
  { field: 'epoch', name: 'returns undefined for a reservation from another epoch' },
  {
    field: 'generation',
    name: 'returns undefined for a reservation ahead of the own handshake ratchet',
  },
] as const)('$name', async ({ field }) => {
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'reservation-decode',
  })
  await group.reserveHandshakeGeneration(() => {})
  const bytes = encodeEnvelope(group.state)
  const view = new DataView(bytes.buffer)
  if (field === 'epoch') view.setBigUint64(6, group.epoch + 1n)
  else view.setUint32(14, 2)
  expect(decodeEnvelope(bytes)).toBeUndefined()
})

test.each([
  { kind: 'future-epoch', name: 'the encoder refuses a future-epoch reservation' },
  {
    kind: 'generation',
    name: 'the encoder refuses a reservation ahead of the own handshake ratchet',
  },
])('$name', async ({ kind }) => {
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'reservation-encode',
  })
  const handshakeReservation = {
    epoch: kind === 'future-epoch' ? group.epoch + 1n : group.epoch,
    generation: kind === 'future-epoch' ? 0 : 1,
    consumed: false,
  }
  expect(() => encodeEnvelope({ ...group.state, handshakeReservation })).toThrow(
    ClientStateReservationError,
  )
})

test('the encoder drops an earlier-epoch reservation', async () => {
  const { group } = await createGroup({
    now: Date.now,
    identity: randomIdentity(),
    groupID: 'reservation-stale',
  })
  const state = {
    ...group.state,
    groupContext: { ...group.state.groupContext, epoch: 1n },
    handshakeReservation: { epoch: 0n, generation: 0, consumed: false },
  }
  expect(decodeEnvelope(encodeEnvelope(state))?.handshakeReservation).toBeUndefined()
})

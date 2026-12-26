import { Buffer } from 'node:buffer'
import { equalBytes } from '@sozai/bytes'
import {
  type ClientState,
  clientStateDecoder,
  clientStateEncoder,
  createProposal,
  defaultProposalTypes,
  encode,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { encodeEnvelope, sanitizeRatchetTree } from '../src/engine/codec.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { createGroup } from '../src/group.js'
import {
  ClientStateReservationError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../src/index.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { randomIdentity } from './fixtures/device.js'
import {
  decodeEngine as decodeEnvelope,
  engineCheckpoint,
  engineContext,
  engineState,
} from './fixtures/engine.js'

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

describe('encodeEnvelope / decodeEnvelope', () => {
  test('encodes the v4 layout', async () => {
    const alice = await randomIdentity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'codec-round-trip',
    })

    const encoded = encodeEnvelope(engineCheckpoint(group))
    const decoded = decodeEnvelope(encoded)

    expect(decoded).toBeDefined()
    expect(encoded[0]).toBe(4)
    expect(encoded[5]).toBe(0)
    const view = new DataView(encoded.buffer)
    expect(view.getUint16(1)).toBe(1)
    expect(view.getUint16(3)).toBe(1)
    expect(view.getUint32(6)).toBe(encoded.length - 10)
    expect(encoded).toEqual(frame(engineState(group)))
    expect(decoded?.reservation).toBeNull()
    expect(decoded?.state.groupContext.groupId).toEqual(engineState(group).groupContext.groupId)
  })

  test.each([false, true])(
    'v4 round trip preserves reservation evidence (consumed: %s)',
    async (consumed) => {
      const { group } = await createGroup({
        resolveControllerChain: fixtureResolveControllerChain,
        now: Date.now,
        identity: await randomIdentity(),
        groupID: 'codec-reservation-round-trip',
      })
      await group.reserveHandshakeGeneration(() => {})
      const reservation = { epoch: group.epoch, generation: 1, consumed }
      const encoded = encodeEnvelope({
        recoveryReceipts: [],
        state: { ...engineState(group) } as EngineState,
        reservation: reservation,
      })

      expect(encoded[0]).toBe(4)
      expect(encoded[5]).toBe(1)
      const view = new DataView(encoded.buffer)
      expect(view.getBigUint64(6)).toBe(reservation.epoch)
      expect(view.getUint32(14)).toBe(reservation.generation)
      expect(encoded[18]).toBe(Number(consumed))
      const decoded = decodeEnvelope(encoded)
      expect(decoded?.reservation).toEqual(reservation)
      expect(decoded?.state.groupContext.groupId).toEqual(engineState(group).groupContext.groupId)
    },
  )

  test.each([1, 3])('refuses a v%s blob before decoding its body', async (version) => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-unsupported',
    })
    const body = encode(clientStateEncoder, engineState(group))
    const encoded = new Uint8Array((version === 1 ? 1 : 14) + body.length)
    encoded[0] = version
    encoded.set(body, version === 1 ? 1 : 14)

    expect(() => decodeEnvelope(encoded)).toThrow(
      expect.objectContaining({
        name: 'UnsupportedStateVersionError',
        version,
        code: 'KM11',
        reason: 'UNSUPPORTED_STATE_VERSION',
      }),
    )
  })

  test.each([1n << 64n, -1n, 0, '0', undefined])(
    'rejects an invalid reservation epoch %s with a typed error',
    async (epoch) => {
      const { group } = await createGroup({
        resolveControllerChain: fixtureResolveControllerChain,
        now: Date.now,
        identity: await randomIdentity(),
        groupID: 'codec-invalid-epoch',
      })

      expect(() => {
        encodeEnvelope({
          recoveryReceipts: [],
          state: { ...engineState(group) } as EngineState,
          reservation: { epoch: epoch as bigint, generation: 0, consumed: false },
        })
      }).toThrowError(ClientStateReservationError)
    },
  )

  test.each([2 ** 32, 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined])(
    'rejects an invalid reservation generation %s with a typed error',
    async (generation) => {
      const { group } = await createGroup({
        resolveControllerChain: fixtureResolveControllerChain,
        now: Date.now,
        identity: await randomIdentity(),
        groupID: 'codec-invalid-generation',
      })

      expect(() => {
        encodeEnvelope({
          recoveryReceipts: [],
          state: { ...engineState(group) } as EngineState,
          reservation: { epoch: 0n, generation: generation as number, consumed: false },
        })
      }).toThrowError(ClientStateReservationError)
    },
  )

  test.each([{ epoch: 0n, generation: 0, consumed: false }])(
    'preserves reservation boundaries $epoch / $generation',
    async (reservation) => {
      const { group } = await createGroup({
        resolveControllerChain: fixtureResolveControllerChain,
        now: Date.now,
        identity: await randomIdentity(),
        groupID: 'codec-reservation-boundaries',
      })
      await group.reserveHandshakeGeneration(() => {})
      const encoded = encodeEnvelope({
        recoveryReceipts: [],
        state: { ...engineState(group) } as EngineState,
        reservation: reservation,
      })

      expect(decodeEnvelope(encoded)?.reservation).toEqual(reservation)
    },
  )

  test('preserves exact leaf-zero senders without a side table', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-proposals',
    })
    const state = proposals(engineState(group))
    const encoded = encodeEnvelope({
      recoveryReceipts: [],
      state: state as EngineState,
      reservation: null,
    })
    expect(encoded).toEqual(frame(state))
    expect(decodeEnvelope(encoded)?.state.unappliedProposals).toEqual(state.unappliedProposals)
  })

  test('a leaf-0 pending self-remove round-trips', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-leaf-zero',
    })
    expect(engineState(group).privatePath.leafIndex).toBe(0)
    const { newState } = await createProposal({
      context: engineContext(group),
      state: engineState(group),
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
    })
    const pending = Object.values(newState.unappliedProposals)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.senderLeafIndex).toBe(0)
    expect(
      decodeEnvelope(
        encodeEnvelope({ recoveryReceipts: [], state: newState as EngineState, reservation: null }),
      )?.state.unappliedProposals,
    ).toEqual(newState.unappliedProposals)
  })

  test.each([false, true])(
    'decoded secrets do not alias stored bytes (Buffer: %s)',
    async (buffer) => {
      const { group } = await createGroup({
        resolveControllerChain: fixtureResolveControllerChain,
        now: Date.now,
        identity: await randomIdentity(),
        groupID: 'codec-no-alias',
      })
      const bytes = encodeEnvelope(engineCheckpoint(group))
      const encoded = buffer ? Buffer.concat([Buffer.alloc(7), bytes]).subarray(7) : bytes
      const copy = new Uint8Array(encoded)
      const decoded = decodeEnvelope(encoded)
      if (decoded == null) throw new Error('decode failed')

      decoded.state.keySchedule.exporterSecret.fill(0)
      decoded.state.keySchedule.senderDataSecret.fill(0)

      expect(new Uint8Array(encoded)).toEqual(copy)
    },
  )

  test.each([4, 255])('bad flags %s return undefined', async (flags) => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-flags',
    })
    const encoded = frame(engineState(group))
    encoded[5] = flags
    expect(decodeEnvelope(encoded)).toBeUndefined()
  })

  test.each([2, 255])('bad consumed byte %s returns undefined', async (consumed) => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-consumed',
    })
    const encoded = encodeEnvelope({
      recoveryReceipts: [],
      state: { ...engineState(group) } as EngineState,
      reservation: { epoch: 0n, generation: 0, consumed: false },
    })
    encoded[18] = consumed
    expect(decodeEnvelope(encoded)).toBeUndefined()
  })

  test.each([false, true])(
    'every truncated prefix returns undefined (reservation: %s)',
    async (reserved) => {
      const { group } = await createGroup({
        resolveControllerChain: fixtureResolveControllerChain,
        now: Date.now,
        identity: await randomIdentity(),
        groupID: 'codec-truncated',
      })
      const encoded = encodeEnvelope({
        recoveryReceipts: [],
        state: { ...proposals(engineState(group)) } as EngineState,
        reservation: reserved ? { epoch: 0n, generation: 0, consumed: true } : null,
      })
      for (let length = 1; length < encoded.length; length++) {
        expect(decodeEnvelope(encoded.subarray(0, length)), `prefix ${length}`).toBeUndefined()
      }
    },
  )

  test('rejects trailing bytes outside and inside the body', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-trailing',
    })
    const encoded = frame(engineState(group))
    expect(decodeEnvelope(new Uint8Array([...encoded, 0]))).toBeUndefined()
    const view = new DataView(encoded.buffer)
    const bodyLength = view.getUint32(6)
    const inside = new Uint8Array([...encoded.subarray(0, 10 + bodyLength), 0, 0, 0, 0, 0])
    new DataView(inside.buffer).setUint32(6, bodyLength + 1)
    expect(decodeEnvelope(inside)).toBeUndefined()
  })

  test('rejects a non-canonical optional tag in the body', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-optional-tag',
    })
    const encoded = frame({ ...engineState(group), treeHashCache: [undefined] })
    const bodyLength = new DataView(encoded.buffer).getUint32(6)
    expect(decodeEnvelope(encoded)?.state.treeHashCache).toEqual([undefined])
    expect(encoded[10 + bodyLength - 1]).toBe(0)

    encoded[10 + bodyLength - 1] = 2

    expect(decodeEnvelope(encoded)).toBeUndefined()
  })

  test('rejects an inner vector truncated before an absent sender tag', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-inner-truncation',
    })
    const state = {
      ...engineState(group),
      unappliedProposals: {
        'eg==': {
          proposal: { proposalType: 3 as const, remove: { removed: 0 } },
          senderLeafIndex: undefined,
        },
      },
    }
    const encoded = frame(state)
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
    expect(decodeEnvelope(truncated)).toBeUndefined()
  })

  test('rejects duplicate record entries accepted by the upstream decoder', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-duplicate',
    })
    const proposal = {
      proposal: { proposalType: 3 as const, remove: { removed: 0 } },
      senderLeafIndex: 0,
    }
    const encoded = frame({
      ...engineState(group),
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
    expect(decodeEnvelope(encoded)).toBeUndefined()
  })

  test('an oversized body length returns undefined', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-lengths',
    })
    const encoded = frame(engineState(group))
    new DataView(encoded.buffer).setUint32(6, 0xffffffff)
    expect(decodeEnvelope(encoded)).toBeUndefined()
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
    const alice = await randomIdentity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'codec-unknown-version',
    })

    const encoded = encodeEnvelope(engineCheckpoint(group))
    expect(encoded[0]).toBe(4)

    const tampered = encoded.slice()
    tampered[0] = 9

    expect(() => decodeEnvelope(tampered)).toThrow(expect.objectContaining({ version: 9 }))
  })

  test('an empty buffer is a truncated read, not a version from the future', () => {
    expect(decodeEnvelope(new Uint8Array())).toBeUndefined()
  })
})

test('refuses an unknown engine', async () => {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'engine',
  })
  for (const [offset, value, field] of [
    [1, 2, 'engineID'],
    [3, 9, 'engineFormat'],
  ] as const) {
    const bytes = encodeEnvelope(engineCheckpoint(group))
    new DataView(bytes.buffer).setUint16(offset, value)
    expect(() => decodeEnvelope(bytes)).toThrow(UnsupportedEngineError)
    expect(() => decodeEnvelope(bytes)).toThrow(
      expect.objectContaining({ [field]: value, code: 'KM11', reason: 'UNSUPPORTED_ENGINE' }),
    )
  }
})

test('returns undefined for malformed rows', async () => {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'malformed',
  })
  const bytes = encodeEnvelope(engineCheckpoint(group))
  new DataView(bytes.buffer).setUint32(6, 0)
  expect(decodeEnvelope(bytes)).toBeUndefined()
})

test('returns undefined for a body exceeding 64,000,000 bytes', async () => {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'oversized',
  })
  const state = { ...engineState(group), confirmationTag: new Uint8Array(16_384) }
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
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'reservation-decode',
  })
  await group.reserveHandshakeGeneration(() => {})
  const bytes = encodeEnvelope(engineCheckpoint(group))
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
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'reservation-encode',
  })
  const handshakeReservation = {
    epoch: kind === 'future-epoch' ? group.epoch + 1n : group.epoch,
    generation: kind === 'future-epoch' ? 0 : 1,
    consumed: false,
  }
  expect(() =>
    encodeEnvelope({
      recoveryReceipts: [],
      state: { ...engineState(group) } as EngineState,
      reservation: handshakeReservation,
    }),
  ).toThrow(ClientStateReservationError)
})

test('the encoder drops an earlier-epoch reservation', async () => {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'reservation-stale',
  })
  const state = {
    ...engineState(group),
    groupContext: { ...engineState(group).groupContext, epoch: 1n },
  }
  expect(
    decodeEnvelope(
      encodeEnvelope({
        recoveryReceipts: [],
        state: state as EngineState,
        reservation: { epoch: 0n, generation: 0, consumed: false },
      }),
    )?.reservation,
  ).toBeNull()
})

test.each([1, 16])('v4 round trip preserves %s recovery receipts', async (count) => {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'codec-receipts',
  })
  const recoveryReceipts = Array.from({ length: count }, (_, index) =>
    new Uint8Array(32).fill(index),
  )
  for (const reserved of [false, true]) {
    if (reserved) await group.reserveHandshakeGeneration(() => {})
    const encoded = encodeEnvelope({ ...engineCheckpoint(group), recoveryReceipts })
    expect(encoded[5]).toBe(reserved ? 3 : 2)
    const offset = reserved ? 19 : 6
    expect(encoded[offset]).toBe(count)
    expect(encoded.slice(offset + 1, offset + 33)).toEqual(recoveryReceipts[0])
    expect(new DataView(encoded.buffer).getUint32(offset + 1 + count * 32)).toBe(
      encoded.length - offset - 1 - count * 32 - 4,
    )
    expect(decodeEnvelope(encoded)?.recoveryReceipts).toEqual(recoveryReceipts)
  }
})

test.each(['zero', 'seventeen', 'truncated', 'duplicate'] as const)(
  'an invalid receipt list returns undefined: %s',
  async (kind) => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: 'codec-invalid-receipts',
    })
    let encoded = encodeEnvelope({
      ...engineCheckpoint(group),
      recoveryReceipts: [new Uint8Array(32), new Uint8Array(32).fill(1)],
    })
    if (kind === 'zero') encoded[6] = 0
    else if (kind === 'seventeen') encoded[6] = 17
    else if (kind === 'truncated') encoded = encoded.slice(0, 40)
    else encoded.set(new Uint8Array(32), 39)
    expect(decodeEnvelope(encoded)).toBeUndefined()
  },
)

test.each(
  [
    Array.from({ length: 17 }, (_, index) => new Uint8Array(32).fill(index)),
    [new Uint8Array(31)],
    [new Uint8Array(33)],
    [new Uint8Array(32), new Uint8Array(32)],
  ].map((recoveryReceipts) => ({ recoveryReceipts })),
)('an invalid receipt list is not encoded: $recoveryReceipts', async ({ recoveryReceipts }) => {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'codec-invalid-receipts-encode',
  })
  expect(() => encodeEnvelope({ ...engineCheckpoint(group), recoveryReceipts })).toThrow()
})

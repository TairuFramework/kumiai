import { createInception } from '@kokuin/controller'
import { describe, expect, test } from 'vitest'

import {
  COMMIT_FRAME_VERSION,
  decodeCommitFrame,
  encodeCommitFrame,
  isUnsupportedCommitFrameVersion,
  UnsupportedCommitFrameVersionError,
} from '../src/commit-frame.js'
import { PeerErrors } from '../src/error-registry.js'
import {
  createLedgerEntryResolver,
  decodeLedgerEntries,
  encodeLedgerEntries,
  LEDGER_ENTRIES_VERSION,
  sealCommitCompanion,
} from '../src/ledger-entries.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

describe('the commit frame', () => {
  test('carries the commit and the sealed bodies, and splits them back apart', () => {
    const commit = Uint8Array.from([1, 2, 3, 4, 5])
    const sealed = Uint8Array.from([9, 9, 9])
    const frame = decodeCommitFrame(encodeCommitFrame({ commit, sealedEntries: sealed }))
    expect(Array.from(frame.commit)).toEqual([1, 2, 3, 4, 5])
    expect(Array.from(frame.sealedEntries)).toEqual([9, 9, 9])
  })

  test('the commit half is read from a frame whose blob is bytes nobody can open', () => {
    const commit = Uint8Array.from([7, 7])
    const unopenable = Uint8Array.from([0xde, 0xad, 0xbe, 0xef])
    const frame = decodeCommitFrame(encodeCommitFrame({ commit, sealedEntries: unopenable }))
    expect(Array.from(frame.commit)).toEqual([7, 7])
  })

  test('a commit with no bodies still frames, with an empty blob', () => {
    const frame = decodeCommitFrame(
      encodeCommitFrame({ commit: Uint8Array.from([1]), sealedEntries: new Uint8Array() }),
    )
    expect(frame.sealedEntries).toHaveLength(0)
  })

  test('bytes that are not a frame are rejected', () => {
    expect(() => decodeCommitFrame(Uint8Array.from([1, 2]))).toThrow(/too short/)
    const truncated = encodeCommitFrame({
      commit: Uint8Array.from([1, 2, 3, 4]),
      sealedEntries: new Uint8Array(),
    }).subarray(0, 6)
    expect(() => decodeCommitFrame(truncated)).toThrow(/truncated/)
  })

  test('leads with the version byte', () => {
    const frame = encodeCommitFrame({
      commit: Uint8Array.from([1]),
      sealedEntries: new Uint8Array(),
    })
    expect(frame[0]).toBe(COMMIT_FRAME_VERSION)
  })

  test('a version this build does not know is refused, and NAMED', () => {
    const frame = encodeCommitFrame({
      commit: Uint8Array.from([1, 2]),
      sealedEntries: Uint8Array.from([3]),
    })
    frame[0] = COMMIT_FRAME_VERSION + 1
    expect(() => decodeCommitFrame(frame)).toThrow(UnsupportedCommitFrameVersionError)
    expect(() => decodeCommitFrame(frame)).toThrow(/unsupported commit frame version: 2/)
  })

  test('an unknown version is DISTINGUISHABLE from bytes that are not a frame', () => {
    const unknownVersion = encodeCommitFrame({
      commit: Uint8Array.from([1, 2]),
      sealedEntries: new Uint8Array(),
    })
    unknownVersion[0] = COMMIT_FRAME_VERSION + 1
    expect(isUnsupportedCommitFrameVersion(caught(unknownVersion))).toBe(true)

    expect(
      isUnsupportedCommitFrameVersion(caught(Uint8Array.from([COMMIT_FRAME_VERSION, 0]))),
    ).toBe(false)
    const truncated = encodeCommitFrame({
      commit: Uint8Array.from([1, 2, 3, 4]),
      sealedEntries: new Uint8Array(),
    }).subarray(0, 6)
    expect(isUnsupportedCommitFrameVersion(caught(truncated))).toBe(false)
  })
})

function caught(frame: Uint8Array): unknown {
  try {
    decodeCommitFrame(frame)
  } catch (error) {
    return error
  }
  throw new Error('decodeCommitFrame accepted bytes the test expected it to refuse')
}

describe('the sealed ledger-entry blob', () => {
  test('round-trips the signed tokens a commit enacts', () => {
    const tokens = ['token-one', 'token-two-🔑']
    expect(decodeLedgerEntries(encodeLedgerEntries({ entries: tokens, tokens: [] }))).toEqual({
      entries: tokens,
      tokens: [],
      controllerChains: [],
    })
    expect(decodeLedgerEntries(encodeLedgerEntries({ entries: [], tokens: [] }))).toEqual({
      entries: [],
      tokens: [],
      controllerChains: [],
    })
  })

  test('leads with the version byte', () => {
    expect(encodeLedgerEntries({ entries: ['a-token'], tokens: [] })[0]).toBe(
      LEDGER_ENTRIES_VERSION,
    )
  })

  test('a version this build does not know is refused, and NAMED', () => {
    const blob = encodeLedgerEntries({ entries: ['a-token'], tokens: [] })
    blob[0] = LEDGER_ENTRIES_VERSION + 1
    expect(() => decodeLedgerEntries(blob)).toThrow(/unsupported ledger entry blob version: 3/)
  })

  test('the resolver serves the bodies sealed into the frame being applied', async () => {
    const crypto = createFakeCrypto({ epoch: 3, localDID: 'alice' })
    const { sealed } = await crypto.sealEntries(
      encodeLedgerEntries({ entries: ['a-token'], tokens: [] }),
    )
    const resolve = createLedgerEntryResolver({
      sealedEntries: sealed,
      openEntries: crypto.openEntries,
    })
    expect(await resolve(['some-id'])).toEqual(['a-token'])
  })

  test('the resolver may be called twice and answers the same both times', async () => {
    const crypto = createFakeCrypto({ epoch: 3, localDID: 'alice' })
    const { sealed } = await crypto.sealEntries(
      encodeLedgerEntries({ entries: ['a-token'], tokens: [] }),
    )
    const resolve = createLedgerEntryResolver({
      sealedEntries: sealed,
      openEntries: crypto.openEntries,
    })
    expect(await resolve(['some-id'])).toEqual(['a-token'])
    expect(await resolve(['some-id'])).toEqual(['a-token'])
  })

  test('a blob this member cannot open yields no entries, and no error', async () => {
    const admin = createFakeCrypto({ epoch: 3, localDID: 'alice' })
    const { sealed } = await admin.sealEntries(
      encodeLedgerEntries({ entries: ['a-token'], tokens: [] }),
    )
    const behind = createFakeCrypto({ epoch: 1, localDID: 'dave' })
    const resolve = createLedgerEntryResolver({
      sealedEntries: sealed,
      openEntries: behind.openEntries,
    })
    expect(await resolve(['some-id'])).toEqual([])
  })
})

test.each([
  new Uint8Array(),
  new Uint8Array([2, 0, 0, 0, 0]),
  new Uint8Array([1, 1, 0, 0, 0]),
  new Uint8Array([1, 0, 0, 0, 0, 0]),
  new Uint8Array([1, 1, 0, 0, 0, 1, 0, 0, 0, 255]),
])('malformed companion bytes have one typed failure: %j', (bytes) => {
  expect(() => decodeLedgerEntries(bytes)).toThrow(
    expect.objectContaining({ name: 'MalformedCommitCompanionError' }),
  )
})

test.each([{ tokens: [] }, { tokens: ['carried-token'] }])(
  'the shared companion sealer frames tokens %j',
  async ({ tokens }) => {
    const crypto = createFakeCrypto({ epoch: 3, localDID: 'alice' })
    const { sealed, epoch } = await sealCommitCompanion({
      sealEntries: crypto.sealEntries,
      entries: [],
      tokens,
    })
    expect(epoch).toBe(3)
    expect(decodeLedgerEntries(await crypto.openEntries(sealed))).toEqual({
      entries: [],
      tokens,
      controllerChains: [],
    })
  },
)

test('the companion round-trips controller chains separately from ledger entries', async () => {
  const event = await createInception({ seed: new Uint8Array(32).fill(93), profile: 0 })
  const controllerChains = [[event]]
  const decoded = decodeLedgerEntries(
    encodeLedgerEntries({ entries: [], tokens: [], controllerChains }),
  )
  expect(decoded.controllerChains).toEqual(controllerChains)
  expect(decoded.entries).toEqual([])
})

function evidenceBlob(value: unknown): Uint8Array {
  const evidence = new TextEncoder().encode(JSON.stringify(value))
  const bytes = new Uint8Array(9 + evidence.length)
  bytes[0] = LEDGER_ENTRIES_VERSION
  new DataView(bytes.buffer).setUint32(5, evidence.length, true)
  bytes.set(evidence, 9)
  return bytes
}

test.each([
  null,
  {},
  [[]],
  [[null]],
  [[{ event: {}, sigs: [] }]],
  [[{ event: { v: 1, t: 'icp', s: 0, g: 0, crit: true }, sigs: [42] }]],
])('the companion refuses malformed controller evidence %j', (value) => {
  expect(() => decodeLedgerEntries(evidenceBlob(value))).toThrow(/malformed controller/)
})

test.each(['events', 'pages', 'bytes'] as const)(
  'controller evidence enforces the %s budget when encoding and decoding',
  async (limit) => {
    const event = await createInception({ seed: new Uint8Array(32).fill(94), profile: 0 })
    const controllerChains =
      limit === 'events'
        ? [Array.from({ length: 513 }, () => ({ ...event, sigs: [] }))]
        : limit === 'pages'
          ? Array.from({ length: 33 }, () => [event])
          : [[{ ...event, sigs: ['x'.repeat(4_194_304)] }]]
    expect(() => encodeLedgerEntries({ entries: [], tokens: [], controllerChains })).toThrow(
      new RegExp(limit),
    )
    expect(() => decodeLedgerEntries(evidenceBlob(controllerChains))).toThrow(
      /controller evidence exceeds/,
    )
  },
)

test('a companion refuses truncated and trailing evidence and invalid UTF-8', () => {
  const bytes = encodeLedgerEntries({ entries: [], tokens: [] })
  expect(() => decodeLedgerEntries(bytes.subarray(0, -1))).toThrow()
  const trailing = new Uint8Array(bytes.length + 1)
  trailing.set(bytes)
  expect(() => decodeLedgerEntries(trailing)).toThrow()
  bytes[bytes.length - 1] = 255
  expect(() => decodeLedgerEntries(bytes)).toThrow()
})

test('controller evidence that is not JSON is refused without its text', () => {
  const blob = encodeLedgerEntries({ entries: ['entry'], tokens: [] })
  const evidence = new TextEncoder().encode('marker-text')
  const head = blob.subarray(0, blob.length - 4 - 2)
  const bytes = new Uint8Array([...head, evidence.length, 0, 0, 0, ...evidence])
  let error: unknown
  try {
    decodeLedgerEntries(bytes)
  } catch (thrown) {
    error = thrown
  }
  expect(error).toMatchObject({
    name: 'MalformedCommitCompanionError',
    message: 'controller evidence is not valid JSON',
  })
  expect(PeerErrors.isDirect(error, 'COMMIT_COMPANION_MALFORMED')).toBe(true)
  expect(String((error as Error).cause)).not.toContain('marker-text')
})

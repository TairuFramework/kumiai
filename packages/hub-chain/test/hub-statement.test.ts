import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { expect, test } from 'vitest'

import type {
  HubStatement,
  SignHubStatementParams,
  VerifyHubStatementParams,
} from '../src/index.js'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveChainID,
  deriveControllerKeyPair,
  deriveNodeID,
  deriveRendezvousKeyPair,
  digestSignedHubStatement,
  encodeHubStatement,
  encodeSignedHubStatement,
  HubStatementError,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '../src/index.js'

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const filled = (value: number): Uint8Array => new Uint8Array(32).fill(value)
const TAG = 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM'
const BOUND = 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c'
const NON_CANONICAL = Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f])
const SMALL_ORDER = Uint8Array.from([1, ...new Array(31).fill(0)])
const chainID = deriveChainID(hubKeyPairFromSeed(filled(1)).publicKey)
const epochKey = hubKeyPairFromSeed(filled(2))
const node = deriveNodeID({ chainID, publicKey: epochKey.publicKey })

const fromHex = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'hex'))

test('a proof encodes to the pinned bytes and signs deterministically', () => {
  const proof = {
    kind: 'proof',
    audience: 'did:example:hub',
    requesterDID: 'did:example:alice',
    chainID,
    node,
    issuedAt: 1_700_000_000_000,
  } as const
  expect(hex(encodeHubStatement(proof))).toBe(
    '6b756d6961692f6875622d73746174656d656e742f76310301000f6469643a6578616d706c653a68756200116469643a6578616d706c653a616c69636554c2b7ccc14704487ba076748e591b0933783a6b92f953ccaab13792a114f0970a589f8ad6af99a10011a7b423f7862eade40be9dd15a88f90656b1f707c24fd0000018bcfe56800',
  )
  const signed = signHubStatement({ statement: proof, secretKey: epochKey.secretKey })
  expect(hex(signed.signature)).toBe(
    '28ee83f865d9a080953a8c0d9c1a06adcae8b4304524ea7ecf2beb89fdf9c43c8a14f7157e2cde04c6c018f9a11ec6266fdcce5764f4dd199b629dce9693030b',
  )
  expect(verifyHubStatement({ signed, publicKey: epochKey.publicKey, kind: 'proof' })).toEqual(
    proof,
  )
})

const childKey = hubKeyPairFromSeed(filled(6)).publicKey
const rendezvousKey = deriveRendezvousKeyPair(filled(4)).publicKey
const controllerKey = deriveControllerKeyPair({
  secret: filled(5),
  genesisKey: hubKeyPairFromSeed(filled(1)).publicKey,
}).publicKey
const proof = {
  kind: 'proof',
  audience: 'did:example:hub',
  requesterDID: 'did:example:alice',
  chainID,
  node,
  issuedAt: 1_700_000_000_000,
} as const
const rotation = {
  kind: 'rotation',
  chainID,
  parent: node,
  epoch: 3,
  childKey,
  committerDID: 'did:example:alice',
  commitTopic: BOUND,
  expectedHead: '41',
  publishID: 'publish-1',
  handover: null,
} as const
const genesis = {
  kind: 'genesis',
  chainID,
  rootEpoch: 0,
  rootKey: epochKey.publicKey,
  rendezvousKey,
  initialControllerKey: null,
  commitTag: TAG,
  rendezvousTag: BOUND,
} as const
const handover = {
  kind: 'controllerHandover',
  chainID,
  epoch: 2,
  controllerKey: hubKeyPairFromSeed(filled(10)).publicKey,
  index: 1,
} as const
const BOM = String.fromCharCode(0xfeff)
const HANDOVER_DIGEST = '7b0996dffc158cbd30803d1906918c6dc66260c415ca483a6e004c9d2de2dd46'

type PinnedStatementParams = {
  name: string
  statement: HubStatement
  length: number
  digest: string
}

test.each(
  (
    [
      [
        'genesis without a controller',
        genesis,
        194,
        'c4f4c35084e68d3b9bb6bf27aa6e9f80ec25685c53a96f7a8fa2cf12518cdf36',
      ],
      [
        'genesis with a controller',
        { ...genesis, initialControllerKey: controllerKey },
        226,
        '775af609842016575ea2fdcb9ee2c4404bcad5cfa041e50f1c70f1680549ad40',
      ],
      [
        'rotation with a head',
        rotation,
        197,
        '5f415124c462e3a7928efff159514cb882de479ab1c0f0821a9f32c0fd40be48',
      ],
      [
        'rotation without a head',
        { ...rotation, expectedHead: null },
        193,
        'c976a1644b3f9171cf57e968fab772470950aee26f85f8a4df80b63f16ee7efb',
      ],
      [
        'rotation carrying a handover',
        { ...rotation, handover: fromHex(HANDOVER_DIGEST) },
        229,
        'eb6db9c3d0316114d78053ab91c14bbaf057fde3ee90f2633ff3737852620d95',
      ],
      ['proof', proof, 133, '9856ebd0e64c9238344eb5e555e61fbc08d31d8ef0922b63b7c33d2f04c08940'],
      [
        'proof with a leading BOM',
        { ...proof, audience: `${BOM}did:example:hub` },
        136,
        '4e29294aca9fb3b4468eabee51ab8011393be8980e69b8a7c99891f9e04249e0',
      ],
      [
        'delegation',
        {
          kind: 'delegation',
          chainID,
          parent: node,
          delegateKey: hubKeyPairFromSeed(filled(8)).publicKey,
          requesterDID: 'did:example:rejoiner',
          notAfter: 1_700_000_060_000,
          nonce: filled(9),
        },
        183,
        '46be194672f6bab7b3b272b8b8900ef762bfe179d0a62cabddddcb8b50249e41',
      ],
      [
        'rendezvous proof',
        {
          kind: 'rendezvousProof',
          audience: 'did:example:hub',
          requesterDID: 'did:example:alice',
          chainID,
          issuedAt: 1_700_000_000_000,
        },
        101,
        '5d3080c85ab6430418197407d03fdd48ef19884a88b37948c27781cfa09b41e1',
      ],
      [
        'controller adoption',
        {
          kind: 'controllerAdoption',
          chainID,
          parent: node,
          child: deriveNodeID({ chainID, publicKey: childKey }),
          seq: 1,
        },
        129,
        'fc5f35d6420438cd6f5d69981dc6a04d4450fad65321ca6949e881ccdd5e4952',
      ],
      [
        'controller handover',
        handover,
        105,
        '2d60cc4cc0f2081ca3affd853e81ec9d2d8da8d79ed739b0ecfbe4a197d3e59b',
      ],
    ] as const
  ).map(([name, statement, length, digest]) => ({ name, statement, length, digest })),
)(
  '$name encodes to the pinned digest and round-trips byte for byte',
  ({ statement, length, digest }: PinnedStatementParams) => {
    const bytes = encodeHubStatement(statement)
    expect(bytes).toHaveLength(length)
    expect(hex(sha256(bytes))).toBe(digest)
    const decoded = decodeHubStatement(bytes)
    expect(decoded).toEqual(statement)
    expect(encodeHubStatement(decoded)).toEqual(bytes)
    const signed = signHubStatement({ statement, secretKey: epochKey.secretKey })
    expect(
      verifyHubStatement({ signed, publicKey: epochKey.publicKey, kind: statement.kind }),
    ).toEqual(statement)
  },
)

test('a leading BOM survives decode', () => {
  const bytes = encodeHubStatement({ ...proof, audience: `${BOM}did:example:hub` })
  expect(hex(bytes.subarray(25, 30))).toBe('0012efbbbf')
  const decoded = decodeHubStatement(bytes)
  expect(decoded.kind === 'proof' && decoded.audience).toBe(`${BOM}did:example:hub`)
})

test('a signed handover container encodes, digests and decodes to the pinned bytes', () => {
  const signed = signHubStatement({ statement: handover, secretKey: filled(11) })
  expect(hex(hubKeyPairFromSeed(filled(11)).publicKey)).toBe(
    '66be7e332c7a453332bd9d0a7f7db055f5c5ef1a06ada66d98b39fb6810c473a',
  )
  expect(hex(signed.signature)).toBe(
    'cfd31115ed34546eb3ad4fd3abe00d18f71d2b3441fbdb285d156c4dae5fd87c5957d53d2ea4e47aaf8ea030bdc57df5f2e87f682a9edff7d9d4b05982ddd20f',
  )
  const container = encodeSignedHubStatement(signed)
  expect(container).toHaveLength(171)
  expect(hex(digestSignedHubStatement(signed))).toBe(HANDOVER_DIGEST)
  expect(decodeSignedHubStatement(container)).toEqual(signed)
  for (const bad of [
    container.subarray(0, 170),
    Uint8Array.from([...container, 0]),
    Uint8Array.from([0, 104, ...container.subarray(2)]),
  ]) {
    expect(() => decodeSignedHubStatement(bad)).toThrow(HubStatementError)
  }
})

test('verification is strict Ed25519, not ZIP-215', () => {
  const statement = encodeHubStatement(proof)
  const nonCanonicalR = fromHex(
    'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f6bcb242945d014ae15f2354e4a9987e628cf513051f769bf388de54d7ac57805',
  )
  expect(ed25519.verify(nonCanonicalR, statement, epochKey.publicKey, { zip215: true })).toBe(true)
  expect(() =>
    verifyHubStatement({
      signed: { statement, signature: nonCanonicalR },
      publicKey: epochKey.publicKey,
      kind: 'proof',
    }),
  ).toThrow(HubStatementError)
  const sPlusL = fromHex(
    '28ee83f865d9a080953a8c0d9c1a06adcae8b4304524ea7ecf2beb89fdf9c43c77e8ec72988ff05c9c5d109c8018a53b6fdcce5764f4dd199b629dce9693031b',
  )
  expect(() =>
    verifyHubStatement({
      signed: { statement, signature: sPlusL },
      publicKey: epochKey.publicKey,
      kind: 'proof',
    }),
  ).toThrow(HubStatementError)
})

test('decode refuses every non-canonical byte form', () => {
  const bytes = encodeHubStatement(proof)
  const bad = [Uint8Array.from([...bytes, 0]), bytes.slice(0, -1)]
  for (const [offset, value] of [
    [0, 0],
    [23, 0],
    [23, 8],
    [24, 2],
  ] as const) {
    const mutated = bytes.slice()
    mutated[offset] = value
    bad.push(mutated)
  }
  const rotationBytes = encodeHubStatement({ ...rotation, expectedHead: null })
  for (const offset of [180, rotationBytes.length - 1]) {
    const mutated = rotationBytes.slice()
    mutated[offset] = 2
    bad.push(mutated)
  }
  bad.push(Uint8Array.from([...bytes.slice(0, 25), 0, 2, 0xff, 0xfe, ...bytes.slice(42)]))
  const unsafe = bytes.slice()
  new DataView(unsafe.buffer).setBigUint64(unsafe.length - 8, 2n ** 53n)
  bad.push(unsafe)
  const oversized = encodeHubStatement({ ...proof, audience: 'a'.repeat(1024) })
  bad.push(
    Uint8Array.from([
      ...oversized.slice(0, 25),
      4,
      1,
      ...new Uint8Array(1025).fill(97),
      ...oversized.slice(1051),
    ]),
  )
  for (const value of bad) {
    expect(() => decodeHubStatement(value)).toThrow(HubStatementError)
  }
})

test('verify refuses a wrong kind, a flipped bit, a wrong key and a short signature', () => {
  const signed = signHubStatement({ statement: proof, secretKey: epochKey.secretKey })
  expect(() =>
    verifyHubStatement({ signed, publicKey: epochKey.publicKey, kind: 'delegation' }),
  ).toThrow(HubStatementError)
  const signature = signed.signature.map((byte, index) => (index === 0 ? byte ^ 1 : byte))
  const statement = signed.statement.map((byte, index) => (index === 30 ? byte ^ 1 : byte))
  for (const bad of [
    { ...signed, signature },
    { ...signed, statement },
    { ...signed, signature: signed.signature.slice(1) },
  ]) {
    expect(() =>
      verifyHubStatement({ signed: bad, publicKey: epochKey.publicKey, kind: 'proof' }),
    ).toThrow(HubStatementError)
  }
  expect(() =>
    verifyHubStatement({
      signed,
      publicKey: hubKeyPairFromSeed(filled(9)).publicKey,
      kind: 'proof',
    }),
  ).toThrow(HubStatementError)
})

test('keys must be canonical and not of small order', () => {
  for (const childKey of [NON_CANONICAL, SMALL_ORDER]) {
    expect(() => encodeHubStatement({ ...rotation, childKey })).toThrow(HubStatementError)
  }
  const bytes = encodeHubStatement(rotation)
  bytes.set(NON_CANONICAL, 25 + 32 + 32 + 8)
  expect(() => decodeHubStatement(bytes)).toThrow(HubStatementError)
  expect(() =>
    verifyHubStatement({
      signed: {
        statement: encodeHubStatement(proof),
        signature: Uint8Array.from([1, ...new Array(63).fill(0)]),
      },
      publicKey: SMALL_ORDER,
      kind: 'proof',
    }),
  ).toThrow(HubStatementError)
})

test('encode refuses out-of-range values', () => {
  const invalid: Array<HubStatement> = [
    { ...proof, issuedAt: -1 },
    { ...proof, issuedAt: 2 ** 53 },
    { ...rotation, epoch: 1.5 },
    { ...rotation, commitTopic: TAG.slice(1) },
    { ...rotation, commitTopic: `${TAG.slice(0, 42)}N` },
    { ...rotation, publishID: 'a'.repeat(1025) },
    { ...proof, requesterDID: '\ud800' },
    {
      kind: 'delegation',
      chainID,
      parent: node,
      delegateKey: childKey,
      requesterDID: '',
      notAfter: 0,
      nonce: new Uint8Array(31),
    },
  ]
  for (const statement of invalid) {
    expect(() => encodeHubStatement(statement)).toThrow(HubStatementError)
  }
})

test.each(
  [
    new Array(32).fill(0),
    new Uint16Array(32),
    new DataView(new ArrayBuffer(32)),
    new ArrayBuffer(32),
    'a'.repeat(32),
    null,
    undefined,
  ].map((value) => ({ value })),
)('refuses non-byte inputs consistently: $value', ({ value }) => {
  const invalid = value as unknown as Uint8Array
  const signed = signHubStatement({ statement: proof, secretKey: epochKey.secretKey })
  expect(() => encodeHubStatement({ ...proof, chainID: invalid })).toThrow(HubStatementError)
  expect(() => encodeHubStatement({ ...rotation, childKey: invalid })).toThrow(HubStatementError)
  expect(() => decodeHubStatement(invalid)).toThrow(HubStatementError)
  expect(() => decodeSignedHubStatement(invalid)).toThrow(HubStatementError)
  expect(() => signHubStatement({ statement: proof, secretKey: invalid })).toThrow(
    HubStatementError,
  )
  expect(() => verifyHubStatement({ signed, publicKey: invalid, kind: 'proof' })).toThrow(
    HubStatementError,
  )
  expect(() => encodeSignedHubStatement({ ...signed, statement: invalid })).toThrow(
    HubStatementError,
  )
  expect(() => encodeSignedHubStatement({ ...signed, signature: invalid })).toThrow(
    HubStatementError,
  )
  expect(() => digestSignedHubStatement({ ...signed, signature: invalid })).toThrow(
    HubStatementError,
  )
})

test.each([null, undefined, 0, true, 'invalid', 1n, Symbol('invalid')])(
  'sign refuses invalid parameters with HubStatementError: %s',
  (params) => {
    expect(() => signHubStatement(params as unknown as SignHubStatementParams)).toThrow(
      HubStatementError,
    )
  },
)

test.each([null, undefined, 0, true, 'invalid', 1n, Symbol('invalid')])(
  'verify refuses invalid parameters with HubStatementError: %s',
  (params) => {
    expect(() =>
      verifyHubStatement(params as unknown as VerifyHubStatementParams<'proof'>),
    ).toThrow(HubStatementError)
  },
)

test('signed containers validate statements and signature sizes without verifying', () => {
  const signed = { statement: encodeHubStatement(proof), signature: new Uint8Array(64) }
  expect(decodeSignedHubStatement(encodeSignedHubStatement(signed))).toEqual(signed)
  expect(() => encodeSignedHubStatement({ ...signed, signature: new Uint8Array(63) })).toThrow(
    HubStatementError,
  )
  const statement = signed.statement.slice()
  statement[24] = 2
  expect(() => encodeSignedHubStatement({ ...signed, statement })).toThrow(HubStatementError)
  const container = encodeSignedHubStatement(signed)
  container[26] = 2
  expect(() => decodeSignedHubStatement(container)).toThrow(HubStatementError)
  expect(() => signHubStatement({ statement: proof, secretKey: new Uint8Array(31) })).toThrow(
    HubStatementError,
  )
})

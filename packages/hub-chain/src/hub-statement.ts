import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, equalBytes } from '@sozai/bytes'
import { LRUCache } from '@sozai/cache'
import { fromB64U, fromUTF, toB64U, toUTF } from '@sozai/codec'
import { CodedError } from '@sozai/error'

import { assertHubPublicKey } from './chain.js'
import { HubChainErrors } from './error-registry.js'

const VERIFIED_HUB_STATEMENTS = new LRUCache<string, true>({ maxEntries: 4096 })

export type HubStatement =
  | {
      kind: 'genesis'
      chainID: Uint8Array
      rootEpoch: number
      rootKey: Uint8Array
      rendezvousKey: Uint8Array
      initialControllerKey: Uint8Array | null
      commitTag: string
      rendezvousTag: string
    }
  | {
      kind: 'rotation'
      chainID: Uint8Array
      parent: Uint8Array
      epoch: number
      childKey: Uint8Array
      committerDID: string
      commitTopic: string
      expectedHead: string | null
      publishID: string
      handover: Uint8Array | null
    }
  | {
      kind: 'proof'
      audience: string
      requesterDID: string
      chainID: Uint8Array
      node: Uint8Array
      issuedAt: number
    }
  | {
      kind: 'delegation'
      chainID: Uint8Array
      parent: Uint8Array
      delegateKey: Uint8Array
      requesterDID: string
      notAfter: number
      nonce: Uint8Array
    }
  | {
      kind: 'rendezvousProof'
      audience: string
      requesterDID: string
      chainID: Uint8Array
      issuedAt: number
    }
  | {
      kind: 'controllerAdoption'
      chainID: Uint8Array
      parent: Uint8Array
      child: Uint8Array
      seq: number
    }
  | {
      kind: 'controllerHandover'
      chainID: Uint8Array
      epoch: number
      controllerKey: Uint8Array
      index: number
    }
export type HubStatementKind = HubStatement['kind']
export type SignedHubStatement = { statement: Uint8Array; signature: Uint8Array }
export type SignHubStatementParams = { statement: HubStatement; secretKey: Uint8Array }
export type VerifyHubStatementParams<TKind extends HubStatementKind> = {
  signed: SignedHubStatement
  publicKey: Uint8Array
  kind: TKind
}

export class HubStatementError extends CodedError {
  override name = 'Error'

  constructor(message = '', options?: ErrorOptions) {
    super(HubChainErrors.params('HUB_STATEMENT_INVALID', { message, cause: options?.cause }))
  }
}

const DOMAIN = fromUTF('kumiai/hub-statement/v1')

function checked<TValue>(operation: () => TValue): TValue {
  try {
    return operation()
  } catch (cause) {
    if (cause instanceof HubStatementError) {
      throw cause
    }

    throw new HubStatementError('Invalid hub statement', { cause })
  }
}

function assertBytes(bytes: Uint8Array, length?: number): void {
  if (!(bytes instanceof Uint8Array) || (length !== undefined && bytes.length !== length)) {
    throw new HubStatementError('Invalid byte input')
  }
}

function encodeU16(value: number): Uint8Array {
  const bytes = new Uint8Array(2)
  new DataView(bytes.buffer).setUint16(0, value)
  return bytes
}

function assertU64(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HubStatementError('Invalid unsigned safe integer')
  }
}

type FieldValue = Uint8Array | number | string | null

type FieldCodec<TValue extends FieldValue> = {
  encode: (value: TValue) => Uint8Array
  decode: (reader: StatementReader) => TValue
}

class StatementReader {
  #bytes: Uint8Array
  #offset = 0

  constructor(bytes: Uint8Array) {
    assertBytes(bytes)
    this.#bytes = bytes
  }

  take(length: number): Uint8Array {
    if (this.#offset + length > this.#bytes.length) {
      throw new HubStatementError('Truncated hub statement')
    }

    const value = this.#bytes.slice(this.#offset, this.#offset + length)
    this.#offset += length
    return value
  }

  u16(): number {
    const bytes = this.take(2)
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(0)
  }

  finish(): void {
    if (this.#offset !== this.#bytes.length) {
      throw new HubStatementError('Trailing hub statement bytes')
    }
  }
}

const id: FieldCodec<Uint8Array> = {
  encode(value) {
    assertBytes(value, 32)
    return value
  },
  decode: (reader) => reader.take(32),
}

const key: FieldCodec<Uint8Array> = {
  encode(value) {
    assertHubPublicKey(value)
    return value
  },
  decode(reader) {
    const value = reader.take(32)
    assertHubPublicKey(value)
    return value
  },
}

const u64: FieldCodec<number> = {
  encode(value) {
    assertU64(value)
    const bytes = new Uint8Array(8)
    new DataView(bytes.buffer).setBigUint64(0, BigInt(value))
    return bytes
  },
  decode(reader) {
    const bytes = reader.take(8)
    const value = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0))
    assertU64(value)
    return value
  },
}

const str: FieldCodec<string> = {
  encode(value) {
    if (typeof value !== 'string' || !value.isWellFormed()) {
      throw new HubStatementError('Invalid string')
    }

    const bytes = fromUTF(value)
    if (bytes.length > 1024) {
      throw new HubStatementError('String exceeds 1024 bytes')
    }

    return concatBytes([encodeU16(bytes.length), bytes])
  },
  decode(reader) {
    const length = reader.u16()
    if (length > 1024) {
      throw new HubStatementError('String exceeds 1024 bytes')
    }

    const bytes = reader.take(length)
    const value = toUTF(bytes)
    if (!equalBytes(fromUTF(value), bytes)) {
      throw new HubStatementError('Non-canonical UTF-8')
    }

    return value
  },
}

const topic: FieldCodec<string> = {
  encode(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) {
      throw new HubStatementError('Invalid topic ID')
    }

    const bytes = fromB64U(value)
    assertBytes(bytes, 32)
    if (toB64U(bytes) !== value) {
      throw new HubStatementError('Non-canonical topic ID')
    }

    return bytes
  },
  decode: (reader) => toB64U(reader.take(32)),
}

function optional<TValue extends FieldValue>(codec: FieldCodec<TValue>): FieldCodec<TValue | null> {
  return {
    encode: (value) =>
      value === null ? Uint8Array.of(0) : concatBytes([Uint8Array.of(1), codec.encode(value)]),
    decode(reader) {
      const presence = reader.take(1)[0]
      if (presence === 0) {
        return null
      }
      if (presence !== 1) {
        throw new HubStatementError('Invalid optional field presence')
      }

      return codec.decode(reader)
    },
  }
}

type StatementFields<TKind extends HubStatementKind> = {
  [TField in keyof Omit<Extract<HubStatement, { kind: TKind }>, 'kind'>]: FieldCodec<
    Extract<HubStatement, { kind: TKind }>[TField] & FieldValue
  >
}

type StatementCodec<TKind extends HubStatementKind> = {
  kind: TKind
  kindByte: number
  encode: (statement: Extract<HubStatement, { kind: TKind }>) => Uint8Array
  decode: (reader: StatementReader) => Extract<HubStatement, { kind: TKind }>
}

type CreateStatementCodecParams<TKind extends HubStatementKind> = {
  kind: TKind
  kindByte: number
  fields: StatementFields<TKind>
}

function createStatementCodec<TKind extends HubStatementKind>({
  kind,
  kindByte,
  fields,
}: CreateStatementCodecParams<TKind>): StatementCodec<TKind> {
  const entries = Object.entries(fields) as Array<[string, FieldCodec<FieldValue>]>
  return {
    kind,
    kindByte,
    encode(statement) {
      const values = statement as Record<string, FieldValue>
      return concatBytes(
        entries.map(([name, codec]) => {
          const value = values[name]
          if (value === undefined) {
            throw new HubStatementError('Missing statement field')
          }

          return codec.encode(value)
        }),
      )
    },
    decode(reader) {
      return {
        kind,
        ...Object.fromEntries(entries.map(([name, codec]) => [name, codec.decode(reader)])),
      } as Extract<HubStatement, { kind: TKind }>
    },
  }
}

const CODECS = {
  genesis: createStatementCodec({
    kind: 'genesis',
    kindByte: 1,
    fields: {
      chainID: id,
      rootEpoch: u64,
      rootKey: key,
      rendezvousKey: key,
      initialControllerKey: optional(key),
      commitTag: topic,
      rendezvousTag: topic,
    },
  }),
  rotation: createStatementCodec({
    kind: 'rotation',
    kindByte: 2,
    fields: {
      chainID: id,
      parent: id,
      epoch: u64,
      childKey: key,
      committerDID: str,
      commitTopic: topic,
      expectedHead: optional(str),
      publishID: str,
      handover: optional(id),
    },
  }),
  proof: createStatementCodec({
    kind: 'proof',
    kindByte: 3,
    fields: { audience: str, requesterDID: str, chainID: id, node: id, issuedAt: u64 },
  }),
  delegation: createStatementCodec({
    kind: 'delegation',
    kindByte: 4,
    fields: {
      chainID: id,
      parent: id,
      delegateKey: key,
      requesterDID: str,
      notAfter: u64,
      nonce: id,
    },
  }),
  rendezvousProof: createStatementCodec({
    kind: 'rendezvousProof',
    kindByte: 5,
    fields: { audience: str, requesterDID: str, chainID: id, issuedAt: u64 },
  }),
  controllerAdoption: createStatementCodec({
    kind: 'controllerAdoption',
    kindByte: 6,
    fields: { chainID: id, parent: id, child: id, seq: u64 },
  }),
  controllerHandover: createStatementCodec({
    kind: 'controllerHandover',
    kindByte: 7,
    fields: { chainID: id, epoch: u64, controllerKey: key, index: u64 },
  }),
} satisfies { [TKind in HubStatementKind]: StatementCodec<TKind> }

export function encodeHubStatement(statement: HubStatement): Uint8Array {
  return checked(() => {
    const codec = CODECS[statement.kind] as StatementCodec<HubStatementKind> | undefined
    if (codec === undefined) {
      throw new HubStatementError('Unknown hub statement kind')
    }

    return concatBytes([DOMAIN, Uint8Array.of(codec.kindByte, 1), codec.encode(statement)])
  })
}

export function decodeHubStatement(bytes: Uint8Array): HubStatement {
  return checked(() => {
    const reader = new StatementReader(bytes)
    if (!equalBytes(reader.take(DOMAIN.length), DOMAIN)) {
      throw new HubStatementError('Invalid hub statement domain')
    }

    const kindByte = reader.take(1)[0]
    const codec = Object.values(CODECS).find((value) => value.kindByte === kindByte)
    if (codec === undefined || reader.take(1)[0] !== 1) {
      throw new HubStatementError('Unsupported hub statement kind or algorithm')
    }

    const statement = codec.decode(reader)
    reader.finish()
    return statement
  })
}

export function encodeSignedHubStatement(signed: SignedHubStatement): Uint8Array {
  return checked(() => {
    assertBytes(signed.statement)
    assertBytes(signed.signature, 64)
    decodeHubStatement(signed.statement)
    if (signed.statement.length > 65535) {
      throw new HubStatementError('Statement exceeds container length')
    }

    return concatBytes([encodeU16(signed.statement.length), signed.statement, signed.signature])
  })
}

export function decodeSignedHubStatement(bytes: Uint8Array): SignedHubStatement {
  return checked(() => {
    const reader = new StatementReader(bytes)
    const statement = reader.take(reader.u16())
    const signature = reader.take(64)
    reader.finish()
    decodeHubStatement(statement)
    return { statement, signature }
  })
}

export function digestSignedHubStatement(signed: SignedHubStatement): Uint8Array {
  return sha256(encodeSignedHubStatement(signed))
}

export function signHubStatement(params: SignHubStatementParams): SignedHubStatement {
  return checked(() => {
    const { statement, secretKey } = params

    const bytes = encodeHubStatement(statement)
    assertBytes(secretKey, 32)
    return { statement: bytes, signature: ed25519.sign(bytes, secretKey) }
  })
}

export function verifyHubStatement<TKind extends HubStatementKind>(
  params: VerifyHubStatementParams<TKind>,
): Extract<HubStatement, { kind: TKind }> {
  return checked(() => {
    const { signed, publicKey, kind } = params

    assertBytes(signed.signature, 64)
    assertBytes(signed.statement)
    assertHubPublicKey(publicKey)
    const verifiedKey = toB64U(sha256(concatBytes([publicKey, signed.signature, signed.statement])))
    if (!VERIFIED_HUB_STATEMENTS.has(verifiedKey)) {
      if (!ed25519.verify(signed.signature, signed.statement, publicKey, { zip215: false })) {
        throw new HubStatementError('Invalid hub statement signature')
      }
      VERIFIED_HUB_STATEMENTS.set(verifiedKey, true)
    }

    const statement = decodeHubStatement(signed.statement)
    if (statement.kind !== kind) {
      throw new HubStatementError('Unexpected hub statement kind')
    }

    return statement as Extract<HubStatement, { kind: TKind }>
  })
}

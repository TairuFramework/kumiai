import { concatBytes } from '@sozai/bytes'
import {
  type Capabilities,
  credentialDecoder,
  credentialEncoder,
  defaultCapabilities,
  type ExternalSender,
  encode,
  type GroupContextExtension,
  makeCustomExtension,
} from 'ts-mls'

import type { GroupExtension, LeafCapabilities } from '../types.js'
import { nativeState } from './native-state.js'
import type { EngineState } from './state.js'
import { MLS_CIPHERSUITE_ID } from './suites.js'

function uint16(value: number): Uint8Array {
  const bytes = new Uint8Array(2)
  new DataView(bytes.buffer).setUint16(0, value)
  return bytes
}

function vector(bytes: Uint8Array): Uint8Array {
  const length = bytes.length
  if (length >= 0x40000000) throw new Error('Extension vector too large')
  const prefix = new Uint8Array(length < 64 ? 1 : length < 16384 ? 2 : 4)
  const view = new DataView(prefix.buffer)
  if (prefix.length === 1) prefix[0] = length
  else if (prefix.length === 2) view.setUint16(0, length | 0x4000)
  else view.setUint32(0, length | 0x80000000)
  return concatBytes([prefix, bytes])
}

function codepoints(values: Array<number>): Uint8Array {
  return vector(concatBytes(values.map(uint16)))
}

export function encodeExtensionData(extension: GroupContextExtension): Uint8Array {
  const data = extension.extensionData
  if (data instanceof Uint8Array) return new Uint8Array(data)
  if (extension.extensionType === 3 && 'extensionTypes' in data) {
    return concatBytes([
      codepoints(data.extensionTypes),
      codepoints(data.proposalTypes),
      codepoints(data.credentialTypes),
    ])
  }
  if (extension.extensionType === 5 && Array.isArray(data)) {
    return vector(
      concatBytes(
        data.map((sender) => {
          return concatBytes([
            vector(sender.signaturePublicKey),
            encode(credentialEncoder, sender.credential),
          ])
        }),
      ),
    )
  }
  throw new Error('Unsupported structured group extension')
}

export function fromEngineExtensionList(
  extensions: Array<GroupContextExtension>,
): Array<GroupExtension> {
  return extensions.map((extension) => ({
    type: extension.extensionType,
    data: encodeExtensionData(extension),
  }))
}

export function fromEngineExtensions(state: EngineState): Array<GroupExtension> {
  return fromEngineExtensionList(nativeState(state).groupContext.extensions)
}

export function toEngineExtensions(
  extensions: Array<GroupExtension>,
): Array<GroupContextExtension> {
  return extensions.map(({ type, data }) => {
    if (type !== 3 && type !== 5) {
      return makeCustomExtension({ extensionType: type, extensionData: new Uint8Array(data) })
    }
    let offset = 0
    const takeVector = (): Uint8Array => {
      const first = data[offset]
      if (first === undefined || first >= 0xc0) throw new Error('Invalid extension vector')
      const width = first < 64 ? 1 : first < 128 ? 2 : 4
      if (offset + width > data.length) throw new Error('Truncated extension vector')
      let length = first & 0x3f
      for (let i = 1; i < width; i++) length = length * 256 + (data[offset + i] ?? 0)
      offset += width
      if (offset + length > data.length) throw new Error('Truncated extension data')
      const bytes = data.slice(offset, offset + length)
      offset += length
      return bytes
    }
    const readCodepoints = (): Array<number> => {
      const bytes = takeVector()
      if (bytes.length % 2 !== 0) throw new Error('Invalid codepoint vector')
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return Array.from({ length: bytes.length / 2 }, (_, i) => view.getUint16(i * 2))
    }
    let extension: GroupContextExtension
    if (type === 3) {
      extension = {
        extensionType: 3,
        extensionData: {
          extensionTypes: readCodepoints(),
          proposalTypes: readCodepoints(),
          credentialTypes: readCodepoints(),
        },
      }
    } else {
      const senders = takeVector()

      const extensionData: Array<ExternalSender> = []
      let senderOffset = 0
      while (senderOffset < senders.length) {
        const first = senders[senderOffset]
        if (first === undefined || first >= 0xc0) throw new Error('Invalid sender key vector')
        const width = first < 64 ? 1 : first < 128 ? 2 : 4
        if (senderOffset + width > senders.length) throw new Error('Truncated sender key vector')
        let length = first & 0x3f
        for (let i = 1; i < width; i++) length = length * 256 + (senders[senderOffset + i] ?? 0)
        senderOffset += width
        if (senderOffset + length > senders.length) throw new Error('Truncated sender key')
        const signaturePublicKey = senders.slice(senderOffset, senderOffset + length)
        senderOffset += length
        const credential = credentialDecoder(senders, senderOffset)
        if (credential === undefined) throw new Error('Invalid sender credential')
        senderOffset += credential[1]
        extensionData.push({ signaturePublicKey, credential: credential[0] })
      }
      extension = { extensionType: 5, extensionData }
    }
    if (offset !== data.length) throw new Error('Trailing extension data')
    return extension
  })
}

export function toEngineCapabilities(capabilities: LeafCapabilities): Capabilities {
  return structuredClone({ ...capabilities, ciphersuites: [MLS_CIPHERSUITE_ID] })
}

export function defaultLeafCapabilities(): LeafCapabilities {
  return toEngineCapabilities({ ...defaultCapabilities(), ciphersuites: [MLS_CIPHERSUITE_ID] })
}

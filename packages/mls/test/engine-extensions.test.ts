import { expect, test } from 'vitest'

import {
  defaultLeafCapabilities,
  fromEngineExtensionList,
  toEngineCapabilities,
  toEngineExtensions,
} from '../src/engine/extensions.js'
import type { GroupExtension } from '../src/types.js'

test.each([0, 1, 64, 16384])('external sender key vectors round-trip at length %i', (length) => {
  const extensions = [
    {
      extensionType: 5 as const,
      extensionData: [
        {
          signaturePublicKey: new Uint8Array(length).fill(7),
          credential: { credentialType: 1 as const, identity: new Uint8Array([8]) },
        },
      ],
    },
  ]
  expect(toEngineExtensions(fromEngineExtensionList(extensions))).toEqual(extensions)
})

test('required capability vectors round-trip', () => {
  const extensions = [
    {
      extensionType: 3 as const,
      extensionData: {
        extensionTypes: [0xf1ff],
        proposalTypes: [0xf2ff],
        credentialTypes: [0xf3ff],
      },
    },
  ]
  expect(toEngineExtensions(fromEngineExtensionList(extensions))).toEqual(extensions)
})

test('extension conversion copies unknown data in both directions', () => {
  const extensions: Array<GroupExtension> = [{ type: 0xff10, data: new Uint8Array([1, 2]) }]
  const engine = toEngineExtensions(extensions)
  extensions[0]?.data.fill(9)
  const projected = fromEngineExtensionList(engine)
  projected[0]?.data.fill(8)
  expect(fromEngineExtensionList(engine)).toEqual([{ type: 0xff10, data: new Uint8Array([1, 2]) }])
})

test('capability conversion copies every list', () => {
  const capabilities = defaultLeafCapabilities()
  const original = structuredClone(capabilities)
  const converted = toEngineCapabilities(capabilities)
  for (const values of Object.values(converted)) values.push(0xff00)
  expect(capabilities).toEqual(original)
  expect(defaultLeafCapabilities().versions).not.toContain(0xff00)
})

test.each([
  { type: 3, data: new Uint8Array([1, 0]) },
  { type: 3, data: new Uint8Array([0, 0, 0, 9]) },
  { type: 3, data: new Uint8Array([0x40]) },
  { type: 5, data: new Uint8Array([0xc0]) },
  { type: 5, data: new Uint8Array([1, 2]) },
  { type: 5, data: new Uint8Array([1, 0]) },
])('malformed structured extension rejects: $type $data', (extension) => {
  expect(() => toEngineExtensions([extension])).toThrow()
})

test('default leaf capabilities advertise only X-Wing', () => {
  expect(defaultLeafCapabilities().ciphersuites).toEqual([0xf00d])
})

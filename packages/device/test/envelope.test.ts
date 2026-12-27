import { execFileSync } from 'node:child_process'
import { blake3B64U } from '@kokuin/crypto'
import { createMultiKeyIdentity, stringifyToken } from '@kokuin/token'
import { createKeyPackageBundle } from '@kumiai/mls'
import { expect, test } from 'vitest'

import {
  decodePendingBundle,
  decodeRequest,
  encodePendingBundle,
  encodeRequest,
  signInvite,
  verifyInvite,
} from '../src/envelope.js'
import { DeviceErrors } from '../src/error-registry.js'

async function identity() {
  return createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
}

test('requests and private bundles round trip and reject every truncation', async () => {
  const owner = await identity()
  const bundle = await createKeyPackageBundle({ identity: owner, now: Date.now })
  const request = encodeRequest(bundle.publicPackage)
  expect(decodeRequest(request)).toEqual(bundle.publicPackage)
  expect(decodePendingBundle(encodePendingBundle(bundle))).toEqual(bundle)
  for (let size = 0; size < request.length; size++)
    expect(() => decodeRequest(request.subarray(0, size))).toThrow()
  expect(() => decodeRequest(new Uint8Array(256 * 1024 + 1))).toThrow()
  expect(() => decodeRequest(new Uint8Array([2, ...request.subarray(1)]))).toThrow()
})

test('signed invites authenticate all body bytes, recipient and embedded inviter document', async () => {
  const inviter = await identity()
  const recipient = await identity()
  const body = {
    groupID: 'group',
    controller: 'did:kokuin:controller',
    anchored: false,
    hubURL: 'https://hub.example/',
    hubServerDID: inviter.id,
    hubStoreID: 'store',
    inviter: inviter.id,
    invite: {
      groupID: 'group',
      inviterID: inviter.id,
      recipientDID: recipient.id,
      ledgerEntries: [],
    },
    welcome: new Uint8Array([1, 2]),
    appData: new Uint8Array(1024 * 1024),
  }
  const bytes = await signInvite({
    identity: inviter,
    recipient: recipient.id,
    requestDigest: 'digest',
    body,
  })
  expect((await verifyInvite({ bytes, recipient: recipient.id })).body).toEqual(body)
  await expect(verifyInvite({ bytes, recipient: inviter.id })).rejects.toThrow()
  const changed = bytes.slice()
  changed[changed.length - 2] = (changed[changed.length - 2] ?? 0) ^ 1
  await expect(verifyInvite({ bytes: changed, recipient: recipient.id })).rejects.toThrow()
  expect(() => encodeRequest(new Uint8Array(256 * 1024))).toThrow()
  await expect(
    signInvite({
      identity: inviter,
      recipient: recipient.id,
      requestDigest: 'digest',
      body: { ...body, appData: new Uint8Array(1024 * 1024 + 1) },
    }),
  ).rejects.toThrow()
})

test('all signed fields, lengths, versions and trailing bytes are checked', async () => {
  const inviter = await identity()
  const recipient = await identity()
  const body = {
    groupID: 'group',
    controller: 'did:kokuin:controller',
    anchored: false,
    hubURL: 'https://hub.example/',
    hubServerDID: inviter.id,
    hubStoreID: 'store',
    inviter: inviter.id,
    invite: {
      groupID: 'group',
      inviterID: inviter.id,
      recipientDID: recipient.id,
      ledgerEntries: [],
    },
    welcome: new Uint8Array([1]),
    appData: new Uint8Array([2]),
  }
  const encoded = await signInvite({
    identity: inviter,
    recipient: recipient.id,
    requestDigest: 'digest',
    body,
  })
  for (let size = 0; size < encoded.length; size++) {
    await expect(
      verifyInvite({ bytes: encoded.subarray(0, size), recipient: recipient.id }),
    ).rejects.toThrow()
  }
  await expect(
    verifyInvite({ bytes: new Uint8Array([...encoded, 0]), recipient: recipient.id }),
  ).rejects.toThrow()
  await expect(
    verifyInvite({ bytes: new Uint8Array([2, ...encoded.subarray(1)]), recipient: recipient.id }),
  ).rejects.toThrow()
  await expect(
    verifyInvite({ bytes: new Uint8Array(8 * 1024 * 1024 + 1), recipient: recipient.id }),
  ).rejects.toThrow()
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  const tokenSize = view.getUint32(1)
  const bodyOffset = 5 + tokenSize + 4
  const text = new TextDecoder().decode(encoded.subarray(bodyOffset))
  const substitutions = [
    ['"groupID":"group"', '"groupID":"other"'],
    ['did:kokuin:controller', 'did:kokuin:other'],
    ['"anchored":false', '"anchored":true'],
    ['https://hub.example/', 'https://else.example/'],
    ['"hubStoreID":"store"', '"hubStoreID":"other"'],
    [`"hubServerDID":"${inviter.id}"`, `"hubServerDID":"${recipient.id}"`],
    [`"inviter":"${inviter.id}"`, `"inviter":"${recipient.id}"`],
    ['"welcome":"AQ"', '"welcome":"Ag"'],
    ['"appData":"Ag"', '"appData":"AQ"'],
    ['"ledgerEntries":[]', '"ledgerEntries":["new"]'],
  ]
  for (const [before, after] of substitutions) {
    if (before == null || after == null) throw new Error('Missing substitution')
    const changed = new TextEncoder().encode(text.replace(before, after))
    const bytes = new Uint8Array(bodyOffset + changed.length)
    bytes.set(encoded.subarray(0, bodyOffset))
    new DataView(bytes.buffer).setUint32(bodyOffset - 4, changed.length)
    bytes.set(changed, bodyOffset)
    await expect(verifyInvite({ bytes, recipient: recipient.id })).rejects.toThrow()
  }
})

test('invite tokens require their domain and the write signing purpose', async () => {
  const inviter = await identity()
  const recipient = await identity()
  const body = {
    groupID: 'group',
    controller: 'did:kokuin:controller',
    anchored: false,
    hubURL: 'https://hub.example/',
    hubServerDID: inviter.id,
    hubStoreID: 'store',
    inviter: inviter.id,
    invite: {
      groupID: 'group',
      inviterID: inviter.id,
      recipientDID: recipient.id,
      ledgerEntries: [],
    },
    welcome: new Uint8Array([1]),
  }
  const encoded = await signInvite({
    identity: inviter,
    recipient: recipient.id,
    requestDigest: 'digest',
    body,
  })
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  const offset = 5 + view.getUint32(1)
  const raw = encoded.subarray(offset + 4)
  for (const authority of [false, true]) {
    const payload = {
      type: authority ? 'kumiai.device.invite.v1' : 'different.type',
      recipient: recipient.id,
      requestDigest: 'digest',
      bodyDigest: await blake3B64U({ input: raw }),
    }
    const token = authority
      ? await inviter.signAuthorityToken({ payload, embedLongForm: true })
      : await inviter.signToken({ payload, embedLongForm: true })
    const tokenBytes = new TextEncoder().encode(stringifyToken(token))
    const bytes = new Uint8Array(9 + tokenBytes.length + raw.length)
    bytes[0] = 1
    const lengths = new DataView(bytes.buffer)
    lengths.setUint32(1, tokenBytes.length)
    bytes.set(tokenBytes, 5)
    lengths.setUint32(5 + tokenBytes.length, raw.length)
    bytes.set(raw, 9 + tokenBytes.length)
    await expect(verifyInvite({ bytes, recipient: recipient.id })).rejects.toThrow()
  }
  const longForm = await signInvite({
    identity: inviter,
    recipient: recipient.longForm,
    requestDigest: 'digest',
    body: {
      ...body,
      inviter: inviter.longForm,
      invite: { ...body.invite, inviterID: inviter.longForm, recipientDID: recipient.longForm },
    },
  })
  expect((await verifyInvite({ bytes: longForm, recipient: recipient.id })).body.inviter).toBe(
    inviter.longForm,
  )
})

test('a new verifier process reads a second invite with its embedded document', async () => {
  const inviter = await identity()
  const recipient = await identity()
  const body = {
    groupID: 'group',
    controller: 'did:kokuin:controller',
    anchored: false,
    hubURL: 'https://hub.example/',
    hubServerDID: inviter.id,
    hubStoreID: 'store',
    inviter: inviter.id,
    invite: {
      groupID: 'group',
      inviterID: inviter.id,
      recipientDID: recipient.id,
      ledgerEntries: [],
    },
    welcome: new Uint8Array([1]),
  }
  await signInvite({ identity: inviter, recipient: recipient.id, requestDigest: 'first', body })
  const encoded = await signInvite({
    identity: inviter,
    recipient: recipient.id,
    requestDigest: 'second',
    body,
  })
  const length = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength).getUint32(1)
  const token = new TextDecoder().decode(encoded.subarray(5, 5 + length))
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { verifyToken } from '@kokuin/token'; const token = await verifyToken({ token: process.argv[1], keyPurpose: 'write' }); process.stdout.write(token.payload.requestDigest)",
      token,
    ],
    { encoding: 'utf8' },
  )
  expect(result).toBe('second')
})

test('a signed invite whose body has a wrong shape is malformed, without its text', async () => {
  const inviter = await identity()
  const recipient = await identity()
  const size = (length: number) => {
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setUint32(0, length)
    return bytes
  }
  for (const text of [
    'marker-text',
    'null',
    '["marker-text"]',
    '{"groupID":"marker-text"}',
    `${'['.repeat(200)}${']'.repeat(200)}`,
  ]) {
    const body = new TextEncoder().encode(text)
    const signed = await inviter.signToken({
      embedLongForm: true,
      payload: {
        type: 'kumiai.device.invite.v1',
        recipient: recipient.id,
        requestDigest: 'digest',
        bodyDigest: await blake3B64U({ input: body }),
      },
    })
    const token = new TextEncoder().encode(stringifyToken(signed))
    const bytes = new Uint8Array([
      1,
      ...size(token.length),
      ...token,
      ...size(body.length),
      ...body,
    ])
    const error = await verifyInvite({ bytes, recipient: recipient.id }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(DeviceErrors.isDirect(error, 'ENVELOPE_MALFORMED')).toBe(true)
    expect((error as Error).message).toBe('Invalid invite body')
    expect((error as Error).cause).toBeUndefined()
  }
})

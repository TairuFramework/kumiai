import { deriveChainID, deriveNodeID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { expect, test } from 'vitest'

import { createGroup } from '../src/group.js'
import { deriveHubEpochKey } from '../src/hub-epoch-key.js'
import {
  createRecoveryRequest,
  openRecoveryGroupInfo,
  sealGroupInfo,
  verifyRecoveryRequest,
} from '../src/recovery.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { randomIdentity } from './fixtures/device.js'

async function fixture(anchored = true) {
  const identity = await randomIdentity()
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'delegated',
      ...(anchored ? { hub: { genesisKey, initialControllerKey: null } } : {}),
    }),
  )
  const delegateKey = hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey
  return { identity, group, genesisKey, delegateKey }
}

test('a request with a delegate key receives a delegation for the responder epoch', async () => {
  const { identity, group, genesisKey, delegateKey } = await fixture()
  const request = await createRecoveryRequest({
    group,
    identity,
    requestID: 'request',
    delegateKey,
  })
  expect((await verifyRecoveryRequest({ token: request.request })).delegateKey).toEqual(delegateKey)
  const sealed = await sealGroupInfo({
    group,
    identity,
    request: request.request,
    now: () => 1234567890,
  })
  const opened = await openRecoveryGroupInfo({
    group,
    sealed,
    requestID: 'request',
    ephemeralPrivateKey: request.ephemeralPrivateKey,
    delegateKey,
  })
  const key = await deriveHubEpochKey({ handle: group })
  try {
    expect(opened.delegated).toMatchObject({
      chainID: deriveChainID(genesisKey),
      parentKey: key.publicKey,
      parent: deriveNodeID({ chainID: deriveChainID(genesisKey), publicKey: key.publicKey }),
      notAfter: 1235167,
    })
  } finally {
    key.secretKey.fill(0)
  }
})

test('a request without a delegate key receives neither field', async () => {
  const { identity, group } = await fixture()
  const request = await createRecoveryRequest({ group, identity, requestID: 'request' })
  const sealed = await sealGroupInfo({ group, identity, request: request.request })
  expect(
    (
      await openRecoveryGroupInfo({
        group,
        sealed,
        requestID: 'request',
        ephemeralPrivateKey: request.ephemeralPrivateKey,
      })
    ).delegated,
  ).toBeNull()
})

test('a responder without a hub anchor returns neither field and the requester refuses it', async () => {
  const { identity, group, delegateKey } = await fixture(false)
  const request = await createRecoveryRequest({
    group,
    identity,
    requestID: 'request',
    delegateKey,
  })
  const sealed = await sealGroupInfo({ group, identity, request: request.request })
  const opened = await openRecoveryGroupInfo({
    group,
    sealed,
    requestID: 'request',
    ephemeralPrivateKey: request.ephemeralPrivateKey,
  })
  expect(opened.delegated).toBeNull()
  await expect(
    openRecoveryGroupInfo({
      group,
      sealed,
      requestID: 'request',
      ephemeralPrivateKey: request.ephemeralPrivateKey,
      delegateKey,
    }),
  ).rejects.toMatchObject({ reason: 'invalid-delegation' })
})

async function craftedReply(mode: string) {
  const { identity, group, genesisKey, delegateKey } = await fixture()
  const request = await createRecoveryRequest({
    group,
    identity,
    requestID: 'request',
    delegateKey,
  })
  const { exportGroupInfo } = await import('../src/group.js')
  const { encodeMultibase, stringifyToken } = await import('@kokuin/token')
  const { encodeSignedHubStatement, signHubStatement } = await import('@kumiai/hub-chain')
  const { concatBytes } = await import('@sozai/bytes')
  const { toB64U } = await import('@sozai/codec')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const { engineContext } = await import('./fixtures/engine.js')
  const { groupInfo } = await exportGroupInfo({ group })
  const key = await deriveHubEpochKey({ handle: group })
  const chainID = deriveChainID(genesisKey)
  const another = hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey
  let delegation: string
  try {
    const signed = signHubStatement({
      secretKey: key.secretKey,
      statement: {
        kind: 'delegation',
        chainID: mode === 'names another chain' ? new Uint8Array(32).fill(4) : chainID,
        parent:
          mode === 'names another node'
            ? new Uint8Array(32).fill(5)
            : deriveNodeID({ chainID, publicKey: key.publicKey }),
        requesterDID: mode === 'names another DID' ? (await randomIdentity()).id : identity.id,
        delegateKey: mode === 'carries another key' ? another : delegateKey,
        notAfter: 2000000000,
        nonce: new Uint8Array(32).fill(9),
      },
    })
    if (mode === 'fails under parentKey')
      signed.signature = signed.signature.map((byte, index) => (index === 0 ? byte ^ 1 : byte))
    delegation = toB64U(encodeSignedHubStatement(signed))
  } finally {
    key.secretKey.fill(0)
  }
  const signed = await identity.signAuthorityToken({
    payload: {
      type: 'kumiai.recovery-groupinfo',
      groupID: group.groupID,
      requestID: 'request',
      groupInfoDigest: encodeMultibase(sha256(groupInfo)),
      ...(mode === 'only parentKey' ? {} : { delegation }),
      ...(mode === 'only delegation' ? {} : { parentKey: encodeMultibase(key.publicKey) }),
    },
    embedLongForm: true,
  })
  const text = new TextEncoder()
  const field = (bytes: Uint8Array) => {
    const size = new Uint8Array(4)
    new DataView(size.buffer).setUint32(0, bytes.length)
    return concatBytes([size, bytes])
  }
  const { hpke } = engineContext(group).cipherSuite
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(request.ephemeralPublicKey),
    concatBytes([field(text.encode(stringifyToken(signed))), groupInfo]),
    text.encode('kumiai/mls/recovery/v1'),
    concatBytes([
      text.encode('kumiai/mls/recovery-aad/v1'),
      ...[group.groupID, identity.id, 'request'].map((s) => field(text.encode(s))),
    ]),
  )
  return {
    group,
    delegateKey,
    ephemeralPrivateKey: request.ephemeralPrivateKey,
    sealed: concatBytes([new Uint8Array([1]), enc, ct]),
  }
}

test.each(['only delegation', 'only parentKey', 'both without a requested delegate key'])(
  'refuses a reply with %s',
  async (mode) => {
    const reply = await craftedReply(mode)
    await expect(
      openRecoveryGroupInfo({
        ...reply,
        requestID: 'request',
        delegateKey:
          mode === 'both without a requested delegate key' ? undefined : reply.delegateKey,
      }),
    ).rejects.toMatchObject({ reason: 'invalid-delegation' })
  },
)

test.each([
  'fails under parentKey',
  'names another node',
  'names another chain',
  'names another DID',
  'carries another key',
])('refuses a delegation that %s', async (mode) => {
  await expect(
    openRecoveryGroupInfo({ ...(await craftedReply(mode)), requestID: 'request' }),
  ).rejects.toMatchObject({ reason: 'invalid-delegation' })
})

test.each(['a non-member', 'a request for another group'])(
  '%s is refused before anything is signed',
  async (mode) => {
    const { identity, group, delegateKey } = await fixture()
    const outsider = await randomIdentity()
    const { group: other } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: outsider,
        groupID: mode === 'a non-member' ? group.groupID : 'other',
      }),
    )
    const request = await createRecoveryRequest({
      group: other,
      identity: outsider,
      requestID: 'request',
      delegateKey,
    })
    const { vi } = await import('vitest')
    const sign = vi.spyOn(identity, 'signToken')
    const exporter = vi.spyOn(group, 'exportSecret')
    await expect(
      sealGroupInfo({ group, identity, request: request.request }),
    ).rejects.toMatchObject({ reason: mode === 'a non-member' ? 'not-a-member' : 'group-mismatch' })
    expect(sign).not.toHaveBeenCalled()
    expect(exporter).not.toHaveBeenCalled()
  },
)

test.each([new Uint8Array(31), new Uint8Array(32)])(
  'a malformed delegate key is refused: %j',
  async (delegateKey) => {
    const { identity, group } = await fixture()
    const { request } = await createRecoveryRequest({
      group,
      identity,
      requestID: 'request',
      delegateKey,
    })
    await expect(verifyRecoveryRequest({ token: request })).rejects.toMatchObject({
      reason: 'malformed',
    })
  },
)

test('refuses to seal when the group advances between export and signing', async () => {
  const { identity, group, delegateKey } = await fixture()
  const { request } = await createRecoveryRequest({
    group,
    identity,
    requestID: 'request',
    delegateKey,
  })
  const { vi } = await import('vitest')
  vi.spyOn(group, 'epoch', 'get').mockReturnValue(1n)
  await expect(sealGroupInfo({ group, identity, request })).rejects.toThrow('epoch')
})

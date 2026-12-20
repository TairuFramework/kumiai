import { capabilityDigest } from '@kokuin/capability'
import { createControllerIdentity, createInception, didFromInception } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import type { ControllerBinding, HubAnchorKeys } from '@kumiai/mls'
import { CAPABILITY_TOKENS_EXTENSION_TYPE, mintTrustedGrant, signLedgerEntry } from '@kumiai/mls'
import { boundAuthor, independentPeer } from '@kumiai/mls-rpc-testing'
import {
  decode,
  defaultProposalTypes,
  joinGroupWithExtensions,
  keyPackageDecoder,
  mlsExporter,
  mlsMessageDecoder,
  privateKeyPackageDecoder,
  wireformats,
} from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { deviceIdentity } from './fixtures/device.js'

async function authorFixture(hub?: {
  anchor: HubAnchorKeys
  epochKey: () => Promise<{ secretKey: Uint8Array; publicKey: Uint8Array }>
}) {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const log = { chain: [inception], events: [] }
  const signer = await createControllerIdentity({ seed, profile: 0, log })
  const credential = async (identity: MultiKeyIdentity) => {
    const token = await mintTrustedGrant({
      now: Date.now,
      signer,
      controllerID,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
    const binding: ControllerBinding = {
      id: controllerID,
      head: fixtureHead([inception]),
      capabilityDigest: capabilityDigest(token),
    }
    return { binding, token }
  }
  const alice = await deviceIdentity()
  const root = await credential(alice)
  const author = await boundAuthor({
    identity: alice,
    binding: root.binding,
    capabilityTokens: [root.token],
    log,
    groupID: 'author-external-tokens',
    hub,
  })
  return { alice, root, author, credential, controllerID }
}

test('an author retains an external replacement token closure for its next GroupInfo', async () => {
  const { root, author, credential } = await authorFixture()
  const bob = await deviceIdentity()
  const replacement = await credential(bob)
  const joiner = await independentPeer({
    identity: bob,
    controller: replacement.binding,
    capabilityTokens: [replacement.token],
  })
  await author.peer.process(await joiner.external(await author.groupInfo(), false))
  const message = decode(mlsMessageDecoder, await author.groupInfo())
  if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Missing GroupInfo')
  const extension = message.groupInfo.extensions.find(
    (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
  )
  expect(extension?.extensionData).toEqual(
    new TextEncoder().encode(JSON.stringify([root.token, replacement.token])),
  )
})

test.each([false, true])(
  'Welcome and exported GroupInfo carry exact closure with ledger survivor %s',
  async (survivor) => {
    const { alice, root, author, credential, controllerID } = await authorFixture()
    const bobID = await deviceIdentity()
    const carolID = await deviceIdentity()
    const bobBinding = await credential(bobID)
    const carolBinding = await credential(carolID)
    const bob = await independentPeer({
      identity: bobID,
      controller: bobBinding.binding,
      capabilityTokens: [bobBinding.token],
    })
    const carol = await independentPeer({
      identity: carolID,
      controller: carolBinding.binding,
      capabilityTokens: [carolBinding.token],
    })
    await author.add(bob.bundle.publicPackage)
    const carolPackage = decode(keyPackageDecoder, carol.bundle.publicPackage)
    const carolKeys = decode(privateKeyPackageDecoder, carol.bundle.privatePackage.subarray(9))
    if (carolPackage == null || carolKeys == null) throw new Error('Missing key package')
    const entries = survivor
      ? [
          await signLedgerEntry({
            identity: alice,
            entry: {
              groupID: 'author-external-tokens',
              type: 'kumiai.device',
              subject: controllerID,
              value: {
                op: 'revoke',
                proof: { chain: [], events: [] },
                effects: [],
                removed: [],
                revoked: [],
                survivors: [bobBinding.binding.capabilityDigest],
              },
            },
          }),
        ]
      : []
    const added = await author.commit({
      proposals: [
        { proposalType: defaultProposalTypes.remove, remove: { removed: 1 } },
        { proposalType: defaultProposalTypes.add, add: { keyPackage: carolPackage } },
      ],
      entries,
    })
    const welcome = added.welcome == null ? undefined : decode(mlsMessageDecoder, added.welcome)
    if (welcome?.wireformat !== wireformats.mls_welcome) throw new Error('Missing Welcome')
    const joined = await joinGroupWithExtensions({
      context: carol.context,
      welcome: welcome.welcome,
      keyPackage: carolPackage,
      privateKeys: carolKeys,
    })
    const expected = [root.token, carolBinding.token, ...(survivor ? [bobBinding.token] : [])]
      .map(capabilityDigest)
      .sort()
    const welcomeExtension = joined.groupInfoExtensions.find(
      (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
    )
    if (welcomeExtension == null) throw new Error('Missing Welcome tokens')
    const welcomeTokens = readTokens(welcomeExtension.extensionData)
    expect(welcomeTokens.map(capabilityDigest).sort()).toEqual(expected)
    const exported = decode(mlsMessageDecoder, await author.groupInfo())
    if (exported?.wireformat !== wireformats.mls_group_info) throw new Error('Missing GroupInfo')
    const exportedExtension = exported.groupInfo.extensions.find(
      (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
    )
    if (exportedExtension == null) throw new Error('Missing exported tokens')
    const exportedTokens = readTokens(exportedExtension.extensionData)
    expect(exportedTokens.map(capabilityDigest).sort()).toEqual(expected)
  },
)

function readTokens(bytes: Uint8Array): Array<string> {
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
  if (!Array.isArray(value)) throw new Error('Invalid token array')
  const tokens: Array<string> = []
  for (const token of value) {
    if (typeof token !== 'string') throw new Error('Invalid token')
    tokens.push(token)
  }
  return tokens
}

test("an independent responder's delegated reply opens", async () => {
  const { hubKeyPairFromSeed, deriveChainID, deriveNodeID } = await import('@kumiai/hub-chain')
  const { joinGroupExternal, createRecoveryRequest, openRecoveryGroupInfo, ledgerEntryDigest } =
    await import('@kumiai/mls')
  const anchor = {
    genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(41)).publicKey,
    initialControllerKey: null,
  }
  const { author, credential } = await authorFixture({
    anchor,
    epochKey: async () => {
      const secretKey = await mlsExporter(
        author.peer.state.keySchedule.exporterSecret,
        'kumiai/hub-epoch-key/v1',
        new Uint8Array(),
        32,
        author.peer.context.cipherSuite,
      )
      try {
        return hubKeyPairFromSeed(secretKey)
      } finally {
        secretKey.fill(0)
      }
    },
  })
  const bob = await deviceIdentity()
  const grant = await credential(bob)
  const joiner = await independentPeer({
    identity: bob,
    controller: grant.binding,
    capabilityTokens: [grant.token],
  })
  await author.peer.process(await joiner.external(await author.groupInfo(), false))
  const { group, commitMessage } = await joinGroupExternal({
    now: Date.now,
    identity: bob,
    controller: grant.binding,
    resync: true,
    credential: { id: bob.id, groupID: 'author-external-tokens' },
    groupInfo: await author.groupInfo(),
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: [grant.token],
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = author.tokens.find((token) => ledgerEntryDigest(token) === id)
          if (token == null) throw new Error('Missing token')
          return token
        }),
    },
  })
  await author.peer.process(commitMessage)
  const delegateKey = hubKeyPairFromSeed(new Uint8Array(32).fill(43)).publicKey
  const request = await createRecoveryRequest({
    group,
    identity: bob,
    requestID: 'delegated',
    delegateKey,
  })
  const sealed = await author.sealGroupInfo(new TextEncoder().encode(request.request))
  const result = await openRecoveryGroupInfo({
    group,
    sealed,
    requestID: 'delegated',
    ephemeralPrivateKey: request.ephemeralPrivateKey,
    delegateKey,
  })
  expect(group.epoch).toBe(author.peer.state.groupContext.epoch)
  const secretKey = await group.exportSecret({
    label: 'kumiai/hub-epoch-key/v1',
    context: new Uint8Array(),
    length: 32,
  })
  const realKey = hubKeyPairFromSeed(secretKey)
  secretKey.fill(0)
  realKey.secretKey.fill(0)
  expect(realKey.publicKey).not.toEqual(anchor.genesisKey)
  const chainID = deriveChainID(anchor.genesisKey)
  expect(result.delegated).toMatchObject({
    chainID,
    parentKey: realKey.publicKey,
    parent: deriveNodeID({ chainID, publicKey: realKey.publicKey }),
  })
})

test('a delegated request verifies for an independent responder', async () => {
  const { createGroup, createRecoveryRequest } = await import('@kumiai/mls')
  const { verifyToken, isVerifiedToken, decodeMultibase } = await import('@kokuin/token')
  const { hubKeyPairFromSeed } = await import('@kumiai/hub-chain')
  const identity = await deviceIdentity()
  const { group } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'request-interop',
    capabilityTokens: [],
  })
  const delegateKey = hubKeyPairFromSeed(new Uint8Array(32).fill(44)).publicKey
  const { request } = await createRecoveryRequest({
    group,
    identity,
    requestID: 'interop',
    delegateKey,
  })
  const token = await verifyToken<{ delegateKey: string }>({
    payloadType: 'recovery',
    token: request,
  })
  expect(isVerifiedToken(token)).toBe(true)
  expect(decodeMultibase(token.payload.delegateKey)).toEqual(delegateKey)
})

test('an independent responder refuses a non-member before deriving or signing', async () => {
  const { hubKeyPairFromSeed } = await import('@kumiai/hub-chain')
  const { createGroup, createRecoveryRequest } = await import('@kumiai/mls')
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(45))
  const epochKey = vi.fn(async () => ({ ...key, secretKey: key.secretKey.slice() }))
  const { alice, author } = await authorFixture({
    anchor: { genesisKey: key.publicKey, initialControllerKey: null },
    epochKey,
  })
  const outsider = await deviceIdentity()
  const { group } = await createGroup({
    now: Date.now,
    identity: outsider,
    groupID: 'author-external-tokens',
    capabilityTokens: [],
  })
  const { request } = await createRecoveryRequest({
    group,
    identity: outsider,
    requestID: 'outsider',
    delegateKey: hubKeyPairFromSeed(new Uint8Array(32).fill(46)).publicKey,
  })
  const sign = vi.spyOn(alice, 'signAuthorityToken')
  await expect(author.sealGroupInfo(new TextEncoder().encode(request))).rejects.toThrow(
    'not a member',
  )
  expect(epochKey).not.toHaveBeenCalled()
  expect(sign).not.toHaveBeenCalled()
})

test.each([new Uint8Array(31), new Uint8Array(32)])(
  "an independent requester's malformed delegate key is refused: %j",
  async (delegateKey) => {
    const { createGroup, sealGroupInfo } = await import('@kumiai/mls')
    const { encodeMultibase, stringifyToken } = await import('@kokuin/token')
    const identity = await deviceIdentity()
    const { group } = await createGroup({
      now: Date.now,
      identity,
      groupID: 'malformed-delegate',
      capabilityTokens: [],
    })
    const requester = await independentPeer({ identity })
    const { hpke } = requester.context.cipherSuite
    const ephemeral = await hpke.generateKeyPair()
    const request = stringifyToken(
      await identity.signAuthorityToken({
        payload: {
          type: 'kumiai.recovery-request',
          groupID: group.groupID,
          requestID: 'malformed',
          ephemeralKey: encodeMultibase(await hpke.exportPublicKey(ephemeral.publicKey)),
          delegateKey: encodeMultibase(delegateKey),
        },
        embedLongForm: true,
      }),
    )
    const sign = vi.spyOn(identity, 'signAuthorityToken')
    const exporter = vi.spyOn(group, 'exportSecret')
    await expect(sealGroupInfo({ group, identity, request })).rejects.toMatchObject({
      reason: 'malformed',
    })
    expect(sign).not.toHaveBeenCalled()
    expect(exporter).not.toHaveBeenCalled()
  },
)

import { capabilityDigest } from '@kokuin/capability'
import { createControllerIdentity, createInception, didFromInception } from '@kokuin/controller'
import type { OwnIdentity } from '@kokuin/token'
import { randomIdentity } from '@kokuin/token'
import type { ControllerBinding } from '@kumiai/mls'
import { CAPABILITY_TOKENS_EXTENSION_TYPE, mintTrustedGrant, signLedgerEntry } from '@kumiai/mls'
import { boundAuthor, independentPeer } from '@kumiai/mls-rpc-testing'
import {
  decode,
  defaultProposalTypes,
  joinGroupWithExtensions,
  keyPackageDecoder,
  mlsMessageDecoder,
  privateKeyPackageDecoder,
  wireformats,
} from 'ts-mls'
import { expect, test } from 'vitest'

import { fixtureHead } from './fixtures/controller-head.js'

async function authorFixture() {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const log = { chain: [inception], events: [] }
  const signer = await createControllerIdentity({ seed, profile: 0, log })
  const credential = async (identity: OwnIdentity) => {
    const token = await mintTrustedGrant({
      now: Date.now,
      signer,
      controllerID,
      audience: identity.id,
      leafKey: identity.publicKey,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
    const binding: ControllerBinding = {
      id: controllerID,
      head: fixtureHead([inception]),
      capabilityDigest: capabilityDigest(token),
    }
    return { binding, token }
  }
  const alice = randomIdentity()
  const root = await credential(alice)
  const author = await boundAuthor({
    identity: alice,
    binding: root.binding,
    capabilityTokens: [root.token],
    log,
    groupID: 'author-external-tokens',
  })
  return { alice, root, author, credential, controllerID }
}

test('an author retains an external replacement token closure for its next GroupInfo', async () => {
  const { root, author, credential } = await authorFixture()
  const bob = randomIdentity()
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
    const bobID = randomIdentity()
    const carolID = randomIdentity()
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

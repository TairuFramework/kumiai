import { capabilityDigest } from '@kokuin/capability'
import { createControllerIdentity, createInception, didFromInception } from '@kokuin/controller'
import type { OwnIdentity } from '@kokuin/token'
import { randomIdentity } from '@kokuin/token'
import type { ControllerBinding } from '@kumiai/mls'
import { CAPABILITY_TOKENS_EXTENSION_TYPE, mintTrustedGrant } from '@kumiai/mls'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { expect, test } from 'vitest'

import { boundAuthor } from '../src/bound-author.js'
import { independentPeer } from '../src/independent-peer.js'

test('an author retains an external replacement token closure for its next GroupInfo', async () => {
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
      prefix: [inception],
      capabilityDigest: capabilityDigest(token),
    }
    return { binding, token }
  }
  const alice = randomIdentity()
  const bob = randomIdentity()
  const root = await credential(alice)
  const replacement = await credential(bob)
  const author = await boundAuthor({
    identity: alice,
    binding: root.binding,
    capabilityTokens: [root.token],
    log,
    groupID: 'author-external-tokens',
  })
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

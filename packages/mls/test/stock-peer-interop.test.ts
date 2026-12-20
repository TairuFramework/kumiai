import {
  contentTypes,
  createApplicationMessage,
  createCommit,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  joinGroup,
  keyPackageDecoder,
  keyPackageEncoder,
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  processMessage,
  createGroup as stockCreateGroup,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'
import { expect, test } from 'vitest'

import {
  buildCurrentGroupAnchorExtension,
  buildLedgerHeadExtension,
  commitInvite,
  computeHead,
  controlCapabilities,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeControlEnvelope,
  keyPackageBytes,
  ledgerEntryDigest,
  makeMLSCredential,
  processWelcome,
  ROLE_ENTRY_TYPE,
  signLedgerEntry,
} from '../src/index.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineState } from './fixtures/engine.js'

const text = (value: string) => new TextEncoder().encode(value)

async function stockContext() {
  return {
    cipherSuite: await getCiphersuiteImpl('MLS_256_XWING_AES256GCM_SHA512_Ed25519'),
    authService: unsafeTestingAuthenticationService,
  }
}

function framed(bytes: Uint8Array) {
  const decoded = mlsMessageDecoder(bytes, 0)
  if (decoded == null || decoded[1] !== bytes.length) throw new Error('Invalid MLS frame')
  return decoded[0]
}

async function stockPeerRoundTrip({ updatePath }: { updatePath: boolean }) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const context = await stockContext()
  const bobKeys = await generateKeyPackageWithKey({
    cipherSuite: context.cipherSuite,
    credential: {
      credentialType: defaultCredentialTypes.basic,
      identity: makeMLSCredential({ identity: bob }),
    },
    signatureKeyPair: { signKey: bob.writeKey.privateKey, publicKey: bob.writeKey.publicKey },
    capabilities: controlCapabilities(),
  })
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID: 'stock-join',
  })
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const { newGroup, welcomeMessage } = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: keyPackageBytes(encode(keyPackageEncoder, bobKeys.publicPackage)),
  })
  const welcome = framed(welcomeMessage)
  if (welcome.wireformat !== wireformats.mls_welcome) throw new Error('Expected Welcome')
  let bobState = await joinGroup({
    context,
    welcome: welcome.welcome,
    keyPackage: bobKeys.publicPackage,
    privateKeys: bobKeys.privatePackage,
  })
  if (updatePath) {
    const updated = await createCommit({
      context,
      state: bobState,
      wireAsPublicMessage: true,
      leafNodePatch: {},
      authenticatedData: encodeControlEnvelope({ v: 1 }),
    })
    if (
      updated.commit.wireformat !== wireformats.mls_public_message ||
      updated.commit.publicMessage.content.contentType !== contentTypes.commit
    )
      throw new Error('Expected public commit')
    expect(updated.commit.publicMessage.content.commit.path).toBeDefined()
    await newGroup.processMessage({ message: encode(mlsMessageEncoder, updated.commit) })
    bobState = updated.newState
    const authenticator = engineState(newGroup).keySchedule.epochAuthenticator
    expect(authenticator).toHaveLength(64)
    expect(bobState.keySchedule.epochAuthenticator).toEqual(authenticator)
  }
  const message = framed(await newGroup.encrypt({ plaintext: text('kumiai to stock') }))
  if (message.wireformat !== wireformats.mls_private_message)
    throw new Error('Expected application frame')
  const received = await processMessage({ context, state: bobState, message })
  expect(received.kind).toBe('applicationMessage')
  if (received.kind !== 'applicationMessage') throw new Error('Expected application message')
  expect(received.message).toEqual(text('kumiai to stock'))
  bobState = received.newState
  const reply = await createApplicationMessage({
    context,
    state: bobState,
    message: text('stock to kumiai'),
  })
  const opened = await newGroup.decrypt({ message: encode(mlsMessageEncoder, reply.message) })
  expect(opened.payload).toEqual(text('stock to kumiai'))
  expect(opened.senderDID).toBe(bob.id)
}

test('a stock ts-mls peer joins a kumiai Welcome and exchanges application messages both ways', async () => {
  await stockPeerRoundTrip({ updatePath: false })
})

test('stockPeerJoinsXWingGroupWithUpdatePath', async () => {
  await stockPeerRoundTrip({ updatePath: true })
})

test('a kumiai member joins a group created by a stock ts-mls peer from Welcome bytes', async () => {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const groupID = 'kumiai-join-stock'
  const context = await stockContext()
  const aliceKeys = await generateKeyPackageWithKey({
    cipherSuite: context.cipherSuite,
    credential: {
      credentialType: defaultCredentialTypes.basic,
      identity: makeMLSCredential({ identity: alice }),
    },
    signatureKeyPair: { signKey: alice.writeKey.privateKey, publicKey: alice.writeKey.publicKey },
    capabilities: controlCapabilities(),
  })
  const role = await signLedgerEntry({
    identity: alice,
    entry: { type: ROLE_ENTRY_TYPE, groupID, subject: bob.id, value: 'member' },
  })
  const extensions = [
    buildCurrentGroupAnchorExtension({ creatorDID: alice.id }),
    buildLedgerHeadExtension(computeHead({ groupID, entryIDs: [ledgerEntryDigest(role)] })),
  ]
  const aliceState = await stockCreateGroup({
    context,
    groupId: text(groupID),
    keyPackage: aliceKeys.publicPackage,
    privateKeyPackage: aliceKeys.privatePackage,
    extensions: extensions.map(({ type, data }) =>
      makeCustomExtension({ extensionType: type, extensionData: data }),
    ),
  })
  const bobKeys = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const decoded = keyPackageDecoder(bobKeys.publicPackage, 0)
  if (decoded == null || decoded[1] !== bobKeys.publicPackage.length)
    throw new Error('Invalid key package')
  const added = await createCommit({
    context,
    state: aliceState,
    ratchetTreeExtension: true,
    extraProposals: [{ proposalType: defaultProposalTypes.add, add: { keyPackage: decoded[0] } }],
  })
  if (added.welcome == null) throw new Error('Expected Welcome')
  const { group } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    keyPackageBundle: bobKeys,
    welcome: encode(mlsMessageEncoder, added.welcome),
    invite: { groupID, inviterID: alice.id, recipientDID: bob.id, ledgerEntries: [role] },
  })
  expect(group.epoch).toBe(added.newState.groupContext.epoch)
  expect(group.memberCount).toBe(2)
  const sent = await createApplicationMessage({
    context,
    state: added.newState,
    message: text('stock welcome works'),
  })
  expect(
    (await group.decrypt({ message: encode(mlsMessageEncoder, sent.message) })).payload,
  ).toEqual(text('stock welcome works'))
  const reply = framed(await group.encrypt({ plaintext: text('kumiai joined') }))
  if (reply.wireformat !== wireformats.mls_private_message)
    throw new Error('Expected application frame')
  const received = await processMessage({ context, state: sent.newState, message: reply })
  expect(received.kind).toBe('applicationMessage')
  if (received.kind !== 'applicationMessage') throw new Error('Expected application message')
  expect(received.message).toEqual(text('kumiai joined'))
})

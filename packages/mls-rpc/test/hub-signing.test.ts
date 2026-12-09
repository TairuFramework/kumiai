import { randomIdentity } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  commitHubHandover,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  HUB_EPOCH_KEY_LABEL,
  removeMember,
} from '@kumiai/mls'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import type { RotationTranscript } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import {
  assertExportLabel,
  createGroupCrypto,
  createLedgerEntrySlot,
  createRotationSigner,
  deriveEntryKey,
  ENTRY_SEAL_LABEL,
  readHubEpochKey,
  signHubDelegationForHandle,
  signHubProofForHandle,
  simpleHandleAccess,
  withRotationSigner,
} from '../src/index.js'

const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey
const createRealGroup = createRealGroupFactory(createLedgerEntrySlot, {
  hub: { genesisKey, initialControllerKey: null },
})
const chainID = deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey)
const transcript: RotationTranscript = {
  chainID,
  committerDID: randomIdentity().id,
  commitTopic: toB64U(new Uint8Array(32).fill(4)),
  expectedHead: null,
  publishID: 'rotation-1',
}

async function rotationFixture(hub = true) {
  const factory = hub ? createRealGroup : createRealGroupFactory(createLedgerEntrySlot)
  const real = await factory(1, 'hub-signing')
  const parent = real.committer.handle
  const member = real.members[0]
  if (member == null) throw new Error('Missing member')
  const leafIndex = parent.findMemberLeafIndex(member.identity.id)
  if (leafIndex == null) throw new Error('Missing leaf')
  const { newGroup: child } = await removeMember({ group: parent, leafIndex })
  return { parent, child, member }
}

test("proof and delegation signatures verify under the handle's epoch key", async () => {
  const { member } = await rotationFixture()
  const handle = member.handle
  const key = await readHubEpochKey(handle)
  expect(key.epoch).toBe(Number(handle.epoch))
  const node = deriveNodeID({ chainID, publicKey: key.publicKey })
  const proof = {
    audience: 'https://hub.example',
    requesterDID: member.identity.id,
    chainID,
    issuedAt: 123,
  }
  const signedProof = await signHubProofForHandle({ handle, ...proof })
  expect(signedProof).toMatchObject({ epoch: key.epoch, node })
  expect(
    verifyHubStatement({ signed: signedProof.signed, publicKey: key.publicKey, kind: 'proof' }),
  ).toEqual({ kind: 'proof', ...proof, node })
  const delegation = {
    chainID,
    delegateKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey,
    requesterDID: member.identity.id,
    notAfter: 456,
    nonce: new Uint8Array(32).fill(7),
  }
  const signedDelegation = await signHubDelegationForHandle({ handle, ...delegation })
  expect(signedDelegation).toMatchObject({ epoch: key.epoch, node })
  expect(
    verifyHubStatement({
      signed: signedDelegation.signed,
      publicKey: key.publicKey,
      kind: 'delegation',
    }),
  ).toEqual({ kind: 'delegation', ...delegation, parent: node })
})

test('proof signing ignores an injected rotation kind and fields', async () => {
  const { member } = await rotationFixture()
  const handle = member.handle
  const key = await readHubEpochKey(handle)
  const input = {
    handle,
    audience: 'https://hub.example',
    requesterDID: member.identity.id,
    issuedAt: 123,
    ...transcript,
    kind: 'rotation',
    parent: new Uint8Array(32).fill(5),
    epoch: 99,
    childKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey,
    handover: null,
  }
  const result = await signHubProofForHandle(input)
  expect(decodeHubStatement(result.signed.statement)).toEqual({
    kind: 'proof',
    audience: 'https://hub.example',
    requesterDID: member.identity.id,
    chainID,
    node: deriveNodeID({ chainID, publicKey: key.publicKey }),
    issuedAt: 123,
  })
})

test('delegation signing ignores an injected rotation kind and fields', async () => {
  const { member } = await rotationFixture()
  const handle = member.handle
  const key = await readHubEpochKey(handle)
  const delegateKey = hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey
  const nonce = new Uint8Array(32).fill(7)
  const input = {
    handle,
    delegateKey,
    requesterDID: member.identity.id,
    notAfter: 456,
    nonce,
    ...transcript,
    kind: 'rotation',
    epoch: 99,
    childKey: delegateKey,
    handover: null,
  }
  const result = await signHubDelegationForHandle(input)
  expect(decodeHubStatement(result.signed.statement)).toEqual({
    kind: 'delegation',
    chainID,
    parent: deriveNodeID({ chainID, publicKey: key.publicKey }),
    delegateKey,
    requesterDID: member.identity.id,
    notAfter: 456,
    nonce,
  })
})

test('rotation signing ignores an injected proof kind and fields', async () => {
  const { parent, child } = await rotationFixture()
  const parentKey = await readHubEpochKey(parent)
  const childKey = await readHubEpochKey(child)
  const input = {
    ...transcript,
    kind: 'proof',
    audience: 'https://hub.example',
    requesterDID: transcript.committerDID,
    node: new Uint8Array(32).fill(5),
    issuedAt: 123,
  }
  const result = await createRotationSigner({ parent, child }).signRotation(input)
  expect(decodeHubStatement(result.signed.statement)).toEqual({
    kind: 'rotation',
    chainID,
    parent: deriveNodeID({ chainID, publicKey: parentKey.publicKey }),
    epoch: Number(child.epoch),
    childKey: childKey.publicKey,
    committerDID: transcript.committerDID,
    commitTopic: transcript.commitTopic,
    expectedHead: null,
    publishID: 'rotation-1',
    handover: null,
  })
})

test('signRotation is deterministic and refused once closed', async () => {
  const { parent, child } = await rotationFixture()
  const signer = createRotationSigner({ parent, child })
  const first = await signer.signRotation(transcript)
  expect(await signer.signRotation(transcript)).toEqual(first)
  const parentKey = await readHubEpochKey(parent)
  const childKey = await readHubEpochKey(child)
  expect(first).toMatchObject({
    epoch: Number(child.epoch),
    parent: deriveNodeID({ chainID, publicKey: parentKey.publicKey }),
    child: deriveNodeID({ chainID, publicKey: childKey.publicKey }),
    childKey: childKey.publicKey,
  })
  expect(
    verifyHubStatement({ signed: first.signed, publicKey: parentKey.publicKey, kind: 'rotation' }),
  ).toEqual({
    kind: 'rotation',
    ...transcript,
    parent: first.parent,
    epoch: first.epoch,
    childKey: first.childKey,
    handover: null,
  })
  signer.close()
  await expect(signer.signRotation(transcript)).rejects.toThrow(
    'signRotation: the commit was discarded or accepted',
  )
  await expect(
    createRotationSigner({ parent, child: parent }).signRotation(transcript),
  ).rejects.toThrow()
})

test('a rotation carrying a handover signs its digest', async () => {
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(1))
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey
  const anchoredChainID = deriveChainID(genesisKey)
  const identity = randomIdentity()
  const { group } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'anchored-signing',
    hub: { genesisKey, initialControllerKey: controller.publicKey },
  })
  const recipient = randomIdentity()
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: recipient })
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const { newGroup: parent } = await commitInvite({
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const handover = signHubStatement({
    secretKey: controller.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID: anchoredChainID,
      epoch: Number(parent.epoch),
      index: 1,
      controllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(3)).publicKey,
    },
  })
  const { newGroup: child } = await commitHubHandover({ group: parent, handover })
  const signed = await createRotationSigner({ parent, child }).signRotation({
    ...transcript,
    chainID: anchoredChainID,
  })
  const publicKey = (await readHubEpochKey(parent)).publicKey
  expect(
    verifyHubStatement({ signed: signed.signed, publicKey, kind: 'rotation' }).handover,
  ).toEqual(digestSignedHubStatement(handover))
  const leafIndex = parent.findMemberLeafIndex(recipient.id)
  if (leafIndex == null) throw new Error('Missing leaf')
  const { newGroup: removed } = await removeMember({ group: parent, leafIndex })
  const plain = await createRotationSigner({ parent, child: removed }).signRotation({
    ...transcript,
    chainID: anchoredChainID,
  })
  expect(
    verifyHubStatement({ signed: plain.signed, publicKey, kind: 'rotation' }).handover,
  ).toBeNull()
})

test('a discarded pending commit refuses to sign a rotation', async () => {
  const { parent, child } = await rotationFixture()
  let discarded = 0
  const pending = withRotationSigner({
    parent,
    child,
    pending: {
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      kind: 'remove',
      journal: new Uint8Array([2]),
      onAccepted: async () => {},
      onDiscarded: () => {
        discarded++
      },
    },
  })
  if (pending.signRotation == null) throw new Error('Missing signRotation')
  await pending.signRotation(transcript)
  pending.onDiscarded()
  await expect(pending.signRotation(transcript)).rejects.toThrow(
    'signRotation: the commit was discarded or accepted',
  )
  expect(discarded).toBe(1)
})

test('withRotationSigner closes the signer before adopting', async () => {
  const { parent, child } = await rotationFixture()
  let refused = false
  const pending = withRotationSigner({
    parent,
    child,
    pending: {
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      kind: 'remove',
      journal: new Uint8Array([2]),
      onAccepted: async () => {
        if (pending.signRotation == null) throw new Error('Missing signRotation')
        await expect(pending.signRotation(transcript)).rejects.toThrow(
          'signRotation: the commit was discarded or accepted',
        )
        refused = true
      },
    },
  })
  if (pending.signRotation == null) throw new Error('Missing signRotation')
  await pending.signRotation(transcript)
  await pending.onAccepted()
  expect(refused).toBe(true)
})

test('every path refuses the hub epoch-key label', async () => {
  const real = await createRealGroup(0, 'reserved-export')
  const handle = real.committer.handle
  const access = simpleHandleAccess({ handle: () => handle, adopt: () => {} })
  const groupCrypto = createGroupCrypto({ access })
  for (const length of [undefined, 16, 64]) {
    await expect(
      Promise.resolve().then(() =>
        groupCrypto.exportSecret({ label: HUB_EPOCH_KEY_LABEL, length }),
      ),
    ).rejects.toThrow(`exportSecret: label '${HUB_EPOCH_KEY_LABEL}' is reserved`)
  }
  expect(() => createGroupCrypto({ access, entryLabel: HUB_EPOCH_KEY_LABEL })).toThrow()
  await expect(deriveEntryKey({ handle, label: HUB_EPOCH_KEY_LABEL })).rejects.toThrow()
  expect(() => assertExportLabel(ENTRY_SEAL_LABEL)).toThrow()
  expect(() => assertExportLabel(HUB_EPOCH_KEY_LABEL)).toThrow()
  expect(() => assertExportLabel('application/key')).not.toThrow()
})

for (const anchored of [false, true]) {
  for (const kind of ['proof', 'delegation', 'rotation'] as const) {
    test(`hub ${kind} refuses ${anchored ? 'a foreign chain' : 'an unanchored group'}`, async () => {
      const { parent, child } = await rotationFixture(anchored)
      const input = { ...transcript, chainID: anchored ? new Uint8Array(32) : chainID }
      const sign = () => {
        if (kind === 'proof')
          return signHubProofForHandle({
            handle: parent,
            ...input,
            audience: 'hub',
            requesterDID: transcript.committerDID,
            issuedAt: 123,
          })
        if (kind === 'delegation')
          return signHubDelegationForHandle({
            handle: parent,
            ...input,
            delegateKey: genesisKey,
            requesterDID: transcript.committerDID,
            notAfter: 456,
            nonce: new Uint8Array(32),
          })
        return createRotationSigner({ parent, child }).signRotation(input)
      }
      await expect(sign()).rejects.toThrow()
    })
  }
}

for (const hub of [false, true]) {
  test(`rotation refuses a child with ${hub ? 'a foreign anchor' : 'no anchor'}`, async () => {
    const { parent } = await rotationFixture()
    const factory = createRealGroupFactory(
      createLedgerEntrySlot,
      hub
        ? {
            hub: {
              genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
              initialControllerKey: null,
            },
          }
        : {},
    )
    const other = await factory(1, 'foreign-child')
    const leaf = other.members[0]
    if (leaf == null) throw new Error('Missing member')
    const leafIndex = other.committer.handle.findMemberLeafIndex(leaf.identity.id)
    if (leafIndex == null) throw new Error('Missing leaf')
    const { newGroup: child } = await removeMember({ group: other.committer.handle, leafIndex })
    await expect(createRotationSigner({ parent, child }).signRotation(transcript)).rejects.toThrow(
      'Hub signing',
    )
  })
}

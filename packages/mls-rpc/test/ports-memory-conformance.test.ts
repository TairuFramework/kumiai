import { randomIdentity } from '@kokuin/token'
import { createKeyPackageBundle, encodeClientState, signLedgerEntry } from '@kumiai/mls'
import {
  decode,
  type Encoder,
  encode,
  type KeyPackage,
  type LeafNodeKeyPackage,
  type LeafNodeUpdate,
  leafNodeSources,
  mlsMessageDecoder,
  mlsMessageEncoder,
  type Signature,
  wireformats,
} from 'ts-mls'
import { expect, test } from 'vitest'

import { createGroupMLS } from '../src/mls.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import {
  buildPortCommit,
  buildPortRotation,
  createPortGroup,
  portAccess,
} from './fixtures/port-group.js'
import { persistedTestAccess, testGroupMLSDependencies } from './fixtures/real-group.js'
import { buildMemoryCommit, memoryModel } from './fixtures/sealed-memory-mls.js'
import {
  createTransactionalAccess,
  createTransactionalStore,
} from './fixtures/transactional-access.js'

async function fixture(transactional: boolean) {
  const group = await createPortGroup('double', 1, crypto.randomUUID())
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing memory member')
  const store = createTransactionalStore(member.handle)
  const access = transactional
    ? (await createTransactionalAccess(member, store, {}, 'double')).access
    : portAccess(
        persistedTestAccess(
          {
            handle: () => member.handle,
            adopt: (next) => {
              member.handle = next
            },
          },
          store,
        ),
        'double',
      )
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  return { group, member, store, access, mls }
}

for (const transactional of [false, true]) {
  test.each(['group', 'aad', 'sender-data'] as const)(
    `memory commit envelope refuses changed %s before adoption, transactional=${transactional}`,
    async (field) => {
      const f = await fixture(transactional)
      const commit = await buildPortRotation('double', f.group.committer.handle)
      const decoded = decode(mlsMessageDecoder, commit)
      if (decoded?.wireformat !== wireformats.mls_private_message)
        throw new Error('Missing private commit')
      const frame = decoded.privateMessage
      if (field === 'group') frame.groupId = new TextEncoder().encode('another-group')
      if (field === 'aad') frame.authenticatedData = new Uint8Array([1])
      if (field === 'sender-data') frame.encryptedSenderData = new Uint8Array([1])
      const changed = encode(mlsMessageEncoder, decoded)
      const before = f.store.snapshot()
      const source = await f.mls.readRecoverySource()
      let adoptions = 0
      expect(
        await f.mls.processCommit({
          commit: changed,
          context: {
            adoption: () => {
              adoptions++
              return { mutationID: crypto.randomUUID(), changes: {} }
            },
          },
        }),
      ).toMatchObject({ applied: false, advanced: false })
      expect(adoptions).toBe(0)
      expect(f.store.snapshot()).toEqual(before)
      expect(await f.mls.readRecoverySource()).toEqual(source)
      expect(await f.access.read((handle) => memoryModel(handle).epoch())).toBe(
        source.identity?.epoch,
      )
      expect(await f.mls.processCommit({ commit, context: {} })).toMatchObject({
        applied: true,
        advanced: true,
      })
    },
  )
}

test('transactional memory receive rollback preserves stored and live source state', async () => {
  const f = await fixture(true)
  const before = f.store.snapshot()
  const live = await f.access.read((handle) => encodeClientState(handle.state))
  const source = await f.mls.readRecoverySource()
  if (source.identity === null) throw new Error('Missing committed source identity')
  const admission = f.mls.sendAdmission()
  const author = f.group.committer.handle
  const built = await buildPortCommit('double', f.group)
  const context = {
    sealedEntries: await sealDeliveredEntries(author, [...f.group.bodies.values()]),
  }
  const failure = new Error('transaction rolled back')
  f.store.beforeWrite = () => {
    throw failure
  }
  await expect(f.mls.processCommit({ commit: built, context })).rejects.toBe(failure)
  expect(f.store.snapshot()).toEqual(before)
  expect(await f.access.read((handle) => encodeClientState(handle.state))).toEqual(live)
  expect(await f.mls.readRecoverySource()).toEqual(source)
  expect(f.mls.sendAdmission()).toEqual(admission)
  f.store.beforeWrite = undefined
  expect(await f.mls.processCommit({ commit: built, context })).toMatchObject({
    applied: true,
    advanced: true,
  })
  expect(await f.mls.readEpoch()).toBe(source.identity.epoch + 1)
})

const { signLeafNodeKeyPackage, signLeafNodeUpdate } = (await import(
  new URL('./leafNode.js', import.meta.resolve('ts-mls')).href
)) as {
  signLeafNodeUpdate(
    value: LeafNodeUpdate & { groupId: Uint8Array; leafIndex: number },
    key: Uint8Array,
    signature: Signature,
  ): Promise<LeafNodeUpdate>
  signLeafNodeKeyPackage(
    value: LeafNodeKeyPackage,
    key: Uint8Array,
    signature: Signature,
  ): Promise<LeafNodeKeyPackage>
}
const { keyPackageTBSEncoder } = (await import(
  new URL('./keyPackage.js', import.meta.resolve('ts-mls')).href
)) as {
  keyPackageTBSEncoder: Encoder<KeyPackage>
}
const { signWithLabel } = (await import(
  new URL('./crypto/signature.js', import.meta.resolve('ts-mls')).href
)) as {
  signWithLabel(
    key: Uint8Array,
    label: string,
    bytes: Uint8Array,
    signature: Signature,
  ): Promise<Uint8Array>
}

for (const transactional of [false, true]) {
  test.each([
    'package-signature',
    'leaf-signature',
    'credential-key',
    'expired',
    'unsupported-credentials',
    'init-key',
  ] as const)(
    `authenticated model Add refuses invalid %s before adoption, transactional=${transactional}`,
    async (fault) => {
      const f = await fixture(transactional)
      const identity = randomIdentity()
      const valid = (await createKeyPackageBundle({ identity })).publicPackage
      const bad = structuredClone(valid)
      let signingKey = identity.privateKey
      if (fault === 'credential-key') {
        const other = randomIdentity()
        bad.leafNode.signaturePublicKey = other.publicKey
        signingKey = other.privateKey
      }
      if (fault === 'expired') bad.leafNode.lifetime = { notBefore: 0n, notAfter: 1n }
      if (fault === 'unsupported-credentials') bad.leafNode.capabilities.credentials = []
      if (fault === 'init-key') bad.initKey = bad.leafNode.hpkePublicKey.slice()
      const signature = f.group.committer.handle.context.cipherSuite.signature
      if (fault === 'leaf-signature')
        bad.leafNode.signature[0] = (bad.leafNode.signature[0] ?? 0) ^ 1
      else bad.leafNode = await signLeafNodeKeyPackage(bad.leafNode, signingKey, signature)
      bad.signature = await signWithLabel(
        signingKey,
        'KeyPackageTBS',
        encode(keyPackageTBSEncoder, bad),
        signature,
      )
      if (fault === 'package-signature') bad.signature[0] = (bad.signature[0] ?? 0) ^ 1
      const role = await signLedgerEntry({
        identity: f.group.committer.identity,
        entry: {
          groupID: f.group.committer.handle.groupID,
          type: 'kumiai.role',
          subject: identity.id,
          value: 'member',
        },
      })
      const source = f.group.committer.handle
      const badFrame = (await buildMemoryCommit(source, { entries: [role], adds: [bad] })).commit
      const context = { sealedEntries: await sealDeliveredEntries(source, [role]) }
      const before = f.store.snapshot()
      const admission = f.mls.sendAdmission()
      let adoptions = 0
      expect(
        await f.mls.processCommit({
          commit: badFrame,
          context: {
            ...context,
            adoption: () => {
              adoptions++
              return { mutationID: crypto.randomUUID(), changes: {} }
            },
          },
        }),
      ).toMatchObject({ applied: false, advanced: false })
      expect(adoptions).toBe(0)
      expect(f.store.snapshot()).toEqual(before)
      expect(f.mls.sendAdmission()).toEqual(admission)
      const goodFrame = (await buildMemoryCommit(source, { entries: [role], adds: [valid] })).commit
      expect(await f.mls.processCommit({ commit: goodFrame, context })).toMatchObject({
        applied: true,
        advanced: true,
      })
    },
  )
}

for (const transactional of [false, true]) {
  test(`authenticated path update cannot silently target another DID, transactional=${transactional}`, async () => {
    const f = await fixture(transactional)
    const source = f.group.committer.handle
    const other = randomIdentity()
    const packageLeaf = (await createKeyPackageBundle({ identity: other })).publicPackage.leafNode
    const updated = await signLeafNodeUpdate(
      {
        ...packageLeaf,
        leafNodeSource: leafNodeSources.update,
        groupId: source.state.groupContext.groupId,
        leafIndex: source.state.privatePath.leafIndex,
      },
      other.privateKey,
      source.context.cipherSuite.signature,
    )
    const { commit } = await buildMemoryCommit(source, { updatedLeaf: updated })
    const before = await f.mls.rosterEntries()
    const epoch = await f.mls.readEpoch()
    expect(await f.mls.processCommit({ commit, context: {} })).toMatchObject({
      applied: false,
      advanced: false,
    })
    expect(await f.mls.rosterEntries()).toEqual(before)
    expect(await f.mls.readEpoch()).toBe(epoch)
  })
}

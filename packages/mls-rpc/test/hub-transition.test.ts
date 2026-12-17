import { normalizeDID } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveChainID,
  encodeSignedHubStatement,
  type HubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  commitHubHandover,
  commitLedgerEntries,
  deriveHubEpochKey,
  type GroupHandle,
  removeMember,
  type SerializedGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createRegistryHandleAccess } from '@kumiai/mls-rpc'
import { createRealGroupFactory, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { CommitTransition } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { applyCommit } from '../src/apply-commit.js'
import { createRotationSigner } from '../src/hub-signing.js'
import {
  HubTransitionError,
  readCommitTransitionParent,
  verifyCommitTransition,
} from '../src/hub-transition.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { createRegistryMember } from './fixtures/registry-world.js'

const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(1))
const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey
const chainID = deriveChainID(genesisKey)

async function fixture(withHandover = false, selfRemoval = false) {
  const committer = await randomDeviceIdentity()
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey, initialControllerKey: controller.publicKey },
    committerIdentity: committer,
  })(1, 'incoming-transition')
  const parent = real.committer.handle
  const bob = real.members[0]
  if (bob == null) throw new Error('Missing Bob')
  await parent.encrypt({ plaintext: new Uint8Array([1]) })
  const message = await parent.encrypt({ plaintext: new Uint8Array([2]) })
  await bob.handle.processMessage({ message })
  const handover = signHubStatement({
    secretKey: controller.secretKey,
    statement: {
      kind: 'controllerHandover',
      chainID,
      epoch: Number(parent.epoch),
      index: 1,
      controllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(3)).publicKey,
    },
  })
  const token = await signLedgerEntry({
    identity: real.committer.identity,
    entry: {
      type: 'app.note',
      groupID: parent.groupID,
      subject: real.committer.identity.id,
      value: 'incoming commit',
    },
  })
  const authored = selfRemoval
    ? await removeMember({
        identity: committer,
        group: parent,
        leafIndex: bob.handle.ownLeafIndex,
        ...(withHandover ? { hubHandover: handover } : {}),
      })
    : withHandover
      ? await commitHubHandover({ identity: committer, group: parent, handover })
      : await commitLedgerEntries({ identity: committer, group: parent, tokens: [token] })
  const rotation = await createRotationSigner({ parent, child: authored.newGroup }).signRotation({
    chainID,
    committerDID: real.committer.identity.id,
    commitTopic: toB64U(new Uint8Array(32).fill(4)),
    expectedHead: null,
    publishID: 'incoming-rotation',
  })
  const statement = decodeHubStatement(rotation.signed.statement)
  if (statement.kind !== 'rotation') throw new Error('Missing rotation')
  const transition: CommitTransition = {
    rotation: encodeSignedHubStatement(rotation.signed),
    handover: rotation.handover == null ? null : encodeSignedHubStatement(rotation.handover),
    delegation: null,
    topicID: statement.commitTopic,
  }
  const journal: Array<SerializedGroupState> = [serializeGroupState(bob.handle)]
  const persist = vi.fn(async (current: GroupHandle) => {
    journal.push(serializeGroupState(current))
  })
  const context: { senderDID?: string } = { senderDID: real.committer.identity.id }
  const verification = {
    parent: await readCommitTransitionParent(parent),
    candidate: authored.newGroup,
    candidateExtensions: authored.newGroup.extensions(),
    transition,
    committerDID: real.committer.identity.id,
    senderDID: real.committer.identity.id,
  }
  const apply = (persistCandidate = true, metadata = true) =>
    applyCommit({
      ...context,
      handle: bob.handle,
      commit: authored.commitMessage,
      entrySlot: bob.slot,
      ownDID: bob.identity.id,
      resolveLedgerEntries: async () => [token],
      ...(persistCandidate ? { persist } : {}),
      ...(metadata ? { transition } : {}),
    })
  const resign = async (replacement: HubStatement) => {
    const key = await deriveHubEpochKey({ handle: parent })
    try {
      transition.rotation = encodeSignedHubStatement(
        signHubStatement({ secretKey: key.secretKey, statement: replacement }),
      )
    } finally {
      key.secretKey.fill(0)
    }
  }
  const refuse = async (persistCandidate = true) => {
    const before = bob.handle.epoch
    const ledgerBefore = structuredClone(bob.handle.ledger)
    const stateBefore = serializeGroupState(bob.handle)
    const journalBefore = structuredClone(journal)
    const result = await apply(persistCandidate)
    expect(bob.handle.ledger).toEqual(ledgerBefore)
    expect(serializeGroupState(bob.handle)).toEqual(stateBefore)
    expect(journal).toEqual(journalBefore)
    expect(result).toMatchObject({
      refusal: 'transition',
      advanced: false,
      epochBefore: Number(before),
      epochAfter: Number(before),
    })
    expect(persist).not.toHaveBeenCalled()
    expect(bob.handle.epoch).toBe(before)
  }
  return {
    commit: authored.commitMessage,
    token,
    parent,
    bob,
    statement,
    transition,
    handover,
    persist,
    journal,
    apply,
    resign,
    refuse,
    context,
    verification,
    committer,
  }
}

test('a matching rotation is accepted', async () => {
  const { apply, persist } = await fixture()
  expect(await apply()).toMatchObject({ advanced: true })
  expect(persist).toHaveBeenCalledOnce()
})

test('a matching rotation with a handover is accepted', async () => {
  const { apply } = await fixture(true)
  expect(await apply()).toMatchObject({ advanced: true })
})

test('a handover digest mismatch is refused before persistence', async () => {
  const f = await fixture(true)
  await f.resign({ ...f.statement, handover: new Uint8Array(32).fill(5) })
  await f.refuse()
})

test.each([false, true])(
  'a different valid frame handover is refused before persistence for removed member %s',
  async (selfRemoval) => {
    const f = await fixture(true, selfRemoval)
    const appended = verifyHubStatement({
      signed: f.handover,
      publicKey: controller.publicKey,
      kind: 'controllerHandover',
    })
    const different = signHubStatement({
      secretKey: controller.secretKey,
      statement: {
        ...appended,
        controllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(10)).publicKey,
      },
    })
    verifyHubStatement({
      signed: different,
      publicKey: controller.publicKey,
      kind: 'controllerHandover',
    })
    f.transition.handover = encodeSignedHubStatement(different)
    await f.refuse()
  },
)

test('a valid rotation for another parent rolls back and allows the correct transition', async () => {
  const f = await fixture()
  const correct = f.transition.rotation.slice()
  await f.resign({ ...f.statement, parent: new Uint8Array(32).fill(11) })
  await f.refuse()
  f.transition.rotation = correct
  expect(await f.apply()).toMatchObject({ advanced: true })
  expect(f.bob.handle.epoch).toBe(f.parent.epoch + 1n)
  expect(f.journal).toEqual([f.journal[0], serializeGroupState(f.bob.handle)])
  expect(f.persist).toHaveBeenCalledOnce()
})

test('a frame handover that the commit did not append is refused', async () => {
  const f = await fixture()
  f.transition.handover = encodeSignedHubStatement(f.handover)
  await f.refuse()
})

test('a rotation signed by the wrong epoch key is refused', async () => {
  const f = await fixture()
  f.transition.rotation = encodeSignedHubStatement(
    signHubStatement({
      secretKey: controller.secretKey,
      statement: f.statement,
    }),
  )
  await f.refuse()
})

for (const variant of ['matching', 'other parent', 'requester alias'] as const) {
  const otherParent = variant === 'other parent'
  test(
    otherParent
      ? 'a delegation for another parent is refused'
      : `a delegated rotation verifies through its delegation with ${variant}`,
    async () => {
      const f = await fixture()
      if (variant === 'requester alias') f.context.senderDID = f.committer.longForm
      const delegate = hubKeyPairFromSeed(new Uint8Array(32).fill(6))
      const key = await deriveHubEpochKey({ handle: f.parent })
      try {
        f.transition.delegation = encodeSignedHubStatement(
          signHubStatement({
            secretKey: key.secretKey,
            statement: {
              kind: 'delegation',
              chainID,
              parent: otherParent ? new Uint8Array(32).fill(7) : f.statement.parent,
              delegateKey: delegate.publicKey,
              requesterDID: f.statement.committerDID,
              notAfter: Math.floor(Date.now() / 1000) + 60,
              nonce: new Uint8Array(32).fill(8),
            },
          }),
        )
      } finally {
        key.secretKey.fill(0)
      }
      f.transition.rotation = encodeSignedHubStatement(
        signHubStatement({ secretKey: delegate.secretKey, statement: f.statement }),
      )
      if (otherParent) await f.refuse()
      else expect(await f.apply()).toMatchObject({ advanced: true })
    },
  )
}

test('anchored commits require transition before processing or persistence', async () => {
  const f = await fixture()
  delete f.context.senderDID
  f.transition.rotation = new Uint8Array([0])
  const process = vi.spyOn(f.bob.handle, 'processMessage')
  const stateBefore = serializeGroupState(f.bob.handle)
  expect(await f.apply(true, false)).toMatchObject({ advanced: false, refusal: 'transition' })
  expect(f.persist).not.toHaveBeenCalled()
  expect(f.bob.handle.epoch).toBe(f.parent.epoch)
  expect(serializeGroupState(f.bob.handle)).toEqual(stateBefore)
  expect(process).not.toHaveBeenCalled()
})

for (const field of ['parent', 'epoch', 'childKey', 'chainID', 'handover'] as const) {
  test(`a rotation with a mismatched ${field} is refused without host persistence`, async () => {
    const f = await fixture()
    await f.resign({
      ...f.statement,
      [field]:
        field === 'epoch'
          ? f.statement.epoch + 1
          : field === 'childKey'
            ? controller.publicKey
            : new Uint8Array(32).fill(9),
    })
    await f.refuse(false)
  })
}

test('malformed transition bytes are refused', async () => {
  const f = await fixture()
  f.transition.rotation = new Uint8Array([0])
  await f.refuse()
})

test('an appended handover missing from the frame is refused', async () => {
  const f = await fixture(true)
  f.transition.handover = null
  await f.refuse()
})

for (const withHandover of [false, true]) {
  test(`a removed member verifies its removal with handover ${withHandover}`, async () => {
    const f = await fixture(withHandover, true)
    expect(await f.apply()).toMatchObject({ applied: true, advanced: false })
    expect(f.persist).toHaveBeenCalledOnce()
    expect(
      f.bob.handle.listMembers().some(({ leafIndex }) => leafIndex === f.bob.handle.ownLeafIndex),
    ).toBe(false)
  })
}

for (const field of ['parent', 'epoch', 'chainID', 'handover', 'signature'] as const) {
  test(`a removed member refuses a tampered rotation ${field}`, async () => {
    const f = await fixture(true, true)
    if (field === 'signature') {
      const bytes = f.transition.rotation
      const last = bytes.at(-1)
      if (last == null) throw new Error('Missing signature')
      bytes[bytes.length - 1] = last ^ 1
    } else
      await f.resign({
        ...f.statement,
        [field]: field === 'epoch' ? f.statement.epoch + 1 : new Uint8Array(32).fill(19),
      })
    await f.refuse()
  })
}

test('transition verification does not clone the parent handle', async () => {
  const f = await fixture(true)
  const clone = vi.spyOn(f.bob.handle, 'clone')
  expect(await f.apply()).toMatchObject({ advanced: true })
  expect(clone).not.toHaveBeenCalled()
})

for (const binding of ['missing sender', 'sender', 'MLS committer', 'topic'] as const) {
  test(`a mismatched ${binding} is refused before persistence`, async () => {
    const f = await fixture()
    if (binding === 'missing sender') delete f.context.senderDID
    if (binding === 'sender') f.context.senderDID = f.bob.identity.id
    if (binding === 'MLS committer') {
      await f.resign({ ...f.statement, committerDID: f.bob.identity.id })
      f.context.senderDID = f.bob.identity.id
    }
    if (binding === 'topic') f.transition.topicID = toB64U(new Uint8Array(32).fill(12))
    await f.refuse()
  })
}

test('a null authenticated MLS committer is refused', async () => {
  const f = await fixture()
  await expect(
    verifyCommitTransition({ ...f.verification, committerDID: null }),
  ).rejects.toBeInstanceOf(HubTransitionError)
})

test('regression guard: long-form sender and MLS committer match a short-form rotation', async () => {
  const f = await fixture()
  expect(f.committer.longForm).not.toBe(f.committer.id)
  expect(normalizeDID(f.committer.longForm)).toBe(f.committer.id)
  await f.resign({ ...f.statement, committerDID: normalizeDID(f.committer.id) })
  await expect(
    verifyCommitTransition({
      ...f.verification,
      committerDID: f.committer.longForm,
      senderDID: f.committer.longForm,
    }),
  ).resolves.toBeUndefined()
  f.context.senderDID = f.committer.longForm
  expect(await f.apply()).toMatchObject({ advanced: true })
})

test('regression guard: a DID-shaped commit topic is rejected by statement encoding', async () => {
  const f = await fixture()
  await expect(f.resign({ ...f.statement, commitTopic: f.committer.longForm })).rejects.toThrow(
    'Invalid topic ID',
  )
})

for (const path of ['ordinary', 'registry'] as const) {
  test.each([false, true])(
    'anchored commits require transition before processing or persistence',
    async (selfRemoval) => {
      const f = await fixture(false, selfRemoval)
      const groupID = f.bob.handle.groupID
      const host =
        path === 'registry'
          ? await createRegistryMember({ groupID, did: f.bob.identity.id, handle: f.bob.handle })
          : undefined
      try {
        const access =
          host == null
            ? simpleHandleAccess({
                handle: () => f.bob.handle,
                adopt: () => {},
                persist: f.persist,
              })
            : createRegistryHandleAccess({
                registry: host.registry,
                groupID,
                scope: host.world.scopes.base,
                initialEpoch: Number(f.bob.handle.epoch),
              })
        const mls = createGroupMLS({ access, identity: f.bob.identity, entrySlot: f.bob.slot })
        const stateBefore = await access.read(serializeGroupState)
        const savesBefore = host?.store.count('save')
        const process = (transition?: CommitTransition) =>
          mls.processCommit({
            commit: f.commit,
            context: { ...f.context, resolveLedgerEntries: async () => [f.token] },
            ...(transition == null ? {} : { transition }),
          })
        expect(await process()).toMatchObject({ advanced: false, refusal: 'transition' })
        const correct = f.transition.rotation.slice()
        for (const field of ['parent', 'childKey', 'chainID'] as const) {
          if (selfRemoval && field === 'childKey') continue
          await f.resign({
            ...f.statement,
            [field]: field === 'childKey' ? controller.publicKey : new Uint8Array(32).fill(19),
          })
          expect(await process(f.transition)).toMatchObject({
            advanced: false,
            refusal: 'transition',
          })
        }
        f.transition.rotation = encodeSignedHubStatement(
          signHubStatement({ secretKey: controller.secretKey, statement: f.statement }),
        )
        expect(await process(f.transition)).toMatchObject({
          advanced: false,
          refusal: 'transition',
        })
        f.transition.rotation = correct
        expect(
          await process({ ...f.transition, handover: encodeSignedHubStatement(f.handover) }),
        ).toMatchObject({ advanced: false, refusal: 'transition' })
        f.context.senderDID = f.bob.identity.id
        expect(await process(f.transition)).toMatchObject({
          advanced: false,
          refusal: 'transition',
        })
        f.context.senderDID = f.committer.id
        expect(await process({ ...f.transition, topicID: 'A'.repeat(43) })).toMatchObject({
          advanced: false,
          refusal: 'transition',
        })
        delete f.context.senderDID
        expect(await process(f.transition)).toMatchObject({
          advanced: false,
          refusal: 'transition',
        })
        expect(await access.read(serializeGroupState)).toEqual(stateBefore)
        expect(f.persist).not.toHaveBeenCalled()
        if (host != null) expect(host.store.count('save')).toBe(savesBefore)
        f.context.senderDID = f.committer.id
        expect(await process(f.transition)).toMatchObject({ advanced: !selfRemoval })
      } finally {
        await host?.registry.dispose()
      }
    },
  )
}

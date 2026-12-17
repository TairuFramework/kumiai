import type { MultiKeyIdentity } from '@kokuin/token'
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, wireformats } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  processWelcome,
} from '../src/group.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

async function twoMemberGroup() {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const { group: aliceGroup } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: 'g',
      capabilities: controlCapabilities(),
    }),
  )
  const bobBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    }),
  )
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const {
    welcomeMessage,
    commitMessage,
    newGroup: aliceAfterBob,
  } = await commitInvite({
    identity: identityForGroup(aliceGroup),
    now: Date.now,
    group: aliceGroup,
    keyPackage: bobBundle.publicPackage,
    invite,
  })
  const { group: bobGroup, credential: bobCred } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bobBundle,
  })
  return { alice, bob, aliceAfterBob, bobGroup, bobCred, addBobCommit: commitMessage }
}

async function addSomeone(group: GroupHandle, alice: MultiKeyIdentity) {
  const newcomer = await randomIdentity()
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: newcomer,
      capabilities: controlCapabilities(),
    }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: newcomer.id,
    permission: 'member',
  })
  return await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
}

function rewriteExternalCommitIdentity(commit: Uint8Array, did: string): Uint8Array {
  const decoded = decode(mlsMessageDecoder, commit)
  if (decoded == null || decoded.wireformat !== wireformats.mls_public_message) {
    throw new Error('not a public message')
  }
  const content = decoded.publicMessage.content as unknown as {
    commit: { path: { leafNode: { credential: { identity: Uint8Array } } } }
  }
  const path = content.commit.path
  return encode(mlsMessageEncoder, {
    ...decoded,
    publicMessage: {
      ...decoded.publicMessage,
      content: {
        ...content,
        commit: {
          ...content.commit,
          path: {
            ...path,
            leafNode: {
              ...path.leafNode,
              credential: {
                ...path.leafNode.credential,
                identity: new TextEncoder().encode(JSON.stringify({ id: did })),
              },
            },
          },
        },
      },
    },
  } as never)
}

describe('GroupHandle.readCommitHeader — member commit', () => {
  test('returns the MLS-authenticated committer DID and epoch', async () => {
    const { alice, aliceAfterBob, bobGroup } = await twoMemberGroup()
    const carol = await randomIdentity()
    const carolBundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: carol,
        capabilities: controlCapabilities(),
      }),
    )
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const { commitMessage } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolBundle.publicPackage,
      invite: carolInvite,
    })

    const header = await bobGroup.readCommitHeader(commitMessage)
    expect(header).not.toBeNull()
    expect(header?.committerDID).toBe(alice.id)
    expect(header).toHaveProperty('committerLeafIndex', aliceAfterBob.ownLeafIndex)
    expect(header?.epoch).toBe(bobGroup.epoch)
    expect(header?.external).toBeUndefined()
    expect(bobGroup.findMemberLeafIndex(alice.id)).toBeDefined()
  })

  test('is non-mutating — the handle epoch is unchanged after a read', async () => {
    const { alice, aliceAfterBob, bobGroup } = await twoMemberGroup()
    const carol = await randomIdentity()
    const carolBundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: carol,
        capabilities: controlCapabilities(),
      }),
    )
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const { commitMessage } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolBundle.publicPackage,
      invite: carolInvite,
    })
    const before = bobGroup.epoch
    await bobGroup.readCommitHeader(commitMessage)
    expect(bobGroup.epoch).toBe(before)
  })
})

describe('GroupHandle.readCommitHeader — a commit framed at another epoch', () => {
  test('a commit framed AHEAD reports its epoch, and no committer', async () => {
    const { alice, aliceAfterBob, bobGroup } = await twoMemberGroup()
    const first = await addSomeone(aliceAfterBob, alice)
    const second = await addSomeone(first.newGroup, alice)
    expect(second.newGroup.epoch).toBeGreaterThan(bobGroup.epoch + 1n)

    const header = await bobGroup.readCommitHeader(second.commitMessage)
    expect(header).not.toBeNull()
    expect(header?.epoch).toBe(bobGroup.epoch + 1n)
    expect(header?.committerDID).toBeUndefined()
  })

  test('a commit framed BELOW reports its epoch, and no committer', async () => {
    const { bobGroup, addBobCommit } = await twoMemberGroup()
    expect(bobGroup.epoch).toBeGreaterThan(0n)

    const header = await bobGroup.readCommitHeader(addBobCommit)
    expect(header).not.toBeNull()
    expect(header?.epoch).toBe(0n)
    expect(header?.committerDID).toBeUndefined()
  })
})

describe('GroupHandle.readCommitHeader — external commit and non-commit', () => {
  test('returns the rejoiner as committer for an external commit', async () => {
    const { bob, aliceAfterBob, bobCred } = await twoMemberGroup()
    const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })
    const { commitMessage } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    const header = await aliceAfterBob.readCommitHeader(commitMessage)
    expect(header).not.toBeNull()
    expect(header?.committerDID).toBe(bob.id)
    expect(header?.epoch).toBe(aliceAfterBob.epoch)
    expect(header?.external).toBe(true)
    expect(aliceAfterBob.findMemberLeafIndex(bob.id)).toBeDefined()
  })

  test('reports NO committer for an external commit whose leaf credential was rewritten', async () => {
    const { alice, bob, aliceAfterBob, bobCred } = await twoMemberGroup()
    const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })
    const { commitMessage } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    const forged = rewriteExternalCommitIdentity(commitMessage, alice.id)

    const header = await aliceAfterBob.readCommitHeader(forged)
    expect(header).not.toBeNull()
    expect(header?.epoch).toBe(aliceAfterBob.epoch)
    expect(header?.external).toBe(true)
    expect(header?.committerDID).toBeUndefined()
  })

  test('reports NO committer for an external commit framed at an epoch this handle is not at', async () => {
    const { alice, bob, aliceAfterBob, bobCred } = await twoMemberGroup()
    const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })
    const { commitMessage } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })
    expect((await aliceAfterBob.readCommitHeader(commitMessage))?.committerDID).toBe(bob.id)

    const { newGroup: aliceAhead } = await addSomeone(aliceAfterBob, alice)
    const header = await aliceAhead.readCommitHeader(commitMessage)
    expect(header?.epoch).toBe(aliceAfterBob.epoch)
    expect(header?.external).toBe(true)
    expect(header?.committerDID).toBeUndefined()
  })

  test('returns null for a non-commit frame and for garbage bytes', async () => {
    const { aliceAfterBob, bobGroup } = await twoMemberGroup()
    const appMessage = await aliceAfterBob.encrypt({ plaintext: new TextEncoder().encode('hi') })
    expect(await bobGroup.readCommitHeader(appMessage)).toBeNull()
    expect(await bobGroup.readCommitHeader(new Uint8Array([0xff, 0xff]))).toBeNull()
    expect(await bobGroup.readCommitHeader(new Uint8Array())).toBeNull()
  })

  test('returns null (does not reject) for a truncated commit frame that makes ts-mls decode throw', async () => {
    const { alice, aliceAfterBob, bobGroup } = await twoMemberGroup()
    const carol = await randomIdentity()
    const carolBundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: carol,
        capabilities: controlCapabilities(),
      }),
    )
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const { commitMessage } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolBundle.publicPackage,
      invite: carolInvite,
    })

    const truncated = commitMessage.slice(0, commitMessage.length - 3)

    await expect(bobGroup.readCommitHeader(truncated)).resolves.toBeNull()
  })
})

test('probing an external commit preserves live epoch decryption', async () => {
  const { bob, aliceAfterBob, bobGroup, bobCred } = await twoMemberGroup()
  const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })
  const { commitMessage } = await joinGroupExternal({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    now: Date.now,
    identity: bob,
    groupInfo,
    credential: bobCred,
    resync: true,
  })
  const message = await bobGroup.encrypt({ plaintext: new TextEncoder().encode('after probe') })
  expect((await aliceAfterBob.readCommitHeader(commitMessage))?.committerDID).toBe(bob.id)
  const opened = await aliceAfterBob.decrypt({ message })
  expect(new TextDecoder().decode(opened.payload)).toBe('after probe')
})

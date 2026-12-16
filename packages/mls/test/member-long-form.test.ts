import { createIdentity, randomIdentity } from '@kokuin/token'
import { describe, expect, it } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

async function peer4Identity() {
  return await createIdentity({
    keys: [
      { purpose: 'sig', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X-Wing' },
    ],
    didMethod: 'peer:4',
  })
}

describe('GroupMember.longForm', () => {
  it('reports the leaf long form for a did:peer:4 member', async () => {
    const identity = await peer4Identity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      groupID: 'long-form-peer4',
    })

    const member = group.listMembers()[0]
    expect(member?.id).toBe(identity.id)
    expect(member?.longForm).toBe(identity.longForm)
    expect(member?.longForm).not.toBe(member?.id)
  })

  it('reports `id` as the long form for a did:key member, where the two are the same string', async () => {
    const identity = randomIdentity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      groupID: 'long-form-didkey',
    })

    const member = group.listMembers()[0]
    expect(member?.id).toBe(identity.id)
    expect(member?.longForm).toBe(identity.id)
  })

  it('reports a peer:4 member other than self on the leaf the local device did not write', async () => {
    const alice = await peer4Identity()
    const bob = await peer4Identity()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'long-form-peer',
    })

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKeyBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { welcomeMessage, newGroup: updatedAliceGroup } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
    })

    expect(bobGroup.findMemberLongForm(alice.id)).toBe(alice.longForm)
    expect(updatedAliceGroup.findMemberLongForm(bob.id)).toBe(bob.longForm)

    const longForms = bobGroup.listMembers().map((member) => member.longForm)
    expect(longForms).toContain(alice.longForm)
    expect(longForms).toContain(bob.longForm)
  })
})

describe('GroupHandle.findMemberLongForm', () => {
  it('resolves a did:peer:4 member given their short form', async () => {
    const identity = await peer4Identity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      groupID: 'lookup-short',
    })

    expect(group.findMemberLongForm(identity.id)).toBe(identity.longForm)
  })

  it('resolves the same member given their long form', async () => {
    const identity = await peer4Identity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      groupID: 'lookup-long',
    })

    expect(group.findMemberLongForm(identity.longForm)).toBe(identity.longForm)
  })

  it('resolves a did:key member to their id', async () => {
    const identity = randomIdentity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      groupID: 'lookup-didkey',
    })

    expect(group.findMemberLongForm(identity.id)).toBe(identity.id)
  })

  it('returns undefined for a DID that is not a member', async () => {
    const identity = await peer4Identity()
    const stranger = await peer4Identity()
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity,
      groupID: 'lookup-stranger',
    })

    expect(group.findMemberLongForm(stranger.id)).toBeUndefined()
  })
})

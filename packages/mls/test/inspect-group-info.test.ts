import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  inspectGroupInfo,
  joinGroupExternal,
  processWelcome,
} from '../src/group.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

describe('inspectGroupInfo', () => {
  test('round-trips epoch and treeHash matching the source handle', async () => {
    const alice = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'inspect-rt' }),
    )

    const { groupInfo } = await exportGroupInfo({ group })
    const result = inspectGroupInfo(groupInfo)

    expect(result.epoch).toBe(group.epoch)
    expect(result.treeHash).toEqual(group.treeHash)
    expect(result.treeHash).toBeInstanceOf(Uint8Array)
  })

  test('epoch and treeHash both change when the tree advances', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'inspect-advance',
      }),
    )
    const before = inspectGroupInfo((await exportGroupInfo({ group: aliceGroup })).groupInfo)

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })
    const after = inspectGroupInfo((await exportGroupInfo({ group: aliceAfterBob })).groupInfo)

    expect(after.epoch).toBe(before.epoch + 1n)
    expect(after.treeHash).not.toEqual(before.treeHash)
  })

  test('throws on malformed bytes', () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5])
    expect(() => inspectGroupInfo(garbage)).toThrow()
  })

  test('throws on wrong wireformat (non-GroupInfo MLS message)', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'inspect-wf',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: bobInvite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })

    const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })
    const { commitMessage } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    expect(() => inspectGroupInfo(commitMessage)).toThrow(/expected wireformat mls_group_info/)
  })
})

import { audienceConfirmation } from '@kokuin/capability'
import { now, stringifyToken } from '@kokuin/token'
import {
  decode,
  defaultExtensionTypes,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  protocolVersions,
  wireformats,
} from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
import { asControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  joinGroupExternal,
  processWelcome,
  readMessageEpoch,
  removeMember,
} from '../src/group.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { rejectionReason } from '../src/lifecycle.js'
import * as registryModule from '../src/registry.js'
import type { GroupOptions, Invite } from '../src/types.js'
import { acceptsCredential } from './fixtures/authentication.js'
import {
  bindingTokens,
  fixtureCarriedTokens,
  fixtureOptions,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { denyEffects, revokeChain } from './fixtures/controller-chain.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState } from './fixtures/engine.js'
import { controllerSeed, inception } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  belowGateWelcome,
  controllerID,
  lowLevelExternal,
  lowLevelWelcome,
  pipelineGroup,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

async function membershipRecovery(carriesAdd = true) {
  const epoch = await buildEpoch({ members: 1 })
  const member = epoch.members[0]
  if (member == null) throw new Error('Missing member')
  const { group } = await pipelineGroup({
    controllerLog: { chain: epoch.log.chain, events: carriesAdd ? epoch.log.events : [] },
  })
  const binding: ControllerBinding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    member: { add: member.add, g: epoch.head.gen },
    iat: 100,
  }
  let { author } = await belowGateWelcome({ group, identity: member.identity, binding })
  if (carriesAdd) {
    const child = await agent(61)
    const capability = stringifyToken(
      await member.identity.signAuthorityToken({
        payload: {
          sub: epoch.did,
          aud: child.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: child.writeKey.publicKey }),
          iat: 100,
          exp: 200,
          mbr: { add: member.add, g: epoch.head.gen },
        },
        embedLongForm: true,
      }),
    )
    const source = await belowGateWelcome({
      group: author,
      identity: child,
      binding: {
        id: epoch.did,
        head: fixtureHead(epoch.log.chain),
        capabilityDigest: rememberToken(capability),
      },
    })
    author = source.author
  }
  const { groupInfo } = await exportGroupInfo({ group: author })
  return {
    author,
    params: {
      identity: member.identity,
      groupInfo,
      credential: { id: member.identity.id, groupID: author.groupID },
      controller: { ...binding, iat: 150 },
      ledgerEntries: author.ledgerTokens,
      resync: true as const,
    },
  }
}

test('external rejoin folds the bootstrap ledger once for both trees', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150000)
  try {
    const f = await membershipRecovery()
    const fold = vi.spyOn(registryModule, 'foldControl')
    try {
      await joinGroupExternal({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        ...f.params,
        beforeBinding: async ({ source, pending }) => {
          expect(fold.mock.calls.filter(([params]) => params.entries.length > 0)).toHaveLength(1)
          expect(source.ledgerTokens).toEqual(f.params.ledgerEntries)
          expect(pending.ledgerTokens).toEqual(f.params.ledgerEntries)
          expect(pending.sendAdmission()).toMatchObject({ admissible: true })
        },
      })
      expect(fold.mock.calls.filter(([params]) => params.entries.length > 0)).toHaveLength(1)
    } finally {
      fold.mockRestore()
    }
  } finally {
    clock.mockRestore()
  }
})

test('external rejoin judges an mbr source tree after the ledger bootstrap', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150000)
  try {
    const f = await membershipRecovery()
    let bootstrapped = false
    const { group, commitMessage } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      ...f.params,
      beforeBinding: async ({ pending, source }) => {
        expect(source.ledgerTokens).toEqual(f.params.ledgerEntries)
        expect(pending.ledgerTokens).toEqual(f.params.ledgerEntries)
        bootstrapped = true
      },
    })
    expect(bootstrapped).toBe(true)
    expect(group.sendAdmission()).toMatchObject({ admissible: true })
    await f.author.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
    expect(f.author.epoch).toBe(group.epoch)
  } finally {
    clock.mockRestore()
  }
})

test('external rejoin whose membership binding the reply ledger cannot support is refused', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150000)
  try {
    const f = await membershipRecovery(false)
    let bootstrapped = false
    const error: unknown = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      ...f.params,
      beforeBinding: async () => {
        bootstrapped = true
      },
    }).catch((error: unknown) => error)
    expect(error).toMatchObject({ name: 'LeafBindingError', detail: 'member-unavailable' })
    expect(rejectionReason(error)).toBe('binding')
    expect(bootstrapped).toBe(true)
  } finally {
    clock.mockRestore()
  }
})

describe('external rejoin codec round-trip', () => {
  test('mlsMessage(GroupInfo) encode → decode preserves version + wireformat', async () => {
    const alice = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'codec-rt-group',
      }),
    )

    const { groupInfo } = await exportGroupInfo({ group })
    expect(groupInfo).toBeInstanceOf(Uint8Array)

    const decoded = decode(mlsMessageDecoder, groupInfo)
    expect(decoded).toBeDefined()
    if (decoded == null) throw new Error('unreachable')
    expect(decoded.version).toBe(protocolVersions.mls10)
    expect(decoded.wireformat).toBe(wireformats.mls_group_info)

    if (decoded.wireformat !== wireformats.mls_group_info) throw new Error('unreachable')
    const extensionTypesPresent = decoded.groupInfo.extensions.map((ext) => ext.extensionType)
    expect(extensionTypesPresent).toContain(defaultExtensionTypes.external_pub)
    expect(extensionTypesPresent).toContain(defaultExtensionTypes.ratchet_tree)

    const reencoded = encode(mlsMessageEncoder, decoded)
    expect(reencoded.length).toBe(groupInfo.length)
    expect(reencoded).toEqual(groupInfo)
  })
})

describe('joinGroupExternal — stale device recovery', () => {
  test('B falls behind, rejoins externally, resumes round-trip messaging', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'stale-rejoin-group',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup, credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
    })
    expect(bobGroup.epoch).toBe(1n)

    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const { newGroup: aliceAfterCarol } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    const carolLeaf = aliceAfterCarol.findMemberLeafIndex(carol.id)
    expect(carolLeaf).toBeDefined()
    const { newGroup: aliceAdvanced } = await removeMember({
      identity: identityForGroup(aliceAfterCarol),
      group: aliceAfterCarol,
      leafIndex: carolLeaf as number,
    })
    expect(aliceAdvanced.epoch).toBe(3n)
    expect(bobGroup.epoch).toBe(1n)

    const staleMsg = await aliceAdvanced.encrypt({ plaintext: new TextEncoder().encode('locked') })
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(staleMsg),
        message: staleMsg,
      }),
    ).rejects.toThrow()

    const { groupInfo } = await exportGroupInfo({ group: aliceAdvanced })
    const { commitMessage, group: bobRejoined } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })
    expect(commitMessage).toBeInstanceOf(Uint8Array)
    expect(bobRejoined.epoch).toBe(aliceAdvanced.epoch + 1n)

    expect(readMessageEpoch(commitMessage)).toBe(aliceAdvanced.epoch)
    expect(readMessageEpoch(commitMessage)).toBe(bobRejoined.epoch - 1n)

    const decodedRejoin = decode(mlsMessageDecoder, commitMessage)
    if (decodedRejoin?.wireformat !== wireformats.mls_public_message) {
      throw new Error('failed to decode rejoin commit')
    }
    await aliceAdvanced.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, decodedRejoin)),
      message: encode(mlsMessageEncoder, decodedRejoin),
    })
    expect(aliceAdvanced.epoch).toBe(bobRejoined.epoch)

    const msgAB = await aliceAdvanced.encrypt({
      plaintext: new TextEncoder().encode('welcome back'),
    })
    const got = await bobRejoined.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(msgAB),
      message: msgAB,
    })
    expect(new TextDecoder().decode(got as Uint8Array)).toBe('welcome back')

    const msgBA = await bobRejoined.encrypt({ plaintext: new TextEncoder().encode('thanks') })
    const gotBA = await aliceAdvanced.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(msgBA),
      message: msgBA,
    })
    expect(new TextDecoder().decode(gotBA as Uint8Array)).toBe('thanks')

    const bobLeafIndex = aliceAdvanced.findMemberLeafIndex(bob.id)
    expect(bobLeafIndex).toBeDefined()
    const bobLeafCount = engineState(aliceAdvanced).ratchetTree.filter((node) => {
      if (node == null || node.nodeType !== nodeTypes.leaf) return false
      if (!('identity' in node.leaf.credential)) return false
      const text = new TextDecoder().decode(node.leaf.credential.identity)
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>
        return parsed.id === bob.id
      } catch {
        return text === bob.id
      }
    }).length
    expect(bobLeafCount).toBe(1)
  })

  test('a member rejoins a group that uses a non-default GroupContext extension', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()

    const customExtensionType = 0xf200
    const customExtension = {
      type: customExtensionType,
      data: new TextEncoder().encode('genesis-anchor'),
    }
    const base = controlCapabilities()
    const extensionAwareCapabilities = {
      ...base,
      extensions: [...base.extensions, customExtensionType],
    }

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'ext-rejoin-group',
        extensions: [customExtension],
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: bob,
        capabilities: extensionAwareCapabilities,
      }),
    )
    const { welcomeMessage: bobWelcome, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup, credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
    })
    expect(bobGroup.epoch).toBe(1n)

    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: carol,
        capabilities: extensionAwareCapabilities,
      }),
    )
    const { newGroup: aliceAfterCarol } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    const carolLeaf = aliceAfterCarol.findMemberLeafIndex(carol.id)
    expect(carolLeaf).toBeDefined()
    const { newGroup: aliceAdvanced } = await removeMember({
      identity: identityForGroup(aliceAfterCarol),
      group: aliceAfterCarol,
      leafIndex: carolLeaf as number,
    })
    expect(bobGroup.epoch).toBe(1n)

    const { groupInfo } = await exportGroupInfo({ group: aliceAdvanced })
    const { commitMessage, group: bobRejoined } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })
    expect(bobRejoined.epoch).toBe(aliceAdvanced.epoch + 1n)

    const decodedRejoin = decode(mlsMessageDecoder, commitMessage)
    if (decodedRejoin?.wireformat !== wireformats.mls_public_message) {
      throw new Error('failed to decode rejoin commit')
    }
    await aliceAdvanced.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, decodedRejoin)),
      message: encode(mlsMessageEncoder, decodedRejoin),
    })
    const message = await aliceAdvanced.encrypt({
      plaintext: new TextEncoder().encode('back with ext'),
    })
    const got = await bobRejoined.processMessage({ message })
    expect(new TextDecoder().decode(got as Uint8Array)).toBe('back with ext')
  })

  test('rejects when identity.id does not match credential.id (resync guard)', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'mismatch-guard-group',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { newGroup: aliceAfterBob, welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })
    const { credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })
    const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })

    const eve = await randomIdentity()
    await expect(
      joinGroupExternal({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: eve,
        groupInfo,
        credential: bobCred,
        resync: true,
      }),
    ).rejects.toThrow(/identity\.id.*must match credential\.id/)
  })

  test('a member an admin actually removed cannot resync back in', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'evicted-resync-group',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { newGroup: aliceAfterBob, welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })
    const { credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })
    expect(bobCred.id).toBe(bob.id)

    const bobLeaf = aliceAfterBob.findMemberLeafIndex(bob.id)
    expect(bobLeaf).toBeDefined()
    const { newGroup: aliceAfterRemove } = await removeMember({
      identity: identityForGroup(aliceAfterBob),
      group: aliceAfterBob,
      leafIndex: bobLeaf as number,
    })

    const { groupInfo } = await exportGroupInfo({ group: aliceAfterRemove })

    await expect(
      joinGroupExternal({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: bob,
        groupInfo,
        credential: bobCred,
        resync: true,
      }),
    ).rejects.toThrow(/External join with resync: no prior leaf matching the new KeyPackage/)
  })

  test('peer4 identity can rejoin via groupInfo + resync', async () => {
    const alice = await createFixtureIdentity({})
    const bob = await createFixtureIdentity({})

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'g-rejoin-peer4',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { newGroup: aliceAfterBob, welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })
    const { credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })

    const { groupInfo } = await exportGroupInfo({ group: aliceAfterBob })

    const bobSigKey = bob.keys.find((k) => k.purpose === 'write')
    if (bobSigKey == null) throw new Error('bob has no sig key')
    const bobRedux = await createFixtureIdentity({ writeSeed: bobSigKey.privateKey })
    expect(bobRedux.id).toBe(bob.id)

    const { group: rejoined, commitMessage } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bobRedux,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    expect(rejoined.groupID).toBe('g-rejoin-peer4')
    expect(rejoined.epoch).toBe(aliceAfterBob.epoch + 1n)
    expect(commitMessage.byteLength).toBeGreaterThan(0)
  })

  test('third online member processes external rejoin and converges', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'trio-group',
      }),
    )

    const tokens = new Map<string, string>()
    const memberOptions: GroupOptions = {
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => tokens.get(id)).filter((token): token is string => token != null),
    }
    const publish = (invite: Invite) => {
      for (const token of invite.ledgerEntries) {
        tokens.set(ledgerEntryDigest(token), token)
      }
    }

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publish(bobInvite)
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: aliceA } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup, credential: bobCred } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
      options: memberOptions,
    })

    const { invite: carolInvite } = await createInvite({
      group: aliceA,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(carolInvite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const {
      commitMessage: addCarolCommit,
      welcomeMessage: carolWelcome,
      newGroup: aliceB,
    } = await commitInvite({
      identity: identityForGroup(aliceA),
      now: Date.now,
      group: aliceA,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(addCarolCommit),
      message: addCarolCommit,
    })
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite: carolInvite,
      welcome: carolWelcome,
      keyPackageBundle: carolKP,
      options: memberOptions,
    })
    expect(aliceB.epoch).toBe(2n)
    expect(bobGroup.epoch).toBe(2n)
    expect(carolGroup.epoch).toBe(2n)

    const dave = await randomIdentity()
    const { invite: daveInvite } = await createInvite({
      group: aliceB,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    publish(daveInvite)
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const { commitMessage: addDave, newGroup: aliceC } = await commitInvite({
      identity: identityForGroup(aliceB),
      now: Date.now,
      group: aliceB,
      keyPackage: daveKP.publicPackage,
      invite: daveInvite,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(addDave),
      message: addDave,
    })

    const daveLeaf = aliceC.findMemberLeafIndex(dave.id)
    const { commitMessage: rmDave, newGroup: aliceD } = await removeMember({
      identity: identityForGroup(aliceC),
      group: aliceC,
      leafIndex: daveLeaf as number,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(rmDave),
      message: rmDave,
    })
    expect(aliceD.epoch).toBe(4n)
    expect(carolGroup.epoch).toBe(4n)
    expect(bobGroup.epoch).toBe(2n)

    const { groupInfo } = await exportGroupInfo({ group: aliceD })
    const { commitMessage: rejoinCommit, group: bobRejoined } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    const decodedRejoin = decode(mlsMessageDecoder, rejoinCommit)
    if (decodedRejoin?.wireformat !== wireformats.mls_public_message) {
      throw new Error('failed to decode rejoin commit')
    }
    await aliceD.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, decodedRejoin)),
      message: encode(mlsMessageEncoder, decodedRejoin),
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, decodedRejoin)),
      message: encode(mlsMessageEncoder, decodedRejoin),
    })
    expect(aliceD.epoch).toBe(bobRejoined.epoch)
    expect(carolGroup.epoch).toBe(bobRejoined.epoch)

    const message = await carolGroup.encrypt({ plaintext: new TextEncoder().encode('hi all') })
    const aliceGot = await aliceD.processMessage({ message })
    const bobGot = await bobRejoined.processMessage({ message })
    expect(new TextDecoder().decode(aliceGot as Uint8Array)).toBe('hi all')
    expect(new TextDecoder().decode(bobGot as Uint8Array)).toBe('hi all')
  })
})

describe('public API', () => {
  test('external rejoin symbols are exported from package root', async () => {
    const mod = await import('../src/index.js')
    expect(typeof mod.exportGroupInfo).toBe('function')
    expect(typeof mod.joinGroupExternal).toBe('function')
  })
})

test('public external join requires a bound replacement and survivors refuse a floating one', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150000)
  try {
    const { group } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
    })
    const { groupInfo } = await exportGroupInfo({ group: author })
    await expect(
      joinGroupExternal({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: bob,
        groupInfo,
        credential: joined.credential,
        resync: true,
      }),
    ).rejects.toMatchObject({ detail: 'floating-refused' })
    await expect(
      author.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(await lowLevelExternal({ group: author, identity: bob })),
        message: await lowLevelExternal({ group: author, identity: bob }),
      }),
    ).rejects.toThrow()
    const result = await joinGroupExternal({
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: bindingTokens(await timedBinding({ identity: bob, iat: 150, exp: 250 })),
      },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: joined.credential,
      controller: await timedBinding({ identity: bob, iat: 150, exp: 250 }),
      resync: true,
    })
    expect(result.group.bindingOfDID(bob.id)?.controller).toBe(controllerID)
    await author.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
    })
    expect(author.epoch).toBe(result.group.epoch)
    expect(now()).toBe(150)
  } finally {
    clock.mockRestore()
  }
})

test('an external join authentication context follows the returned handle ledger', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150000)
  try {
    const { group, identity } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
    })
    const { groupInfo } = await exportGroupInfo({ group: author })
    const result = await joinGroupExternal({
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: bindingTokens(await timedBinding({ identity: bob, iat: 150, exp: 250 })),
      },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: joined.credential,
      controller: await timedBinding({ identity: bob, iat: 150, exp: 250 }),
      resync: true,
    })
    const revoke = await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject: bob.id,
    })
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: 'kumiai.device',
        groupID: group.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects([inception, revoke], bob.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([inception, revoke]),
          revoked: [{ did: bob.id }],
        },
      },
    })
    await result.group.applyLedgerEntries([token])
    const own = engineState(result.group).ratchetTree[result.group.ownLeafIndex * 2]
    if (own?.nodeType !== nodeTypes.leaf) throw new Error('Missing own leaf')
    expect(result.group.currentDenySet().has(bob.id)).toBe(true)
    await expect(
      acceptsCredential(engineContext(result.group).authService, {
        credential: own.leaf.credential,
        signaturePublicKey: own.leaf.signaturePublicKey,
      }),
    ).resolves.toBe(false)
  } finally {
    clock.mockRestore()
  }
})

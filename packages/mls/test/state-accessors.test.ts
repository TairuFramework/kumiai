import { createProposal, defaultProposalTypes } from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { LeafLapsedError } from '../src/errors.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState, restoreFromState } from './fixtures/engine.js'
import { pipelineGroup } from './fixtures/lifecycle-pipeline.js'
import { groupAtFloor } from './fixtures/lifecycle-scenario.js'

const utf8 = new TextEncoder()

async function twoMemberGroup(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const added = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup }
}

test("own leaf index is the member's leaf", async () => {
  const { aliceGroup: alice, bobGroup: bob } = await twoMemberGroup('accessor-leaves')
  expect(alice.ownLeafIndex).toBe(0)
  expect(bob.ownLeafIndex).toBe(1)
  expect(alice.ownLeafIndex).toBe(engineState(alice).privatePath.leafIndex)
  expect(bob.ownLeafIndex).toBe(engineState(bob).privatePath.leafIndex)
})

test('sender generation counts application frames sent', async () => {
  const { aliceGroup: alice, bobGroup: bob } = await twoMemberGroup('accessor-sender')
  expect(bob.senderGeneration()).toBe(0)
  expect(bob.senderGeneration()).toBe(
    engineState(bob).secretTree.leafNodes[2]?.application.generation ?? 0,
  )
  await alice.encrypt({ plaintext: utf8.encode('m0') })
  await alice.encrypt({ plaintext: utf8.encode('m1') })
  expect(alice.senderGeneration()).toBe(2)
  expect(alice.senderGeneration()).toBe(
    engineState(alice).secretTree.leafNodes[0]?.application.generation,
  )
  await bob.encrypt({ plaintext: utf8.encode('reply') })
  expect(bob.senderGeneration()).toBe(1)
  expect(bob.senderGeneration()).toBe(
    engineState(bob).secretTree.leafNodes[2]?.application.generation,
  )
})

test('receive generations are keyed by node index', async () => {
  const { aliceGroup: alice, bobGroup: bob } = await twoMemberGroup('accessor-receive')
  const m0 = await alice.encrypt({ plaintext: utf8.encode('m0') })
  const m1 = await alice.encrypt({ plaintext: utf8.encode('m1') })
  await bob.decrypt({ message: m0 })
  await bob.decrypt({ message: m1 })
  const reply = await bob.encrypt({ plaintext: utf8.encode('reply') })
  await alice.decrypt({ message: reply })
  expect(bob.receiveGenerations()).toEqual(
    new Map([
      [0, 2],
      [2, 1],
    ]),
  )
  expect(alice.receiveGenerations()).toEqual(
    new Map([
      [0, 2],
      [2, 1],
    ]),
  )
  for (const group of [alice, bob]) {
    for (const [node, generation] of group.receiveGenerations()) {
      expect(generation).toBe(engineState(group).secretTree.leafNodes[node]?.application.generation)
    }
  }
})

test('a skipped frame leaves its generation unused', async () => {
  const { aliceGroup: alice, bobGroup: bob } = await twoMemberGroup('accessor-skipped')
  await alice.encrypt({ plaintext: utf8.encode('m0') })
  const m1 = await alice.encrypt({ plaintext: utf8.encode('m1') })
  await bob.decrypt({ message: m1 })
  expect(bob.receiveUnusedGenerations()).toEqual(new Map([[0, new Set([0])]]))
  expect(bob.receiveUnusedGenerations().get(0)).toEqual(
    new Set(
      Object.keys(
        engineState(bob).secretTree.leafNodes[0]?.application.unusedGenerations ?? {},
      ).map(Number),
    ),
  )
  await bob.encrypt({ plaintext: utf8.encode('b0') })
  const b1 = await bob.encrypt({ plaintext: utf8.encode('b1') })
  await alice.decrypt({ message: b1 })
  expect(alice.receiveUnusedGenerations()).toEqual(
    new Map([
      [0, new Set()],
      [2, new Set([0])],
    ]),
  )
  expect(alice.receiveUnusedGenerations().get(2)).toEqual(
    new Set(
      Object.keys(
        engineState(alice).secretTree.leafNodes[2]?.application.unusedGenerations ?? {},
      ).map(Number),
    ),
  )
})

test('a member that never sent has no own receive entry', async () => {
  const { bobGroup: bob } = await twoMemberGroup('accessor-fresh')
  expect(engineState(bob).secretTree.leafNodes[2]).toBeUndefined()
  expect(bob.receiveGenerations().has(2)).toBe(false)
  expect(bob.receiveUnusedGenerations().has(2)).toBe(false)
  expect(bob.senderGeneration()).toBe(0)
  expect(bob.receiveGenerations()).toEqual(new Map())
  expect(bob.receiveUnusedGenerations()).toEqual(new Map())
})

test('returned maps are copies', async () => {
  const { aliceGroup: alice, bobGroup: bob } = await twoMemberGroup('accessor-copies')
  await alice.encrypt({ plaintext: utf8.encode('m0') })
  await bob.decrypt({ message: await alice.encrypt({ plaintext: utf8.encode('m1') }) })
  const generations = bob.receiveGenerations()
  const unused = bob.receiveUnusedGenerations()
  generations.set(0, 99)
  generations.set(99, 99)
  unused.get(0)?.clear()
  unused.get(0)?.add(99)
  unused.set(99, new Set([99]))
  expect(bob.receiveGenerations()).toEqual(new Map([[0, 2]]))
  expect(bob.receiveUnusedGenerations()).toEqual(new Map([[0, new Set([0])]]))
  expect(engineState(bob).secretTree.leafNodes[0]?.application.generation).toBe(2)
  expect(
    Object.keys(engineState(bob).secretTree.leafNodes[0]?.application.unusedGenerations ?? {}),
  ).toEqual(['0'])
})

test('a pending proposal blocks sender advance', async () => {
  const { bobGroup: bob } = await twoMemberGroup('accessor-pending')
  const { newState } = await createProposal({
    context: engineContext(bob),
    state: engineState(bob),
    proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
  })
  const proposed = await restoreFromState({
    state: newState,
    credential: bob.credential,
    ledgerEntries: bob.ledgerTokens,
  })
  expect(engineState(proposed).groupActiveState.kind).toBe('active')
  expect(Object.keys(engineState(proposed).unappliedProposals)).toHaveLength(1)
  expect(proposed.canAdvanceSender).toBe(false)
})

test('an active member can advance its sender', async () => {
  const { aliceGroup: alice } = await twoMemberGroup('accessor-active')
  expect(engineState(alice).groupActiveState.kind).toBe('active')
  expect(Object.keys(engineState(alice).unappliedProposals)).toHaveLength(0)
  expect(alice.canAdvanceSender).toBe(true)
})

test('a removed member cannot advance its sender', async () => {
  const { aliceGroup: alice, bobGroup: bob } = await twoMemberGroup('accessor-removed')
  const removed = await removeMember({
    identity: identityForGroup(alice),
    group: alice,
    leafIndex: 1,
  })
  await bob.processMessage({ message: removed.commitMessage })
  expect(engineState(bob).groupActiveState.kind).toBe('removedFromGroup')
  expect(Object.keys(engineState(bob).unappliedProposals)).toHaveLength(0)
  expect(bob.canAdvanceSender).toBe(false)
})

test('a lapsed leaf still reports it can advance its sender', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const { group, identity } = await pipelineGroup()
    const lapsed = await groupAtFloor({ group, identity, timeFloor: 201 })
    expect(lapsed.canAdvanceSender).toBe(true)
    await expect(lapsed.advanceSenderGeneration({ target: 1 })).rejects.toBeInstanceOf(
      LeafLapsedError,
    )
  } finally {
    clock.mockRestore()
  }
})

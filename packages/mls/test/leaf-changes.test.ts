import { createRemove, epochHeads } from '@kokuin/controller'
import { nodeTypes, unsafeTestingAuthenticationService } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { createEngineCommit, type EngineProposal, removeProposal } from '../src/engine/commit.js'
import { type LeafChanges, leafTransition } from '../src/engine/leaf-changes.js'
import { nativeContext, nativeState } from '../src/engine/native-state.js'
import { decodeFrame, processFrame } from '../src/engine/receive.js'
import { commitWithEntries } from '../src/group-commit.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import { revokeDevice } from '../src/group-device.js'
import {
  deriveGroup,
  engineContextFor,
  engineStateFor,
  type GroupHandle,
} from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import { commitSelfRemovals, renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { removeMember } from '../src/group-membership.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { joinGroupExternal } from '../src/group-welcome.js'
import { signLedgerEntry } from '../src/ledger.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import { fixtureCarriedTokens } from './fixtures/capability-tokens.js'
import { buildEpoch, type EpochMember } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { delegatedMember } from './fixtures/delegated-member.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { publishTokens, twoDeviceProfileGroup } from './fixtures/device-harness.js'
import { belowGateWelcome, lowLevelExternal, pipelineGroup } from './fixtures/lifecycle-pipeline.js'
import {
  addTestMember,
  commitEmpty,
  publishTestEntries,
  resolveTestEntries,
  testTrio,
} from './fixtures/tunnel-group.js'

afterEach(() => vi.useRealTimers())

const NONE: LeafChanges = { removed: [], added: [], rejoined: [], rekeyed: [] }

type ExpectTransitionParams = {
  handles: Array<GroupHandle>
  fromEpoch: bigint
  changes: Partial<LeafChanges>
}

function expectTransition({ handles, fromEpoch, changes }: ExpectTransitionParams): void {
  const [first] = handles
  for (const handle of handles) {
    expect(handle.lastTransition).toMatchObject({
      groupID: handle.groupID,
      fromEpoch,
      toEpoch: fromEpoch + 1n,
      changes: { ...NONE, ...changes },
    })
    expect(handle.lastTransition).toEqual(first?.lastTransition)
  }
}

function leafOf(group: GroupHandle, member: GroupHandle): number {
  const index = group.findMemberLeafIndex(member.credential.id)
  if (index == null) throw new Error('Missing member')
  return index
}

test('an add names the new leaf, and the joiner has no record', async () => {
  const { alice, bob, carol } = await testTrio()
  expect(carol.lastTransition).toBeNull()
  expectTransition({ handles: [alice, bob], fromEpoch: alice.epoch - 1n, changes: { added: [2] } })
})

test('a remove names the leaf for the author and every member', async () => {
  const { alice, bob, carol } = await testTrio()
  const fromEpoch = alice.epoch
  const { newGroup, commitMessage } = await removeMember({
    group: alice,
    identity: identityForGroup(alice),
    leafIndex: leafOf(alice, bob),
  })
  await carol.processMessage({ message: commitMessage })
  await bob.processMessage({ message: commitMessage })
  expectTransition({ handles: [newGroup, carol], fromEpoch, changes: { removed: [1] } })
  expect(bob.lastTransition).toMatchObject({ fromEpoch, changes: { removed: [1] } })
  const refilled = await addTestMember({
    author: newGroup,
    others: [carol],
    member: { identity: await randomIdentity() },
  })
  expectTransition({
    handles: [refilled.newGroup, carol],
    fromEpoch: fromEpoch + 1n,
    changes: { added: [1] },
  })
})

test('an index removed and filled in one commit is in both lists', async () => {
  const { alice, bob, carol } = await testTrio()
  const fromEpoch = alice.epoch
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
  })
  const result = await commitWithEntries({
    identity: identityForGroup(alice),
    group: alice,
    proposals: [
      { kind: 'add', keyPackage: bundle.publicPackage },
      removeProposal(leafOf(alice, bob)),
    ],
    enacted: [],
    requireAdmin: true,
    ratchetTreeExtension: true,
    now: Date.now,
  })
  const newGroup = await deriveGroup({
    group: alice,
    state: result.state,
    capabilityTokens: result.capabilityTokens,
  })
  expect(newGroup.lastTransition).toMatchObject({
    fromEpoch,
    changes: { ...NONE, removed: [1], added: [1] },
  })
  expect(leafOf(newGroup, carol)).toBe(2)
})

test('several adds and removes in one commit fill the first free indices', async () => {
  const { alice, bob, carol } = await testTrio()
  const joined = await addTestMember({
    author: alice,
    others: [bob, carol],
    member: { identity: await randomIdentity() },
  })
  const { newGroup: author, joined: dave } = joined
  const fromEpoch = author.epoch
  const identity = identityForGroup(author)
  const proposals: Array<EngineProposal> = []
  const enacted: Array<string> = []
  for (let count = 0; count < 3; count++) {
    const member = await randomIdentity()
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: member,
    })
    enacted.push(
      await signLedgerEntry({
        identity,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: author.groupID,
          subject: member.id,
          value: 'member',
        },
      }),
    )
    proposals.push({ kind: 'add', keyPackage: bundle.publicPackage })
  }
  proposals.push(removeProposal(leafOf(author, carol)), removeProposal(leafOf(author, bob)))
  const result = await commitWithEntries({
    identity,
    group: author,
    proposals,
    enacted,
    requireAdmin: true,
    ratchetTreeExtension: true,
    now: Date.now,
  })
  const newGroup = await deriveGroup({
    group: author,
    state: result.state,
    capabilityTokens: result.capabilityTokens,
  })
  publishTestEntries(enacted)
  await dave.processMessage({
    message: result.commit,
    resolveCarriedTokens: async () => result.carriedTokens,
  })
  expectTransition({
    handles: [newGroup, dave],
    fromEpoch,
    changes: { removed: [1, 2], added: [1, 2, 4] },
  })
})

test('a commit of a pending self-removal gives equal lists', async () => {
  const { alice, bob, carol } = await testTrio()
  const fromEpoch = alice.epoch
  const { frame } = await carol.proposeSelfRemoval({ persist: () => {} })
  for (const member of [alice, bob]) await member.processMessage({ message: frame })
  const committed = await commitSelfRemovals({ group: alice, identity: identityForGroup(alice) })
  if (committed == null) throw new Error('Missing commit')
  await bob.processMessage({
    message: committed.commitMessage,
    resolveCarriedTokens: async () => committed.carriedTokens,
  })
  expectTransition({
    handles: [committed.newGroup, bob],
    fromEpoch,
    changes: { removed: [2] },
  })
})

test('an external join that removes no old leaf is only a rejoin', async () => {
  const { alice, bob } = await testTrio()
  const message = await lowLevelExternal({
    group: alice,
    identity: await randomIdentity(),
    resync: false,
  })
  const frame = decodeFrame(message)
  if (frame == null) throw new Error('Missing frame')
  const transitions = []
  for (const member of [alice, bob]) {
    const before = engineStateFor(member)
    const { newState } = await processFrame({
      state: before,
      context: engineContextFor(member),
      frame,
      prejudge: async () => {},
    })
    transitions.push(leafTransition({ groupID: member.groupID, before, after: newState }))
    await expect(member.processMessage({ message })).rejects.toThrow('rejected')
  }
  const [first, second] = transitions
  expect(first?.changes).toEqual({ ...NONE, rejoined: [3] })
  expect(second).toEqual(first)
})

test('device commits under a bound controller give equal lists', async () => {
  const setup = await twoDeviceProfileGroup()
  const { managerGroup, managerIdentity, creatorGroup, targetDeviceID, capability } = setup
  const target = managerGroup.findMemberLeafIndex(targetDeviceID)
  if (target == null) throw new Error('Missing device')
  const fromEpoch = managerGroup.epoch
  expectTransition({
    handles: [managerGroup, creatorGroup],
    fromEpoch: fromEpoch - 1n,
    changes: { added: [target] },
  })
  const { newGroup, commitMessage, carriedTokens } = await revokeDevice({
    group: managerGroup,
    identity: managerIdentity,
    device: targetDeviceID,
    capability,
  })
  publishTokens(setup.tokens, newGroup)
  await creatorGroup.processMessage({
    message: commitMessage,
    resolveCarriedTokens: async () => carriedTokens,
  })
  expectTransition({
    handles: [newGroup, creatorGroup],
    fromEpoch,
    changes: { removed: [target] },
  })
})

test('a removal proved by the controller of the group gives equal lists', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  const controller = await buildEpoch({ members: 2 })
  const [kept, dropped] = controller.members
  if (kept == null || dropped == null) throw new Error('Missing members')
  const { group, tokens } = await pipelineGroup({ controllerLog: controller.log })
  const bindingOf = (member: EpochMember) => ({
    id: controller.did,
    head: fixtureHead(controller.log.chain),
    member: { add: member.add, g: controller.head.gen },
    iat: 100,
  })
  const first = await belowGateWelcome({
    group,
    identity: kept.identity,
    binding: bindingOf(kept),
  })
  const second = await belowGateWelcome({
    group: first.author,
    identity: dropped.identity,
    binding: bindingOf(dropped),
  })
  await first.joined.processMessage({
    message: second.message,
    resolveCarriedTokens: async () => fixtureCarriedTokens(second.message),
  })
  const removal = await createRemove({
    did: controller.did,
    head: controller.head,
    parents: await epochHeads({ did: controller.did, log: controller.log }),
    signer: controller.root,
    add: dropped.add,
  })
  const fromEpoch = second.author.epoch
  const removed = await revokeWithProof({
    identity: identityForGroup(second.author),
    group: second.author,
    log: { chain: controller.log.chain, events: [...controller.log.events, removal] },
    remove: [{ did: dropped.did, add: dropped.add }],
  })
  if (removed.status !== 'built') throw new Error('Missing removal')
  const { newGroup, commitMessage, carriedTokens } = removed.result
  publishTokens(tokens, newGroup)
  await first.joined.processMessage({
    message: commitMessage,
    resolveCarriedTokens: async () => carriedTokens,
  })
  expectTransition({
    handles: [newGroup, first.joined],
    fromEpoch,
    changes: { removed: [2] },
  })
})

test('a commit that only renews encryption keys changes no leaf', async () => {
  const { alice, bob, carol } = await testTrio()
  const fromEpoch = alice.epoch
  const { newGroup, commitMessage } = await commitEmpty(alice)
  for (const member of [bob, carol]) await member.processMessage({ message: commitMessage })
  expectTransition({ handles: [newGroup, bob, carol], fromEpoch, changes: {} })
})

test('records cannot be changed, and clones keep them', async () => {
  const { alice } = await testTrio()
  const { lastTransition } = alice
  if (lastTransition == null) throw new Error('Missing record')
  expect(Object.isFrozen(lastTransition)).toBe(true)
  expect(Object.isFrozen(lastTransition.changes)).toBe(true)
  for (const list of Object.values(lastTransition.changes)) expect(Object.isFrozen(list)).toBe(true)
  expect(alice.clone().lastTransition).toEqual(lastTransition)
})

test('a restored handle has no record', async () => {
  const { alice } = await testTrio()
  const restored = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: serializeGroupState(alice),
  })
  expect(restored.epoch).toBe(alice.epoch)
  expect(restored.lastTransition).toBeNull()
})

test('a failed save and a refused commit keep the old record', async () => {
  const { alice, bob } = await testTrio()
  const before = bob.lastTransition
  const { commitMessage } = await commitEmpty(alice)
  const persist = () => {
    expect(bob.lastTransition).not.toEqual(before)
    throw new Error('No save')
  }
  await expect(bob.processMessage({ message: commitMessage, persist })).rejects.toThrow('No save')
  expect(bob.lastTransition).toBe(before)
  const changed = commitMessage.with(-1, (commitMessage.at(-1) ?? 0) ^ 1)
  await expect(bob.processMessage({ message: changed })).rejects.toThrow()
  expect(bob.lastTransition).toBe(before)
  await bob.processMessage({ message: commitMessage })
  expect(bob.lastTransition).not.toEqual(before)
})

test('a message without a commit keeps the record', async () => {
  const { alice, carol } = await testTrio()
  const before = alice.lastTransition
  const message = await carol.encrypt({ plaintext: new Uint8Array([1]) })
  await alice.processMessage({ message })
  expect(alice.lastTransition).toBe(before)
  const { frame } = await carol.proposeSelfRemoval({ persist: () => {} })
  await alice.processMessage({ message: frame })
  expect(alice.pendingProposals()).toHaveLength(1)
  expect(alice.lastTransition).toBe(before)
  const fromEpoch = alice.epoch
  const committed = await commitSelfRemovals({ group: alice, identity: identityForGroup(alice) })
  if (committed == null) throw new Error('Missing commit')
  expectTransition({
    handles: [committed.newGroup],
    fromEpoch,
    changes: { removed: [2] },
  })
})

test('a renewal that keeps the signature key changes no leaf', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  const { group } = await pipelineGroup()
  const { newGroup: alice, joined: bob } = await addTestMember({
    author: group,
    member: await delegatedMember(),
  })
  const fromEpoch = bob.epoch
  const renewal = await delegatedMember(61, 140)
  const result = await renewLeaf({
    identity: identityForGroup(bob),
    now: Date.now,
    group: bob,
    binding: renewal.binding,
    capabilityTokens: renewal.capabilityTokens,
  })
  await alice.processMessage({
    message: result.commitMessage,
    resolveCarriedTokens: async () => result.carriedTokens,
  })
  expectTransition({ handles: [result.newGroup, alice], fromEpoch, changes: {} })
})

test('an external rejoin with the same key at the same index is a rejoin', async () => {
  const { alice, bob, carol } = await testTrio()
  const fromEpoch = alice.epoch
  const before = alice.members().leaf(1)?.signaturePublicKey
  const { groupInfo } = await exportGroupInfo({ group: alice })
  const { group: rejoined, commitMessage } = await joinGroupExternal({
    now: Date.now,
    identity: identityForGroup(bob),
    groupInfo,
    credential: bob.credential,
    ledgerEntries: alice.ledgerTokens,
    resync: true,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: resolveTestEntries,
    },
  })
  expect(rejoined.lastTransition).toBeNull()
  for (const member of [alice, carol])
    await member.processMessage({
      message: commitMessage,
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
    })
  expect(leafOf(alice, rejoined)).toBe(1)
  expect(alice.members().leaf(1)?.signaturePublicKey).toEqual(before)
  expectTransition({
    handles: [alice, carol],
    fromEpoch,
    changes: { removed: [1], rejoined: [1] },
  })
})

test('a leaf with a new signature key is compared with the tree before the renewal', async () => {
  const { alice } = await testTrio()
  const fresh = await randomIdentity()
  const before = nativeState(engineStateFor(alice))
  const leaf = before.ratchetTree[0]
  if (leaf?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
  const renewed = {
    ...before,
    signaturePrivateKey: fresh.writeKey.privateKey,
    ratchetTree: before.ratchetTree.with(0, {
      ...leaf,
      leaf: { ...leaf.leaf, signaturePublicKey: fresh.writeKey.publicKey },
    }),
  }
  const context = {
    ...nativeContext(engineContextFor(alice)),
    authService: unsafeTestingAuthenticationService,
  }
  const { state } = await createEngineCommit({
    state: renewed,
    context,
    proposals: [],
    ratchetTreeExtension: false,
    authenticatedData: new Uint8Array(),
  })
  const transition = leafTransition({ groupID: alice.groupID, before, after: state })
  expect(transition?.changes).toEqual({ ...NONE, rekeyed: [0] })
})

test('a state that no known commit made has no record', async () => {
  const { alice } = await testTrio()
  const { newGroup } = await commitEmpty(alice)
  expect(
    leafTransition({
      groupID: alice.groupID,
      before: engineStateFor(alice),
      after: engineStateFor(newGroup),
    }),
  ).toBeNull()
})

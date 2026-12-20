import type { MultiKeyIdentity } from '@kokuin/token'
import { leafNodeSources, nodeTypes } from 'ts-mls'
import { expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  removeMember,
} from '../src/group.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { constructFromEngine, engineContext, engineState } from './fixtures/engine.js'

async function initial() {
  const identity = await randomIdentity()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    groupID: 'tree-view',
  })
  return { group, identity }
}

async function add(group: GroupHandle, identity: MultiKeyIdentity) {
  const member = await randomIdentity()
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: member.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: member,
  })
  return (
    await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      invite,
      keyPackage: bundle.publicPackage,
    })
  ).newGroup
}

async function withBlank() {
  const { group, identity } = await initial()
  const three = await add(await add(group, identity), identity)
  return (await removeMember({ identity: identityForGroup(three), group: three, leafIndex: 1 }))
    .newGroup
}

test('leafCount includes blank leaves', async () => {
  const view = (await withBlank()).members()
  expect(view.leafCount).toBe(3)
  expect(view.leaf(1)).toBeNull()
})

test('leaf past leafCount throws RangeError', async () => {
  const view = (await initial()).group.members()
  for (const index of [view.leafCount, -1, 0.5, Number.NaN]) {
    expect(() => view.leaf(index)).toThrow(RangeError)
  }
})

test('leaves() yields non-blank leaves in ascending index order', async () => {
  expect([...(await withBlank()).members().leaves()].map((leaf) => leaf.leafIndex)).toEqual([0, 2])
})

test('a view is a snapshot', async () => {
  const { group, identity } = await initial()
  const view = group.members()
  const leaves = [...view.leaves()]
  const next = await add(group, identity)
  expect(next.members().leafCount).toBe(2)
  expect(view.leafCount).toBe(1)
  expect([...view.leaves()]).toEqual(leaves)
})

test('bytes are copies', async () => {
  const { group } = await initial()
  const view = group.members()
  const original = view.leaf(0)
  const changed = view.leaf(0)
  if (original == null || changed == null) throw new Error('Missing leaf')
  changed.identity[0] = (changed.identity[0] ?? 0) ^ 255
  changed.signaturePublicKey[0] = (changed.signaturePublicKey[0] ?? 0) ^ 255
  expect(group.members().leaf(0)).toEqual(original)
  expect(view.leaf(0)).toEqual(original)
})

test('lifetime is null for commit-source and update-source leaves', async () => {
  const { group, identity } = await initial()
  const next = await add(group, identity)
  const view = next.members()
  expect(view.leaf(0)?.lifetime).toBeNull()
  expect(view.leaf(1)?.lifetime).toEqual({
    notBefore: expect.any(BigInt),
    notAfter: expect.any(BigInt),
  })
  const state = engineState(next)
  const node = state.ratchetTree[0]
  if (node?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
  const updated = await constructFromEngine({
    state: {
      ...state,
      ratchetTree: [
        {
          nodeType: nodeTypes.leaf,
          leaf: { ...node.leaf, leafNodeSource: leafNodeSources.update },
        },
        ...state.ratchetTree.slice(1),
      ],
    },
    context: engineContext(next),
    credential: next.credential,
  })
  expect(updated.members().leaf(0)?.lifetime).toBeNull()
})

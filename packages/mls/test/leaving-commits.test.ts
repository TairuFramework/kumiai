import { defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { MLSErrors } from '../src/error-registry.js'
import { commitLedgerEntries, commitWithEntries } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import { CommitRejectedError, deriveGroup } from '../src/group-handle.js'
import { commitSelfRemovals, renewLeaf } from '../src/group-lifecycle.js'
import { removeMember } from '../src/group-membership.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { leavingOf, removeLeavingLeaves, requestLeave } from '../src/leaving.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { inviteLeaver, leaveToken, leaveWorld } from './fixtures/leaving.js'
import { agent, bindingFor, lifecycleGroup, publish } from './fixtures/lifecycle-ledger.js'
import {
  lowLevelWelcome,
  pipelineGroup,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())
beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000))

test.each(['foreign-subject', 'held-back', 'unbound', 'surplus-left'])(
  'every receiver refuses invalid leave entries: %s',
  async (kind) => {
    const f = await leaveWorld()
    const token = await leaveToken({
      group: f.group,
      identity: kind === 'held-back' ? f.bob : kind === 'unbound' ? await agent(70) : f.identity,
      subject: kind === 'foreign-subject' ? f.bob.id : undefined,
      value:
        kind === 'surplus-left' ? { op: 'left', leave: ledgerEntryDigest('unknown') } : undefined,
    })
    await expect(
      commitLedgerEntries({ group: f.group, identity: f.identity, tokens: [token] }),
    ).rejects.toThrow()
    publish(f.tokens, [token])
    const message = encode(
      mlsMessageEncoder,
      (await rawCommit({ group: f.group, tokens: [token] })).commit,
    )
    for (const receiver of f.receivers) {
      const before = serializeGroupState(receiver)
      const persist = vi.fn()
      await expect(receiver.processMessage({ message, persist })).rejects.toBeInstanceOf(
        CommitRejectedError,
      )
      expect(persist).not.toHaveBeenCalled()
      expect(serializeGroupState(receiver)).toEqual(before)
    }
  },
)

test('a normal bound member removes a leaver with an automatic closure', async () => {
  const f = await leaveWorld()
  const requested = await requestLeave({ group: f.group, identity: f.identity })
  if (requested == null) throw new Error('Missing wish')
  publish(f.tokens, requested.newGroup.ledgerTokens)
  for (const receiver of f.receivers)
    await receiver.processMessage({ message: requested.commitMessage })
  expect(
    leavingOf({ registry: requested.newGroup.registry, members: requested.newGroup.listMembers() }),
  ).toEqual([f.identity.id])
  const remover = f.receivers[0]
  if (remover == null) throw new Error('Missing remover')
  const removed = await removeLeavingLeaves({ group: remover, identity: f.bob })
  expect(removed.removed).toEqual([f.identity.id])
  if (removed.result == null) throw new Error('Missing removal')
  expect(removed.result.newGroup.registry.leaves.values().next().value).toEqual({
    did: f.identity.id,
    closed: true,
  })
  expect(removed.result.newGroup.findMemberLeafIndex(f.identity.id)).toBeUndefined()
  publish(f.tokens, removed.result.newGroup.ledgerTokens)
  await f.receivers[1]?.processMessage({ message: removed.result.commitMessage })
  expect(f.receivers[1]?.registry).toEqual(removed.result.newGroup.registry)
})

test.each(['missing', 'foreign-closer', 'no-transition', 'unrelated-target'])(
  'receivers enforce closure transitions and individual removal authority: %s',
  async (kind) => {
    const f = await leaveWorld({ observer: true })
    const requested = await requestLeave({ group: f.group, identity: f.identity })
    if (requested == null) throw new Error('Missing wish')
    publish(f.tokens, requested.newGroup.ledgerTokens)
    for (const receiver of f.receivers)
      await receiver.processMessage({ message: requested.commitMessage })
    const remover = f.receivers[0]
    if (remover == null) throw new Error('Missing remover')
    const id = [...remover.registry.leaves.keys()][0]
    const token = await leaveToken({
      group: remover,
      identity: kind === 'foreign-closer' ? f.carol : f.bob,
      subject: f.identity.id,
      value: { op: 'left', leave: id },
    })
    const targets = kind === 'no-transition' ? [] : [remover.findMemberLeafIndex(f.identity.id)]
    if (kind === 'unrelated-target') targets.push(remover.findMemberLeafIndex(f.carol.id))
    const proposals = targets.map((removed) => {
      if (removed == null) throw new Error('Missing target')
      return { proposalType: defaultProposalTypes.remove, remove: { removed } }
    })
    const tokens = kind === 'missing' ? [] : [token]
    publish(f.tokens, tokens)
    const message = encode(
      mlsMessageEncoder,
      (await rawCommit({ group: remover, tokens, proposals })).commit,
    )
    const receiver = f.receivers.at(-1)
    if (receiver == null) throw new Error('Missing receiver')
    const before = serializeGroupState(receiver)
    await expect(receiver.processMessage({ message })).rejects.toMatchObject({
      ...(kind === 'unrelated-target'
        ? { detail: 'invalid' }
        : {
            cause: {
              detail: kind === 'foreign-closer' ? 'issuer-unbound' : 'transition-mismatch',
            },
          }),
    })
    expect(serializeGroupState(receiver)).toEqual(before)
  },
)

test('request is idempotent and a leaving caller removes another leaver', async () => {
  const f = await leaveWorld()
  const first = await requestLeave({ group: f.group, identity: f.identity })
  if (first == null) throw new Error('Missing wish')
  expect(await requestLeave({ group: first.newGroup, identity: f.identity })).toBeNull()
  publish(f.tokens, first.newGroup.ledgerTokens)
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  await bob.processMessage({ message: first.commitMessage })
  const second = await requestLeave({ group: bob, identity: f.bob })
  if (second == null) throw new Error('Missing wish')
  publish(f.tokens, second.newGroup.ledgerTokens)
  await first.newGroup.processMessage({ message: second.commitMessage })
  const removed = await removeLeavingLeaves({ group: first.newGroup, identity: f.identity })
  expect(removed.removed).toEqual([f.bob.id])
  expect(
    removed.result?.newGroup.registry.leaves.get(
      [...first.newGroup.registry.leaves.keys()][0] as string,
    )?.closed,
  ).toBe(false)
})

test('a leaver that became the last member is told to forget the group', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  vi.spyOn(wish.newGroup, 'listMembers').mockReturnValue(
    wish.newGroup.listMembers().filter(({ id }) => id === f.identity.id),
  )
  await expect(requestLeave({ group: wish.newGroup, identity: f.identity })).rejects.toSatisfy(
    (error: unknown) => MLSErrors.isDirect(error, 'LAST_MEMBER_CANNOT_LEAVE'),
  )
})

test('a sole member cannot request leave', async () => {
  const f = await lifecycleGroup()
  await expect(requestLeave({ group: f.group, identity: f.identity })).rejects.toSatisfy(
    (error: unknown) => MLSErrors.isDirect(error, 'LAST_MEMBER_CANNOT_LEAVE'),
  )
})

test('same-DID paired Add closes the old wish and Welcome carries the closure', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const wished = await requestLeave({ group: bob, identity: f.bob })
  if (wished == null) throw new Error('Missing wish')
  publish(f.tokens, wished.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wished.commitMessage })
  const invited = await inviteLeaver({
    group: f.group,
    identity: f.identity,
    recipient: f.bob,
    binding: await bindingFor({ identity: f.bob }),
  })
  expect([...invited.newGroup.registry.leaves.values()]).toEqual([{ did: f.bob.id, closed: true }])
  expect(invited.joined.registry.leaves).toEqual(invited.newGroup.registry.leaves)
  expect(invited.invite.ledgerEntries).toEqual(invited.newGroup.ledgerTokens)
})

test('a held-back wish is refused after same-binding readmission', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const held = await leaveToken({ group: f.group, identity: f.bob })
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  const removed = await removeLeavingLeaves({ group: f.group, identity: f.identity })
  if (removed.result == null) throw new Error('Missing removal')
  const added = await inviteLeaver({
    group: removed.result.newGroup,
    identity: f.identity,
    recipient: f.bob,
  })
  publish(f.tokens, [...added.newGroup.ledgerTokens, held])
  const message = encode(
    mlsMessageEncoder,
    (await rawCommit({ group: added.newGroup, tokens: [held] })).commit,
  )
  await expect(added.joined.processMessage({ message })).rejects.toBeInstanceOf(CommitRejectedError)
})

test('new wishes remain distinct with a frozen signing clock', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  const added = await inviteLeaver({ group: f.group, identity: f.identity, recipient: f.bob })
  const next = await requestLeave({ group: added.joined, identity: f.bob })
  expect(next?.newGroup.registry.leaves.size).toBe(2)
})

test('renewal and unrelated commits retain an open wish', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  const renewed = await renewLeaf(
    fixtureOptions({
      now: Date.now,
      group: wish.newGroup,
      identity: f.identity,
      binding: await bindingFor({ identity: f.identity }),
    }),
  )
  const app = await f.identity.signAuthorityToken({
    payload: { type: 'app', groupID: f.group.groupID, subject: f.identity.id, value: 'later' },
  })
  const { stringifyToken } = await import('@kokuin/token')
  const unrelated = await commitLedgerEntries({
    group: renewed.newGroup,
    identity: f.identity,
    tokens: [stringifyToken(app)],
  })
  expect(unrelated.newGroup.registry.leaves).toEqual(wish.newGroup.registry.leaves)
})

test('retained self-removal proposals close an existing wish', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  const proposal = await wish.newGroup.proposeSelfRemoval({ persist: () => {} })
  await f.group.processMessage({ message: proposal.frame })
  const removed = await commitSelfRemovals({ group: f.group, identity: f.identity })
  if (removed == null) throw new Error('Missing removal')
  expect([...removed.newGroup.registry.leaves.values()]).toEqual([{ did: f.bob.id, closed: true }])
})

test('ordinary groups preserve unrelated leave fields through commit and restore', async () => {
  const f = await pipelineGroup({ standard: true })
  const bob = await agent(61)
  const peer = await lowLevelWelcome({
    group: f.group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
  })
  const token = await leaveToken({
    group: peer.joined,
    identity: bob,
    value: {
      op: 'register',
      controller: (await bindingFor({ identity: bob })).id,
      leave: 'unused',
    },
  })
  const result = await commitWithEntries({
    group: peer.joined,
    identity: bob,
    enacted: [token],
    proposals: [],
    requireAdmin: false,
  })
  const next = await deriveGroup({
    group: peer.joined,
    state: result.state,
    capabilityTokens: result.capabilityTokens,
  })
  await next.applyLedgerEntries(result.enacted)
  const restored = await restoreGroupState({ serialized: serializeGroupState(next) })
  expect(restored.registry.devices.get(bob.id)?.status).toBe('active')
  expect(restored.ledgerTokens).toContain(token)
})

test.each([false, true])(
  'unsupported groups refuse leave methods: creator managed %s',
  async (creatorManaged) => {
    const identity = await agent(41)
    const { group } = await createGroup(
      fixtureOptions({ identity, now: Date.now, groupID: 'ordinary-leave', creatorManaged }),
    )
    await expect(requestLeave({ group, identity })).rejects.toMatchObject({
      detail: 'controller-required',
    })
    await expect(removeLeavingLeaves({ group, identity })).rejects.toMatchObject({
      detail: 'controller-required',
    })
  },
)

test('supplied matching closures are kept once and an empty removal is a no-op', async () => {
  const f = await leaveWorld()
  expect(await removeLeavingLeaves({ group: f.group, identity: f.identity })).toEqual({
    removed: [],
  })
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  await bob.processMessage({ message: wish.commitMessage })
  const leave = [...bob.registry.leaves.keys()][0]
  const token = await leaveToken({
    group: bob,
    identity: f.bob,
    subject: f.identity.id,
    value: { op: 'left', leave },
  })
  const leafIndex = bob.findMemberLeafIndex(f.identity.id)
  if (leafIndex == null) throw new Error('Missing target')
  const result = await removeMember({
    group: bob,
    identity: f.bob,
    leafIndex,
    ledgerEntries: [token],
  })
  expect(result.newGroup.ledgerTokens.slice(bob.ledgerTokens.length)).toEqual([token])
  expect([...result.newGroup.registry.leaves.values()]).toEqual([
    { did: f.identity.id, closed: true },
  ])
})

test('a recorded closed wish cannot authorise removal after readmission', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  const old = wish.newGroup.ledgerTokens.at(-1)
  if (old == null) throw new Error('Missing token')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  const removed = await removeLeavingLeaves({ group: f.group, identity: f.identity })
  if (removed.result == null) throw new Error('Missing removal')
  const added = await inviteLeaver({
    group: removed.result.newGroup,
    identity: f.identity,
    recipient: f.bob,
  })
  const observer = await inviteLeaver({
    group: added.newGroup,
    identity: f.identity,
    recipient: await agent(73),
  })
  publish(f.tokens, observer.newGroup.ledgerTokens)
  const target = observer.newGroup.findMemberLeafIndex(f.bob.id)
  if (target == null) throw new Error('Missing target')
  const raw = await rawCommit({
    group: observer.newGroup,
    tokens: [old],
    proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: target } }],
  })
  await expect(
    observer.joined.processMessage({ message: encode(mlsMessageEncoder, raw.commit) }),
  ).rejects.toMatchObject({ detail: 'invalid' })
  expect(observer.joined.registry.leaves.values().next().value?.closed).toBe(true)
})

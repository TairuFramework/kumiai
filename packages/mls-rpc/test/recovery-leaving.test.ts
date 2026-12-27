import * as mls from '@kumiai/mls'
import { afterEach, expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { bindingTokens, fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, buildEpoch, timedBinding } from './fixtures/controller.js'

afterEach(() => vi.restoreAllMocks())

test.each([
  { kind: 'unknown wish', known: false, candidate: undefined },
  { kind: 'unknown closed wish', known: true, candidate: undefined },
  { kind: 'later closure', known: false, candidate: true },
  { kind: 'equivalent closures', known: true, candidate: true },
  { kind: 'reopened wish', known: true, candidate: false },
])(
  'recovery compares leave knowledge: $kind',
  async ({ kind, known: knownClosed, candidate: candidateClosed }) => {
    const id = mls.ledgerEntryDigest('request')
    const known = {
      ...mls.registrySeed(),
      leaves: new Map([[id, { did: 'did:key:zAlice', closed: knownClosed }]]),
    }
    const candidate = {
      ...mls.registrySeed(),
      leaves:
        candidateClosed === undefined
          ? new Map()
          : new Map([[id, { did: 'did:key:zAlice', closed: candidateClosed }]]),
    }
    const check = mls.assertRetainsKnownEffects({
      controller: 'did:key:zController',
      known,
      candidate,
    })
    if (kind === 'reopened wish')
      await expect(check).rejects.toThrow(new mls.RecoveryKnowledgeError('leave'))
    else await expect(check).resolves.toBeUndefined()
  },
)

async function world() {
  const alice = await agent(41)
  const bob = await agent(61)
  const now = Math.floor(Date.now() / 1000)
  const binding = await timedBinding({ identity: alice, iat: now - 20, exp: now + 1000 })
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error('Missing ledger token')
      return token
    })
  const created = await mls.createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: 'recovery-leaving',
      controller: binding,
      controllerLog: (await buildEpoch({ members: 0 })).log,
      resolveLedgerEntries,
    }),
  )
  const bundle = await mls.createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: await timedBinding({ identity: bob, iat: now - 20, exp: now + 1000 }),
    }),
  )
  const { invite } = await mls.createInvite({
    group: created.group,
    identity: alice,
    recipientDID: bob.id,
  })
  const added = await mls.commitInvite({
    group: created.group,
    identity: alice,
    now: Date.now,
    keyPackage: bundle.publicPackage,
    invite,
  })
  let helper = (
    await mls.processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: { resolveLedgerEntries },
    })
  ).group
  let own = added.newGroup
  const withoutWish = helper.clone()
  const requested = await mls.requestLeave({ group: own, identity: alice })
  if (requested == null) throw new Error('Missing wish')
  own = requested.newGroup
  for (const token of own.ledgerTokens) tokens.set(mls.ledgerEntryDigest(token), token)
  await helper.processMessage({ message: requested.commitMessage })
  let offered: mls.ControllerBinding | null = null
  const requester = createGroupMLS({
    identity: alice,
    recoveryBinding: async () =>
      offered == null ? null : { binding: offered, capabilityTokens: bindingTokens(offered) },
    access: simpleHandleAccess({
      handle: () => own,
      adopt: (next) => {
        own = next
      },
    }),
    entrySlot: createLedgerEntrySlot(),
  })
  const responder = createGroupMLS({
    identity: bob,
    access: simpleHandleAccess({
      handle: () => helper,
      adopt: (next) => {
        helper = next
      },
    }),
    entrySlot: createLedgerEntrySlot(),
  })
  return {
    offer: (binding: mls.ControllerBinding) => {
      offered = binding
    },
    alice,
    bob,
    binding,
    requester,
    responder,
    withoutWish,
    own: () => own,
    helper: () => helper,
    adoptHelper: (next: mls.GroupHandle) => {
      helper = next
    },
    recover: async () => {
      const request = await requester.createRecoveryRequest({
        purpose: 'rejoin',
        requestID: 'leaving',
      })
      return requester.applyRecovery({
        sealed: await responder.sealGroupInfo(request),
        requestID: 'leaving',
      })
    },
  }
}

test.each([false, true])(
  'offline leaver recovers with its wish open, renewed: %s',
  async (renew) => {
    const f = await world()
    if (renew) {
      const now = Math.floor(Date.now() / 1000)
      const binding = await timedBinding({ identity: f.alice, iat: now - 10, exp: now + 2000 })
      await f.requester.prepareRecovery()
      const prior = await f.recover()
      if (prior == null || 'renewalRequired' in prior) throw new Error('Expected initial candidate')
      prior.markBindingUnusable()
      prior.onDiscarded?.()
      f.offer(binding)
    }
    const before = f.own().registry.leaves
    const pending = await f.recover()
    if (pending == null || 'renewalRequired' in pending)
      throw new Error('Expected recovery candidate')
    await pending.onAccepted()
    expect(f.own().registry.leaves).toEqual(before)
    expect(mls.leavingOf({ registry: f.own().registry, members: f.own().listMembers() })).toEqual([
      f.alice.id,
    ])
  },
)

test('already removed leaver cannot recover the old leaf', async () => {
  const f = await world()
  const removed = await mls.removeLeavingLeaves({ group: f.helper(), identity: f.bob })
  if (removed.result == null) throw new Error('Missing removal')
  f.adoptHelper(removed.result.newGroup)
  await expect(f.recover()).rejects.toThrow()
})

test('a branch that never saw an open wish can be recovered into', async () => {
  const f = await world()
  f.adoptHelper(f.withoutWish)
  expect(f.own().registry.leaves.size).toBe(1)
  const pending = await f.recover()
  if (pending == null || 'renewalRequired' in pending)
    throw new Error('Expected recovery candidate')
  await pending.onAccepted()
  expect(f.own().registry.leaves.size).toBe(0)
})

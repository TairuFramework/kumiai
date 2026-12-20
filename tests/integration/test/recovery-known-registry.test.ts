import type { SignedEvent } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  revokeWithProof,
} from '@kumiai/mls'
import { createGroupMLS, createLedgerEntrySlot, simpleHandleAccess } from '@kumiai/mls-rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { fixtureOptions } from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

const fixture = (await import('./fixtures/lifecycle.js')) as {
  inception: SignedEvent
  agent: (byte: number) => Promise<MultiKeyIdentity>
  controllerID: string
  lowLevelExternal: (params: {
    group: GroupHandle
    identity: MultiKeyIdentity
    binding?: ControllerBinding
    resync?: boolean
  }) => Promise<Uint8Array>
  timedBinding: (params: {
    identity: MultiKeyIdentity
    iat: number
    exp: number
    parent?: string
    issuer?: MultiKeyIdentity
  }) => Promise<ControllerBinding>
}
afterEach(() => vi.restoreAllMocks())

async function setup(
  options: {
    parent?: string
    issuer?: MultiKeyIdentity
    standard?: boolean
    policy?: boolean
  } = {},
) {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const identity = await fixture.agent(41)
  let group = (
    await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'lifecycle-verdict',
        ...(options.standard
          ? {}
          : {
              controller: await fixture.timedBinding({ identity: identity, iat: 100, exp: 200 }),
              controllerLog: { chain: [fixture.inception], events: [] },
            }),
      }),
    )
  ).group
  const bob = await fixture.agent(61)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: await fixture.timedBinding({ identity: bob, iat: 100, exp: 200, ...options }),
    }),
  )
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: bob.id,
    ...(options.standard ? { permission: 'member' } : {}),
  })
  const added = await commitInvite({
    identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  group = added.newGroup
  const responderGroup = (
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
  ).group
  const responder = createGroupMLS({
    identity: bob,
    entrySlot: createLedgerEntrySlot(),
    access: simpleHandleAccess({
      handle: () => responderGroup,
      adopt: () => {
        throw new Error('Unexpected adoption')
      },
    }),
  })
  const mls = createGroupMLS({
    identity,
    entrySlot: createLedgerEntrySlot(),
    access: simpleHandleAccess({
      handle: () => group,
      adopt: (next: GroupHandle) => {
        group = next
      },
    }),
  })
  return {
    identity,
    mls,
    responder,
    responderGroup,
    bob,
    group: () => group,
    install: (next: GroupHandle) => {
      group = next
    },
  }
}

test('the adapter refuses a reply whose ledger omits an own-ledger revocation', async () => {
  const s = await setup()
  const mallory = await fixture.agent(81)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: mallory,
      controller: await fixture.timedBinding({ identity: mallory, iat: 100, exp: 200 }),
    }),
  )
  const { invite } = await createInvite({
    group: s.group(),
    identity: s.identity,
    recipientDID: mallory.id,
  })
  const added = await commitInvite({
    identity: s.identity,
    now: Date.now,
    group: s.group(),
    keyPackage: bundle.publicPackage,
    invite,
  })
  const malloryGroup = (
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: mallory,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
  ).group
  expect(malloryGroup.findMemberLeafIndex(mallory.id)).toBeDefined()
  s.install(added.newGroup)
  await s.responderGroup.processMessage({ message: added.commitMessage })
  const { controllerSeed, inception } = await import('./fixtures/lifecycle.js')
  const rev = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: fixture.controllerID,
    chain: [inception],
    subject: mallory.id,
  })
  const removed = await revokeWithProof({
    identity: s.identity,
    group: s.group(),
    deny: [mallory.id],
    log: { chain: [inception, rev], events: [] },
  })
  if (removed.status !== 'built') throw new Error('Expected revoke')
  s.install(removed.result.newGroup)
  expect(s.group().registry.devices.get(mallory.id)?.status).toBe('revoked')
  const requestID = 'known-revoked-verdict'
  const request = await s.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
  })
  expect(pending).toBeNull()
  expect(s.group().registry.devices.get(mallory.id)?.status).toBe('revoked')
  expect(s.group().findMemberLeafIndex(mallory.id)).toBeUndefined()
  expect(s.responderGroup.findMemberLeafIndex(mallory.id)).toBeDefined()
})

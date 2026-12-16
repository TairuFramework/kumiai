import { createReset, createRotate } from '@kokuin/controller'
import { expect, test } from 'vitest'

import { createGroupMLS, createLedgerEntrySlot, simpleHandleAccess } from '../src/index.js'
import { buildEpoch } from './fixtures/controller.js'
import { fixtureChain } from './fixtures/controller-head.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'

test('recovery refuses an unusable binding offered again with retained history', async () => {
  const epoch = await buildEpoch({ members: 0 })
  const old = await createRotate({
    seed: epoch.seed,
    profile: 0,
    did: epoch.did,
    prior: epoch.inception.event,
    snapshot: { members: [], deny: [] },
  })
  const reset = await createReset({ seed: epoch.seed, profile: 0, gen: 1 })
  const f = await createDelegatedGroup({ chain: [epoch.inception, old, reset], events: [] })
  let member = f.member
  let source = f.source
  const requester = createGroupMLS({
    identity: f.identity,
    access: simpleHandleAccess({
      handle: () => member,
      adopt: (next) => {
        member = next
      },
    }),
    entrySlot: createLedgerEntrySlot(),
    recoveryBinding: async () => f.bound,
  })
  const responder = createGroupMLS({
    identity: f.creator,
    access: simpleHandleAccess({
      handle: () => source,
      adopt: (next) => {
        source = next
      },
    }),
    entrySlot: createLedgerEntrySlot(),
  })
  expect(fixtureChain(f.bound.binding.head)).toHaveLength(3)
  expect(member.bindingOfDID(f.identity.id)?.head).toEqual(f.bound.binding.head)
  expect(await requester.prepareRecovery()).toBe('ready')
  const requestID = 'unusable-retained-binding'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const sealed = await responder.sealGroupInfo(request)
  const pending = await requester.applyRecovery({ sealed, requestID })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing recovery candidate')
  pending.markBindingUnusable()
  expect(await requester.prepareRecovery()).toBe('renewal-required')
})

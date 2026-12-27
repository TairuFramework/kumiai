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
  recoverySignerEligible,
  registrySeed,
  revokeWithProof,
} from '@kumiai/mls'
import { createGroupMLS, createLedgerEntrySlot, simpleHandleAccess } from '@kumiai/mls-rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { attestPublicGroupInfo } from './fixtures/recovery-wire.js'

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
  return { identity, mls, responder, responderGroup, bob, group: () => group }
}

test('known revocations, floors, lapse and absent pending leaves cannot authorise verdicts', async () => {
  const s = await setup()
  const known = {
    leaves: new Map(registrySeed().leaves),
    devices: new Map(registrySeed().devices),
    controllers: new Map(registrySeed().controllers),
  }
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: () => 500000,
    }),
  ).toBe(true)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: () => 500001,
    }),
  ).toBe(false)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: (await fixture.agent(81)).id,
      now: () => 150000,
    }),
  ).toBe(false)
  const projection = s.group().registry.controllers.get(fixture.controllerID)
  if (projection == null) throw new Error('Missing controller projection')
  known.controllers.set(fixture.controllerID, { ...projection, genFloor: 1, timeFloor: 0 })
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: () => 150000,
    }),
  ).toBe(false)
  known.controllers.set(fixture.controllerID, { ...projection, genFloor: 0, timeFloor: 201 })
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: () => 150000,
    }),
  ).toBe(false)
  known.devices.set(s.identity.id, {
    controller: fixture.controllerID,
    status: 'revoked',
    proofRef: { chainIndex: 1 },
  })
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: () => 150000,
    }),
  ).toBe(false)
})

test('pending verdicts bind the epoch, position, digest and tag, and adoption is idempotent', async () => {
  const s = await setup()
  const requestID = 'verdict-request'
  const request = await s.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No pending recovery')
  const before = await s.mls.readEpoch()
  const key = await pending.confirmationKey({ position: 'position', commitDigest: 'digest' })
  expect(await s.mls.readEpoch()).toBe(before)
  expect(pending.epoch).toBe(before + 1)
  const { confirmationTag } = await import('@kumiai/mls')
  const verdict = {
    groupID: s.group().groupID,
    requestID,
    position: 'position',
    commitDigest: 'digest',
    verdict: 'confirmed' as const,
    epoch: pending.epoch,
    tag: confirmationTag({ key, requestID }),
  }
  const sealed = await s.responder.sealRecoveryVerdict({ request, verdict })
  const opened = await s.mls.openRecoveryVerdict({ sealed, requestID })
  if (opened == null) throw new Error('No opened verdict')
  expect(await pending.judgeVerdict(opened)).toBe('authoritative')
  for (const change of [
    { epoch: before },
    { position: 'other' },
    { commitDigest: 'other' },
    { tag: confirmationTag({ key: new Uint8Array(32), requestID }) },
    { groupID: 'other' },
    { requestID: 'other' },
  ]) {
    expect(await pending.judgeVerdict({ ...opened, verdict: { ...verdict, ...change } })).toBe(
      'advisory',
    )
  }
  expect(await pending.judgeVerdict({ ...opened, signer: (await fixture.agent(81)).id })).toBe(
    'advisory',
  )
  await pending.onAccepted()
  await pending.onAccepted()
  expect(await s.mls.readEpoch()).toBe(pending.epoch)
})

test('candidate registries retain revocations and removed signers produce advisory verdicts', async () => {
  const s = await setup()
  const requestID = 'stale'
  const makeCandidate = async (mls: typeof s.mls, responder: typeof s.responder) => {
    const request = await mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
    const candidate = await mls.applyRecovery({
      sealed: await responder.sealGroupInfo(request),
      requestID,
    })
    if (candidate == null || 'renewalRequired' in candidate) throw new Error('No pending recovery')
    return candidate
  }
  const control = await makeCandidate(s.mls, s.responder)
  const original = s.group()
  const { controllerSeed, inception } = await import('./fixtures/lifecycle.js')
  const revocation = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: fixture.controllerID,
    chain: [inception],
    subject: s.bob.id,
  })
  const removed = await revokeWithProof({
    identity: s.identity,
    group: original,
    deny: [s.bob.id],
    log: { chain: [inception, revocation], events: [] },
  })
  if (removed.status !== 'built') throw new Error('Expected proof commit')
  const group = removed.result.newGroup
  const port = () =>
    createGroupMLS({
      identity: s.identity,
      entrySlot: createLedgerEntrySlot(),
      access: simpleHandleAccess({
        handle: () => group,
        adopt: () => {
          throw new Error('Unexpected adoption')
        },
      }),
    })
  const candidate = await makeCandidate(port(), port())
  const known = group.registry
  const { assertRetainsKnownEffects, RecoveryKnowledgeError, confirmationTag } = await import(
    '@kumiai/mls'
  )
  await expect(
    assertRetainsKnownEffects({
      controller: fixture.controllerID,
      known,
      candidate: { ...known, devices: original.registry.devices },
    }),
  ).rejects.toThrow(new RecoveryKnowledgeError('revocation'))
  await expect(
    assertRetainsKnownEffects({
      controller: fixture.controllerID,
      known: registrySeed(),
      candidate: known,
    }),
  ).resolves.not.toThrow()
  const binding = {
    groupID: group.groupID,
    requestID,
    position: 'position',
    commitDigest: 'digest',
  }
  for (const [pending, authority] of [
    [control, 'authoritative'],
    [candidate, 'advisory'],
  ] as const) {
    const key = await pending.confirmationKey(binding)
    expect(
      await pending.judgeVerdict({
        signer: s.bob.id,
        verdict: { ...binding, verdict: 'refused', reason: 'policy' },
      }),
    ).toBe(authority)
    expect(
      await pending.judgeVerdict({
        signer: s.bob.id,
        verdict: {
          ...binding,
          verdict: 'confirmed',
          epoch: pending.epoch,
          tag: confirmationTag({ key, requestID }),
        },
      }),
    ).toBe(authority)
    expect(
      await pending.judgeVerdict({
        signer: s.identity.id,
        verdict: {
          ...binding,
          verdict: 'confirmed',
          epoch: pending.epoch,
          tag: confirmationTag({ key, requestID }),
        },
      }),
    ).toBe('advisory')
  }
})

test('a revoked trusted issuer makes its child advisory and unknown revocation respects the expiry boundary', async () => {
  const issuer = await fixture.agent(81)
  const parent = fixtureToken(
    (await fixture.timedBinding({ identity: issuer, iat: 100, exp: 200 })).capabilityDigest,
  )
  const s = await setup({ issuer, parent })
  const known = {
    leaves: new Map(),
    devices: new Map([
      [issuer.id, { controller: fixture.controllerID, status: 'revoked' as const }],
    ]),
    controllers: new Map(),
  }
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.bob.id,
      now: () => 150000,
    }),
  ).toBe(false)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: registrySeed(),
      signer: s.bob.id,
      now: () => 500000,
    }),
  ).toBe(true)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: registrySeed(),
      signer: s.bob.id,
      now: () => 500001,
    }),
  ).toBe(false)
})

test('a lifecycle GroupInfo signer revoked in the known ledger is refused', async () => {
  const s = await setup()
  const { controllerSeed, inception } = await import('./fixtures/lifecycle.js')
  const rev = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: fixture.controllerID,
    chain: [inception],
    subject: s.bob.id,
  })
  const removed = await revokeWithProof({
    identity: s.identity,
    group: s.group(),
    deny: [s.bob.id],
    log: { chain: [inception, rev], events: [] },
  })
  if (removed.status !== 'built') throw new Error('Expected proof commit')
  const access = simpleHandleAccess({
    handle: () => removed.result.newGroup,
    adopt: () => {
      throw new Error('Unexpected adoption')
    },
  })
  const mls = createGroupMLS({ identity: s.identity, access, entrySlot: createLedgerEntrySlot() })
  const request = await mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'revoked-attestation',
  })
  expect(
    await mls.applyRecovery({
      sealed: await s.responder.sealGroupInfo(request),
      requestID: 'revoked-attestation',
    }),
  ).toBeNull()
})

test('a chained GroupInfo signer with a denied issuer is refused', async () => {
  const issuer = await fixture.agent(81)
  const parent = fixtureToken(
    (await fixture.timedBinding({ identity: issuer, iat: 100, exp: 200 })).capabilityDigest,
  )
  const s = await setup({ issuer, parent })
  const request = await s.mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'issuer-attestation',
  })
  const reply = await s.responder.sealGroupInfo(request)
  const group = s.group()
  const registry = structuredClone(group.registry)
  vi.spyOn(group, 'registry', 'get').mockReturnValue(registry)
  const known = registry.devices as Map<string, { controller: string; status: 'revoked' }>
  known.set(issuer.id, { controller: fixture.controllerID, status: 'revoked' })
  expect(await s.mls.applyRecovery({ sealed: reply, requestID: 'issuer-attestation' })).toBeNull()
})

test('a GroupInfo attestation re-signed by a DID absent from the pending tree is refused', async () => {
  const s = await setup()
  const outsider = await fixture.agent(81)
  const request = await s.mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'leafless-attestation',
  })
  const sealed = await attestPublicGroupInfo({
    group: s.responderGroup,
    identity: outsider,
    request,
  })
  expect(await s.mls.applyRecovery({ sealed, requestID: 'leafless-attestation' })).toBeNull()
})

test('outside lifecycle groups a valid confirmed tag needs no known leaf, while refusals require the source tree', async () => {
  const s = await setup({ standard: true })
  const requestID = 'standard-verdict'
  const request = await s.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const candidate = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
  })
  if (candidate == null || 'renewalRequired' in candidate) throw new Error('No pending recovery')
  const key = await candidate.confirmationKey({ position: 'position', commitDigest: 'digest' })
  const { confirmationTag } = await import('@kumiai/mls')
  const outsider = await fixture.agent(81)
  const binding = {
    groupID: s.group().groupID,
    requestID,
    position: 'position',
    commitDigest: 'digest',
  }
  const verdict = {
    ...binding,
    verdict: 'confirmed' as const,
    epoch: candidate.epoch,
    tag: confirmationTag({ key, requestID }),
  }
  const opened = { signer: outsider.id, verdict }
  expect(await candidate.judgeVerdict(opened)).toBe('authoritative')
  expect(
    await candidate.judgeVerdict({
      ...opened,
      verdict: { ...binding, verdict: 'refused', reason: 'policy' },
    }),
  ).toBe('advisory')
  expect(
    await candidate.judgeVerdict({
      signer: s.bob.id,
      verdict: { ...binding, verdict: 'refused', reason: 'policy' },
    }),
  ).toBe('authoritative')
})

test('the real commit port propagates binding and lapse refusals without advancing', async () => {
  const s = await setup()
  const before = await s.mls.readEpoch()
  for (const [binding, refusal] of [
    [undefined, 'binding'],
    [await fixture.timedBinding({ identity: s.bob, iat: 50, exp: 90 }), 'lapse'],
  ] as const) {
    const commit = await fixture.lowLevelExternal({
      group: s.group(),
      identity: s.bob,
      binding,
    })
    expect(await s.mls.processCommit({ commit, context: {} })).toEqual({
      advanced: false,
      epochBefore: before,
      epochAfter: before,
      refusal,
    })
    expect(await s.mls.readEpoch()).toBe(before)
  }
})

test('caller rejection and a replacement without a prior leaf propagate policy and invalid', async () => {
  const s = await setup()
  const rejector = s.group().clone()
  const process = rejector.processMessage.bind(rejector)
  vi.spyOn(rejector, 'processMessage').mockImplementation((params) =>
    process({ ...params, commitPolicy: () => 'reject' }),
  )
  const mls = createGroupMLS({
    identity: s.identity,
    entrySlot: createLedgerEntrySlot(),
    access: simpleHandleAccess({
      handle: () => rejector,
      adopt: () => {
        throw new Error('Unexpected adoption')
      },
    }),
  })
  const valid = await fixture.lowLevelExternal({
    group: s.group(),
    identity: s.bob,
    binding: await fixture.timedBinding({ identity: s.bob, iat: 100, exp: 200 }),
  })
  expect(await mls.processCommit({ commit: valid, context: {} })).toMatchObject({
    advanced: false,
    refusal: 'policy',
  })
  const outsider = await fixture.agent(81)
  const invalid = await fixture.lowLevelExternal({
    group: s.group(),
    identity: outsider,
    binding: await fixture.timedBinding({ identity: outsider, iat: 100, exp: 200 }),
    resync: false,
  })
  expect(await s.mls.processCommit({ commit: invalid, context: {} })).toMatchObject({
    advanced: false,
    refusal: 'invalid',
  })
})

test('the rejoiner cannot count its own signed confirmation', async () => {
  const s = await setup()
  const requestID = 'self-verdict'
  const request = await s.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Expected candidate')
  const key = await pending.confirmationKey({ position: 'position', commitDigest: 'digest' })
  const { confirmationTag } = await import('@kumiai/mls')
  expect(
    await pending.judgeVerdict({
      signer: s.identity.id,
      verdict: {
        groupID: s.group().groupID,
        requestID,
        position: 'position',
        commitDigest: 'digest',
        verdict: 'confirmed',
        epoch: pending.epoch,
        tag: confirmationTag({ key, requestID }),
      },
    }),
  ).toBe('advisory')
})

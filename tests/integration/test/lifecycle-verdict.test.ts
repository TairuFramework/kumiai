const { knownRecoveryRegistry } = (await import(
  new URL('../../../packages/mls-rpc/src/recovery.ts', import.meta.url).href
)) as {
  knownRecoveryRegistry(known: DeviceRegistry, reply: DeviceRegistry): Promise<DeviceRegistry>
}

import type { OwnIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type DeviceRegistry,
  GroupHandle,
  processWelcome,
  recoverySignerEligible,
  registrySeed,
  revokeWithProof,
} from '@kumiai/mls'
import { afterEach, expect, test, vi } from 'vitest'

import { createGroupMLS, createLedgerEntrySlot } from '../../../packages/mls-rpc/src/index.js'
import { createDurableHandleAccess, groupMLSDependencies } from './app-lane-e2e.js'
import { revokeChain } from './fixtures/controller-chain.js'

const fixture = (await import(
  new URL('../../../packages/mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
)) as {
  inception: ControllerBinding['prefix'][number]
  agent: (byte: number) => OwnIdentity
  controllerID: string
  lowLevelExternal: (params: {
    group: GroupHandle
    identity: OwnIdentity
    binding?: ControllerBinding
    resync?: boolean
  }) => Promise<Uint8Array>
  timedBinding: (params: {
    identity: OwnIdentity
    iat: number
    exp: number

    parent?: string
    issuer?: OwnIdentity
  }) => Promise<ControllerBinding>
}
afterEach(() => vi.restoreAllMocks())

async function setup(
  options: { parent?: string; issuer?: OwnIdentity; standard?: boolean; policy?: boolean } = {},
) {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const identity = fixture.agent(41)
  let group = (
    await createGroup({
      identity,
      groupID: 'lifecycle-verdict',
      ...(options.standard
        ? {}
        : {
            controller: await fixture.timedBinding({ identity: identity, iat: 100, exp: 200 }),
            controllerLog: { chain: [fixture.inception], events: [] },
          }),
    })
  ).group
  const bob = fixture.agent(61)
  const bundle = await createKeyPackageBundle({
    identity: bob,
    controller: await fixture.timedBinding({ identity: bob, iat: 100, exp: 200, ...options }),
  })
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: bob.id,
    ...(options.standard ? { permission: 'member' } : {}),
  })
  const added = await commitInvite({ group, keyPackage: bundle.publicPackage, invite })
  group = added.newGroup
  const responderGroup = (
    await processWelcome({
      identity: bob,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
    })
  ).group
  const responder = createGroupMLS({
    identity: bob,
    entrySlot: createLedgerEntrySlot(),
    ...groupMLSDependencies(
      await createDurableHandleAccess({
        handle: () => responderGroup,
        adopt: () => {
          throw new Error('Unexpected adoption')
        },
      }),
    ),
  })
  const mls = createGroupMLS({
    identity,
    entrySlot: createLedgerEntrySlot(),
    ...groupMLSDependencies(
      await createDurableHandleAccess({
        handle: () => group,
        adopt: (next: GroupHandle) => {
          group = next
        },
      }),
    ),
  })
  return { identity, mls, responder, responderGroup, bob, group: () => group }
}

test('known revocations, floors, lapse and absent pending leaves cannot authorise verdicts', async () => {
  const s = await setup()
  const known = {
    devices: new Map(registrySeed().devices),
    controllers: new Map(registrySeed().controllers),
  }
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: 500,
    }),
  ).toBe(true)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: 500.001,
    }),
  ).toBe(false)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: fixture.agent(81).id,
      now: 150,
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
      now: 150,
    }),
  ).toBe(false)
  known.controllers.set(fixture.controllerID, { ...projection, genFloor: 0, timeFloor: 201 })
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: known,
      signer: s.identity.id,
      now: 150,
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
      now: 150,
    }),
  ).toBe(false)
})

test('pending verdicts bind the epoch, position, digest and tag, and adoption is idempotent', async () => {
  const s = await setup()
  const requestID = 'verdict-request'
  const { request, requestKey } = await s.mls.createRecoveryRequest({ requestID })
  const pending = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
    requestKey,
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
  const opened = await s.mls.openRecoveryVerdict({ sealed, requestID, requestKey })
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
  expect(await pending.judgeVerdict({ ...opened, signer: fixture.agent(81).id })).toBe('advisory')
  await pending.onAccepted(() => ({
    mutationID: crypto.randomUUID(),
    changes: { deleteRejoin: true },
  }))
  await pending.onAccepted(() => ({
    mutationID: crypto.randomUUID(),
    changes: { deleteRejoin: true },
  }))
  expect(await s.mls.readEpoch()).toBe(pending.epoch)
})

test('candidate registries retain revocations and stale refusals are advisory', async () => {
  const s = await setup()
  const { request, requestKey } = await s.mls.createRecoveryRequest({ requestID: 'stale' })
  const candidate = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID: 'stale',
    requestKey,
  })
  if (candidate == null || 'renewalRequired' in candidate) throw new Error('No pending recovery')
  await candidate.confirmationKey({ position: 'position', commitDigest: 'digest' })
  const { createVerdictJudge } = await import(
    new URL('../../../packages/mls-rpc/src/recovery.ts', import.meta.url).href
  )
  const current = candidate as typeof candidate & {
    group: GroupHandle
    sourceTree: GroupHandle['state']['ratchetTree']
    knownRegistry: DeviceRegistry
  }
  const known = {
    ...current.knownRegistry,
    devices: new Map([
      ...current.knownRegistry.devices,
      [
        s.bob.id,
        {
          controller: fixture.controllerID,
          status: 'revoked' as const,
          proofRef: { chainIndex: 1 },
        },
      ],
    ]),
  }
  for (const union of [
    await knownRecoveryRegistry(known, registrySeed()),
    await knownRecoveryRegistry(registrySeed(), known),
  ]) {
    const judge = createVerdictJudge({
      group: current.group,
      sourceTree: current.sourceTree,
      known: union,
      requestID: 'stale',
    })
    const key = await judge.confirmationKey({ position: 'position', commitDigest: 'digest' })
    const { confirmationTag } = await import('@kumiai/mls')
    const binding = {
      groupID: s.group().groupID,
      requestID: 'stale',
      position: 'position',
      commitDigest: 'digest',
    }
    expect(
      await judge.judgeVerdict({
        signer: s.bob.id,
        verdict: {
          ...binding,
          verdict: 'refused',
          reason: 'policy',
          refusalAuthority: 'authenticated-commit',
        },
      }),
    ).toBe('advisory')
    expect(
      await judge.judgeVerdict({
        signer: s.bob.id,
        verdict: {
          ...binding,
          verdict: 'confirmed',
          epoch: candidate.epoch,
          tag: confirmationTag({ key, requestID: 'stale' }),
        },
      }),
    ).toBe('advisory')
  }
  const { assertRetainsKnownEffects, RecoveryKnowledgeError } = await import('@kumiai/mls')
  await expect(
    async () =>
      await assertRetainsKnownEffects({
        controller: fixture.controllerID,
        known,
        candidate: current.knownRegistry,
      }),
  ).rejects.toThrow(new RecoveryKnowledgeError('revocation'))
  await expect(
    assertRetainsKnownEffects({
      controller: fixture.controllerID,
      known: registrySeed(),
      candidate: known,
    }),
  ).resolves.not.toThrow()
  const judge = createVerdictJudge({
    group: current.group,
    sourceTree: current.sourceTree,
    known,
    requestID: 'stale',
  })
  const key = await judge.confirmationKey({ position: 'position', commitDigest: 'digest' })
  const { confirmationTag } = await import('@kumiai/mls')
  const binding = {
    groupID: s.group().groupID,
    requestID: 'stale',
    position: 'position',
    commitDigest: 'digest',
  }
  const control = createVerdictJudge({
    group: current.group,
    sourceTree: current.sourceTree,
    known: current.knownRegistry,
    requestID: 'stale',
  })
  const controlKey = await control.confirmationKey({ position: 'position', commitDigest: 'digest' })
  expect(
    await recoverySignerEligible({ group: current.group, registry: known, signer: s.bob.id }),
  ).toBe(false)
  expect(
    await recoverySignerEligible({
      group: current.group,
      registry: current.knownRegistry,
      signer: s.bob.id,
    }),
  ).toBe(true)
  expect(
    await control.judgeVerdict({
      signer: s.bob.id,
      verdict: {
        ...binding,
        verdict: 'refused',
        reason: 'policy',
        refusalAuthority: 'authenticated-commit',
      },
    }),
  ).toBe('authoritative')
  expect(
    await control.judgeVerdict({
      signer: s.bob.id,
      verdict: {
        ...binding,
        verdict: 'confirmed',
        epoch: candidate.epoch,
        tag: confirmationTag({ key: controlKey, requestID: 'stale' }),
      },
    }),
  ).toBe('authoritative')
  expect(
    await judge.judgeVerdict({
      signer: s.bob.id,
      verdict: {
        ...binding,
        verdict: 'refused',
        reason: 'policy',
        refusalAuthority: 'authenticated-commit',
      },
    }),
  ).toBe('advisory')
  expect(
    await judge.judgeVerdict({
      signer: s.bob.id,
      verdict: {
        ...binding,
        verdict: 'confirmed',
        epoch: candidate.epoch,
        tag: confirmationTag({ key, requestID: 'stale' }),
      },
    }),
  ).toBe('advisory')
  expect(
    await judge.judgeVerdict({
      signer: s.identity.id,
      verdict: {
        ...binding,
        verdict: 'confirmed',
        epoch: candidate.epoch,
        tag: confirmationTag({ key, requestID: 'stale' }),
      },
    }),
  ).toBe('advisory')
})

test('a revoked trusted issuer makes its child advisory and unknown revocation respects the expiry boundary', async () => {
  const issuer = fixture.agent(81)
  const parent = (await fixture.timedBinding({ identity: issuer, iat: 100, exp: 200 })).capability
  const s = await setup({ issuer, parent })
  const known = {
    devices: new Map([
      [issuer.id, { controller: fixture.controllerID, status: 'revoked' as const }],
    ]),
    controllers: new Map(),
  }
  expect(
    await recoverySignerEligible({ group: s.group(), registry: known, signer: s.bob.id, now: 150 }),
  ).toBe(false)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: registrySeed(),
      signer: s.bob.id,
      now: 500,
    }),
  ).toBe(true)
  expect(
    await recoverySignerEligible({
      group: s.group(),
      registry: registrySeed(),
      signer: s.bob.id,
      now: 500.001,
    }),
  ).toBe(false)
})

test('a lifecycle GroupInfo signer revoked in the known ledger is refused', async () => {
  const s = await setup()
  const { controllerSeed, inception } = await import(
    new URL('../../../packages/mls/test/fixtures/lifecycle-ledger.ts', import.meta.url).href
  )
  const rev = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: fixture.controllerID,
    chain: [inception],
    subject: s.bob.id,
  })
  const removed = await revokeWithProof({
    group: s.group(),
    deny: [s.bob.id],
    log: { chain: [inception, rev], events: [] },
  })
  if (removed.status !== 'built') throw new Error('Expected proof commit')
  // Keep the responder's old tree while installing the accepted proof on the requester.
  const access = await createDurableHandleAccess({
    handle: () => removed.result.newGroup,
    adopt: () => {
      throw new Error('Unexpected adoption')
    },
  })
  const mls = createGroupMLS({
    identity: s.identity,
    ...groupMLSDependencies(access),
    entrySlot: createLedgerEntrySlot(),
  })
  const { request, requestKey } = await mls.createRecoveryRequest({
    requestID: 'revoked-attestation',
  })
  expect(
    await mls.applyRecovery({
      sealed: await s.responder.sealGroupInfo(request),
      requestID: 'revoked-attestation',
      requestKey,
    }),
  ).toBeNull()
})

test('a chained GroupInfo signer with a denied issuer is refused', async () => {
  const issuer = fixture.agent(81)
  const parent = (await fixture.timedBinding({ identity: issuer, iat: 100, exp: 200 })).capability
  const s = await setup({ issuer, parent })
  const { request, requestKey } = await s.mls.createRecoveryRequest({
    requestID: 'issuer-attestation',
  })
  const reply = await s.responder.sealGroupInfo(request)
  // A folded registry is the sole input to signer trust.
  const known = s.group().registry.devices as Map<string, { controller: string; status: 'revoked' }>
  known.set(issuer.id, { controller: fixture.controllerID, status: 'revoked' })
  expect(
    await s.mls.applyRecovery({ sealed: reply, requestID: 'issuer-attestation', requestKey }),
  ).toBeNull()
})

test('a GroupInfo attestation re-signed by a DID absent from the pending tree is refused', async () => {
  const s = await setup()
  const outsider = fixture.agent(81)
  const impostor = await GroupHandle.create({
    state: s.responderGroup.state,
    context: s.responderGroup.context,
    credential: { id: outsider.id, groupID: s.responderGroup.groupID },
  })
  await impostor.bootstrapLedger({ tokens: s.responderGroup.ledgerTokens })
  const { sealGroupInfo } = await import('@kumiai/mls')
  const { request, requestKey } = await s.mls.createRecoveryRequest({
    requestID: 'leafless-attestation',
  })
  const sealed = await sealGroupInfo({
    group: impostor,
    identity: outsider,
    request: new TextDecoder().decode(request),
  })
  expect(
    await s.mls.applyRecovery({ sealed, requestID: 'leafless-attestation', requestKey }),
  ).toBeNull()
})

test('outside lifecycle groups a valid confirmed tag needs no known leaf, while refusals require the source tree', async () => {
  const s = await setup({ standard: true })
  const requestID = 'standard-verdict'
  const { request, requestKey } = await s.mls.createRecoveryRequest({ requestID })
  const candidate = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
    requestKey,
  })
  if (candidate == null || 'renewalRequired' in candidate) throw new Error('No pending recovery')
  const key = await candidate.confirmationKey({ position: 'position', commitDigest: 'digest' })
  const { confirmationTag } = await import('@kumiai/mls')
  const outsider = fixture.agent(81)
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
      verdict: {
        ...binding,
        verdict: 'refused',
        reason: 'policy',
        refusalAuthority: 'authenticated-commit',
      },
    }),
  ).toBe('advisory')
  expect(
    await candidate.judgeVerdict({
      signer: s.bob.id,
      verdict: {
        ...binding,
        verdict: 'refused',
        reason: 'policy',
        refusalAuthority: 'authenticated-commit',
      },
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
    expect(await s.mls.validateRecoveryCommit(commit)).toEqual({
      epoch: before,
      refusal,
      refusalAuthority: 'authenticated-commit',
    })
    expect(await s.mls.processCommit({ commit, context: {} })).toEqual({
      applied: false,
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
  const rejector = await GroupHandle.create({
    state: s.group().state,
    context: s.group().context,
    credential: s.group().credential,
    commitPolicy: () => 'reject',
  })
  await rejector.bootstrapLedger({ tokens: s.group().ledgerTokens })
  const mls = createGroupMLS({
    identity: s.identity,
    entrySlot: createLedgerEntrySlot(),
    ...groupMLSDependencies(
      await createDurableHandleAccess({
        handle: () => rejector,
        adopt: () => {
          throw new Error('Unexpected adoption')
        },
      }),
    ),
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
  const outsider = fixture.agent(81)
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
  const { request, requestKey } = await s.mls.createRecoveryRequest({ requestID })
  const pending = await s.mls.applyRecovery({
    sealed: await s.responder.sealGroupInfo(request),
    requestID,
    requestKey,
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

import { audienceConfirmation } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import { defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { mintTrustedGrant, readCapability } from '../src/capability.js'
import { asControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { type NativeState as EngineState, nativeState } from '../src/engine/native-state.js'
import { LeafBindingError, RevokeProofError } from '../src/errors.js'
import { commitLedgerEntries, commitWithEntries } from '../src/group-commit.js'
import { CommitRejectedError, deriveGroup, type GroupHandle } from '../src/group-handle.js'
import { renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { signLedgerEntry, type VerifiedLedgerEntry } from '../src/ledger.js'
import { leafAt } from '../src/lifecycle.js'
import { verifyLifecycleProof } from '../src/lifecycle-proof.js'
import { DEVICE_ENTRY_TYPE, type DeviceValue } from '../src/registry.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  rememberRawToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { denyEffects, revokeChain } from './fixtures/controller-chain.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { engineState } from './fixtures/engine.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  controllerID,
  inception,
  lowLevelApply,
  lowLevelExternal,
  lowLevelWelcome,
  pipelineGroup,
  rawAdd,
  rawBundle,
  rawCommit,
  timedBinding,
  welcomeBoundary,
  withoutHolderEvidence,
} from './fixtures/lifecycle-pipeline.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

async function revoke(log: Array<SignedEvent>, subject: string): Promise<SignedEvent> {
  return await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: log,
    subject,
  })
}

async function parentGrant(identity: MultiKeyIdentity, iat: number): Promise<string> {
  vi.spyOn(Date, 'now').mockReturnValue(iat * 1000)
  const grant = rememberRawToken(
    await mintTrustedGrant({
      now: Date.now,
      signer: await createControllerIdentity({
        seed: controllerSeed,
        profile: 0,
        log: asControllerLog([inception]),
      }),
      controllerID,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: 1000,
    }),
  )
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  return grant
}

async function publishLedger(tokens: Map<string, string>, group: GroupHandle): Promise<void> {
  for (const held of group.ledger) tokens.set(held.entryID, held.token)
}

type ExpectRejectedParams = {
  pending: Promise<unknown>
  reason: string
  cause: string
}

async function expectRejected({ pending, reason, cause }: ExpectRejectedParams): Promise<void> {
  const error = await pending.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  expect(error).toBeInstanceOf(CommitRejectedError)
  expect((error as CommitRejectedError).reason).toBe(reason)
  expect((error as Error).cause).toMatchObject({ reason: cause })
}

type SetupOptions = {
  unevidenced?: boolean
  parentIat?: number
  childIat?: number
}

async function ownAgents(options: SetupOptions = {}) {
  const { group, identity, tokens } = await pipelineGroup()
  const issuer = await agent(51)
  const bystander = await agent(71)
  const child = await agent(61)
  const withIssuer = await lowLevelWelcome({
    group,
    identity: issuer,
    binding: await timedBinding({ identity: issuer, iat: 90, exp: 200 }),
  })
  const withBystander = await lowLevelWelcome({
    group: withIssuer.author,
    identity: bystander,
    binding: await timedBinding({ identity: bystander, iat: 90, exp: 200 }),
  })
  const parent = await parentGrant(issuer, options.parentIat ?? 95)
  const childBinding = await timedBinding({
    identity: child,
    iat: options.childIat ?? 110,
    exp: 200,
    issuer,
    parent,
  })
  const log = [inception, await revoke([inception], issuer.id)]
  if (options.unevidenced) {
    const added = await rawAdd({
      group: withBystander.author,
      identity: child,
      binding: withoutHolderEvidence(childBinding),
    })
    return {
      publisher: await deriveGroup({
        capabilityTokens: [...fixtureLookup().held.values()],
        group: withBystander.author,
        state: added.result.newState as EngineState,
      }),
      childHandle: undefined,
      bystanderHandle: withBystander.joined,
      identity,
      issuer,
      bystander,
      child,
      parent,
      tokens,
      log,
    }
  }
  const withChild = await lowLevelWelcome({
    group: withBystander.author,
    identity: child,
    binding: childBinding,
  })
  return {
    publisher: withChild.author,
    childHandle: withChild.joined,
    bystanderHandle: withBystander.joined,
    identity,
    issuer,
    bystander,
    child,
    parent,
    tokens,
    log,
  }
}

async function afterIssuerProof(options: SetupOptions = {}) {
  const setup = await ownAgents(options)
  const built = await revokeWithProof({
    identity: identityForGroup(setup.publisher),
    group: setup.publisher,
    deny: [setup.issuer.id],
    log: asControllerLog(setup.log),
  })
  if (built.status !== 'built') throw new Error(`Proof not built: ${JSON.stringify(built)}`)
  await publishLedger(setup.tokens, built.result.newGroup)
  const child = setup.childHandle
  if (child == null) throw new Error('Missing child handle')
  await child.processMessage({
    resolveCarriedTokens: async () => built.result.carriedTokens,
    message: built.result.commitMessage,
  })
  return { ...setup, built, publisher: built.result.newGroup, childHandle: child }
}

function proofValue(entry: VerifiedLedgerEntry): DeviceValue {
  return entry.entry.value as DeviceValue
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('revocation cascade', () => {
  test('chainedLeafWithoutHolderEvidenceStillCascaded', async () => {
    const setup = await ownAgents({ unevidenced: true })
    const childIndex = setup.publisher.findMemberLeafIndex(setup.child.id)
    expect(childIndex).toBeDefined()
    const built = await revokeWithProof({
      identity: identityForGroup(setup.publisher),
      group: setup.publisher,
      deny: [setup.issuer.id],
      log: asControllerLog(setup.log),
    })
    expect(built.status).toBe('built')
    if (built.status !== 'built') throw new Error('Missing proof')
    const entry = built.result.newGroup.ledger.at(-1)?.verified
    if (entry == null) throw new Error('Missing proof entry')
    expect(proofValue(entry).revoked).toEqual([
      { did: setup.issuer.id },
      { did: setup.child.id, cascadedFrom: setup.issuer.id },
    ])
    expect(built.result.newGroup.findMemberLeafIndex(setup.child.id)).toBeUndefined()
    await expect(
      verifyLifecycleProof({
        group: setup.publisher,
        verified: {
          ...entry,
          entry: {
            ...entry.entry,
            value: { ...proofValue(entry), revoked: [{ did: setup.issuer.id }] },
          },
        } as VerifiedLedgerEntry<DeviceValue>,
      }),
    ).rejects.toMatchObject({ reason: 'effects-mismatch' })
  })

  test('evidencedChildSurvivesProofAndWelcome', async () => {
    const setup = await ownAgents()
    const built = await revokeWithProof({
      identity: identityForGroup(setup.publisher),
      group: setup.publisher,
      deny: [setup.issuer.id],
      log: asControllerLog(setup.log),
    })
    expect(built.status).toBe('built')
    if (built.status !== 'built') throw new Error('Missing proof')
    const entry = built.result.newGroup.ledger.at(-1)?.verified
    if (entry == null) throw new Error('Missing proof entry')
    expect(proofValue(entry).revoked).toEqual([{ did: setup.issuer.id }])
    expect(built.result.newGroup.findMemberLeafIndex(setup.issuer.id)).toBeUndefined()
    expect(built.result.newGroup.findMemberLeafIndex(setup.child.id)).toBeDefined()
    await expect(
      verifyLifecycleProof({
        group: setup.publisher,
        verified: {
          ...entry,
          entry: {
            ...entry.entry,
            value: {
              ...proofValue(entry),
              revoked: [
                { did: setup.issuer.id },
                { did: setup.child.id, cascadedFrom: setup.issuer.id },
              ],
            },
          },
        } as VerifiedLedgerEntry<DeviceValue>,
      }),
    ).rejects.toMatchObject({ reason: 'effects-mismatch' })

    await publishLedger(setup.tokens, built.result.newGroup)
    const child = setup.childHandle
    if (child == null) throw new Error('Missing child handle')
    await child.processMessage({
      resolveCarriedTokens: async () => built.result.carriedTokens,
      message: built.result.commitMessage,
    })
    expect(engineState(child).groupActiveState.kind).toBe('active')
    expect(child.epoch).toBe(built.result.newGroup.epoch)
    expect(child.registry.devices.get(setup.issuer.id)?.status).toBe('revoked')
    expect(child.findMemberLeafIndex(setup.issuer.id)).toBeUndefined()

    const joiner = await agent(81)
    const welcome = await welcomeBoundary({
      group: built.result.newGroup,
      identity: joiner,
      binding: await timedBinding({ identity: joiner, iat: 100, exp: 200 }),
    })
    const joined = await welcome.process()
    expect(joined.group.findMemberLeafIndex(setup.child.id)).toBeDefined()
    expect(joined.group.registry.devices.get(setup.issuer.id)?.status).toBe('revoked')
    const childLeaf = leafAt(
      engineState(joined.group).ratchetTree,
      joined.group.findMemberLeafIndex(setup.child.id) ?? -1,
    )
    if (childLeaf == null || !('identity' in childLeaf.credential))
      throw new Error('Missing child leaf')
    const binding = JSON.parse(new TextDecoder().decode(childLeaf.credential.identity)).controller
    expect(normalizeDID(readCapability(fixtureToken(binding.capabilityDigest)).payload.iss)).toBe(
      setup.issuer.id,
    )
  })

  test('deniedIssuerLeafWithoutHolderEvidenceRefusedInWelcome', async () => {
    const setup = await ownAgents({ unevidenced: true })
    const issuerIndex = setup.publisher.findMemberLeafIndex(setup.issuer.id)
    if (issuerIndex == null) throw new Error('Missing issuer')
    const token = await signLedgerEntry({
      identity: setup.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: setup.publisher.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects(setup.log.slice(1), setup.issuer.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog(setup.log.slice(1)),
          revoked: [{ did: setup.issuer.id }],
        },
      },
    })
    const forged = await rawCommit({
      group: setup.publisher,
      proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: issuerIndex } }],
      tokens: [token],
    })
    const forgedGroup = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: setup.publisher,
      state: forged.newState as EngineState,
    })
    await forgedGroup.applyLedgerEntries([token])
    expect(forgedGroup.registry.devices.get(setup.issuer.id)?.status).toBe('revoked')
    expect(forgedGroup.findMemberLeafIndex(setup.child.id)).toBeDefined()
    const joiner = await agent(81)
    const welcome = await welcomeBoundary({
      group: forgedGroup,
      identity: joiner,
      binding: await timedBinding({ identity: joiner, iat: 100, exp: 200 }),
    })
    const error = await welcome.process().then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(LeafBindingError)
    expect((error as LeafBindingError).reason).toBe('missing-holder-evidence')
  })

  test('repeatProofForSubjectWithExemptChildrenNotEffectsMismatch', async () => {
    const { built, publisher, childHandle, child, issuer, log } = await afterIssuerProof()
    expect(built.status).toBe('built')
    expect(publisher.findMemberLeafIndex(child.id)).toBeDefined()
    expect(childHandle.findMemberLeafIndex(child.id)).toBeDefined()
    expect(
      await revokeWithProof({
        identity: identityForGroup(publisher),
        group: publisher,
        deny: [issuer.id],
        log: asControllerLog(log),
      }),
    ).toEqual({
      status: 'already-revoked',
    })
    expect(
      await revokeWithProof({
        identity: identityForGroup(childHandle),
        group: childHandle,
        deny: [issuer.id],
        log: asControllerLog(log),
      }),
    ).toEqual({
      status: 'already-revoked',
    })
  })
})

describe('commit authentication of evidenced children', () => {
  test('survivorControlCommitAfterIssuerProofAccepted', async () => {
    const { publisher, childHandle, child, tokens } = await afterIssuerProof()
    const note = await signLedgerEntry({
      identity: child,
      entry: {
        type: 'test.note',
        groupID: childHandle.groupID,
        subject: child.id,
        value: 'after the proof',
      },
    })
    const committed = await commitLedgerEntries({
      identity: identityForGroup(childHandle),
      group: childHandle,
      tokens: [note],
    })
    await publishLedger(tokens, committed.newGroup)
    await publisher.processMessage({
      resolveCarriedTokens: async () => committed.carriedTokens,
      message: committed.commitMessage,
    })
    expect(publisher.epoch).toBe(committed.epoch)
    expect(publisher.ledger.at(-1)?.verified.entry.type).toBe('test.note')
    expect(publisher.findMemberLeafIndex(child.id)).toBeDefined()
  })

  test('survivorPublishesSecondRevocationBeforeRenewal', async () => {
    const { publisher, childHandle, bystander, log, tokens } = await afterIssuerProof()
    const second = await revokeWithProof({
      identity: identityForGroup(childHandle),
      group: childHandle,
      deny: [bystander.id],
      log: asControllerLog([...log, await revoke(log, bystander.id)]),
    })
    expect(second.status).toBe('built')
    if (second.status !== 'built') throw new Error('Missing second proof')
    const entry = second.result.newGroup.ledger.at(-1)?.verified
    if (entry == null) throw new Error('Missing second proof entry')
    expect(proofValue(entry).revoked).toEqual([{ did: bystander.id }])
    await publishLedger(tokens, second.result.newGroup)
    await publisher.processMessage({
      resolveCarriedTokens: async () => second.result.carriedTokens,
      message: second.result.commitMessage,
    })
    expect(publisher.epoch).toBe(second.result.epoch)
    expect(publisher.findMemberLeafIndex(bystander.id)).toBeUndefined()
    expect(publisher.registry.devices.get(bystander.id)?.status).toBe('revoked')
  })

  test('newlyIntroducedDeniedIssuerCapabilityRefusedInCommitPath', async () => {
    const { publisher, childHandle, child, issuer, parent, bystander, log, tokens } =
      await afterIssuerProof()
    const fresh = await timedBinding({ identity: child, iat: 120, exp: 200, issuer, parent })
    expect(fresh.holderGrantDigest).toBeDefined()
    const commit = await rawCommit({ group: childHandle, binding: fresh })
    await expectRejected({
      pending: publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, commit.commit)),
        message: encode(mlsMessageEncoder, commit.commit),
      }),
      reason: 'binding',
      cause: 'denied-issuer',
    })
    expect(publisher.epoch).toBe(childHandle.epoch)

    const proof = await revokeWithProof({
      identity: identityForGroup(childHandle),
      group: childHandle,
      deny: [bystander.id],
      log: asControllerLog([...log, await revoke(log, bystander.id)]),
    })
    if (proof.status !== 'built') throw new Error('Missing second proof')
    const bystanderIndex = childHandle.findMemberLeafIndex(bystander.id)
    if (bystanderIndex == null) throw new Error('Missing bystander')
    await publishLedger(tokens, proof.result.newGroup)
    const proofWithFreshLeaf = await rawCommit({
      group: childHandle,
      binding: fresh,
      proposals: [
        { proposalType: defaultProposalTypes.remove, remove: { removed: bystanderIndex } },
      ],
      tokens: proof.result.newGroup.ledgerTokens.slice(childHandle.ledgerTokens.length),
    })
    await expectRejected({
      pending: publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, proofWithFreshLeaf.commit)),
        message: encode(mlsMessageEncoder, proofWithFreshLeaf.commit),
      }),
      reason: 'binding',
      cause: 'denied-issuer',
    })
    expect(publisher.findMemberLeafIndex(bystander.id)).toBeDefined()
  })

  test('deniedIssuerCannotRenewAfterProof', async () => {
    const { publisher, childHandle, child, issuer, parent } = await afterIssuerProof()
    const fresh = await timedBinding({ identity: child, iat: 120, exp: 200, issuer, parent })
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(childHandle),
          now: Date.now,
          group: childHandle,
          binding: fresh,
        }),
      ),
    ).rejects.toMatchObject({
      reason: 'denied-issuer',
    })
    await expectRejected({
      pending: publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(
            encode(
              mlsMessageEncoder,
              (await rawCommit({ group: childHandle, binding: fresh })).commit,
            ),
          ),
        message: encode(
          mlsMessageEncoder,
          (await rawCommit({ group: childHandle, binding: fresh })).commit,
        ),
      }),
      reason: 'binding',
      cause: 'denied-issuer',
    })
    const newcomer = await agent(91)
    const bundle = await rawBundle({
      group: childHandle,
      identity: newcomer,
      binding: await timedBinding({ identity: newcomer, iat: 120, exp: 200, issuer, parent }),
    })
    const add = await rawCommit({
      group: childHandle,
      proposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ],
    })
    await expectRejected({
      pending: publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, add.commit)),
        message: encode(mlsMessageEncoder, add.commit),
      }),
      reason: 'binding',
      cause: 'denied-issuer',
    })
    await expectRejected({
      pending: publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(
            await lowLevelExternal({ group: publisher, identity: child, binding: fresh }),
          ),
        message: await lowLevelExternal({ group: publisher, identity: child, binding: fresh }),
      }),
      reason: 'binding',
      cause: 'denied-issuer',
    })
    expect(publisher.findMemberLeafIndex(newcomer.id)).toBeUndefined()
    expect(publisher.epoch).toBe(childHandle.epoch)
  })
})

describe('groups whose anchor names no controller', () => {
  test('evidencedChildOfRevokedDeviceRefusedInStandardGroup', async () => {
    const { group, identity, tokens } = await pipelineGroup({ standard: true })
    const manager = await agent(52)
    const issuer = await agent(51)
    const child = await agent(61)
    const withManager = await lowLevelWelcome({
      group,
      identity: manager,
      binding: await timedBinding({ identity: manager, iat: 90, exp: 200 }),
    })
    const withIssuer = await lowLevelWelcome({
      group: withManager.author,
      identity: issuer,
      binding: await timedBinding({ identity: issuer, iat: 90, exp: 200 }),
    })
    const parent = await parentGrant(issuer, 95)
    const withChild = await lowLevelWelcome({
      group: withIssuer.author,
      identity: child,
      binding: await timedBinding({ identity: child, iat: 110, exp: 200, issuer, parent }),
    })
    const { capability } = await buildManagementCapability({
      managerDID: manager.id,
      managerKey: manager.writeKey.publicKey,
    })
    const register = await signLedgerEntry({
      identity: manager,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: issuer.id,
        value: {
          op: 'register',
          controller: controllerID,
          capability: capability,
        },
      },
    })
    const registered = await commitWithEntries({
      identity: identityForGroup(withChild.author),
      group: withChild.author,
      proposals: [],
      enacted: [register],
      requireAdmin: false,
    })
    const publisher = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: withChild.author,
      state: nativeState(nativeState(registered.state)),
    })
    await publisher.applyLedgerEntries([register])
    await publishLedger(tokens, publisher)
    await withChild.joined.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(registered.commit),
      message: registered.commit,
    })

    const joiner = await agent(81)
    const entries = [
      await signLedgerEntry({
        identity: manager,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: group.groupID,
          subject: issuer.id,
          value: { op: 'revoke', capability },
        },
      }),
      await signLedgerEntry({
        identity,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: group.groupID,
          subject: joiner.id,
          value: 'member',
        },
      }),
    ]
    const issuerIndex = publisher.findMemberLeafIndex(issuer.id)
    if (issuerIndex == null) throw new Error('Missing issuer')
    const revoked = await rawCommit({
      group: publisher,
      proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: issuerIndex } }],
      tokens: entries,
    })
    const after = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: publisher,
      state: revoked.newState as EngineState,
    })
    await after.applyLedgerEntries(entries)
    const childAfter = await lowLevelApply(
      withChild.joined,
      encode(mlsMessageEncoder, revoked.commit),
    )
    await childAfter.applyLedgerEntries(entries)
    expect(after.anchor.controller).toBeUndefined()
    expect(after.registry.devices.get(issuer.id)?.status).toBe('revoked')
    expect(after.findMemberLeafIndex(child.id)).toBeDefined()
    expect(childAfter.epoch).toBe(after.epoch)

    const unchanged = await rawCommit({ group: childAfter })
    await expectRejected({
      pending: after.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, unchanged.commit)),
        message: encode(mlsMessageEncoder, unchanged.commit),
      }),
      reason: 'binding',
      cause: 'denied-issuer',
    })
    const welcome = await welcomeBoundary({
      group: after,
      identity: joiner,
      binding: await timedBinding({ identity: joiner, iat: 100, exp: 200 }),
    })
    const error = await welcome.process().then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(LeafBindingError)
    expect((error as LeafBindingError).reason).toBe('denied-issuer')
  })
})

describe('renewal order', () => {
  test('directCLeafReplacesNewerLeafOfRecordedRevokedIssuer', async () => {
    const { publisher, childHandle, child, issuer, tokens } = await afterIssuerProof()
    const current = childHandle.bindingOfDID(child.id)?.capabilityDigest
    if (current == null) throw new Error('Missing child capability')
    expect(readCapability(fixtureToken(current)).payload.iat).toBe(110)
    const direct = await timedBinding({ identity: child, iat: 105, exp: 200 })
    expect(childHandle.registry.devices.get(issuer.id)?.status).toBe('revoked')
    const renewal = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(childHandle),
        now: Date.now,
        group: childHandle,
        binding: direct,
      }),
    )
    await publishLedger(tokens, renewal.newGroup)
    await publisher.processMessage({
      resolveCarriedTokens: async () => renewal.carriedTokens,
      message: renewal.commitMessage,
    })
    expect(publisher.epoch).toBe(renewal.epoch)
    const installed = publisher.bindingOfDID(child.id)?.capabilityDigest
    if (installed == null) throw new Error('Missing installed capability')
    expect(readCapability(fixtureToken(installed)).payload).toMatchObject({
      iss: controllerID,
      iat: 105,
    })
    expect(readCapability(fixtureToken(installed)).payload.cap).toBeUndefined()
  })

  test('directCLeafOlderThanCurrentRefusedWhenIssuerNotRevoked', async () => {
    const setup = await ownAgents()
    const childHandle = setup.childHandle
    if (childHandle == null) throw new Error('Missing child handle')
    expect(childHandle.registry.devices.get(setup.issuer.id)?.status).not.toBe('revoked')
    const direct = await timedBinding({ identity: setup.child, iat: 105, exp: 200 })
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(childHandle),
          now: Date.now,
          group: childHandle,
          binding: direct,
        }),
      ),
    ).rejects.toMatchObject({
      reason: 'renewal-order',
    })
    await expectRejected({
      pending: setup.publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(
            encode(
              mlsMessageEncoder,
              (await rawCommit({ group: childHandle, binding: direct })).commit,
            ),
          ),
        message: encode(
          mlsMessageEncoder,
          (await rawCommit({ group: childHandle, binding: direct })).commit,
        ),
      }),
      reason: 'binding',
      cause: 'renewal-order',
    })
    const afterRev = await timedBinding({
      identity: setup.child,
      iat: 105,
      exp: 200,
      prefix: setup.log,
    })
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(childHandle),
          now: Date.now,
          group: childHandle,
          binding: afterRev,
        }),
      ),
    ).rejects.toMatchObject({
      reason: 'renewal-order',
    })
    await expectRejected({
      pending: setup.publisher.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(
            encode(
              mlsMessageEncoder,
              (await rawCommit({ group: childHandle, binding: afterRev })).commit,
            ),
          ),
        message: encode(
          mlsMessageEncoder,
          (await rawCommit({ group: childHandle, binding: afterRev })).commit,
        ),
      }),
      reason: 'binding',
      cause: 'renewal-order',
    })
  })

  test('directCLeafReplacementKeepsOtherChecks', async () => {
    const { childHandle, child } = await afterIssuerProof()
    const controller = await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: asControllerLog([inception]),
    })
    const wrongKey: ControllerBinding = {
      id: controllerID,
      head: fixtureHead([inception]),
      capabilityDigest: rememberToken(
        stringifyToken(
          await controller.signToken({
            payload: {
              sub: controllerID,
              aud: child.id,
              act: 'authenticate',
              res: 'kumiai/mls-leaf',
              cnf: audienceConfirmation({
                alg: 'EdDSA',
                publicKey: (await agent(99)).writeKey.publicKey,
              }),
              iat: 105,
              exp: 200,
            },
          }),
        ),
      ),
    }
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(childHandle),
          now: Date.now,
          group: childHandle,
          binding: wrongKey,
        }),
      ),
    ).rejects.toMatchObject({
      reason: 'confirmation-invalid',
    })

    const otherSeed = new Uint8Array(32).fill(32)
    const otherInception = await createInception({ seed: otherSeed, profile: 0 })
    const otherID = didFromInception(otherInception.event)
    const other = await createControllerIdentity({
      seed: otherSeed,
      profile: 0,
      log: asControllerLog([otherInception]),
    })
    const otherController: ControllerBinding = {
      id: otherID,
      head: fixtureHead([otherInception]),
      capabilityDigest: rememberToken(
        stringifyToken(
          await other.signToken({
            payload: {
              sub: otherID,
              aud: child.id,
              act: 'authenticate',
              res: 'kumiai/mls-leaf',
              cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: child.writeKey.publicKey }),
              iat: 105,
              exp: 200,
            },
          }),
        ),
      ),
    }
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(childHandle),
          now: Date.now,
          group: childHandle,
          binding: otherController,
        }),
      ),
    ).rejects.toMatchObject({
      reason: 'controller-mismatch',
    })

    const overlong = await timedBinding({ identity: child, iat: 105, exp: 105 + 86_401 })
    await expect(
      renewLeaf(
        fixtureOptions({
          identity: identityForGroup(childHandle),
          now: Date.now,
          group: childHandle,
          binding: overlong,
        }),
      ),
    ).rejects.toMatchObject({
      reason: 'lifetime-cap',
    })

    const late = await afterIssuerProof({ parentIat: 108 })
    const regressing = await timedBinding({ identity: late.child, iat: 102, exp: 200 })
    const commit = await rawCommit({ group: late.childHandle, binding: regressing })
    const error = await late.publisher
      .processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, commit.commit)),
        message: encode(mlsMessageEncoder, commit.commit),
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      )
    expect(error).toBeInstanceOf(CommitRejectedError)
    expect((error as CommitRejectedError).reason).toBe('floor')
    expect((error as Error).cause).toBeInstanceOf(RevokeProofError)
    expect((error as Error).cause).toMatchObject({ reason: 'time-regression' })
  })
})

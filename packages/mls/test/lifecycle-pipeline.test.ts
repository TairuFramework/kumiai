import { audienceConfirmation } from '@kokuin/capability'
import {
  createControllerIdentity,
  createRemove,
  createRenew,
  createReset,
  createRotate,
  epochHeads,
  snapshotOf,
} from '@kokuin/controller'
import { stringifyToken } from '@kokuin/token'
import {
  createProposal,
  defaultProposalTypes,
  encode,
  type LeafIndex,
  mlsMessageEncoder,
  nodeTypes,
} from 'ts-mls'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { GROUP_ANCHOR_EXTENSION_TYPE } from '../src/anchor.js'
import { asControllerLog, foldControllerLog } from '../src/controller-log.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { incomingFacts } from '../src/engine/incoming.js'
import { type NativeState as EngineState, nativeState } from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import { StandaloneProposalRefusedError } from '../src/errors.js'
import { commitWithEntries } from '../src/group-commit.js'
import { addDevice } from '../src/group-device.js'
import {
  buildCommitPolicyContext,
  CommitRejectedError,
  type GroupHandle,
  registryAt,
} from '../src/group-handle.js'
import { publishControllerLog, renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { readLedgerHead } from '../src/head.js'
import { HISTORY_HORIZON, historySize } from '../src/history.js'
import { requestLeave } from '../src/leaving.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import {
  isLapsed,
  prepareLifecycleGate,
  treeTime,
  validateEntry,
  validateWelcomeTree,
} from '../src/lifecycle.js'
import {
  type ControllerProjection,
  controllerProjection,
  DEVICE_ENTRY_TYPE,
} from '../src/registry.js'
import {
  bindingTokens,
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
} from './fixtures/capability-tokens.js'
import { denyEffects, revokeChain, snapshotForChain } from './fixtures/controller-chain.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup } from './fixtures/device.js'
import { joinBoundDevice } from './fixtures/device-harness.js'
import {
  commitProposals,
  reconstructGroup as deriveGroup,
  engineContext,
  engineState,
  publicPackageBytes,
  treeSnapshot,
} from './fixtures/engine.js'
import { leaveWorld } from './fixtures/leaving.js'
import { controllerSeed, publish } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  belowGateWelcome,
  controllerID,
  inception,
  lowLevelExternal,
  lowLevelWelcome,
  pipelineGroup,
  rawAdd,
  rawApplication,
  rawCommit,
  rawUpdate,
  timedBinding,
  welcomeBoundary,
} from './fixtures/lifecycle-pipeline.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(100_000)
})
afterEach(() => {
  vi.restoreAllMocks()
})

test.each(['author', 'receiver'] as const)(
  '%s refuses an absent-target revoke with a renewing committer path',
  async (side) => {
    const { group, identity, tokens } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
    })
    const target = await agent(81)
    const revoke = await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject: target.id,
    })
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: author.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects([revoke], target.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([revoke]),
          revoked: [{ did: target.id }],
        },
      },
    })
    const entryID = ledgerEntryDigest(token)
    tokens.set(entryID, token)
    const result = await rawCommit({
      group: author,
      binding: await timedBinding({ identity, iat: 100, exp: 201 }),
      tokens: [token],
    })
    const previous = side === 'author' ? engineState(author) : engineState(joined)
    if (side === 'receiver') {
      await expect(
        joined.processMessage({
          resolveCarriedTokens: async () =>
            fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
          message: encode(mlsMessageEncoder, result.commit),
        }),
      ).rejects.toMatchObject({ detail: 'invalid', cause: { detail: 'identity-change' } })
      expect(engineState(joined)).toBe(previous)
      expect(joined.ledgerTokens).not.toContain(token)
    } else {
      const verified = await verifyLedgerEntry({ token })
      if (verified == null) throw new Error('Invalid revoke fixture')
      const fold = await foldEnvelope({
        tokens: fixtureLookup(),
        anchor: author.anchor,
        baseRoster: author.roster,
        baseRegistry: author.registry,
        baseHub: null,
        baseRemoved: new Set(),
        entries: [{ verified, entryID }],
        groupID: author.groupID,
        context: {
          controllerID,
          memberController: (did) => author.bindingOfDID(did)?.controller,
        },
      })
      if (!fold.ok) throw new Error(fold.reason)
      const context = buildCommitPolicyContext(author, {
        baseRoster: author.roster,
        candidateRoster: fold.roster,
        entryIDs: [entryID],
        enactedDeviceEntries: [{ subject: target.id, op: 'revoke' }],
        enactedRemovals: [],
      })
      const gate = await prepareLifecycleGate({
        group: author,
        entries: [verified],
        candidateRegistry: fold.registry,
        context,
      })
      await gate.check(
        incomingFacts(engineState(group) as EngineState, {
          kind: 'commit',
          senderLeafIndex: author.ownLeafIndex as LeafIndex,
          proposals: [
            {
              senderLeafIndex: author.ownLeafIndex as LeafIndex,
              proposal: {
                proposalType: defaultProposalTypes.group_context_extensions,
                groupContextExtensions: { extensions: result.newState.groupContext.extensions },
              },
            },
          ],
        }),
      )
      await expect(gate.postApply(result.newState as EngineState)).rejects.toMatchObject({
        detail: 'identity-change',
      })
      expect(engineState(author)).toBe(previous)
      expect(author.ledgerTokens).not.toContain(token)
    }
    const preserved = await commitWithEntries({
      identity: identityForGroup(author),
      group: author,
      proposals: [],
      enacted: [token],
      requireAdmin: false,
    })
    expect(nativeState(nativeState(preserved.state)).groupContext.epoch).toBe(author.epoch + 1n)
    if (side === 'receiver') {
      await joined.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(preserved.commit),
        message: preserved.commit,
      })
      expect(joined.ledgerTokens).toContain(token)
    }
  },
)

test('processWelcome accepts existing lapsed leaves after admission advances tree time', async () => {
  const { group, identity } = await pipelineGroup()
  const bob = await agent(61)
  const fixture = await welcomeBoundary({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 201, exp: 300 }),
  })
  const { group: joined } = await fixture.process()
  expect(await treeTime({ group: joined, controllerID })).toBe(201)
  const existing = engineState(joined).ratchetTree[0]
  const admitted = engineState(joined).ratchetTree[joined.ownLeafIndex * 2]
  if (existing?.nodeType !== nodeTypes.leaf || admitted?.nodeType !== nodeTypes.leaf)
    throw new Error('Missing Welcome leaves')
  expect(joined.bindingOfDID(identity.id)?.controller).toBe(controllerID)
  expect(await isLapsed({ group: joined, leaf: ownedLeaf(existing.leaf) })).toBe(true)
  expect(await isLapsed({ group: joined, leaf: ownedLeaf(admitted.leaf) })).toBe(false)
})

test.each([99, 100])('processWelcome refuses an admitted leaf expiring at %s', async (exp) => {
  const { group } = await pipelineGroup()
  const bob = await agent(61)
  const fixture = await welcomeBoundary({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp }),
  })
  await expect(fixture.process()).rejects.toMatchObject({ detail: 'lapsed' })
})

describe('mandatory entry gates', () => {
  test('an accepting caller cannot admit a floating Add', async () => {
    const { group } = await pipelineGroup()
    const added = await rawAdd({ group, identity: await agent(61) })
    const previous = engineState(group)
    await expect(
      group.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
        message: added.message,
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
    expect(engineState(group)).toBe(previous)
  })

  test.each([100, 99])('an Add with expiry %s does not pass strict tree time', async (exp) => {
    const { group } = await pipelineGroup()
    const identity = await agent(61)
    const added = await rawAdd({
      group,
      identity,
      binding: await timedBinding({ identity, iat: 90, exp }),
    })
    await expect(
      group.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
        message: added.message,
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
  })

  test('a child issuance time cannot advance controller tree time', async () => {
    const { group } = await pipelineGroup()
    const trusted = await agent(71)
    const identity = await agent(61)
    const signer = await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: asControllerLog([inception]),
    })
    const parent = stringifyToken(
      await signer.signToken({
        payload: {
          sub: controllerID,
          aud: trusted.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: trusted.writeKey.publicKey }),
          iat: 90,
          exp: 10000,
        },
      }),
    )
    const added = await rawAdd({
      group,
      identity,
      binding: await timedBinding({ identity, iat: 5000, exp: 6000, parent, issuer: trusted }),
    })
    const before = await treeTime({ group, controllerID })
    expect(before).toBe(100)
    await group.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
      message: added.message,
    })
    expect(await treeTime({ group, controllerID })).toBe(before)
  })

  test.each([86400, 86401])(
    'Welcome enforces the anchored direct lifetime %s',
    async (lifetime) => {
      const { group } = await pipelineGroup()
      const identity = await agent(61)
      const { joined } = await lowLevelWelcome({
        group,
        identity,
        binding: await timedBinding({ identity, iat: 100, exp: 100 + lifetime }),
      })
      const result = validateWelcomeTree(joined)
      if (lifetime === 86400) await expect(result).resolves.toBeUndefined()
      else await expect(result).rejects.toMatchObject({ detail: 'lifetime-cap' })
    },
  )

  test('external replacement cannot float under an accepting caller', async () => {
    const { group } = await pipelineGroup()
    const identity = await agent(61)
    const { author } = await lowLevelWelcome({
      group,
      identity,
      binding: await timedBinding({ identity, iat: 90, exp: 200 }),
    })
    const message = await lowLevelExternal({ group: author, identity })
    await expect(
      author.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(message),
        message,
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
  })

  test('external replacement keeps identity and cannot lower tree time', async () => {
    const { group } = await pipelineGroup()
    const identity = await agent(61)
    const { author } = await lowLevelWelcome({
      group,
      identity,
      binding: await timedBinding({ identity, iat: 110, exp: 200 }),
    })
    const message = await lowLevelExternal({
      group: author,
      identity,
      binding: await timedBinding({ identity, iat: 105, exp: 200 }),
    })
    await expect(
      author.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(message),
        message,
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
  })

  test('a member Remove cannot be authorised by an accepting caller', async () => {
    const { group } = await pipelineGroup()
    const identity = await agent(61)
    const { author } = await lowLevelWelcome({
      group,
      identity,
      binding: await timedBinding({ identity, iat: 90, exp: 200 }),
    })
    const result = await rawCommit({
      group: author,
      proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: 1 } }],
    })
    await expect(
      author.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
        message: encode(mlsMessageEncoder, result.commit),
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
  })

  test('standard groups still reject a bound-to-floating replacement', async () => {
    const { group } = await pipelineGroup()
    const previous = engineState(group).ratchetTree[0]
    if (previous?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
    const { group: standard } = await pipelineGroup({ standard: true })
    const floating = engineState(standard).ratchetTree[0]
    if (floating?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
    await expect(
      validateEntry({
        judging: {
          tokens: fixtureLookup(),
          registry: standard.registry,
          stage: 'full',
          mode: 'admit',
        },
        group: standard,
        leaf: ownedLeaf(floating.leaf),
        previous: ownedLeaf(previous.leaf),
      }),
    ).rejects.toMatchObject({
      detail: 'identity-change',
    })
  })

  test('author results must pass the same admission gate', async () => {
    const { group } = await pipelineGroup()
    const added = await rawAdd({ group, identity: await agent(61) })
    await expect(
      commitWithEntries({
        identity: identityForGroup(group),
        ratchetTreeExtension: true,
        group,
        proposals: commitProposals([
          {
            proposalType: defaultProposalTypes.add,
            add: { keyPackage: added.bundle.publicPackage },
          },
        ]),
        enacted: [],
        requireAdmin: false,
      }),
    ).rejects.toThrow()
  })
})

async function threeMembers() {
  const { group, identity } = await pipelineGroup()
  const bob = await agent(61)
  const first = await lowLevelWelcome({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp: 99 }),
  })
  const carol = await agent(71)
  const second = await lowLevelWelcome({
    group: first.author,
    identity: carol,
    binding: await timedBinding({ identity: carol, iat: 95, exp: 200 }),
  })
  await first.joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(second.message),
    message: second.message,
  })
  return {
    author: second.author,
    bob: first.joined,
    survivor: second.joined,
    identity,
    bobIdentity: bob,
  }
}

describe('path, clock and lapse gates', () => {
  test('lapse refusal happens before a decrypt generation or persistence is consumed', async () => {
    const setup = await threeMembers()
    const message = await rawApplication(setup.bob)
    const previous = engineState(setup.survivor)
    const persist = vi.fn()
    await expect(setup.survivor.decrypt({ message })).rejects.toMatchObject({ detail: 'lapsed' })
    await expect(
      setup.survivor.decryptStaged({ message, opts: {}, persist }),
    ).rejects.toMatchObject({
      detail: 'lapsed',
    })
    expect(engineState(setup.survivor)).toBe(previous)
    expect(persist).not.toHaveBeenCalled()
    await expect(setup.bob.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toMatchObject({
      detail: 'lapsed',
    })
  })

  test('a lapsed sender can only commit a renewal of its own leaf', async () => {
    const setup = await threeMembers()
    const stale = await rawCommit({ group: setup.bob })
    await expect(
      setup.survivor.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, stale.commit)),
        message: encode(mlsMessageEncoder, stale.commit),
      }),
    ).rejects.toMatchObject({ detail: 'lapse' })
    const renewal = await rawCommit({
      group: setup.bob,
      binding: await timedBinding({ identity: setup.bobIdentity, iat: 100, exp: 200 }),
    })
    await expect(
      setup.survivor.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, renewal.commit)),
        message: encode(mlsMessageEncoder, renewal.commit),
      }),
    ).resolves.toBeNull()
  })

  test('a Remove keeps the committer credential and rejection leaves delayed decrypt usable', async () => {
    const setup = await threeMembers()
    const delayed = await rawApplication(setup.author)
    const result = await rawCommit({
      group: setup.author,
      proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: 1 } }],
      binding: await timedBinding({ identity: setup.identity, iat: 100, exp: 201 }),
    })
    const previous = engineState(setup.survivor)
    const message = encode(mlsMessageEncoder, result.commit)
    await expect(
      setup.survivor.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(message),
        message,
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
    expect(engineState(setup.survivor)).toBe(previous)
    expect(
      new TextDecoder().decode((await setup.survivor.decrypt({ message: delayed })).payload),
    ).toBe('delayed')
    const extra = await timedBinding({ identity: await agent(91), iat: 100, exp: 200 })
    await expect(
      setup.bob.clone().processMessage({
        message,
        resolveCarriedTokens: async () => [...result.carriedTokens, ...bindingTokens(extra)],
      }),
    ).rejects.toMatchObject({ detail: 'binding', cause: { detail: 'capability-invalid' } })
    await setup.bob.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(message),
      message,
    })
    expect(engineState(setup.bob).groupActiveState.kind).toBe('removedFromGroup')
  })

  test('a path cannot renew under a different controller even with an accepting caller', async () => {
    const { group, identity } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
    })
    const binding = await timedBinding({ identity, iat: 100, exp: 201 })
    const result = await rawCommit({
      group: author,
      binding: { ...binding, id: 'did:kokuin:foreign' },
    })
    const previous = engineState(joined)
    await expect(
      joined.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
        message: encode(mlsMessageEncoder, result.commit),
      }),
    ).rejects.toThrow()
    expect(engineState(joined)).toBe(previous)
  })

  test('Update keeps identity under an accepting caller', async () => {
    const { group } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
    })
    const replacement = await createFixtureIdentity({
      writeSeed: (await agent(61)).writeKey.privateKey,
    })
    const update = await rawUpdate({
      group: joined,
      identity: replacement,
      binding: await timedBinding({ identity: replacement, iat: 100, exp: 200 }),
    })
    await expect(
      author.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(update),
        message: update,
      }),
    ).rejects.toBeInstanceOf(StandaloneProposalRefusedError)
  })

  test('removing time 100 requires a clock and preserves floor through a renewal at 95', async () => {
    const { group, tokens } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
    })
    const proposal = await createProposal({
      context: engineContext(author),
      state: engineState(author),
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
    })
    await joined.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, proposal.message)),
      message: encode(mlsMessageEncoder, proposal.message),
    })
    const withoutClock = await rawCommit({ group: joined })
    const receiver = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: author,
      state: proposal.newState as EngineState,
    })
    await expect(
      receiver.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, withoutClock.commit)),
        message: encode(mlsMessageEncoder, withoutClock.commit),
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
    const clock = await signLedgerEntry({
      identity: bob,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: joined.groupID,
        subject: controllerID,
        value: { op: 'clock', time: 100 },
      },
    })
    tokens.set(ledgerEntryDigest(clock), clock)
    const result = await rawCommit({ group: joined, tokens: [clock] })
    await receiver.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
      message: encode(mlsMessageEncoder, result.commit),
    })
    expect(engineState(receiver).groupActiveState.kind).toBe('removedFromGroup')
    const next = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: joined,
      state: result.newState as EngineState,
    })
    await next.applyLedgerEntries([clock])
    expect(next.registry.controllers.get(controllerID)?.timeFloor).toBe(100)
    expect(await treeTime({ group: next, controllerID })).toBe(100)
    const renewal = await rawCommit({
      group: next,
      binding: await timedBinding({ identity: bob, iat: 95, exp: 200 }),
    })
    expect(
      await treeTime({
        group: await deriveGroup({
          capabilityTokens: [...fixtureLookup().held.values()],
          group: next,
          state: renewal.newState as EngineState,
        }),
        controllerID,
      }),
    ).toBe(100)
  })

  test('proof Removes must equal exactly the derived targets', async () => {
    const setup = await threeMembers()
    const revoke = await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject: setup.bobIdentity.id,
    })
    const token = await signLedgerEntry({
      identity: setup.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: setup.author.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects([revoke], setup.bobIdentity.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([revoke]),
          revoked: [{ did: setup.bobIdentity.id }],
        },
      },
    })
    await expect(
      commitWithEntries({
        identity: identityForGroup(setup.author),
        group: setup.author,
        proposals: [],
        enacted: [token],
        requireAdmin: false,
      }),
    ).rejects.toMatchObject({ detail: 'removes-mismatch' })
    const result = await commitWithEntries({
      identity: identityForGroup(setup.author),
      group: setup.author,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.remove, remove: { removed: 1 } },
      ]),
      enacted: [token],
      requireAdmin: false,
    })
    expect(nativeState(nativeState(result.state)).ratchetTree[2]).toBeUndefined()
  })

  test('a proof cannot absorb an Add and two clocks cannot share a commit', async () => {
    const { group, identity } = await pipelineGroup()
    const revoke = await revokeChain({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      chain: [inception],
      subject: (await agent(81)).id,
    })
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects([revoke], (await agent(81)).id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([revoke]),
          revoked: [{ did: (await agent(81)).id }],
        },
      },
    })
    const add = await rawAdd({
      group,
      identity: await agent(61),
      binding: await timedBinding({ identity: await agent(61), iat: 100, exp: 200 }),
    })
    await expect(
      commitWithEntries({
        identity: identityForGroup(group),
        ratchetTreeExtension: true,
        group,
        proposals: commitProposals([
          { proposalType: defaultProposalTypes.add, add: { keyPackage: add.bundle.publicPackage } },
        ]),
        enacted: [token],
        requireAdmin: false,
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
    const clocks = await Promise.all(
      [90, 95].map((time) =>
        signLedgerEntry({
          identity,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: group.groupID,
            subject: controllerID,
            value: { op: 'clock', time },
          },
        }),
      ),
    )
    await expect(
      commitWithEntries({
        identity: identityForGroup(group),
        group,
        proposals: [],
        enacted: clocks,
        requireAdmin: false,
      }),
    ).rejects.toMatchObject({ detail: 'effects-mismatch' })
  })
})

describe('lifetime and admission boundaries', () => {
  test.each([
    { leafLifetime: 86400, lifetime: 86400, accepted: true },
    { leafLifetime: 86400, lifetime: 86401, accepted: false },
    { leafLifetime: 3600, lifetime: 3600, accepted: true },
    { leafLifetime: 3600, lifetime: 3601, accepted: false },
  ])(
    'direct lifetimes at Add, Update, external and Welcome: $leafLifetime/$lifetime',
    async ({ leafLifetime, lifetime, accepted }) => {
      for (const boundary of ['add', 'update', 'external', 'welcome']) {
        const { group } = await pipelineGroup({ leafLifetime })
        const bob = await agent(61)
        const binding = await timedBinding({ identity: bob, iat: 100, exp: 100 + lifetime })
        let result: Promise<unknown>
        if (boundary === 'add') {
          const added = await rawAdd({ group, identity: bob, binding })
          result = group.processMessage({
            resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
            message: added.message,
          })
        } else if (boundary === 'welcome') {
          const fixture = await welcomeBoundary({ group, identity: bob, binding })
          result = fixture.process()
        } else {
          const { author, joined } = await lowLevelWelcome({
            group,
            identity: bob,
            binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
          })
          result = author.processMessage({
            resolveCarriedTokens: async () =>
              fixtureCarriedTokens(
                boundary === 'update'
                  ? encode(mlsMessageEncoder, (await rawCommit({ group: joined, binding })).commit)
                  : await lowLevelExternal({ group: author, identity: bob, binding }),
              ),
            message:
              boundary === 'update'
                ? encode(mlsMessageEncoder, (await rawCommit({ group: joined, binding })).commit)
                : await lowLevelExternal({ group: author, identity: bob, binding }),
          })
        }
        if (accepted) await expect(result).resolves.toBeDefined()
        else if (boundary === 'update')
          await expect(result).rejects.toMatchObject({
            name: 'CommitRejectedError',
            detail: 'binding',
            cause: { detail: 'lifetime-cap' },
          })
        else await expect(result).rejects.toThrow()
      }
    },
  )

  test.each([
    { limit: 2592000, lifetime: 2592000, accepted: true },
    { limit: 2592000, lifetime: 2592001, accepted: false },
    { limit: 86400, lifetime: 86400, accepted: true },
    { limit: 86400, lifetime: 86401, accepted: false },
  ])(
    'trusted grant lifetimes at every entry: $limit/$lifetime',
    async ({ limit, lifetime, accepted }) => {
      for (const boundary of ['add', 'update', 'external', 'welcome']) {
        const { group } = await pipelineGroup({ trustedGrantLifetime: limit })
        const bob = await agent(61)
        const trusted = await agent(71)
        const parent = fixtureToken(
          (await timedBinding({ identity: trusted, iat: 90, exp: 90 + lifetime })).capabilityDigest,
        )
        const binding = await timedBinding({
          identity: bob,
          iat: 100,
          exp: 200,
          parent,
          issuer: trusted,
        })
        let result: Promise<unknown>
        if (boundary === 'add') {
          const added = await rawAdd({ group, identity: bob, binding })
          result = group.processMessage({
            resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
            message: added.message,
          })
        } else if (boundary === 'welcome') {
          const fixture = await welcomeBoundary({ group, identity: bob, binding })
          result = fixture.process()
        } else {
          const { author, joined } = await lowLevelWelcome({
            group,
            identity: bob,
            binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
          })
          result = author.processMessage({
            resolveCarriedTokens: async () =>
              fixtureCarriedTokens(
                boundary === 'update'
                  ? encode(mlsMessageEncoder, (await rawCommit({ group: joined, binding })).commit)
                  : await lowLevelExternal({ group: author, identity: bob, binding }),
              ),
            message:
              boundary === 'update'
                ? encode(mlsMessageEncoder, (await rawCommit({ group: joined, binding })).commit)
                : await lowLevelExternal({ group: author, identity: bob, binding }),
          })
        }
        if (accepted) await expect(result).resolves.toBeDefined()
        else if (boundary === 'update')
          await expect(result).rejects.toMatchObject({
            name: 'CommitRejectedError',
            detail: 'binding',
            cause: { detail: 'lifetime-cap' },
          })
        else await expect(result).rejects.toThrow()
      }
    },
  )

  test('processMessage also refuses a lapsed application sender before opening', async () => {
    const setup = await threeMembers()
    const message = await rawApplication(setup.bob)
    const previous = engineState(setup.survivor)
    await expect(
      setup.survivor.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(message),
        message,
      }),
    ).rejects.toMatchObject({
      detail: 'lapsed',
    })
    expect(engineState(setup.survivor)).toBe(previous)
  })

  test('expiry equal to tree time is live for sending but cannot enter', async () => {
    const { group } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 100 }),
    })
    const message = await joined.encrypt({ plaintext: new Uint8Array([7]) })
    expect((await author.decrypt({ message })).payload).toEqual(new Uint8Array([7]))
  })

  test('a renewal preserves delayed traffic from its old epoch', async () => {
    const { group, identity } = await pipelineGroup()
    const bob = await agent(61)
    const { author, joined } = await lowLevelWelcome({
      group,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
    })
    const delayed = await rawApplication(author)
    const renewal = await rawCommit({
      group: author,
      binding: await timedBinding({ identity, iat: 101, exp: 201 }),
    })
    await joined.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, renewal.commit)),
      message: encode(mlsMessageEncoder, renewal.commit),
    })
    const opened = await joined.decrypt({ message: delayed })
    expect(new TextDecoder().decode(opened.payload)).toBe('delayed')
    expect(opened.senderDID).toBe(identity.id)
  })

  test('standard groups exclude lifecycle floors and allow a one-time binding', async () => {
    const { group, identity } = await pipelineGroup({ standard: true })
    const leaf = engineState(group).ratchetTree[0]
    if (leaf?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
    const bound = {
      ...leaf.leaf,
      credential: makeMLSCredential({
        identity,
        controller: await timedBinding({ identity, iat: 90, exp: 200 }),
      }),
    }
    ;(group.registry.controllers as Map<string, ControllerProjection>).set(controllerID, {
      ...controllerProjection(),
      genFloor: 99,
      timeFloor: 1000,
    })
    expect(await treeTime({ group, controllerID })).toBe(0)
    await expect(
      validateEntry({
        judging: {
          tokens: fixtureLookup(),
          registry: group.registry,
          stage: 'full',
          mode: 'admit',
        },
        group,
        leaf: ownedLeaf(bound),
        previous: ownedLeaf(leaf.leaf),
      }),
    ).resolves.toBeUndefined()
  })

  test('entry refuses a revoked subject even when its leaf is floating in a standard group', async () => {
    const { group, identity: admin } = await pipelineGroup({ standard: true })
    const identity = await agent(61)
    const bundle = await rawAdd({ group, identity })
    const tokens = []
    for (const op of ['register', 'revoke']) {
      tokens.push(
        await signLedgerEntry({
          identity: admin,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: group.groupID,
            subject: identity.id,
            value: { op, controller: controllerID },
          },
        }),
      )
    }
    await group.applyLedgerEntries(tokens)
    expect(group.registry.devices.get(identity.id)?.status).toBe('revoked')
    await expect(
      group.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bundle.message),
        message: bundle.message,
      }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
  })
})

describe('consensus history and composition', () => {
  test('lifecycle Add and removal count ledger history independently of resolved leaf chains', async () => {
    const { group } = await pipelineGroup()
    const rotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: await snapshotForChain(controllerID, [inception]),
      seal: 'h'.repeat(HISTORY_HORIZON + 1),
    })
    const peer = await agent(80)
    const added = await lowLevelWelcome({
      group,
      identity: peer,
      binding: await timedBinding({
        identity: peer,
        iat: 90,
        exp: 99,
        prefix: [inception, rotation],
      }),
    })
    const entries = group.ledger.map(({ verified }) => verified)
    expect(historySize({ tree: added.author.members(), entries })).toBe(
      historySize({ tree: group.members(), entries }),
    )
    expect(historySize({ tree: added.author.members(), entries: [] })).toBe(0)
    const target = added.author.findMemberLeafIndex(peer.id)
    if (target == null) throw new Error('Missing target')
    const removal = await commitWithEntries({
      identity: identityForGroup(added.author),
      group: added.author,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.remove, remove: { removed: target } },
      ]),
      enacted: [],
      requireAdmin: false,
    })
    await added.joined.processMessage({
      message: removal.commit,
      resolveCarriedTokens: async () => removal.carriedTokens,
    })
    expect(historySize({ tree: added.author.members(), entries })).toBe(
      historySize({ tree: group.members(), entries }),
    )
  }, 30000)

  test('standard groups have no history horizon', async () => {
    const { group } = await pipelineGroup({ standard: true })
    const tree = engineState(group).ratchetTree.slice()
    const leaf = tree[0]
    if (leaf?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
    const rotation = await createRotate({
      seed: controllerSeed,
      profile: 0,
      did: controllerID,
      prior: inception.event,
      snapshot: await snapshotForChain(controllerID, [inception]),
      seal: 'h'.repeat(Math.ceil(HISTORY_HORIZON / 12)),
    })
    const identity = await agent(61)
    const bundle = await rawAdd({
      group,
      identity,
      binding: await timedBinding({ identity, iat: 100, exp: 200, prefix: [inception, rotation] }),
    })
    for (let index = 0; index < 12; index++) {
      tree.push(undefined, { nodeType: nodeTypes.leaf, leaf: bundle.bundle.publicPackage.leafNode })
    }
    const large = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: {
        ...engineState(group),
        ratchetTree: tree,
      } as EngineState,
    })
    expect(historySize({ tree: treeSnapshot(tree), entries: [] })).toBe(0)
    const gate = await prepareLifecycleGate({
      group: large,
      entries: [],
      candidateRegistry: large.registry,
      context: policyContext(large),
    })
    await expect(
      gate.check(
        incomingFacts(engineState(large) as EngineState, {
          kind: 'commit',
          senderLeafIndex: 0 as LeafIndex,
          proposals: [],
        }),
      ),
    ).resolves.not.toThrow()
  })

  test('the generation floor refuses both entry and an external replacement', async () => {
    const { group, identity } = await pipelineGroup()
    const reset = await createReset({ seed: controllerSeed, profile: 0, gen: 1 })
    const prefix = [inception, reset]
    const renewal = await rawCommit({
      group,
      binding: await timedBinding({ identity, iat: 100, exp: 200, prefix }),
    })
    const renewed = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: renewal.newState as EngineState,
    })
    const bob = await agent(61)
    const { author } = await lowLevelWelcome({
      group: renewed,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 100, exp: 200, prefix }),
    })
    const token = await signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: author.groupID,
        subject: controllerID,
        value: {
          effects: [],
          removed: [],
          op: 'reset',
          proof: asControllerLog(prefix),
          revoked: [],
        },
      },
    })
    const result = await commitWithEntries({
      identity: identityForGroup(author),
      group: author,
      proposals: [],
      enacted: [token],
      requireAdmin: false,
    })
    const installed = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: author,
      state: nativeState(nativeState(result.state)),
    })
    await installed.applyLedgerEntries([token])
    const message = await lowLevelExternal({
      group: installed,
      identity: bob,
      binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
    })
    await expect(
      installed.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(message),
        message,
      }),
    ).rejects.toMatchObject({ detail: 'floor' })
    const stale = await rawAdd({
      group: installed,
      identity: await agent(71),
      binding: await timedBinding({ identity: await agent(71), iat: 100, exp: 200 }),
    })
    await expect(
      installed.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(stale.message),
        message: stale.message,
      }),
    ).rejects.toMatchObject({
      detail: 'floor',
    })
  })

  test('registry agreement checks an Add credential in the same standard commit', async () => {
    const { deviceGroup, deviceIdentity, deviceID, controllerID: profile } = await joinBoundDevice()
    const { capability } = await buildManagementCapability({
      managerDID: deviceID,
      managerKey: deviceIdentity.writeKey.publicKey,
    })
    const target = await agent(43)
    const bundle = await rawAdd({ group: deviceGroup, identity: target })
    await expect(
      addDevice({
        now: Date.now,
        group: deviceGroup,
        identity: deviceIdentity,
        device: target.id,
        controller: profile,
        keyPackage: publicPackageBytes(bundle.bundle.publicPackage),
        capability: capability,
      }),
    ).rejects.toMatchObject({ detail: 'controller-mismatch' })
  })

  test('a lifecycle commit cannot change extensions under an accepting policy', async () => {
    const { group } = await pipelineGroup()
    const proposal = {
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: {
        extensions: engineState(group).groupContext.extensions.map((extension) =>
          extension.extensionType === GROUP_ANCHOR_EXTENSION_TYPE
            ? { ...extension, extensionData: new Uint8Array([...extension.extensionData, 0]) }
            : extension,
        ),
      },
    }
    const result = await rawCommit({ group, proposals: [proposal] })
    await expect(
      group.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
        message: encode(mlsMessageEncoder, result.commit),
      }),
    ).rejects.toMatchObject({ name: 'CommitRejectedError', detail: 'invalid' })
  })
})

function policyContext(group: GroupHandle) {
  return buildCommitPolicyContext(group, {
    baseRoster: group.roster,
    candidateRoster: group.roster,
    entryIDs: [],
    enactedDeviceEntries: [],
    enactedRemovals: [],
  })
}

test('bound members can author consumer entries without a registry-derived admin role', async () => {
  const { group, identity } = await pipelineGroup()
  const token = await signLedgerEntry({
    identity,
    entry: {
      type: 'consumer.note',
      groupID: group.groupID,
      subject: identity.id,
      value: 'note',
    },
  })
  const result = await commitWithEntries({
    identity: identityForGroup(group),
    group,
    proposals: [],
    enacted: [token],
  })
  expect(nativeState(nativeState(result.state)).groupContext.epoch).toBe(group.epoch + 1n)
})

test.each(['psk', 'reinit'] as const)('mandatory composition refuses %s', async (kind) => {
  const { group } = await pipelineGroup()
  const gate = await prepareLifecycleGate({
    group,
    entries: [],
    candidateRegistry: group.registry,
    context: policyContext(group),
  })
  const proposal =
    kind === 'psk'
      ? {
          proposalType: defaultProposalTypes.psk,
          psk: {
            preSharedKeyId: {
              psktype: 1 as const,
              pskId: new Uint8Array([1]),
              pskNonce: new Uint8Array(32),
            },
          },
        }
      : {
          proposalType: defaultProposalTypes.reinit,
          reinit: {
            groupId: new Uint8Array([1]),
            version: 1 as const,
            cipherSuite: 1 as const,
            extensions: [],
          },
        }
  await expect(
    async () =>
      await gate.check(
        incomingFacts(engineState(group) as EngineState, {
          kind: 'commit',
          senderLeafIndex: 0 as LeafIndex,
          proposals: [{ proposal, senderLeafIndex: 0 as LeafIndex }],
        }),
      ),
  ).rejects.toThrow(/Unsupported lifecycle proposal/)
})

test('a chained renewal that lowers tree time requires its preserving clock', async () => {
  const { group, identity, tokens } = await pipelineGroup()
  const bob = await agent(61)
  const { author, joined } = await lowLevelWelcome({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
  })
  const trusted = await agent(71)
  const parent = fixtureToken(
    (await timedBinding({ identity: trusted, iat: 90, exp: 300 })).capabilityDigest,
  )
  const binding = await timedBinding({ identity, iat: 100, exp: 201, parent, issuer: trusted })
  const withoutClock = await rawCommit({ group: author, binding })
  const previous = engineState(joined)
  await expect(
    joined.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, withoutClock.commit)),
      message: encode(mlsMessageEncoder, withoutClock.commit),
    }),
  ).rejects.toMatchObject({ detail: 'floor' })
  expect(engineState(joined)).toBe(previous)
  const clock = await signLedgerEntry({
    identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: author.groupID,
      subject: controllerID,
      value: { op: 'clock', time: 100 },
    },
  })
  tokens.set(ledgerEntryDigest(clock), clock)
  const withClock = await rawCommit({ group: author, binding, tokens: [clock] })
  await joined.processMessage({
    resolveCarriedTokens: async () =>
      fixtureCarriedTokens(encode(mlsMessageEncoder, withClock.commit)),
    message: encode(mlsMessageEncoder, withClock.commit),
  })
  expect(await treeTime({ group: joined, controllerID })).toBe(100)
  expect(joined.registry.controllers.get(controllerID)?.timeFloor).toBe(100)
})

test('a newer direct grant advances tree time and any member can remove a lapsed target', async () => {
  const { group } = await pipelineGroup()
  const bob = await agent(61)
  const fixture = await lowLevelWelcome({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 201, exp: 300 }),
  })
  expect(await treeTime({ group: fixture.author, controllerID })).toBe(201)
  await expect(fixture.author.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toMatchObject({
    detail: 'lapsed',
  })
  const result = await rawCommit({
    group: fixture.joined,
    proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: 0 } }],
  })
  await fixture.author.processMessage({
    resolveCarriedTokens: async () =>
      fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
    message: encode(mlsMessageEncoder, result.commit),
  })
  expect(engineState(fixture.author).groupActiveState.kind).toBe('removedFromGroup')
})

test('a lifecycle external replacement is refused when its subject is denied', async () => {
  const { group, identity } = await pipelineGroup()
  const bob = await agent(61)
  const { author } = await lowLevelWelcome({
    group,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
  })
  const message = await lowLevelExternal({
    group: author,
    identity: bob,
    binding: await timedBinding({ identity: bob, iat: 100, exp: 200 }),
  })
  const revoke = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception],
    subject: bob.id,
  })
  const token = await signLedgerEntry({
    identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: author.groupID,
      subject: controllerID,
      value: {
        effects: denyEffects([revoke], bob.id),
        removed: [],
        op: 'revoke',
        proof: asControllerLog([revoke]),
        revoked: [{ did: bob.id }],
      },
    },
  })
  await author.applyLedgerEntries([token])
  await expect(
    author.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(message),
      message,
    }),
  ).rejects.toMatchObject({ detail: 'invalid' })
})

test('management capability expiry is judged against its controller tree time', async () => {
  const { deviceGroup, deviceIdentity, deviceID } = await joinBoundDevice()
  const { capability } = await buildManagementCapability({
    managerDID: deviceID,
    managerKey: deviceIdentity.writeKey.publicKey,
    capabilityOverrides: { iat: 90, exp: 99 },
  })
  const token = await signLedgerEntry({
    identity: deviceIdentity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: deviceGroup.groupID,
      subject: (await agent(43)).id,
      value: { op: 'add', controller: controllerID, capability },
    },
  })
  await expect(
    commitWithEntries({
      identity: identityForGroup(deviceGroup),
      group: deviceGroup,
      proposals: [],
      enacted: [token],
      requireAdmin: false,
    }),
  ).rejects.toThrow()
})

test('the gates decide before the caller policy', async () => {
  const { group } = await pipelineGroup()
  const added = await rawAdd({ group, identity: await agent(61) })
  const caller = vi.fn(() => 'accept' as const)
  await expect(
    group.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(added.message),
      message: added.message,
      commitPolicy: caller,
    }),
  ).rejects.toMatchObject({ detail: 'binding' })
  expect(caller).not.toHaveBeenCalled()
})

test.each([
  { limit: 86400, lifetime: 86400, accepted: true },
  { limit: 86400, lifetime: 86401, accepted: false },
  { limit: 3600, lifetime: 3600, accepted: true },
  { limit: 3600, lifetime: 3601, accepted: false },
])(
  'chained child lifetime at every entry: $limit/$lifetime',
  async ({ limit, lifetime, accepted }) => {
    for (const boundary of ['add', 'update', 'external', 'welcome']) {
      const { group } = await pipelineGroup({ leafLifetime: limit })
      const bob = await agent(61)
      const trusted = await agent(71)
      const parent = fixtureToken(
        (await timedBinding({ identity: trusted, iat: 100, exp: 2592100 })).capabilityDigest,
      )
      const binding = await timedBinding({
        identity: bob,
        iat: 100,
        exp: 100 + lifetime,
        parent,
        issuer: trusted,
      })
      let result: Promise<unknown>
      if (boundary === 'add') {
        const fixture = await rawAdd({ group, identity: bob, binding })
        result = group.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(fixture.message),
          message: fixture.message,
        })
      } else if (boundary === 'welcome') {
        result = (await welcomeBoundary({ group, identity: bob, binding })).process()
      } else {
        const fixture = await lowLevelWelcome({
          group,
          identity: bob,
          binding: await timedBinding({ identity: bob, iat: 90, exp: 200 }),
        })
        result = fixture.author.processMessage({
          resolveCarriedTokens: async () =>
            fixtureCarriedTokens(
              boundary === 'update'
                ? encode(
                    mlsMessageEncoder,
                    (await rawCommit({ group: fixture.joined, binding })).commit,
                  )
                : await lowLevelExternal({ group: fixture.author, identity: bob, binding }),
            ),
          message:
            boundary === 'update'
              ? encode(
                  mlsMessageEncoder,
                  (await rawCommit({ group: fixture.joined, binding })).commit,
                )
              : await lowLevelExternal({ group: fixture.author, identity: bob, binding }),
        })
      }
      if (accepted) await expect(result).resolves.toBeDefined()
      else if (boundary === 'update')
        await expect(result).rejects.toMatchObject({
          name: 'CommitRejectedError',
          detail: 'binding',
          cause: { detail: 'lifetime-cap' },
        })
      else await expect(result).rejects.toThrow()
    }
  },
)

test('two revoke proofs cannot share a commit', async () => {
  const { group, identity } = await pipelineGroup()
  const first = await agent(61)
  const second = await agent(71)
  const revoke = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception],
    subject: first.id,
  })
  const next = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception, revoke],
    subject: second.id,
  })
  const tokens = await Promise.all([
    signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects([revoke], first.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([revoke]),
          revoked: [{ did: first.id }],
        },
      },
    }),
    signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controllerID,
        value: {
          effects: denyEffects([next], second.id),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([next]),
          revoked: [{ did: second.id }],
        },
      },
    }),
  ])
  await expect(
    commitWithEntries({
      identity: identityForGroup(group),
      group,
      proposals: [],
      enacted: tokens,
      requireAdmin: false,
    }),
  ).rejects.toMatchObject({ detail: 'effects-mismatch' })
})

test('delayed application frame gets the same verdict before and after a later renewal, removal and settlement', async () => {
  const f = await buildEpoch({ members: 1 })
  const b = f.members[0]
  if (b == null) throw new Error('Missing member')
  const { group, identity, tokens } = await pipelineGroup({ controllerLog: f.log })
  const peer = await belowGateWelcome({
    group,
    identity: b.identity,
    binding: {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: b.add, g: 0 },
      iat: 100,
    },
  })
  vi.spyOn(Date, 'now').mockReturnValue(1_500_000)
  const advanced = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(peer.author),
      now: Date.now,
      group: peer.author,
      binding: await timedBinding({ identity, iat: 1500, exp: 2500 }),
    }),
  )
  const config = engineContext(advanced.newGroup).clientConfig
  if (config == null) throw new Error('Missing client config')
  config.keyRetentionConfig.retainKeysForEpochs = 4
  for (const held of advanced.newGroup.ledger) tokens.set(held.entryID, held.token)
  await peer.joined.processMessage({
    resolveCarriedTokens: async () => advanced.carriedTokens,
    message: advanced.commitMessage,
  })
  const delayed = await rawApplication(peer.joined)
  const epochHead = readLedgerHead(peer.joined)?.head
  if (epochHead == null) throw new Error('Missing head')
  const assertDelayed = async (receiver: GroupHandle) => {
    const copy = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: receiver,
      state: structuredClone(engineState(receiver)) as EngineState,
    })
    await expect(copy.decrypt({ message: delayed })).rejects.toMatchObject({ detail: 'lapsed' })
  }
  await assertDelayed(advanced.newGroup)
  const renewal = await createRenew({
    did: f.did,
    head: f.head,
    parents: await epochHeads({ did: f.did, log: f.log }),
    signer: f.root,
    add: b.add,
    lease: 2000,
  })
  const renewedLog = { chain: f.log.chain, events: [...f.log.events, renewal] }
  const published = await publishControllerLog({
    identity: identityForGroup(advanced.newGroup),
    group: advanced.newGroup,
    log: renewedLog,
  })
  if (published == null) throw new Error('Missing renewal')
  await assertDelayed(published.newGroup)
  const folded = await foldControllerLog({ did: f.did, log: renewedLog })
  if (!folded.ok) throw new Error(folded.reason)
  const removal = await createRemove({
    did: f.did,
    head: folded.head,
    parents: await epochHeads({ did: f.did, log: renewedLog }),
    signer: f.root,
    add: b.add,
  })
  const removedLog = { chain: f.log.chain, events: [...renewedLog.events, removal] }
  const removed = await revokeWithProof({
    identity: identityForGroup(published.newGroup),
    group: published.newGroup,
    log: removedLog,
    remove: [{ did: b.did, add: b.add }],
  })
  if (removed.status !== 'built') throw new Error('Missing removal')
  await assertDelayed(removed.result.newGroup)
  const finalFold = await foldControllerLog({ did: f.did, log: removedLog })
  if (!finalFold.ok) throw new Error(finalFold.reason)
  const settled = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: finalFold.head,
    snapshot: snapshotOf({ state: finalFold.head }),
  })
  const settlement = await publishControllerLog({
    identity: identityForGroup(removed.result.newGroup),
    group: removed.result.newGroup,
    log: {
      chain: [f.inception, settled],
      events: [],
    },
  })
  if (settlement == null) throw new Error('Missing settlement')
  await assertDelayed(settlement.newGroup)
  const historical = await registryAt({ group: settlement.newGroup, head: epochHead })
  expect(await registryAt({ group: settlement.newGroup, head: epochHead })).toBe(historical)
  expect(historical.controllers.get(f.did)?.recordedLog).toEqual(f.log)
  await expect(
    async () => await registryAt({ group: settlement.newGroup, head: new Uint8Array(32) }),
  ).rejects.toThrow('Unknown epoch ledger head')
})

test('registryAt caches distinct authenticated heads and recomputes the evicted projection', async () => {
  const f = await buildEpoch({ members: 1 })
  const member = f.members[0]
  if (member == null) throw new Error('Missing member')
  let { group } = await pipelineGroup({ controllerLog: f.log })
  let log = f.log
  const heads: Array<Uint8Array> = []
  for (let index = 0; index < 9; index++) {
    const folded = await foldControllerLog({ did: f.did, log })
    if (!folded.ok) throw new Error(folded.reason)
    const renewal = await createRenew({
      did: f.did,
      head: folded.head,
      parents: await epochHeads({ did: f.did, log: log }),
      signer: f.root,
      add: member.add,
      lease: 1001 + index,
    })
    log = { chain: log.chain, events: [...log.events, renewal] }
    const published = await publishControllerLog({ identity: identityForGroup(group), group, log })
    if (published == null) throw new Error('Missing renewal')
    group = published.newGroup
    const head = readLedgerHead(group)?.head
    if (head == null) throw new Error('Missing authenticated head')
    heads.push(head)
  }
  const projections = []
  for (const [index, head] of heads.slice(0, 8).entries()) {
    const registry = await registryAt({ group, head })
    const recorded = registry.controllers.get(f.did)?.recordedLog
    if (recorded == null) throw new Error('Missing recorded log')
    const folded = await foldControllerLog({ did: f.did, log: recorded })
    if (!folded.ok) throw new Error(folded.reason)
    expect(folded.head.members.get(member.add)?.lease).toBe(1001 + index)
    expect(recorded.events).toHaveLength(2 + index)
    projections.push(registry)
  }
  expect(new Set(projections).size).toBe(8)
  for (const [index, head] of heads.slice(0, 8).entries()) {
    expect(await registryAt({ group, head })).toBe(projections[index])
  }
  const firstHead = heads[0]
  const ninthHead = heads[8]
  if (firstHead == null || ninthHead == null) throw new Error('Missing head')
  const ninth = await registryAt({ group, head: ninthHead })
  expect(ninth.controllers.get(f.did)?.recordedLog).toEqual(log)
  expect(projections).not.toContain(ninth)
  for (const [index, head] of heads.slice(1, 8).entries()) {
    expect(await registryAt({ group, head })).toBe(projections[index + 1])
  }
  expect(await registryAt({ group, head: ninthHead })).toBe(ninth)
  const recomputed = await registryAt({ group, head: firstHead })
  expect(recomputed).not.toBe(projections[0])
  expect(recomputed).toEqual(projections[0])
  expect(await registryAt({ group, head: firstHead })).toBe(recomputed)
}, 120_000)

test('left companions preserve exact proof removal effects on receivers', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  const carol = f.receivers[1]
  if (bob == null || carol == null) throw new Error('Missing members')
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  await carol.processMessage({ message: wish.commitMessage })
  const denied = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception],
    subject: f.bob.id,
  })
  const built = await revokeWithProof({
    group: f.group,
    identity: f.identity,
    deny: [f.bob.id],
    log: asControllerLog([inception, denied]),
  })
  if (built.status !== 'built') throw new Error('Missing proof')
  const tokens = built.result.newGroup.ledgerTokens.slice(f.group.ledgerTokens.length)
  publish(f.tokens, tokens)
  const targets = [f.bob.id, f.carol.id].map((id) => {
    const removed = f.group.findMemberLeafIndex(id)
    if (removed == null) throw new Error('Missing target')
    return { proposalType: defaultProposalTypes.remove, remove: { removed } }
  })
  const raw = await rawCommit({ group: f.group, tokens, proposals: targets })
  await expect(
    carol.processMessage({ message: encode(mlsMessageEncoder, raw.commit) }),
  ).rejects.toMatchObject({ cause: { detail: 'removes-mismatch' } })
  await carol.processMessage({ message: built.result.commitMessage })
  expect([...carol.registry.leaves.values()]).toEqual([{ did: f.bob.id, closed: true }])
})

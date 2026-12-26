import { type InceptionEvent, keyTarget } from '@kokuin/controller'
import { expect, test } from 'vitest'

import {
  createDIDAuthenticationService,
  type DIDAuthenticationDependencies,
} from '../src/engine/authentication.js'
import {
  type ControllerProjection,
  cascadeOf,
  claimsFor,
  createRegistryControllerResolver,
  type EvidenceSlot,
  effectDelta,
  effectiveAuthorityOf,
  effectOf,
  epochEventCount,
  type FoldOk,
  type GroupExtension,
  GroupStateMismatchError,
  type GroupStateMismatchField,
  type GroupStateSummary,
  ingestControllerLog,
  type JudgingContext,
  type LeafRef,
  MAX_EPOCH_EVENTS_FOR_LEAVES,
  type MemberRootStatus,
  memberDropIndices,
  memberRootStatus,
  type PendingProposal,
  type ProposalSender,
  prefixRelation,
  proofSize,
  type RemovalEvidence,
  readGroupStateSummary,
  recordedLogOf,
  registryForLog,
  removalEvidence,
  SETTLE_PROMPT_EPOCH_EVENTS,
  type SerializedGroupState,
  settleAdvisory,
  survivorTargets,
} from '../src/index.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

test('removal evidence and survivor targets are available through the package entry point', async () => {
  const { did, log, members } = await buildEpoch({ members: 1 })
  const member = members[0]
  if (member == null) throw new Error('Missing member')
  const evidence: RemovalEvidence | undefined = await removalEvidence({
    controller: did,
    log,
    rmv: member.add,
  })
  expect(evidence).toBeUndefined()
  expect(survivorTargets).toEqual(expect.any(Function))
})

test('controller log helpers are available through the package entry point', async () => {
  const { did, log } = await buildEpoch({ members: 0 })
  const ingested = await ingestControllerLog({ controller: did, recorded: undefined, proof: log })
  const after: FoldOk = ingested.after
  expect(after.ok).toBe(true)
  expect(effectDelta({ before: undefined, after: after.head })).toEqual({
    denied: [],
    removed: [],
    generation: false,
  })

  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: did,
    log,
  })
  const projection: ControllerProjection | undefined = registry.controllers.get(did)
  expect(projection?.recordedLog).toEqual(log)
  expect(recordedLogOf({ registry, controller: did })).toEqual(log)
})

test('member authority and effect helpers are available through the package entry point', async () => {
  const { did, log, members } = await buildEpoch({ members: 1 })
  const member = members[0]
  if (member == null) throw new Error('Missing member')
  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: did,
    log,
  })
  const leaf: LeafRef = {
    did: member.did,
    leafKey: member.identity.writeKey.publicKey,
    binding: { id: did, head: fixtureHead(log.chain), member: { add: member.add, g: 0 }, iat: 100 },
  }
  const status: MemberRootStatus = await memberRootStatus({
    registry,
    controller: did,
    root: {
      kind: 'member',
      did: member.did,
      add: member.add,
      gen: 0,
    },
  })
  expect(status.status).toBe('effective')
  const slot: EvidenceSlot = 'membership'
  expect(
    await effectiveAuthorityOf({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      leaf,
      registry,
      controller: did,
    }),
  ).toMatchObject({ slot })
  expect(await memberDropIndices({ did, chain: log.chain, add: member.add })).toEqual([])
  expect(
    await claimsFor({ controller: did, recorded: undefined, merged: log, genFloor: 0 }),
  ).toEqual([])
  await expect(
    async () =>
      await effectOf({
        controller: did,
        log,
        claim: { kind: 'deny', did: member.did, ref: { chainIndex: 0 } },
        genFloor: 0,
      }),
  ).rejects.toThrow(expect.objectContaining({ detail: 'no-rev' }))
  expect(
    await cascadeOf({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup(),
      leaves: [{ ...leaf, leafIndex: 0 }],
      claims: [],
      before: registry,
      after: registry,
      controller: did,
    }),
  ).toEqual({
    revoked: [],
    removed: [],
    removeLeafIndices: [],
  })
})

test('proof sizing is available through the package entry point', () => {
  expect(proofSize({ chain: [], events: [] })).toBe(0)
})

test('epoch cap helpers are available through the package entry point', async () => {
  const { log } = await buildEpoch({ members: 0, revokes: SETTLE_PROMPT_EPOCH_EVENTS })
  expect(await epochEventCount({ log })).toBe(24)
  expect(await settleAdvisory({ log })).toBe('prompt')
  expect(await epochEventCount({ log })).toBeLessThan(MAX_EPOCH_EVENTS_FOR_LEAVES)
})

test('registry controller resolution is available through the package entry point', async () => {
  const { did, log } = await buildEpoch({ members: 0 })
  expect(prefixRelation({ recorded: log, prefix: log.chain })).toBe('contained')
  const resolver = createRegistryControllerResolver({
    controllerID: did,
    prefix: log.chain,
    registry: await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: did,
      log,
    }),
  })
  const inception = log.chain[0]?.event
  if (inception?.t !== 'icp') throw new Error('Missing inception')
  const key = (inception as InceptionEvent).k[0]
  if (key == null) throw new Error('Missing controller key')
  await expect(
    resolver
      .frozen()
      .resolve({ did: did, header: { keyPurpose: 'authority', kid: keyTarget(key) } }),
  ).resolves.toMatchObject({
    alg: 'ML-DSA-65-Ed25519',
  })
})

test('judging context is available through the package entry point', () => {
  const judging: JudgingContext = { stage: 'structural', mode: 'retain' }
  const dependencies: DIDAuthenticationDependencies = {
    tokens: fixtureLookup,
    judging: () => judging,
    directGrantsOnly: () => false,
  }
  expect(createDIDAuthenticationService(dependencies).validateCredential).toEqual(
    expect.any(Function),
  )
})

test('group state and proposal helpers are available through the package entry point', () => {
  const field: GroupStateMismatchField = 'serializedEpoch'
  expect(new GroupStateMismatchError(field).field).toBe(field)
  const sender: ProposalSender = { kind: 'member', leafIndex: 0 }
  const extension: GroupExtension = { type: 1, data: new Uint8Array([1]) }
  const proposal: PendingProposal = {
    kind: 'groupContextExtensions',
    extensions: [extension],
    sender,
  }
  expect(proposal.extensions).toEqual([extension])
  const reader: (serialized: SerializedGroupState) => GroupStateSummary = readGroupStateSummary
  expect(reader).toEqual(expect.any(Function))
})

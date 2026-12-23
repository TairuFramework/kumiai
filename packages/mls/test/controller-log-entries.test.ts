import { audienceConfirmation } from '@kokuin/capability'
import {
  type ControllerLog,
  createControllerIdentity,
  createInception,
  createRemove,
  createRenew,
  createReset,
  createRevoke,
  createRotate,
  didFromInception,
  digestOf,
  epochHeads,
  snapshotOf,
} from '@kokuin/controller'
import { isShortPeer4DID, type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import { defaultProposalTypes, encode, joinGroup, mlsMessageEncoder, nodeTypes } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { ingestControllerLog } from '../src/controller-ingest.js'
import { asControllerLog, foldControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import type { JudgingContext } from '../src/engine/authentication.js'
import {
  type NativeContext as EngineContext,
  type NativeState as EngineState,
  nativeContext,
  nativeState,
} from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import type { GroupHandle } from '../src/group.js'
import { commitWithEntries } from '../src/group-commit.js'
import { deviceDenyHolderFor, resolveMLSContext, withJudging } from '../src/group-context.js'
import { createGroup } from '../src/group-create.js'
import { computeHead, extendHead, genesisHead, readLedgerHead } from '../src/head.js'
import * as api from '../src/index.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import * as lifecycle from '../src/lifecycle.js'
import { leafAt, validateEntry } from '../src/lifecycle.js'
import { verifyLifecycleProof } from '../src/lifecycle-proof.js'
import { DEVICE_ENTRY_TYPE, recordedLogOf } from '../src/registry.js'
import { acceptsCredential } from './fixtures/authentication.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { denyEffects } from './fixtures/controller-chain.js'
import { buildEpoch, type Epoch, type EpochMember } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import {
  bundleBytes,
  constructFromEngine,
  reconstructGroup as deriveGroup,
  engineContext,
  engineState,
  publicPackageBytes,
} from './fixtures/engine.js'
import {
  agent,
  belowGateWelcome,
  lowLevelWelcome,
  rawBundle,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

test.each(['first', 'second'] as const)(
  'judging scopes stay isolated when %s finishes first',
  async (finishesFirst) => {
    const f = await fixture()
    const context = engineContext(f.group)
    const holder = deviceDenyHolderFor(context as EngineContext)
    if (holder == null) throw new Error('Missing holder')
    const previous = { judging: holder.judging, provider: holder.provider }
    const denied = {
      ...f.group.registry,
      devices: new Map([[f.identity.id, { controller: f.did, status: 'revoked' as const }]]),
    }
    const judgements: Array<JudgingContext> = [
      { registry: denied, stage: 'full', mode: 'admit' },
      { registry: f.group.registry, stage: 'full', mode: 'retain' },
    ]
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const scopes = judgements.map((judging, index) =>
      withJudging({
        context: context as EngineContext,
        judging,
        fn: async (scoped) => {
          await gates[index]?.promise
          const leaf = leafAt(engineState(f.group).ratchetTree, 0)
          if (leaf == null) throw new Error('Missing leaf')
          return {
            judging: deviceDenyHolderFor(nativeContext(nativeContext(scoped)))?.judging?.(),
            denied: deviceDenyHolderFor(nativeContext(nativeContext(scoped)))?.provider(),
            valid: await acceptsCredential(nativeContext(nativeContext(scoped)).authService, {
              credential: leaf.credential,
              signaturePublicKey: leaf.signaturePublicKey,
            }),
          }
        },
      }),
    )
    const during = { judging: holder.judging, provider: holder.provider }
    const first = finishesFirst === 'first' ? 0 : 1
    gates[first]?.resolve()
    const finished = await scopes[first]
    const between = { judging: holder.judging, provider: holder.provider }
    gates[1 - first]?.resolve()
    const results = await Promise.all(scopes)
    expect(finished).toEqual(results[first])
    expect(results).toEqual([
      { judging: judgements[0], denied: new Set([f.identity.id]), valid: false },
      { judging: judgements[1], denied: new Set(), valid: true },
    ])
    expect(during).toEqual(previous)
    expect(between).toEqual(previous)
    expect({ judging: holder.judging, provider: holder.provider }).toEqual(previous)
  },
)

test('a throwing judging scope leaves the original context unchanged', async () => {
  const f = await fixture()
  const holder = deviceDenyHolderFor(engineContext(f.group) as EngineContext)
  if (holder == null) throw new Error('Missing holder')
  const previous = { judging: holder.judging, provider: holder.provider }
  const failure = new Error('Judging failed')
  await expect(
    withJudging({
      context: engineContext(f.group) as EngineContext,
      judging: { stage: 'structural', mode: 'admit' },
      fn: async () => {
        throw failure
      },
    }),
  ).rejects.toBe(failure)
  expect({ judging: holder.judging, provider: holder.provider }).toEqual(previous)
})

async function head(did: string, log: ControllerLog) {
  const folded = await foldControllerLog({ did, log })
  if (!folded.ok) throw new Error(folded.reason)
  return folded.head
}

type Fixture = Epoch & {
  group: GroupHandle
  identity: MultiKeyIdentity
  binding: ControllerBinding
  member: EpochMember
  publish: (entries: Array<string>) => void
}

async function fixture({ members = 1, creatorMember = false } = {}): Promise<Fixture> {
  vi.spyOn(Date, 'now').mockReturnValue(150000)
  const epoch = await buildEpoch({ members })
  const member = epoch.members[0]
  if (member == null) throw new Error('Missing member')
  const identity = creatorMember ? member.identity : await agent(41)
  const binding: ControllerBinding = creatorMember
    ? {
        id: epoch.did,
        head: fixtureHead(epoch.log.chain),
        member: { add: member.add, g: 0 },
        iat: 100,
      }
    : await timedBinding({ identity, iat: 100, exp: 900 })
  const tokens = new Map<string, string>()
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'controller-logs',
      controller: binding,
      controllerLog: epoch.log,
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = tokens.get(id)
          if (token == null) throw new Error('Missing token')
          return token
        }),
    }),
  )
  const publish = (entries: Array<string>) => {
    for (const token of entries) tokens.set(ledgerEntryDigest(token), token)
  }
  return { ...epoch, group, identity, binding, member, publish }
}

type GrantParams = {
  f: Fixture
  identity: MultiKeyIdentity
  exp?: number
}

async function grant({ f, identity, exp = 800 }: GrantParams): Promise<ControllerBinding> {
  return {
    id: f.did,
    head: fixtureHead(f.log.chain),
    capabilityDigest: rememberToken(
      stringifyToken(
        await f.member.identity.signAuthorityToken({
          embedLongForm: true,
          payload: {
            sub: f.did,
            aud: identity.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: identity.writeKey.publicKey }),
            iat: 150,
            exp,
            mbr: { add: f.member.add, g: 0 },
          },
        }),
      ),
    ),
  }
}

async function renewed(f: Fixture): Promise<ControllerLog> {
  return {
    chain: f.log.chain,
    events: [
      ...f.log.events,
      await createRenew({
        did: f.did,
        head: await head(f.did, f.log),
        parents: await epochHeads({ did: f.did, log: f.log }),
        signer: f.root,
        add: f.member.add,
        lease: 2000,
      }),
    ],
  }
}

type LogTokenParams = {
  f: Fixture
  proof: ControllerLog
  op?: 'log' | 'seed'
}

async function logToken({ f, proof, op = 'log' }: LogTokenParams) {
  return signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: f.did,
      value: { op, proof },
    },
  })
}

async function receiver(f: Fixture) {
  const identity = await agent(61)
  return lowLevelWelcome({
    group: f.group,
    identity,
    binding: await timedBinding({ identity, iat: 100, exp: 900 }),
  })
}

test('createGroup with a membership creator seeds the registry from controllerLog', async () => {
  const f = await fixture({ creatorMember: true })
  expect(f.group.ledger).toHaveLength(1)
  const entry = f.group.ledger[0]
  if (entry == null) throw new Error('Missing seed')
  expect(entry?.verified.entry.value).toMatchObject({ op: 'seed' })
  expect(readLedgerHead(f.group)?.head).toEqual(
    extendHead({ head: genesisHead(f.group.groupID), entryIDs: [entry.entryID] }),
  )
  expect(
    recordedLogOf({ registry: f.group.registry, controller: f.did })?.events.map(({ event }) =>
      digestOf(event),
    ),
  ).toContain(f.member.add)
})

test('createGroup with a creator log that already denies an edge device seeds the denial', async () => {
  const f = await fixture()
  const denied = await agent(62)
  const log = {
    chain: f.log.chain,
    events: [
      ...f.log.events,
      await createRevoke({
        did: f.did,
        head: f.head,
        parents: await epochHeads({ did: f.did, log: f.log }),
        signer: f.root,
        target: denied.id,
      }),
    ],
  }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: f.identity,
      groupID: 'seed-denial',
      controller: f.binding,
      controllerLog: log,
    }),
  )
  const peer = await agent(61)
  const { invite } = await api.createInvite({ group, identity: f.identity, recipientDID: peer.id })
  const bundle = await rawBundle({
    group,
    identity: peer,
    binding: await timedBinding({ identity: peer, iat: 100, exp: 900 }),
  })
  const result = await api.commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const { group: joined } = await api.processWelcome({
    identity: peer,
    invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: peer.id }),
  })
  const deniedBundle = await rawBundle({
    group: joined,
    identity: denied,
    binding: await timedBinding({ identity: denied, iat: 100, exp: 900 }),
  })
  const next = await api.createInvite({ group: joined, identity: peer, recipientDID: denied.id })
  await expect(
    api.commitInvite({
      identity: identityForGroup(joined),
      now: Date.now,
      group: joined,
      keyPackage: publicPackageBytes(deniedBundle.publicPackage),
      invite: next.invite,
    }),
  ).rejects.toMatchObject({ reason: 'denied-id' })
})

test('lifecycle createGroup without controllerLog is refused', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(150000)
  const identity = await agent(41)
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'missing-log',
        controller: await timedBinding({ identity, iat: 100, exp: 900 }),
      }),
    ),
  ).rejects.toMatchObject({ reason: 'member-unavailable' })
})

test('renewLeaf with a new grant past the recorded lease succeeds when the bundled renewal covers it', async () => {
  const f = await fixture()
  const binding = await grant({ f, identity: f.identity, exp: 1500 })
  const leaf = leafAt(engineState(f.group).ratchetTree, 0)
  if (leaf == null) throw new Error('Missing leaf')
  const credential = {
    ...leaf.credential,
    identity: new TextEncoder().encode(JSON.stringify({ id: f.identity.id, controller: binding })),
  }
  await expect(
    validateEntry({
      judging: {
        tokens: fixtureLookup(),
        registry: f.group.registry,
        stage: 'full',
        mode: 'admit',
      },
      group: f.group,
      leaf: ownedLeaf({ ...leaf, credential }),
    }),
  ).rejects.toThrow()
  const result = await api.renewLeaf(
    fixtureOptions({
      identity: identityForGroup(f.group),
      now: Date.now,
      group: f.group,
      binding,
      controllerLog: await renewed(f),
    }),
  )
  const log = recordedLogOf({ registry: result.newGroup.registry, controller: f.did })
  if (log == null) throw new Error('Missing recorded log')
  expect((await head(f.did, log)).members.get(f.member.add)?.lease).toBe(2000)
})

test('commitWithEntries validates an Add against the candidate registry', async () => {
  const f = await fixture()
  const empty = { chain: f.log.chain, events: [] }
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: f.identity,
      groupID: 'add-candidate',
      controller: f.binding,
      controllerLog: empty,
    }),
  )
  const bob = await agent(62)
  const bundle = await rawBundle({
    group,
    identity: bob,
    binding: await grant({ f, identity: bob }),
  })
  const { invite } = await api.createInvite({
    group,
    identity: f.identity,
    recipientDID: bob.id,
    controllerLog: f.log,
  })
  const result = await api.commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  expect(result.newGroup.findMemberLeafIndex(bob.id)).toBeDefined()
  expect(
    recordedLogOf({ registry: result.newGroup.registry, controller: f.did })?.events,
  ).toHaveLength(1)
})

test("member processes an invite commit whose log entry carries the issuing member's renewal", async () => {
  const f = await fixture()
  const { author, joined } = await receiver(f)
  const bob = await agent(62)
  const bundle = await rawBundle({
    group: author,
    identity: bob,
    binding: await grant({ f, identity: bob, exp: 1500 }),
  })
  const { invite } = await api.createInvite({
    group: author,
    identity: f.identity,
    recipientDID: bob.id,
    controllerLog: await renewed(f),
  })
  const result = await api.commitInvite({
    identity: identityForGroup(author),
    now: Date.now,
    group: author,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  f.publish(result.newGroup.ledgerTokens)
  await joined.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  expect(joined.findMemberLeafIndex(bob.id)).toBeDefined()
  expect(joined.registry).toEqual(result.newGroup.registry)
})

test('commit adding an mbr leaf without the needed log entry is refused', async () => {
  const f = await fixture()
  const bob = await agent(62)
  const bundle = await rawBundle({
    group: f.group,
    identity: bob,
    binding: await grant({ f, identity: bob, exp: 1500 }),
  })
  const result = await rawCommit({
    group: f.group,
    proposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  await expect(
    f.group.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, result.commit)),
      message: encode(mlsMessageEncoder, result.commit),
    }),
  ).rejects.toMatchObject({ name: 'CommitRejectedError', reason: 'binding' })
})

test('author refuses to build a commit its receivers would reject', async () => {
  const f = await fixture()
  const bob = await agent(62)
  const bundle = await rawBundle({
    group: f.group,
    identity: bob,
    binding: await grant({ f, identity: bob, exp: 1500 }),
  })
  const { invite } = await api.createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: bob.id,
  })
  const previous = engineState(f.group)
  await expect(
    api.commitInvite({
      identity: identityForGroup(f.group),
      now: Date.now,
      group: f.group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toThrow()
  expect(engineState(f.group)).toBe(previous)
})

test('a ledger delta that names a member by short DID needs the recorded chain', async () => {
  const f = await buildEpoch({ members: 1 })
  const params = { seed: f.seed, profile: 0, did: f.did, snapshot: snapshotOf({ state: f.head }) }
  const first = await createRotate({ ...params, prior: f.inception.event, state: f.head })
  const recorded = { chain: [f.inception, first], events: [] }
  const next = await createRotate({
    ...params,
    prior: first.event,
    state: await head(f.did, recorded),
  })
  const member = params.snapshot.members[0]
  const short = next.event.m?.[0]?.did
  if (member == null || short == null) throw new Error('Missing member')
  expect(isShortPeer4DID(short)).toBe(true)
  expect(short).toBe(normalizeDID(member.did))
  const proof = { chain: [next], events: [] }
  const result = await ingestControllerLog({ controller: f.did, recorded, proof })
  expect(result.after.head.members.get(member.add)?.did).toBe(member.did)
  await expect(
    ingestControllerLog({ controller: f.did, recorded: undefined, proof }),
  ).rejects.toMatchObject({ reason: 'detached' })
})

test('publishControllerLog settles without a revoke', async () => {
  const f = await fixture()
  const { author, joined } = await receiver(f)
  const rotation = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: snapshotOf({ state: f.head }),
  })
  const log = { chain: [...f.log.chain, rotation], events: [] }
  const result = await api.publishControllerLog({
    identity: identityForGroup(author),
    group: author,
    log,
  })
  expect(result).not.toBeNull()
  if (result == null) throw new Error('Missing log commit')
  f.publish(result.newGroup.ledgerTokens)
  await joined.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  expect(recordedLogOf({ registry: joined.registry, controller: f.did })?.chain).toEqual(log.chain)
  expect(
    await api.publishControllerLog({
      identity: identityForGroup(result.newGroup),
      group: result.newGroup,
      log,
    }),
  ).toBeNull()
})

test('log entry from a device bound to another controller is refused', async () => {
  const f = await fixture()
  const outsider = await agent(62)
  const seed = new Uint8Array(32).fill(32)
  const inception = await createInception({ seed: seed, profile: 0 })
  const did = didFromInception(inception.event)
  const signer = await createControllerIdentity({
    seed,
    profile: 0,
    log: { chain: [inception], events: [] },
  })
  const binding = {
    id: did,
    head: fixtureHead([inception]),
    capabilityDigest: rememberToken(
      stringifyToken(
        await signer.signToken({
          payload: {
            sub: did,
            aud: outsider.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: outsider.writeKey.publicKey }),
            iat: 100,
            exp: 900,
          },
        }),
      ),
    ),
  }
  const bundle = await rawBundle({ group: f.group, identity: outsider, binding })
  engineState(f.group).ratchetTree.push(undefined, {
    nodeType: nodeTypes.leaf,
    leaf: bundle.publicPackage.leafNode,
  })
  await expect(
    verifyLifecycleProof({
      group: f.group,
      verified: {
        issuer: outsider.id,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: f.group.groupID,
          subject: f.did,
          value: { op: 'log', proof: { chain: [], events: [] } },
        },
      },
    }),
  ).rejects.toMatchObject({ reason: 'wrong-controller' })
})

test('two log entries in one commit are refused', async () => {
  const f = await fixture()
  const token = await logToken({ f, proof: { chain: [], events: [] } })
  await expect(
    commitWithEntries({
      identity: identityForGroup(f.group),
      group: f.group,
      proposals: [],
      enacted: [token, token],
    }),
  ).rejects.toMatchObject({ reason: 'effects-mismatch' })
})

test('log entry beside a proof is refused', async () => {
  const f = await fixture()
  const target = (await agent(62)).id
  const revoked = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: { ...snapshotOf({ state: f.head }), deny: [target] },
  })
  const proof = await signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: f.group.groupID,
      subject: f.did,
      value: {
        effects: denyEffects([revoked], target),
        removed: [],
        op: 'revoke',
        proof: asControllerLog([revoked]),
        revoked: [{ did: target }],
      },
    },
  })
  await expect(
    commitWithEntries({
      identity: identityForGroup(f.group),
      group: f.group,
      proposals: [],
      enacted: [await logToken({ f, proof: { chain: [], events: [] } }), proof],
    }),
  ).rejects.toMatchObject({ reason: 'effects-mismatch' })
})

test('lapsed sender cannot publish a log entry', async () => {
  const f = await fixture()
  const { author } = await lowLevelWelcome({
    group: f.group,
    identity: await agent(61),
    binding: await timedBinding({ identity: await agent(61), iat: 901, exp: 1000 }),
  })
  await expect(
    api.publishControllerLog({
      identity: identityForGroup(author),
      group: author,
      log: await renewed(f),
    }),
  ).rejects.toMatchObject({
    reason: 'lapsed',
  })
})

test('renewLeaf with controllerLog carries the renewal the new grant needs', async () => {
  const f = await fixture()
  const { author, joined } = await receiver(f)
  const result = await api.renewLeaf(
    fixtureOptions({
      identity: identityForGroup(author),
      now: Date.now,
      group: author,
      binding: await grant({ f, identity: f.identity, exp: 1500 }),
      controllerLog: await renewed(f),
    }),
  )
  f.publish(result.newGroup.ledgerTokens)
  await joined.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  expect(joined.registry).toEqual(result.newGroup.registry)
  expect(engineState(joined).groupContext.treeHash).toEqual(
    engineState(result.newGroup).groupContext.treeHash,
  )
})

test.each(['deny', 'remove', 'generation'] as const)(
  'publishControllerLog refuses %s effects before emitting',
  async (kind) => {
    const f = await fixture()
    let log: ControllerLog
    if (kind === 'generation')
      log = {
        chain: [f.inception, await createReset({ seed: f.seed, profile: 0, gen: 1 })],
        events: [],
      }
    else {
      const params = {
        did: f.did,
        head: f.head,
        parents: await epochHeads({ did: f.did, log: f.log }),
        signer: f.root,
      }
      log = {
        chain: f.log.chain,
        events: [
          ...f.log.events,
          kind === 'deny'
            ? await createRevoke({ ...params, target: (await agent(62)).id })
            : await createRemove({ ...params, add: f.member.add }),
        ],
      }
    }
    await expect(
      api.publishControllerLog({ identity: identityForGroup(f.group), group: f.group, log }),
    ).rejects.toMatchObject({
      reason: 'effects-mismatch',
    })
    expect(f.group.ledger).toHaveLength(1)
  },
)

test('controllerLogDelta returns missing events, a chain suffix, null and refuses a fork', async () => {
  const f = await fixture()
  const log = await renewed(f)
  expect(await api.controllerLogDelta({ group: f.group, log })).toEqual({
    chain: [],
    events: log.events.slice(1),
  })
  expect(await api.controllerLogDelta({ group: f.group, log: f.log })).toBeNull()
  const rotation = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: snapshotOf({ state: f.head }),
  })
  const result = await api.publishControllerLog({
    identity: identityForGroup(f.group),
    group: f.group,
    log: {
      chain: [f.inception, rotation],
      events: [],
    },
  })
  if (result == null) throw new Error('Missing log commit')
  const fork = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: snapshotOf({ state: f.head }),
    seal: 'fork',
  })
  await expect(
    async () =>
      await api.controllerLogDelta({
        group: result.newGroup,
        log: { chain: [f.inception, fork], events: [] },
      }),
  ).rejects.toThrowError(expect.objectContaining({ reason: 'detached' }))
})

test('live lifecycle gate refuses a seed after ledger position zero', async () => {
  const f = await fixture()
  await expect(
    commitWithEntries({
      identity: identityForGroup(f.group),
      group: f.group,
      proposals: [],
      enacted: [await logToken({ f, proof: f.log, op: 'seed' })],
    }),
  ).rejects.toMatchObject({ reason: 'detached' })
})

test('an unchanged evidenced child retains its binding against the candidate registry', async () => {
  const f = await fixture()
  const issuer = await agent(61)
  const parent = await timedBinding({ identity: issuer, iat: 90, exp: 900 })
  const withIssuer = await lowLevelWelcome({ group: f.group, identity: issuer, binding: parent })
  const bystander = await agent(63)
  const withBystander = await lowLevelWelcome({
    group: withIssuer.author,
    identity: bystander,
    binding: await timedBinding({ identity: bystander, iat: 100, exp: 900 }),
  })
  const child = await agent(62)
  const childBinding = await timedBinding({
    identity: child,
    iat: 100,
    exp: 800,
    issuer,
    parent: fixtureToken(parent.capabilityDigest),
  })
  const withChild = await lowLevelWelcome({
    group: withBystander.author,
    identity: child,
    binding: childBinding,
  })
  await withBystander.joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(withChild.message),
    message: withChild.message,
  })
  const revoke = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: { ...snapshotOf({ state: f.head }), deny: [issuer.id] },
  })
  const result = await api.revokeWithProof({
    identity: identityForGroup(withChild.author),
    group: withChild.author,
    deny: [issuer.id],
    log: asControllerLog([f.inception, revoke]),
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing revoke')
  f.publish(result.result.newGroup.ledgerTokens)
  await withChild.joined.processMessage({
    resolveCarriedTokens: async () => result.result.carriedTokens,
    message: result.result.commitMessage,
  })
  await withBystander.joined.processMessage({
    resolveCarriedTokens: async () => result.result.carriedTokens,
    message: result.result.commitMessage,
  })
  expect(withChild.joined.findMemberLeafIndex(child.id)).toBeDefined()
  const update = await rawCommit({ group: withChild.joined })
  await result.result.newGroup.processMessage({
    resolveCarriedTokens: async () =>
      fixtureCarriedTokens(encode(mlsMessageEncoder, update.commit)),
    message: encode(mlsMessageEncoder, update.commit),
  })
  await withBystander.joined.processMessage({
    resolveCarriedTokens: async () =>
      fixtureCarriedTokens(encode(mlsMessageEncoder, update.commit)),
    message: encode(mlsMessageEncoder, update.commit),
  })
  expect(withBystander.joined.epoch).toBe(update.newState.groupContext.epoch)
  expect(engineState(withBystander.joined).groupContext.treeHash).toEqual(
    update.newState.groupContext.treeHash,
  )
  const childIndex = withBystander.joined.findMemberLeafIndex(child.id)
  expect(childIndex).toBe(withChild.author.findMemberLeafIndex(child.id))
  if (childIndex == null) throw new Error('Missing retained child')
  expect(leafAt(engineState(withBystander.joined).ratchetTree, childIndex)?.credential).toEqual(
    leafAt(update.newState.ratchetTree, childIndex)?.credential,
  )
  expect(withBystander.joined.bindingOfDID(child.id)?.capabilityDigest).toBe(
    childBinding.capabilityDigest,
  )
})

test.each(['author', 'receiver'] as const)(
  '%s handles an unchanged membership binding when authority is unavailable',
  async (side) => {
    const f = await fixture()
    const binding: ControllerBinding = {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: f.member.add, g: 0 },
      iat: 100,
    }
    const bundle = await rawBundle({ group: f.group, identity: f.member.identity, binding })
    const added = await rawCommit({
      group: f.group,
      proposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ],
    })
    if (added.welcome == null) throw new Error('Missing Welcome')
    const context = nativeContext(
      nativeContext(
        await resolveMLSContext({
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: [...fixtureLookup().held.values()],
        }),
      ),
    )
    const welcome = added.welcome.welcome
    const state = await withJudging({
      context: nativeContext(context),
      judging: { registry: f.group.registry, stage: 'full', mode: 'admit' },
      fn: (judgedContext) =>
        joinGroup({
          context: nativeContext(nativeContext(judgedContext)),
          welcome,
          keyPackage: bundle.publicPackage,
          privateKeys: bundle.privatePackage,
        }),
    })
    const member = await constructFromEngine({
      state,
      context,
      credential: { id: f.member.identity.id, groupID: f.group.groupID },
      ledger: [...f.group.ledger],
    })
    const firstAuthor = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: f.group,
      state: added.newState as EngineState,
    })
    const peer = await agent(63)
    const peerBundle = await rawBundle({
      group: firstAuthor,
      identity: peer,
      binding: await timedBinding({ identity: peer, iat: 100, exp: 900 }),
    })
    const peerCommit = await rawCommit({
      group: firstAuthor,
      proposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: peerBundle.publicPackage } },
      ],
    })
    if (peerCommit.welcome == null) throw new Error('Missing peer Welcome')
    const peerWelcome = peerCommit.welcome.welcome
    const peerContext = nativeContext(
      nativeContext(
        await resolveMLSContext({
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: [...fixtureLookup().held.values()],
        }),
      ),
    )
    const peerState = await withJudging({
      context: nativeContext(peerContext),
      judging: { registry: firstAuthor.registry, stage: 'full', mode: 'admit' },
      fn: (judgedContext) =>
        joinGroup({
          context: nativeContext(nativeContext(judgedContext)),
          welcome: peerWelcome,
          keyPackage: peerBundle.publicPackage,
          privateKeys: peerBundle.privatePackage,
        }),
    })
    const receiver = await constructFromEngine({
      state: peerState,
      context: nativeContext(peerContext),
      credential: { id: peer.id, groupID: f.group.groupID },
      ledger: [...f.group.ledger],
    })
    await member.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, peerCommit.commit)),
      message: encode(mlsMessageEncoder, peerCommit.commit),
    })
    const author = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: firstAuthor,
      state: peerCommit.newState as EngineState,
    })
    for (const group of [member, author, receiver])
      (group.registry.controllers as Map<string, unknown>).clear()
    const result = await commitWithEntries({
      identity: identityForGroup(member),
      group: member,
      proposals: [],
      enacted: [],
      requireAdmin: false,
    })
    if (side === 'receiver') {
      await receiver.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(result.commit),
        message: result.commit,
      })
      expect(receiver.epoch).toBe(nativeState(nativeState(result.state)).groupContext.epoch)
      expect(engineState(receiver).groupContext.treeHash).toEqual(
        nativeState(nativeState(result.state)).groupContext.treeHash,
      )
      const index = receiver.findMemberLeafIndex(f.member.identity.id)
      expect(index).toBe(member.ownLeafIndex)
      if (index == null) throw new Error('Missing retained member')
      expect(leafAt(engineState(receiver).ratchetTree, index)?.credential).toEqual(
        leafAt(nativeState(nativeState(result.state)).ratchetTree, index)?.credential,
      )
      expect(receiver.bindingOfDID(f.member.identity.id)?.member).toEqual(binding.member)
    }
    expect(nativeState(nativeState(result.state)).groupContext.epoch).toBe(member.epoch + 1n)
  },
)

test.each(['completed', 'failed'] as const)(
  'retrying an invite after a %s build uses its pristine entries',
  async (firstAttempt) => {
    const f = await fixture()
    vi.mocked(Date.now).mockReturnValue(170000)
    const stale = await lowLevelWelcome({
      group: f.group,
      identity: f.member.identity,
      binding: await timedBinding({ identity: f.member.identity, iat: 150, exp: 900 }),
    })
    const peer = await agent(62)
    const receiving = await lowLevelWelcome({
      group: stale.author,
      identity: peer,
      binding: await timedBinding({ identity: peer, iat: 100, exp: 900 }),
    })
    const binding: ControllerBinding = {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: f.member.add, g: 0 },
      iat: 160,
    }
    const bundle = await rawBundle({
      group: receiving.author,
      identity: f.member.identity,
      binding,
    })
    const { invite } = await api.createInvite({
      group: receiving.author,
      identity: f.identity,
      recipientDID: f.member.identity.id,
    })
    const originalInvite = structuredClone(invite)
    if (firstAttempt === 'failed') {
      const failure = new Error('Commit build failed')
      vi.spyOn(lifecycle, 'prepareLifecycleGate').mockRejectedValueOnce(failure)
      await expect(
        api.commitInvite({
          identity: identityForGroup(receiving.author),
          now: Date.now,
          group: receiving.author,
          keyPackage: publicPackageBytes(bundle.publicPackage),
          invite,
        }),
      ).rejects.toBe(failure)
    } else {
      const completed = await api.commitInvite({
        identity: identityForGroup(receiving.author),
        now: Date.now,
        group: receiving.author,
        keyPackage: publicPackageBytes(bundle.publicPackage),
        invite,
      })
      expect(completed.invite).toBe(invite)
      expect(invite.ledgerEntries).toEqual(completed.newGroup.ledgerTokens)
    }
    if (firstAttempt === 'failed') expect(invite).toEqual(originalInvite)
    vi.mocked(Date.now).mockReturnValue(180000)
    const result = await api.commitInvite({
      identity: identityForGroup(receiving.author),
      now: Date.now,
      group: receiving.author,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    })
    expect(result.newGroup.ledger.at(-1)?.verified.entry.value).toEqual({ op: 'clock', time: 150 })
    expect(result.invite).toBe(invite)
    expect(result.invite.ledgerEntries).toEqual(result.newGroup.ledgerTokens)
    const clock = await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: f.group.groupID,
        subject: f.did,
        value: { op: 'clock', time: 150 },
      },
    })
    expect(result.newGroup.ledgerTokens).toEqual([...originalInvite.ledgerEntries, clock])
    f.publish(result.newGroup.ledgerTokens)
    await receiving.joined.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
    })
    expect(receiving.joined.registry).toEqual(result.newGroup.registry)
    expect(readLedgerHead(result.newGroup)?.head).toEqual(
      computeHead({
        groupID: f.group.groupID,
        entryIDs: result.invite.ledgerEntries.map(ledgerEntryDigest),
      }),
    )
    const renewed = await api.renewLeaf(
      fixtureOptions({
        identity: identityForGroup(receiving.author),
        now: Date.now,
        group: receiving.author,
        binding: await timedBinding({ identity: f.identity, iat: 175, exp: 900 }),
      }),
    )
    const deliveredInvite = structuredClone(invite)
    const failure = new Error('Retry build failed')
    vi.spyOn(lifecycle, 'prepareLifecycleGate').mockRejectedValueOnce(failure)
    await expect(
      api.commitInvite({
        identity: identityForGroup(renewed.newGroup),
        now: Date.now,
        group: renewed.newGroup,
        keyPackage: publicPackageBytes(bundle.publicPackage),
        invite,
      }),
    ).rejects.toBe(failure)
    expect(invite).toEqual(deliveredInvite)
    const withoutClock = await api.commitInvite({
      identity: identityForGroup(renewed.newGroup),
      now: Date.now,
      group: renewed.newGroup,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    })
    expect(withoutClock.invite).toBe(invite)
    expect(withoutClock.newGroup.ledgerTokens).toEqual(originalInvite.ledgerEntries)
    expect(withoutClock.invite).toEqual(originalInvite)
    expect(invite).toEqual(originalInvite)
  },
)

test.each(['completed', 'failed'] as const)(
  'retrying removeMember after a %s build leaves caller entries unchanged',
  async (firstAttempt) => {
    const f = await fixture()
    const peer = await agent(62)
    const members = await lowLevelWelcome({
      group: f.group,
      identity: peer,
      binding: await timedBinding({ identity: peer, iat: 150, exp: 900 }),
    })
    const index = members.author.findMemberLeafIndex(peer.id)
    if (index == null) throw new Error('Missing member')
    const token = await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: f.group.groupID,
        subject: f.did,
        value: {
          effects: denyEffects(
            [
              await createRotate({
                seed: f.seed,
                profile: 0,
                did: f.did,
                prior: f.inception.event,
                state: f.head,
                snapshot: { ...snapshotOf({ state: f.head }), deny: [peer.id] },
              }),
            ],
            peer.id,
          ),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([
            await createRotate({
              seed: f.seed,
              profile: 0,
              did: f.did,
              prior: f.inception.event,
              state: f.head,
              snapshot: { ...snapshotOf({ state: f.head }), deny: [peer.id] },
            }),
          ]),
          revoked: [{ did: peer.id }],
        },
      },
    })
    const entries = [token]
    if (firstAttempt === 'failed') {
      const failure = new Error('Commit build failed')
      vi.spyOn(lifecycle, 'prepareLifecycleGate').mockRejectedValueOnce(failure)
      await expect(
        api.removeMember({
          identity: identityForGroup(members.author),
          group: members.author,
          leafIndex: index,
          ledgerEntries: entries,
        }),
      ).rejects.toBe(failure)
    } else {
      await api.removeMember({
        identity: identityForGroup(members.author),
        group: members.author,
        leafIndex: index,
        ledgerEntries: entries,
      })
    }
    expect(entries).toEqual([token])
    vi.mocked(Date.now).mockReturnValue(180000)
    const result = await api.removeMember({
      identity: identityForGroup(members.author),
      group: members.author,
      leafIndex: index,
      ledgerEntries: entries,
    })
    const clock = await signLedgerEntry({
      identity: f.identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: f.group.groupID,
        subject: f.did,
        value: { op: 'clock', time: 150 },
      },
    })
    expect(entries).toEqual([token])
    expect(result.newGroup.ledgerTokens).toEqual([...members.author.ledgerTokens, token, clock])
    expect(result.newGroup.findMemberLeafIndex(peer.id)).toBeUndefined()
    expect(result.newGroup.registry.controllers.get(f.did)?.timeFloor).toBe(150)
    const renewed = await api.renewLeaf(
      fixtureOptions({
        identity: identityForGroup(members.author),
        now: Date.now,
        group: members.author,
        binding: await timedBinding({ identity: f.identity, iat: 175, exp: 900 }),
      }),
    )
    const withoutClock = await api.removeMember({
      identity: identityForGroup(renewed.newGroup),
      group: renewed.newGroup,
      leafIndex: index,
      ledgerEntries: entries,
    })
    expect(withoutClock.newGroup.ledgerTokens).toEqual([...members.author.ledgerTokens, token])
    expect(withoutClock.newGroup.registry.controllers.get(f.did)?.timeFloor).toBe(0)
    expect(entries).toEqual([token])
  },
)

test('renewal then clock in one envelope uses the renewed lease on commit and receive', async () => {
  const f = await fixture({ creatorMember: true })
  const peer = await agent(61)
  const { author, joined } = await belowGateWelcome({
    group: f.group,
    identity: peer,
    binding: await timedBinding({ identity: peer, iat: 100, exp: 3000 }),
  })
  const renewal = await logToken({
    f,
    proof:
      (await api.controllerLogDelta({ group: author, log: await renewed(f) })) ??
      (await renewed(f)),
  })
  const clock = await signLedgerEntry({
    identity: f.identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: author.groupID,
      subject: f.did,
      value: { op: 'clock', time: 1500, attest: true },
    },
  })
  const result = await api.commitLedgerEntries({
    identity: identityForGroup(author),
    group: author,
    tokens: [renewal, clock],
  })
  f.publish(result.newGroup.ledgerTokens)
  await joined.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
  })
  expect(joined.registry).toEqual(result.newGroup.registry)
  expect(joined.registry.controllers.get(f.did)?.attestations.size).toBe(1)
  expect(
    (
      await head(f.did, recordedLogOf({ registry: joined.registry, controller: f.did }) ?? f.log)
    ).members.get(f.member.add)?.lease,
  ).toBe(2000)
})

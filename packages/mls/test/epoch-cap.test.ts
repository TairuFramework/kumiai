import { audienceConfirmation } from '@kokuin/capability'
import {
  type ControllerLog,
  createRenew,
  createRotate,
  epochHeads,
  snapshotOf,
} from '@kokuin/controller'
import { type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import { afterEach, expect, test, vi } from 'vitest'

import { asControllerLog, foldControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import type { GroupHandle } from '../src/group.js'
import { commitWithEntries } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import * as api from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { recordedLogOf, registryForLog } from '../src/registry.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { buildEpoch, type Epoch, type EpochMember } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { bundleBytes, publicPackageBytes } from './fixtures/engine.js'
import { agent, rawBundle, timedBinding } from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

type Fixture = Epoch & {
  member: EpochMember
  identity: MultiKeyIdentity
  group: GroupHandle
  publish: (entries: Array<string>) => void
}

async function fixture(events = 33, creatorMember = false): Promise<Fixture> {
  vi.spyOn(Date, 'now').mockReturnValue(150000)
  const epoch = await buildEpoch({ members: 1, revokes: events - 1 })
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
      groupID: 'epoch-cap',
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
  return { ...epoch, member, identity, group, publish }
}

async function grant(f: Fixture, identity: MultiKeyIdentity): Promise<ControllerBinding> {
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
            iat: 100,
            exp: 800,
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
        head: f.head,
        parents: await epochHeads({ did: f.did, log: f.log }),
        signer: f.root,
        add: f.member.add,
        lease: 2000,
      }),
    ],
  }
}

async function settled(f: Fixture): Promise<ControllerLog> {
  return {
    chain: [
      ...f.log.chain,
      await createRotate({
        seed: f.seed,
        profile: 0,
        did: f.did,
        prior: f.inception.event,
        state: f.head,
        snapshot: snapshotOf({ state: f.head }),
      }),
    ],
    events: [],
  }
}

test.each([
  [0, 'ok'],
  [23, 'ok'],
  [24, 'prompt'],
  [32, 'prompt'],
  [33, 'blocked'],
] as const)('settleAdvisory thresholds: %i events gives %s', async (count, advisory) => {
  const { log } = await buildEpoch({ members: 0, revokes: count })
  expect(await api.epochEventCount({ log })).toBe(count)
  expect(await api.settleAdvisory({ log })).toBe(advisory)
})

test('epochEventCount counts distinct authenticated applied events of the current epoch', async () => {
  const f = await fixture(32)
  const first = f.log.events[0]
  if (first == null) throw new Error('Missing event')
  const extra = (await renewed(f)).events.at(-1)
  if (extra == null) throw new Error('Missing renewal')
  const padded = {
    chain: f.log.chain,
    events: [
      ...f.log.events,
      first,
      { ...extra, sigs: [] },
      await createRenew({
        did: f.did,
        head: f.head,
        parents: ['missing-parent'],
        signer: f.root,
        add: f.member.add,
        lease: 2000,
      }),
    ],
  }
  expect(await api.epochEventCount({ log: padded })).toBe(32)
  expect(await api.settleAdvisory({ log: padded })).toBe('prompt')
  expect(await api.epochEventCount({ log: { ...(await settled(f)), events: f.log.events } })).toBe(
    0,
  )
})

test('GroupHandle.settleAdvisory reads the recorded log and defaults to ok without one', async () => {
  const f = await fixture()
  expect(await f.group.settleAdvisory()).toBe('blocked')
  const result = await api.publishControllerLog({
    identity: identityForGroup(f.group),
    group: f.group,
    log: await settled(f),
  })
  if (result == null) throw new Error('Missing settlement')
  expect(await result.newGroup.settleAdvisory()).toBe('ok')
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: await agent(62), groupID: 'standard' }),
  )
  expect(await group.settleAdvisory()).toBe('ok')
})

test.each(['direct mbr capability', 'member-rooted parent', 'membership binding'] as const)(
  'member-rooted Add refused with epoch-cap at 33 events: %s',
  async (form) => {
    const f = await fixture()
    const identity = form === 'membership binding' ? f.member.identity : await agent(62)
    let binding: ControllerBinding
    if (form === 'membership binding') {
      binding = {
        id: f.did,
        head: fixtureHead(f.log.chain),
        member: { add: f.member.add, g: 0 },
        iat: 100,
      }
    } else if (form === 'member-rooted parent') {
      const issuer = await agent(61)
      binding = await timedBinding({
        identity,
        issuer,
        parent: fixtureToken((await grant(f, issuer)).capabilityDigest),
        iat: 150,
        exp: 700,
      })
    } else binding = await grant(f, identity)
    await expect(
      verifyLeafCredential({
        credential: makeMLSCredential({ identity, controller: binding }),
        signaturePublicKey: identity.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: f.group.registry, stage: 'full', mode: 'admit' }),
        },
      }),
    ).rejects.toMatchObject({ name: 'LeafBindingError', detail: 'epoch-cap' })
    for (const mode of ['retain', 'rejudge'] as const) {
      await expect(
        verifyLeafCredential({
          credential: makeMLSCredential({ identity, controller: binding }),
          signaturePublicKey: identity.writeKey.publicKey,
          deps: {
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
            judging: () => ({ registry: f.group.registry, stage: 'full', mode }),
          },
        }),
      ).resolves.toBeUndefined()
    }
    await expect(
      verifyLeafCredential({
        credential: makeMLSCredential({ identity, controller: binding }),
        signaturePublicKey: identity.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ stage: 'structural', mode: 'admit' }),
        },
      }),
    ).resolves.toBeUndefined()
    const bundle = await rawBundle({ group: f.group, identity, binding })
    const { invite } = await api.createInvite({
      group: f.group,
      identity: f.identity,
      recipientDID: identity.id,
    })
    await expect(
      api.commitInvite({
        identity: identityForGroup(f.group),
        now: Date.now,
        group: f.group,
        keyPackage: publicPackageBytes(bundle.publicPackage),
        invite,
      }),
    ).rejects.toMatchObject({
      detail: 'epoch-cap',
    })
  },
)

test('root-issued Add accepted at 33 events', async () => {
  const f = await fixture()
  const identity = await agent(62)
  const bundle = await rawBundle({
    group: f.group,
    identity,
    binding: await timedBinding({ identity, iat: 100, exp: 900 }),
  })
  const { invite } = await api.createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: identity.id,
  })
  const result = await api.commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  expect(result.newGroup.findMemberLeafIndex(identity.id)).toBeDefined()
})

test('admission cap reads the candidate registry when a log entry crosses 32 events', async () => {
  const f = await fixture(32)
  const identity = await agent(62)
  const binding = await grant(f, identity)
  await expect(
    verifyLeafCredential({
      credential: makeMLSCredential({ identity, controller: binding }),
      signaturePublicKey: identity.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry: f.group.registry, stage: 'full', mode: 'admit' }),
      },
    }),
  ).resolves.toBeUndefined()
  const bundle = await rawBundle({ group: f.group, identity, binding })
  const { invite } = await api.createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: identity.id,
    controllerLog: await renewed(f),
  })
  await expect(
    api.commitInvite({
      identity: identityForGroup(f.group),
      now: Date.now,
      group: f.group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    detail: 'epoch-cap',
  })
})

test('unchanged member-rooted committer still commits at 33 events', async () => {
  const f = await fixture(32, true)
  const identity = await agent(62)
  const bundle = await rawBundle({
    group: f.group,
    identity,
    binding: await timedBinding({ identity, iat: 100, exp: 900 }),
  })
  const { invite } = await api.createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: identity.id,
  })
  const added = await api.commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const { group: joined } = await api.processWelcome({
    identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: identity.id }),
    options: { resolveLedgerEntries: f.group.resolveLedgerEntries },
  })
  const grown = await api.publishControllerLog({
    identity: identityForGroup(added.newGroup),
    group: added.newGroup,
    log: await renewed(f),
  })
  if (grown == null) throw new Error('Missing log commit')
  f.publish(grown.newGroup.ledgerTokens)
  await joined.processMessage({
    resolveCarriedTokens: async () => grown.carriedTokens,
    message: grown.commitMessage,
  })
  const result = await commitWithEntries({
    identity: identityForGroup(grown.newGroup),
    group: grown.newGroup,
    proposals: [],
    enacted: [],
  })
  expect(result.commit).toBeInstanceOf(Uint8Array)
  expect(Object.keys(result).sort()).toEqual([
    'capabilityTokens',
    'carriedTokens',
    'commit',
    'enacted',
    'state',
  ])
  f.publish(result.enacted)
  await joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(result.commit),
    message: result.commit,
  })
  expect(joined.epoch).toBe(grown.newGroup.epoch + 1n)
  expect(joined.findMemberLeafIndex(f.identity.id)).toBeDefined()
})

test('Welcome with member-rooted tree leaves joins at 33 events', async () => {
  const f = await fixture(32, true)
  const grown = await api.publishControllerLog({
    identity: identityForGroup(f.group),
    group: f.group,
    log: await renewed(f),
  })
  if (grown == null) throw new Error('Missing log commit')
  const identity = await agent(62)
  const bundle = await rawBundle({
    group: grown.newGroup,
    identity,
    binding: await timedBinding({ identity, iat: 100, exp: 900 }),
  })
  const { invite } = await api.createInvite({
    group: grown.newGroup,
    identity: f.identity,
    recipientDID: identity.id,
  })
  const added = await api.commitInvite({
    identity: identityForGroup(grown.newGroup),
    now: Date.now,
    group: grown.newGroup,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const { group: joined } = await api.processWelcome({
    identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: identity.id }),
  })
  expect(joined.findMemberLeafIndex(f.identity.id)).toBeDefined()
  expect(recordedLogOf({ registry: joined.registry, controller: f.did })?.events).toHaveLength(33)
})

test('log and revoke entries still land at 33 events', async () => {
  const f = await fixture()
  const result = await api.publishControllerLog({
    identity: identityForGroup(f.group),
    group: f.group,
    log: await renewed(f),
  })
  if (result == null) throw new Error('Missing log commit')
  expect(
    recordedLogOf({ registry: result.newGroup.registry, controller: f.did })?.events,
  ).toHaveLength(34)
  const subject = (await agent(63)).id
  const rotation = await createRotate({
    seed: f.seed,
    profile: 0,
    did: f.did,
    prior: f.inception.event,
    state: f.head,
    snapshot: { ...snapshotOf({ state: f.head }), deny: [...f.head.deny, subject] },
  })
  const revoked = await api.revokeWithProof({
    identity: identityForGroup(f.group),
    group: f.group,
    deny: [subject],
    log: asControllerLog([f.inception, rotation]),
  })
  expect(revoked.status).toBe('built')
  if (revoked.status !== 'built') throw new Error('Missing revoke')
  expect(revoked.result.newGroup.registry.devices.get(subject)?.status).toBe('revoked')
})

test('after a root settlement the refused Add is accepted', async () => {
  const f = await fixture()
  const identity = await agent(62)
  const binding = await grant(f, identity)
  const bundle = await rawBundle({ group: f.group, identity, binding })
  const { invite } = await api.createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: identity.id,
  })
  await expect(
    api.commitInvite({
      identity: identityForGroup(f.group),
      now: Date.now,
      group: f.group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    detail: 'epoch-cap',
  })
  const repaired = await api.createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: identity.id,
    controllerLog: await settled(f),
  })
  const accepted = await api.commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite: repaired.invite,
  })
  expect(accepted.newGroup.findMemberLeafIndex(identity.id)).toBeDefined()
  const recorded = recordedLogOf({ registry: accepted.newGroup.registry, controller: f.did })
  if (recorded == null) throw new Error('Missing log')
  const folded = await foldControllerLog({ did: f.did, log: recorded })
  expect(folded.ok && folded.applied.length).toBe(0)
  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: f.did,
    log: recorded,
  })
  await expect(
    verifyLeafCredential({
      credential: makeMLSCredential({ identity, controller: binding }),
      signaturePublicKey: identity.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({
          registry,
          stage: 'full',
          mode: 'admit',
        }),
      },
    }),
  ).resolves.toBeUndefined()
})

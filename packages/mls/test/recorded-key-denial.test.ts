import { createControllerIdentity, keyTarget } from '@kokuin/controller'
import { afterEach, expect, test, vi } from 'vitest'

import { asControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential } from '../src/engine/credential.js'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  joinGroupExternal,
  processWelcome,
  publishControllerLog,
  renewLeaf,
  revokeWithProof,
} from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { validateWelcomeTree } from '../src/lifecycle.js'
import { registryForLog } from '../src/registry.js'
import { fixtureLookup, fixtureOptions, fixtureToken } from './fixtures/capability-tokens.js'
import { rotateChain } from './fixtures/controller-chain.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  controllerID,
  inception,
  pipelineGroup,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

async function fixture(deny = true) {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const old = await createControllerIdentity({
    seed: controllerSeed,
    profile: 0,
    log: asControllerLog([inception]),
  })
  const key = inception.event.k[0]
  if (key == null) throw new Error('Missing controller key')
  const first = await rotateChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception],
  })
  const beforeDenied = asControllerLog([inception, first])
  const rotation = await rotateChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: beforeDenied.chain,
    deny: deny ? [keyTarget(key)] : [],
  })
  const log = asControllerLog([...beforeDenied.chain, rotation])
  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: controllerID,
    log,
  })
  const device = await agent(62)
  const binding = await timedBinding({ identity: device, iat: 100, exp: 200 })
  const verify = ({
    controller = binding,
    keep = false,
    stage = 'full',
  }: {
    controller?: ControllerBinding
    keep?: boolean
    stage?: 'full' | 'structural'
  } = {}) => {
    return verifyLeafCredential({
      credential: makeEngineCredential({ identity: device, controller }),
      signaturePublicKey: device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry, stage, mode: keep ? 'retain' : 'admit' }),
        mayKeepDeniedIssuer: () => keep,
      },
    })
  }
  return { old, beforeDenied, rotation, log, registry, device, binding, verify }
}

test('refuses to admit a leaf whose grant is signed by a key the recorded head denies', async () => {
  const f = await fixture()
  await expect(f.verify()).rejects.toMatchObject({ detail: 'denied-issuer' })
})

test('admits a leaf whose grant is signed by a key that was rotated away but not denied', async () => {
  const f = await fixture(false)
  await expect(f.verify()).resolves.toBeUndefined()
})

test('structural checks and unchanged leaves accept a grant signed by the denied key', async () => {
  const f = await fixture()
  await expect(f.verify({ stage: 'structural' })).resolves.toBeUndefined()
  await expect(f.verify({ keep: true })).resolves.toBeUndefined()
})

test.each(['holder', 'parent'] as const)(
  'refuses the %s grant signed by a denied key',
  async (slot) => {
    const f = await fixture()
    const holder = await agent(61)
    const fresh = await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: f.beforeDenied,
    })
    const parent = await timedBinding({
      identity: holder,
      issuer: slot === 'parent' ? f.old : fresh,
      iat: 100,
      exp: 1000,
    })
    const binding = await timedBinding({
      identity: f.device,
      issuer: holder,
      parent: fixtureToken(parent.capabilityDigest),
      iat: 110,
      exp: 200,
    })
    const grant = await timedBinding({
      identity: f.device,
      issuer: slot === 'holder' ? f.old : fresh,
      iat: 100,
      exp: 1000,
    })
    await expect(
      f.verify({
        controller: {
          ...binding,
          head: fixtureHead(f.beforeDenied.chain),
          holderGrantDigest: grant.capabilityDigest,
        },
      }),
    ).rejects.toMatchObject({ detail: 'denied-issuer' })
  },
)

async function recordedGroup() {
  const f = await fixture()
  const { group, identity } = await pipelineGroup()
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: f.device, controller: f.binding }),
  )
  const { invite } = await createInvite({ group, identity, recipientDID: f.device.id })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const bodies = new Map(
    added.newGroup.ledgerTokens.map((token) => [ledgerEntryDigest(token), token]),
  )
  const joined = await processWelcome({
    identity: f.device,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: async (ids) =>
        ids.map((id) => {
          const token = bodies.get(id)
          if (token == null) throw new Error('Missing ledger body')
          return token
        }),
    },
  })
  const published = await publishControllerLog({
    identity: identityForGroup(added.newGroup),
    group: added.newGroup,
    log: f.log,
  })
  if (published == null) throw new Error('Missing log publication')
  for (const token of published.newGroup.ledgerTokens) bodies.set(ledgerEntryDigest(token), token)
  await joined.group.processMessage({
    message: published.commitMessage,
    resolveCarriedTokens: async () => published.carriedTokens,
  })
  return { ...f, identity, bodies, group: published.newGroup, joined: joined.group }
}

test('a group that already holds such a leaf still commits', async () => {
  const f = await recordedGroup()
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(f.group),
      now: Date.now,
      group: f.group,
      binding: await timedBinding({
        identity: f.identity,
        prefix: f.log.chain,
        iat: 120,
        exp: 220,
      }),
    }),
  )
  for (const token of renewed.newGroup.ledgerTokens) f.bodies.set(ledgerEntryDigest(token), token)
  await f.joined.processMessage({
    message: renewed.commitMessage,
    resolveCarriedTokens: async () => renewed.carriedTokens,
  })
  expect(f.joined.listMembers()).toHaveLength(2)
})

test('Welcome receiver validation refuses its own leaf when the recorded log denies its grant key', async () => {
  const f = await recordedGroup()
  await expect(validateWelcomeTree(f.joined)).rejects.toMatchObject({
    name: 'LeafBindingError',
    detail: 'denied-issuer',
  })
})

test('external rejoin refuses its own grant signed by a denied controller key', async () => {
  const f = await recordedGroup()
  const { groupInfo } = await exportGroupInfo({ group: f.group })
  await expect(
    joinGroupExternal(
      fixtureOptions({
        now: Date.now,
        identity: f.device,
        groupInfo,
        options: { resolveControllerChain: fixtureResolveControllerChain },
        credential: { id: f.device.id, groupID: f.group.groupID },
        resync: true,
        ledgerEntries: f.group.ledgerTokens,
        controller: f.binding,
      }),
    ),
  ).rejects.toMatchObject({ name: 'LeafBindingError', detail: 'denied-issuer' })
})

test('a new device joins by Welcome while such a leaf is in the group', async () => {
  const f = await recordedGroup()
  const newcomer = await agent(63)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: newcomer,
      controller: await timedBinding({
        identity: newcomer,
        prefix: f.log.chain,
        iat: 120,
        exp: 220,
      }),
    }),
  )
  const { invite } = await createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: newcomer.id,
  })
  const added = await commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const { group } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: newcomer,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  })
  expect(group.listMembers()).toHaveLength(3)
})

test('revoking the device removes such a leaf', async () => {
  const f = await recordedGroup()
  const denial = await rotateChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: f.log.chain,
    deny: [f.device.id],
  })
  const revoked = await revokeWithProof({
    identity: identityForGroup(f.group),
    group: f.group,
    log: asControllerLog([...f.log.chain, denial]),
    deny: [f.device.id],
  })
  expect(revoked.status).toBe('built')
  if (revoked.status !== 'built') throw new Error('Missing revocation')
  expect(revoked.result.newGroup.listMembers()).toHaveLength(1)
})

test('such a leaf cannot renew its credential with a grant signed by the denied key', async () => {
  const f = await recordedGroup()
  const binding = await timedBinding({ identity: f.device, iat: 120, exp: 220 })
  await expect(
    renewLeaf(
      fixtureOptions({
        identity: identityForGroup(f.joined),
        now: Date.now,
        group: f.joined,
        binding,
      }),
    ),
  ).rejects.toMatchObject({ detail: 'denied-issuer' })
})

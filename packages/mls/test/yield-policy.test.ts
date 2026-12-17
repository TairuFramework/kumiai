import { audienceConfirmation } from '@kokuin/capability'
import { createRemove, epochHeads } from '@kokuin/controller'
import { nobleCrypto } from '@kokuin/crypto'
import { stringifyToken } from '@kokuin/token'
import type * as SozaiAsync from '@sozai/async'
import { encode, mlsMessageEncoder } from 'ts-mls'
import { expect, test, vi } from 'vitest'

import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { commitInvite, commitLedgerEntries, createInvite } from '../src/group-commit.js'
import { createGroup } from '../src/group-create.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import { CommitRejectedError, deriveGroup } from '../src/group-handle.js'
import { renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { removeMember } from '../src/group-membership.js'
import { processWelcome } from '../src/group-welcome.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import { MissingLedgerEntriesError } from '../src/policy.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { bundleBytes, engineState, restoreFromState } from './fixtures/engine.js'
import {
  agent,
  belowGateWelcome,
  inception,
  lowLevelExternal,
  pipelineGroup,
  rawAdd,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

const timers = vi.hoisted(() =>
  vi.fn((callback: () => void) => {
    setTimeout(callback, 0)
  }),
)
vi.mock('@sozai/async', async (importOriginal) => {
  const original = await importOriginal<typeof SozaiAsync>()
  return {
    ...original,
    maybeYield: original.createYielder({ budgetMs: 0, schedule: timers }).maybeYield,
  }
})

test('cold survivor proof verification preserves the per-call yield policy and build results', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const epoch = await buildEpoch({ members: 2, renewEvery: 2000 })
    const [removed, survivor] = epoch.members
    if (removed == null || survivor == null) throw new Error('Missing members')
    const setup = await pipelineGroup({ controllerLog: epoch.log })
    const device = await agent(61)
    const grant = async (member: typeof removed) =>
      stringifyToken(
        await member.identity.signAuthorityToken({
          payload: {
            sub: epoch.did,
            aud: device.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.writeKey.publicKey }),
            iat: 100,
            exp: 900,
            mbr: { add: member.add, g: 0 },
          },
          embedLongForm: true,
        }),
      )
    const joined = await belowGateWelcome({
      group: setup.group,
      identity: device,
      binding: {
        id: epoch.did,
        head: fixtureHead(epoch.log.chain),
        capabilityDigest: rememberToken(await grant(removed)),
      },
    })
    const removal = await createRemove({
      did: epoch.did,
      head: epoch.head,
      parents: await epochHeads({ did: epoch.did, log: epoch.log }),
      signer: { member: survivor },
      add: removed.add,
    })
    const survivorGrant = await grant(survivor)
    const results = []
    for (const policy of [{ yield: false }, {}, { yield: true }]) {
      const group = await restoreFromState({
        state: structuredClone(engineState(joined.author)),
        credential: joined.author.credential,
        ledgerEntries: joined.author.ledgerTokens,
        options: { crypto: { ...nobleCrypto } },
        yield: false,
      })
      timers.mockClear()
      const built = await revokeWithProof({
        identity: identityForGroup(group),
        group,
        log: { chain: epoch.log.chain, events: [...epoch.log.events, removal] },
        remove: [{ did: removed.identity.id, add: removed.add }],
        survivors: [survivorGrant],
        ...policy,
      })
      expect
        .soft(timers.mock.calls.length > 0, `yield=${policy.yield}`)
        .toBe(policy.yield !== false)
      expect(built.status).toBe('built')
      if (built.status !== 'built') throw new Error('Missing proof')
      expect(built.result.epoch).toBe(group.epoch + 1n)
      expect(built.result.newGroup.findMemberLeafIndex(device.id)).toBeDefined()
      expect(
        built.result.newGroup.registry.controllers.get(epoch.did)?.survivorGrants.get(device.id),
      ).toBe(survivorGrant)
      results.push({
        effects: built.effects,
        epoch: built.result.epoch,
        roster: built.result.newGroup.roster,
        ledger: built.result.newGroup.ledgerTokens,
        registry: built.result.newGroup.registry,
      })
    }
    expect(results[1]).toEqual(results[0])
    expect(results[2]).toEqual(results[0])
  } finally {
    clock.mockRestore()
  }
})

async function fixture() {
  const { group, identity, tokens } = await pipelineGroup({ standard: true })
  const recipient = await randomIdentity()
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: recipient }),
  )
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const welcome = {
    identity: recipient,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
  }
  const receiver = (await processWelcome(welcome)).group
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'app.note', groupID: group.groupID, subject: identity.id, value: 'hello' },
  })
  tokens.set(ledgerEntryDigest(token), token)
  const committed = await commitLedgerEntries({
    identity: identityForGroup(added.newGroup),
    group: added.newGroup,
    tokens: [token],
  })
  return { ...committed, source: added.newGroup, receiver, token, welcome, group, invite, bundle }
}

for (const policy of [{ yield: false }, {}, { yield: true }]) {
  const name = `yield=${policy.yield}`
  const schedules = () => expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)

  test(`${name}: ledger apply and restore preserve verified entries`, async () => {
    const f = await fixture()
    const verified = await verifyLedgerEntry({ token: f.token })
    timers.mockClear()
    expect(await f.source.clone().applyLedgerEntries([f.token, 'invalid'], policy)).toEqual([
      verified,
    ])
    schedules()
    timers.mockClear()
    const restored = await restoreFromState({
      state: structuredClone(engineState(f.newGroup)),
      credential: f.newGroup.credential,
      ledgerEntries: f.newGroup.ledgerTokens,
      ...policy,
    })
    expect(restored.ledgerTokens).toEqual(f.newGroup.ledgerTokens)
    expect(restored.roster).toEqual(f.newGroup.roster)
    schedules()
  })

  test(`${name}: bootstrap retains authenticated head checks`, async () => {
    const f = await fixture()
    const restored = await restoreFromState({
      state: structuredClone(engineState(f.newGroup)),
      credential: f.newGroup.credential,
    })
    timers.mockClear()
    await restored.bootstrapLedger({ tokens: f.newGroup.ledgerTokens, ...policy })
    expect(restored.ledgerTokens).toEqual(f.newGroup.ledgerTokens)
    schedules()
    const before = restored.ledgerTokens
    await expect(restored.bootstrapLedger({ tokens: [f.token], ...policy })).rejects.toThrow()
    expect(restored.ledgerTokens).toEqual(before)
  })

  test(`${name}: commit preparation, rejection and missing bodies preserve state`, async () => {
    const f = await fixture()
    const receive = f.receiver.clone({ resolveLedgerEntries: async () => [f.token] })
    timers.mockClear()
    expect(
      await receive.processMessage({
        resolveCarriedTokens: async () => f.carriedTokens,
        message: f.commitMessage,
        ...policy,
      }),
    ).toBeNull()
    expect(engineState(receive).groupContext).toEqual(engineState(f.newGroup).groupContext)
    expect(receive.roster).toEqual(f.newGroup.roster)
    expect(receive.ledgerTokens).toEqual(f.newGroup.ledgerTokens)
    schedules()
    for (const missing of [false, true]) {
      const rejected = f.receiver.clone({
        resolveLedgerEntries: async () => (missing ? ['invalid'] : [f.token]),
      })
      const before = structuredClone(engineState(rejected))
      timers.mockClear()
      await expect(
        rejected.processMessage({
          resolveCarriedTokens: async () => f.carriedTokens,
          message: f.commitMessage,
          commitPolicy: () => 'reject',
          ...policy,
        }),
      ).rejects.toBeInstanceOf(missing ? MissingLedgerEntriesError : CommitRejectedError)
      expect(engineState(rejected)).toEqual(before)
      expect(rejected.ledgerTokens).toEqual(f.receiver.ledgerTokens)
      schedules()
    }
  })

  test(`${name}: builders and welcome forward the per-call policy`, async () => {
    const f = await fixture()
    timers.mockClear()
    const authored = await commitLedgerEntries({
      identity: identityForGroup(f.source.clone()),
      group: f.source.clone(),
      tokens: [f.token],
      ...policy,
    })
    expect(authored.epoch).toBe(f.newGroup.epoch)
    expect(authored.newGroup.ledgerTokens).toEqual(f.newGroup.ledgerTokens)
    schedules()
    timers.mockClear()
    const added = await commitInvite({
      identity: identityForGroup(f.group.clone()),
      now: Date.now,
      group: f.group.clone(),
      invite: structuredClone(f.invite),
      keyPackage: f.bundle.publicPackage,
      ...policy,
    })
    expect(added.newGroup.ledgerTokens).toEqual(f.source.ledgerTokens)
    schedules()
    timers.mockClear()
    const joined = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      ...f.welcome,
      ...policy,
    })
    expect(joined.group.ledgerTokens).toEqual(f.source.ledgerTokens)
    schedules()
    const demotion = f.source.ledgerTokens[0]
    if (demotion == null) throw new Error('Missing role entry')
    timers.mockClear()
    const removed = await removeMember({
      identity: identityForGroup(f.source.clone()),
      group: f.source.clone(),
      leafIndex: f.receiver.ownLeafIndex,
      ledgerEntries: [demotion],
      ...policy,
    })
    expect(removed.newGroup.listMembers()).toHaveLength(1)
    schedules()
    await expect(
      commitLedgerEntries({
        identity: identityForGroup(f.source.clone()),
        group: f.source.clone(),
        tokens: [],
        ...policy,
      }),
    ).rejects.toThrow('no ledger entries to commit')
  })
}

for (const policy of [{ yield: false }, {}, { yield: true }]) {
  test(`cold ledger verification yield=${policy.yield} preserves signatures`, async () => {
    const { group, identity } = await pipelineGroup({ standard: true })
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.note', groupID: group.groupID, subject: identity.id, value: 'cold' },
    })
    timers.mockClear()
    const applied = await group.applyLedgerEntries([token], policy)
    expect(applied).toMatchObject([{ issuer: identity.id, entry: { value: 'cold' } }])
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
  })
}

for (const policy of [{ yield: false }, {}, { yield: true }]) {
  test(`cold signing and lifecycle authentication yield=${policy.yield}`, async () => {
    const identity = await randomIdentity()
    const now = Math.floor(Date.now() / 1000)
    const controller = await timedBinding({ identity, iat: now - 1, exp: now + 100 })
    timers.mockClear()
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'cold-lifecycle',
        controller,
        controllerLog: { chain: [inception], events: [] },
        crypto: { ...nobleCrypto },
        ...policy,
      }),
    )
    expect(group.sendAdmission().admissible).toBe(true)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    const token = await signLedgerEntry({
      identity,
      entry: { type: 'app.note', groupID: group.groupID, subject: identity.id, value: 'cold' },
      ...policy,
    })
    expect(token).toBeTypeOf('string')
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    const restored = await restoreFromState({
      state: structuredClone(engineState(group)),
      credential: group.credential,
      ledgerEntries: group.ledgerTokens,
      options: { crypto: { ...nobleCrypto } },
      ...policy,
    })
    expect(restored.sendAdmission()).toEqual(group.sendAdmission())
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    const renewedBinding = await timedBinding({ identity, iat: now, exp: now + 100 })
    timers.mockClear()
    const renewed = await renewLeaf(
      fixtureOptions({
        identity: identityForGroup(restored),
        now: Date.now,
        group: restored,
        binding: renewedBinding,
        ...policy,
      }),
    )
    expect(renewed.epoch).toBe(restored.epoch + 1n)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    const built = await commitLedgerEntries({
      identity: identityForGroup(restored),
      group: restored,
      tokens: [token],
      ...policy,
    })
    expect(built.newGroup.ledgerTokens.at(-1)).toBe(token)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const recipient = await randomIdentity()
    const recipientBinding = await timedBinding({
      identity: recipient,
      iat: now - 1,
      exp: now + 100,
    })
    const added = await rawAdd({ group, identity: recipient, binding: recipientBinding })
    if (added.result.welcome == null) throw new Error('Missing Welcome')
    timers.mockClear()
    const joined = await processWelcome({
      identity: recipient,
      invite: {
        groupID: group.groupID,
        inviterID: identity.id,
        recipientDID: recipient.id,
        ledgerEntries: group.ledgerTokens,
      },
      welcome: encode(mlsMessageEncoder, added.result.welcome),
      keyPackageBundle: bundleBytes({ ...added.bundle, ownerDID: recipient.id }),
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        crypto: { ...nobleCrypto },
      },
      ...policy,
    })
    expect(joined.group.listMembers()).toHaveLength(2)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const incoming = await rawCommit({
      group: await deriveGroup({
        capabilityTokens: [...fixtureLookup().held.values()],
        group,
        state: added.result.newState as EngineState,
      }),
      tokens: [token],
    })
    const receiver = await restoreFromState({
      state: structuredClone(engineState(joined.group)),
      credential: joined.credential,
      ledgerEntries: joined.group.ledgerTokens,
      options: { crypto: { ...nobleCrypto }, resolveLedgerEntries: async () => [token] },
    })
    timers.mockClear()
    await receiver.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, incoming.commit)),
      message: encode(mlsMessageEncoder, incoming.commit),
      ...policy,
    })
    expect(receiver.ledgerTokens.at(-1)).toBe(token)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const bootstrap = await restoreFromState({
      state: structuredClone(engineState(joined.group)),
      credential: joined.credential,
      options: { crypto: { ...nobleCrypto } },
    })
    timers.mockClear()
    await bootstrap.bootstrapLedger({ tokens: group.ledgerTokens, ...policy })
    expect(bootstrap.registry).toEqual(joined.group.registry)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const external = await lowLevelExternal({
      group: joined.group,
      identity: recipient,
      binding: recipientBinding,
    })
    const inspect = await restoreFromState({
      state: structuredClone(engineState(joined.group)),
      credential: joined.credential,
      ledgerEntries: joined.group.ledgerTokens,
      options: { crypto: { ...nobleCrypto } },
    })
    timers.mockClear()
    expect(await inspect.readCommitHeader(external, policy)).toMatchObject({
      external: true,
      committerDID: recipient.id,
    })
    if (policy.yield === false) expect(timers).not.toHaveBeenCalled()
    else expect(timers.mock.calls.length).toBeGreaterThan(0)
  })
}

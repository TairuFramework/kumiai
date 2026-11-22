import { audienceConfirmation } from '@kokuin/capability'
import { createRemove, epochHeads } from '@kokuin/controller'
import { nobleCrypto } from '@kokuin/crypto'
import { randomIdentity, stringifyToken } from '@kokuin/token'
import type * as SozaiAsync from '@sozai/async'
import { encode, mlsMessageEncoder } from 'ts-mls'
import { expect, test, vi } from 'vitest'

import * as GroupCommit from '../src/group-commit.js'
import { commitInvite, commitLedgerEntries, createInvite } from '../src/group-commit.js'
import { createGroup, restoreGroup } from '../src/group-create.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import * as GroupHandle from '../src/group-handle.js'
import { CommitRejectedError, deriveGroup } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import { inspectRecoveryGroupInfo } from '../src/group-info-inspection.js'
import { renewLeaf, revokeWithProof } from '../src/group-lifecycle.js'
import { removeMember } from '../src/group-membership.js'
import { commitKeyRotation } from '../src/group-rotation.js'
import { processWelcome } from '../src/group-welcome.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import { publicMembershipFacts } from '../src/lifecycle.js'
import { MissingLedgerEntriesError } from '../src/policy.js'
import {
  authenticateRecoveryReply,
  createRecoveryRequestFromTrust,
  openRecoveryVerdictFromTrust,
} from '../src/recovery-trust.js'
import { sealRecoveryVerdict } from '../src/recovery-verdict.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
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
import { captureFixture, signedCapture } from './fixtures/recovery-capture.js'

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
    const device = agent(61)
    const grant = async (member: typeof removed) =>
      stringifyToken(
        await member.identity.signToken({
          payload: {
            sub: epoch.did,
            aud: device.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.publicKey }),
            iat: 100,
            exp: 900,
            mbr: { add: member.add, g: 0 },
          },
          embedLongForm: true,
        }),
      )
    const joined = await belowGateWelcome(setup.group, device, {
      id: epoch.did,
      prefix: epoch.log.chain,
      capability: await grant(removed),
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
      const group = await restoreGroup({
        state: structuredClone(joined.author.state),
        credential: joined.author.credential,
        ledgerEntries: joined.author.ledgerTokens,
        options: { crypto: { ...nobleCrypto } },
        yield: false,
      })
      timers.mockClear()
      const built = await revokeWithProof({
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
  const recipient = randomIdentity()
  const bundle = await createKeyPackageBundle({ identity: recipient })
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const added = await commitInvite({ group, invite, keyPackage: bundle.publicPackage })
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
  const committed = await commitLedgerEntries({ group: added.newGroup, tokens: [token] })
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
    const restored = await restoreGroup({
      state: structuredClone(f.newGroup.state),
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
    const restored = await restoreGroup({
      state: structuredClone(f.newGroup.state),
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
    expect(await receive.processMessage({ message: f.commitMessage, ...policy })).toBeNull()
    expect(receive.state.groupContext).toEqual(f.newGroup.state.groupContext)
    expect(receive.roster).toEqual(f.newGroup.roster)
    expect(receive.ledgerTokens).toEqual(f.newGroup.ledgerTokens)
    schedules()
    for (const missing of [false, true]) {
      const rejected = f.receiver.clone({
        resolveLedgerEntries: async () => (missing ? ['invalid'] : [f.token]),
      })
      const before = structuredClone(rejected.state)
      timers.mockClear()
      await expect(
        rejected.processMessage({
          message: f.commitMessage,
          commitPolicy: () => 'reject',
          ...policy,
        }),
      ).rejects.toBeInstanceOf(missing ? MissingLedgerEntriesError : CommitRejectedError)
      expect(rejected.state).toEqual(before)
      expect(rejected.ledgerTokens).toEqual(f.receiver.ledgerTokens)
      schedules()
    }
  })

  test(`${name}: builders and welcome forward the per-call policy`, async () => {
    const f = await fixture()
    timers.mockClear()
    const authored = await commitLedgerEntries({
      group: f.source.clone(),
      tokens: [f.token],
      ...policy,
    })
    expect(authored.epoch).toBe(f.newGroup.epoch)
    expect(authored.newGroup.ledgerTokens).toEqual(f.newGroup.ledgerTokens)
    schedules()
    timers.mockClear()
    const added = await commitInvite({
      group: f.group.clone(),
      invite: structuredClone(f.invite),
      keyPackage: f.bundle.publicPackage,
      ...policy,
    })
    expect(added.newGroup.ledgerTokens).toEqual(f.source.ledgerTokens)
    schedules()
    timers.mockClear()
    const joined = await processWelcome({ ...f.welcome, ...policy })
    expect(joined.group.ledgerTokens).toEqual(f.source.ledgerTokens)
    schedules()
    const demotion = f.source.ledgerTokens[0]
    if (demotion == null) throw new Error('Missing role entry')
    timers.mockClear()
    const removed = await removeMember({
      group: f.source.clone(),
      leafIndex: f.receiver.state.privatePath.leafIndex,
      ledgerEntries: [demotion],
      ...policy,
    })
    expect(removed.newGroup.listMembers()).toHaveLength(1)
    schedules()
    await expect(
      commitLedgerEntries({ group: f.source.clone(), tokens: [], ...policy }),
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
    const identity = randomIdentity()
    const now = Math.floor(Date.now() / 1000)
    const controller = await timedBinding({ identity, iat: now - 1, exp: now + 100 })
    timers.mockClear()
    const { group } = await createGroup({
      identity,
      groupID: 'cold-lifecycle',
      controller,
      controllerLog: { chain: [inception], events: [] },
      crypto: { ...nobleCrypto },
      ...policy,
    })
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
    const restored = await restoreGroup({
      state: structuredClone(group.state),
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
    const renewed = await renewLeaf({ group: restored, binding: renewedBinding, ...policy })
    expect(renewed.epoch).toBe(restored.epoch + 1n)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    const built = await commitLedgerEntries({ group: restored, tokens: [token], ...policy })
    expect(built.newGroup.ledgerTokens.at(-1)).toBe(token)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const recipient = randomIdentity()
    const recipientBinding = await timedBinding({
      identity: recipient,
      iat: now - 1,
      exp: now + 100,
    })
    const added = await rawAdd(group, recipient, recipientBinding)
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
      keyPackageBundle: { ...added.bundle, ownerDID: recipient.id },
      options: { crypto: { ...nobleCrypto } },
      ...policy,
    })
    expect(joined.group.listMembers()).toHaveLength(2)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const incoming = await rawCommit({
      group: await deriveGroup(group, added.result.newState),
      tokens: [token],
    })
    const receiver = await restoreGroup({
      state: structuredClone(joined.group.state),
      credential: joined.credential,
      ledgerEntries: joined.group.ledgerTokens,
      options: { crypto: { ...nobleCrypto }, resolveLedgerEntries: async () => [token] },
    })
    timers.mockClear()
    await receiver.processMessage({
      message: encode(mlsMessageEncoder, incoming.commit),
      ...policy,
    })
    expect(receiver.ledgerTokens.at(-1)).toBe(token)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const bootstrap = await restoreGroup({
      state: structuredClone(joined.group.state),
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
    const inspect = await restoreGroup({
      state: structuredClone(joined.group.state),
      credential: joined.credential,
      ledgerEntries: joined.group.ledgerTokens,
      options: { crypto: { ...nobleCrypto } },
    })
    timers.mockClear()
    expect(await inspect.readCommitHeader(external)).toMatchObject({
      external: true,
      committerDID: recipient.id,
    })
    expect(timers).not.toHaveBeenCalled()
  })
}

for (const policy of [{ yield: false }, {}, { yield: true }]) {
  test(`public recovery and membership yield=${policy.yield} preserve authenticated facts`, async () => {
    const identity = randomIdentity()
    const now = Math.floor(Date.now() / 1000)
    const controller = await timedBinding({ identity, iat: now - 1, exp: now + 100 })
    const { group } = await createGroup({
      identity,
      groupID: 'public-yield-policy',
      controller,
      controllerLog: { chain: [inception], events: [] },
      crypto: { ...nobleCrypto },
      yield: false,
    })
    const { groupInfo } = await exportGroupInfo({ group })
    timers.mockClear()
    expect(
      await inspectRecoveryGroupInfo({
        identity,
        groupInfo,
        credential: group.credential,
        controller,
        ledgerEntries: group.ledgerTokens,
        options: { crypto: { ...nobleCrypto } },
        ...policy,
      }),
    ).toEqual({ groupID: group.groupID, epoch: Number(group.epoch) })
    expect.soft(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    expect(
      await publicMembershipFacts({
        tree: group.state.ratchetTree,
        anchor: group.anchor,
        registry: structuredClone(group.registry),
        ownerDID: identity.id,
        crypto: { ...nobleCrypto },
        ...policy,
      }),
    ).toEqual({ members: [identity.id], ownPresent: true, lapsed: false })
    if (policy.yield === false) expect(timers).not.toHaveBeenCalled()
  })
}

for (const policy of [{ yield: false }, {}, { yield: true }]) {
  test(`key rotation preserves per-call yield=${policy.yield}`, async () => {
    const { group } = await captureFixture()
    const commit = vi.spyOn(GroupCommit, 'commitWithEntries')
    const derive = vi.spyOn(GroupHandle, 'deriveGroup')
    try {
      timers.mockClear()
      const result = await commitKeyRotation(group, policy)
      expect(result.epoch).toBe(group.epoch + 1n)
      expect(commit).toHaveBeenCalledWith(expect.objectContaining({ group, yield: policy.yield }))
      expect(derive).toHaveBeenCalledWith(group, expect.anything(), policy)
      if (policy.yield === false) expect(timers).not.toHaveBeenCalled()
    } finally {
      commit.mockRestore()
      derive.mockRestore()
    }
  })

  test(`retained recovery trust preserves per-call yield=${policy.yield}`, async () => {
    const fixture = await captureFixture()
    timers.mockClear()
    const request = await createRecoveryRequestFromTrust({
      trust: fixture.trust,
      identity: fixture.identity,
      requestID: 'yield-request',
      ...policy,
    })
    expect(request.requestKey).toHaveLength(32)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    const sealed = await signedCapture({ fixture })
    const verdict = await sealRecoveryVerdict({
      group: fixture.group,
      identity: fixture.identity,
      request: fixture.held.request,
      verdict: {
        groupID: fixture.group.groupID,
        requestID: 'capture',
        position: 'head',
        commitDigest: 'digest',
        verdict: 'refused',
        reason: 'policy',
      },
    })
    const params = {
      trust: fixture.trust,
      sealed,
      requestID: 'capture',
      requestKey: fixture.held.requestKey,
      options: { crypto: { ...nobleCrypto } },
      ...policy,
    }
    timers.mockClear()
    expect((await authenticateRecoveryReply(params))?.signer).toBe(fixture.identity.id)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    expect(
      (
        await openRecoveryVerdictFromTrust({
          ...params,
          sealed: verdict,
          options: { crypto: { ...nobleCrypto } },
        })
      ).signer,
    ).toBe(fixture.identity.id)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
  })
}

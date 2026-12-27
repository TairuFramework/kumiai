import { nobleCrypto } from '@kokuin/crypto'
import { createGroup, createRecoveryRequest, removeMember } from '@kumiai/mls'
import { createGroupMLS, createRegistryHandleAccess, simpleHandleAccess } from '@kumiai/mls-rpc'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { GroupMLS } from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import {
  type AuthorizeRequesterParams,
  authorizeRecoveryRequester,
} from '../src/recovery-policy.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { createRecoveryOutcomeWorld } from './fixtures/recovery-outcome.js'

const worlds: Array<Awaited<ReturnType<typeof createRecoveryOutcomeWorld>>> = []
async function setup() {
  const world = await createRecoveryOutcomeWorld()
  worlds.push(world)
  return world
}
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close()
})

for (const method of ['sealGroupInfo', 'sealLedger'] as const) {
  const request = async (s: Awaited<ReturnType<typeof setup>>) =>
    s.responder.createRecoveryRequest({ purpose: 'rejoin', requestID: 'requester-policy' })
  const helper = (
    s: Awaited<ReturnType<typeof setup>>,
    authorizeRequester: (
      params: import('../src/recovery-policy.js').AuthorizeRequesterParams,
    ) => Promise<boolean>,
  ) => {
    const member = s.group.real.members[0]
    if (member == null) throw new Error('Missing helper')
    return createGroupMLS({
      access: s.access,
      identity: member.identity,
      entrySlot: member.slot,
      recoveryPolicy: { authorizeRequester },
    })
  }
  test(`${method}: a refused requester receives nothing`, async () => {
    const s = await setup()
    const authorise = vi.fn<(request: AuthorizeRequesterParams) => Promise<boolean>>(
      async () => false,
    )
    await expect(helper(s, authorise)[method](await request(s))).rejects.toMatchObject({
      reason: 'RECOVERY_REQUESTER_DENIED',
    })
    expect(authorise).toHaveBeenCalledTimes(1)
    expect(authorise.mock.calls[0]?.[0]).toMatchObject({
      requesterDID: s.alice.id,
      group: { groupID: s.groupID, epoch: 1 },
    })
  })
  test(`${method}: a throw from the app refuses with that error`, async () => {
    const s = await setup()
    const failure = new Error('Authorisation failed')
    await expect(
      helper(s, async () => {
        throw failure
      })[method](await request(s)),
    ).rejects.toBe(failure)
  })
  test(`${method}: malformed and non-member requests never reach the app`, async () => {
    const s = await setup()
    const authorise = vi.fn(async () => true)
    await expect(helper(s, authorise)[method](new Uint8Array([0]))).rejects.toThrow()
    const token = await request(s)
    const empty = await createRecoveryOutcomeWorld()
    worlds.push(empty)
    await expect(helper(empty, authorise)[method](token)).rejects.toThrow()
    expect(authorise).not.toHaveBeenCalled()
  })
  test(`${method}: a temporary verification failure never bypasses the app`, async () => {
    const s = await setup()
    const token = await request(s)
    const verify = vi
      .spyOn(nobleCrypto, 'verify')
      .mockRejectedValueOnce(new Error('Provider unavailable'))
    const authorise = vi.fn(async () => false)
    const port = helper(s, authorise)
    try {
      await expect(port[method](token)).rejects.toMatchObject({ reason: 'unverified' })
      expect(authorise).not.toHaveBeenCalled()
      await expect(port[method](token)).rejects.toMatchObject({
        reason: 'RECOVERY_REQUESTER_DENIED',
      })
      expect(authorise).toHaveBeenCalledTimes(1)
    } finally {
      verify.mockRestore()
    }
  })
  test(`${method}: a registry change within the epoch asks again`, async () => {
    const s = await setup()
    const pending = await s.candidate()
    await pending.onAccepted()
    await s.responder.processCommit({ commit: pending.commit, context: {} })
    const snapshots: Array<number> = []
    const authorise = vi.fn(
      async ({ group }: import('../src/recovery-policy.js').AuthorizeRequesterParams) => {
        snapshots.push(group.ledger.length)
        await s.requester.bootstrapLedger(await s.responder.getLedger())
        return true
      },
    )
    await helper(s, authorise)[method](await request(s))
    expect(authorise).toHaveBeenCalledTimes(2)
    expect(snapshots[0]).toBe(0)
    expect(snapshots[1]).toBeGreaterThan(0)
  })
  test(`${method}: another branch at the same epoch asks again`, async () => {
    const s = await setup()
    const a = await s.candidate()
    const b = await s.candidate()
    await a.onAccepted()
    const authorise = vi.fn(async () => {
      if (authorise.mock.calls.length === 1) await b.onAccepted()
      return true
    })
    await helper(s, authorise)[method](await request(s))
    expect(authorise).toHaveBeenCalledTimes(2)
  })
  test(`${method}: three changes in a row refuse`, async () => {
    const s = await setup()
    const authorise = vi.fn(async () => {
      await s.process(s.registry, (await s.invite()).commitMessage)
      return true
    })
    await expect(helper(s, authorise)[method](await request(s))).rejects.toMatchObject({
      reason: 'RECOVERY_SNAPSHOT_CHANGED',
    })
    expect(authorise).toHaveBeenCalledTimes(3)
  })
  test(`${method}: the app cannot change the comparison`, async () => {
    const s = await setup()
    const authorise = vi.fn(
      async ({ group }: import('../src/recovery-policy.js').AuthorizeRequesterParams) => {
        group.epoch = -1
        group.groupID = 'changed'
        if (group.anchor != null) {
          group.anchor.creatorDID = 'changed'
          group.anchor.version = -1
        }
        group.hub = null
        for (const binding of group.bindings.values()) binding.leafKey.fill(0)
        if (group.capabilityTokens instanceof Map) group.capabilityTokens.clear()
        if (group.roster.roles instanceof Map) group.roster.roles.clear()
        if (group.revokedDIDs instanceof Set) group.revokedDIDs.add('changed')
        if (group.terminalRevokedDIDs instanceof Set) group.terminalRevokedDIDs.add('changed')
        if (group.memberLongForms instanceof Map) group.memberLongForms.clear()
        if (Array.isArray(group.ledger)) group.ledger.length = 0
        group.members.length = 0
        if (group.bindings instanceof Map) group.bindings.clear()
        if (group.registry.devices instanceof Map) group.registry.devices.clear()
        return true
      },
    )
    await helper(s, authorise)[method](await request(s))
    expect(authorise).toHaveBeenCalledTimes(1)
  })
  test(`${method}: a foreign request never reaches the app`, async () => {
    const s = await setup()
    const identity = await randomDeviceIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity, groupID: 'foreign-policy' }),
    )
    const created = await createRecoveryRequest({ group, identity, requestID: 'foreign' })
    const authorise = vi.fn(async () => true)
    try {
      await expect(
        helper(s, authorise)[method](new TextEncoder().encode(created.request)),
      ).rejects.toMatchObject({ reason: 'group-mismatch' })
      expect(authorise).not.toHaveBeenCalled()
    } finally {
      created.ephemeralPrivateKey.fill(0)
    }
  })
  test(`${method}: the reply is as fresh as the second snapshot`, async () => {
    const s = await setup()
    const access = createRegistryHandleAccess({
      registry: s.aliceRegistry,
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      initialEpoch: 1,
    })
    const token = await s.requester.createRecoveryRequest({
      purpose: 'rejoin',
      requestID: 'capture-freshness',
    })
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const read = access.read.bind(access)
    let reads = 0
    vi.spyOn(access, 'read').mockImplementation((fn) =>
      read(async (group) => {
        reads++
        if (reads === 2) {
          entered.resolve()
          await resume.promise
        }
        return fn(group)
      }),
    )
    const authorise = vi.fn(async () => true)
    const port = createGroupMLS({
      access,
      identity: s.alice,
      entrySlot: s.group.real.committer.slot,
      recoveryPolicy: { authorizeRequester: authorise },
    })
    const sealing = port[method](token)
    await entered.promise
    await s.aliceRegistry.withHandleReplacing({
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      fn: async (group) => ({
        result: undefined,
        updated: (
          await removeMember({
            group,
            identity: s.alice,
            leafIndex: group.findMemberLeafIndex(s.group.real.members[0]?.identity.id ?? '') ?? -1,
          })
        ).newGroup,
      }),
    })
    resume.resolve()
    await expect(sealing).resolves.toBeInstanceOf(Uint8Array)
    expect(authorise).toHaveBeenCalledTimes(1)
    await expect(port[method](token)).rejects.toMatchObject({ reason: 'not-a-member' })
    expect(authorise).toHaveBeenCalledTimes(1)
  })
  test(`${method}: the app can use the group during the call`, async () => {
    const s = await setup()
    const port = helper(s, async () => (await port.readEpoch()) === 1)
    await port[method](await request(s))
  })
  test(`${method}: the app can use a simple access during the call`, async () => {
    const s = await setup()
    const member = s.group.real.members[0]
    if (member == null) throw new Error('Missing helper')
    const access = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
    const port: GroupMLS = createGroupMLS({
      access,
      identity: member.identity,
      entrySlot: member.slot,
      recoveryPolicy: { authorizeRequester: async () => (await port.readEpoch()) === 1 },
    })
    await port[method](await request(s))
  })
  test(`${method}: without a policy one read seals the reply`, async () => {
    const s = await setup()
    const token = await request(s)
    const read = vi.spyOn(s.access, 'read')
    await s.requester[method](token)
    expect(read).toHaveBeenCalledTimes(1)
  })
}

test.each(['foreign', 'non-member'] as const)(
  'even an unexpectedly successful seal cannot bypass authorisation for a %s request',
  async (kind) => {
    const s = await setup()
    const access = createRegistryHandleAccess({
      registry: s.aliceRegistry,
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      initialEpoch: 1,
    })
    const identity =
      kind === 'foreign' ? await randomDeviceIdentity() : s.group.real.members[0]?.identity
    if (identity == null) throw new Error('Missing requester')
    const group =
      kind === 'foreign'
        ? (
            await createGroup(
              fixtureOptions({ now: Date.now, identity, groupID: 'foreign-bypass' }),
            )
          ).group
        : await s.access.read((held) => held)
    const created = await createRecoveryRequest({ group, identity, requestID: 'bypass' })
    if (kind === 'non-member')
      await s.aliceRegistry.withHandleReplacing({
        groupID: s.groupID,
        scope: s.aliceMember.world.scopes.base,
        fn: async (held) => ({
          result: undefined,
          updated: (
            await removeMember({
              group: held,
              identity: s.alice,
              leafIndex: held.findMemberLeafIndex(identity.id) ?? -1,
            })
          ).newGroup,
        }),
      })
    const authorise = vi.fn(async () => true)
    const seal = vi.fn(async () => new Uint8Array([9]))
    try {
      await expect(
        authorizeRecoveryRequester({
          access,
          request: new TextEncoder().encode(created.request),
          authorize: authorise,
          seal,
        }),
      ).rejects.toMatchObject({ reason: 'RECOVERY_REQUESTER_DENIED' })
      expect(seal).toHaveBeenCalledTimes(1)
      expect(authorise).not.toHaveBeenCalled()
    } finally {
      created.ephemeralPrivateKey.fill(0)
    }
  },
)

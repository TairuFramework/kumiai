import { attestTreeTime } from '@kumiai/mls'
import type { CandidateAuthority, RecoveryBindingResult, RecoverySigner } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import * as rpc from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import * as runtimeModule from '../src/group-runtime.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, createTeam, groupOf, together } from './fixtures/team.js'

async function lapsedTeam(directGrantsOnly = true) {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'controller'],
    managers: true,
    directGrantsOnly,
  })
  const now = Math.floor(Date.now() / 1000)
  for (const index of [0, 1]) {
    const member = f.members[index]
    const group = f.groups[index]
    if (member == null || group == null) throw new Error('Missing manager')
    await group.commit({
      build: async ({ group }) => {
        const result = await attestTreeTime({
          group,
          identity: member.identity,
          now: () => (now + 4000) * 1000,
        })
        if (result == null) throw new Error('Missing attestation')
        return { kind: 'ledger', result }
      },
    })
    await together(...f.groups)
  }
  const own = f.members[2]
  const prior = f.devices[2]
  if (own == null || prior == null) throw new Error('Missing requester')
  const binding = await f.bindingFor({
    member: own,
    manager: f.first,
    kind: 'management',
    expires: now + 7200,
  })
  await prior.dispose()
  return { ...f, own, binding, now }
}

test.each([false, true])(
  'recovery installs a known manager binding after log publication=%s',
  async (published) => {
    const f = await lapsedTeam()
    if (published) {
      const helper = f.groups[0]
      if (helper == null) throw new Error('Missing helper')
      await helper.publishLog({ log: (await f.extendLog()).log })
      await together(...f.groups.slice(0, 2))
    }
    let check = async () => {}
    const renew = vi.fn(async () => {
      await check()
      return f.binding
    })
    const device = await f.own.open({ controllers: { renew } })
    const group = groupOf(device, f.groupID)
    await active(group)
    check = async () => {
      await expect(group.catchUp()).rejects.toMatchObject({ reason: 'GROUP_COMMANDS_PENDING' })
    }
    expect(await group.recover()).toMatchObject({ advanced: true })
    expect(renew).toHaveBeenCalledTimes(1)
    expect(renew.mock.calls[0]).toMatchObject([
      {
        groupID: f.groupID,
        controllerID: f.controllerID,
        current: f.bindings[2]?.binding,
        recorded: { head: f.binding.binding.head, generation: 0 },
      },
    ])
    expect((await group.snapshot()).bindings.get(f.own.did)?.capabilityDigest).toBe(
      f.binding.binding.capabilityDigest,
    )
  },
)

test.each(['renewBinding', 'later answer'] as const)(
  'without an answer the group reports renewalRequired, then uses %s',
  async (end) => {
    const f = await lapsedTeam()
    let answer: RecoveryBindingResult | null = null
    const renew = vi.fn(async () => answer)
    const device = await f.own.open({ controllers: { renew } })
    const group = groupOf(device, f.groupID)
    await active(group)
    await group.recover().catch(() => {})
    expect(group.health().recovery).toBe('renewalRequired')
    if (end === 'renewBinding') await group.renewBinding(f.binding)
    else answer = f.binding
    expect(await group.recover()).toMatchObject({ advanced: true })
    expect(group.health().recovery).toBe('idle')
  },
)

test.each([true, false])(
  'a delegated grant from the callback follows directGrantsOnly=%s',
  async (directGrantsOnly) => {
    const f = await lapsedTeam(directGrantsOnly)
    const binding = await f.bindingFor({ member: f.own, kind: 'delegated', expires: f.now + 7200 })
    const device = await f.own.open({ controllers: { renew: async () => binding } })
    const group = groupOf(device, f.groupID)
    await active(group)
    const result = await group.recover().catch(() => ({ advanced: false }))
    expect(result.advanced).toBe(!directGrantsOnly)
    expect(group.health().recovery).toBe(directGrantsOnly ? 'renewalRequired' : 'idle')
  },
)

test('groups without a controller never call controller callbacks', async () => {
  const f = await createTeam({ creatorManaged: false })
  await f.creator.device.dispose()
  const renew = vi.fn(async () => null)
  const authorizeRequester = vi.fn(async () => true)
  const openCandidate = vi.fn(async () => ({
    isSignerAllowed: async () => true,
    assertCurrent: async () => {},
  }))
  const device = await f.creator.open({ controllers: { renew, authorizeRequester, openCandidate } })
  const group = groupOf(device, f.groupID)
  await active(group)
  expect(await group.recover()).toMatchObject({ advanced: true })
  expect(renew).not.toHaveBeenCalled()
  expect(authorizeRequester).not.toHaveBeenCalled()
  expect(openCandidate).not.toHaveBeenCalled()
})

test.each(['answer', 'rejection'] as const)(
  'dispose ends a recovery callback wait and ignores a late %s',
  async (late) => {
    const f = await lapsedTeam()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<RecoveryBindingResult | null>()
    const device = await f.own.open({
      controllers: {
        renew: async () => {
          entered.resolve()
          return release.promise
        },
      },
    })
    const group = groupOf(device, f.groupID)
    await active(group)
    const result = group.recover().catch(() => {})
    await entered.promise
    let stopped = false
    const disposing = device.dispose().then(() => {
      stopped = true
    })
    try {
      await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 5000 })
    } finally {
      if (late === 'answer') release.resolve(f.binding)
      else release.reject(new Error('late callback failure'))
      await result
      await disposing
    }
  },
)

test('forget releases a callback wait so another group can catch up before the answer', async () => {
  const f = await lapsedTeam()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<null>()
  const device = await f.own.open({
    controllers: {
      renew: async () => {
        entered.resolve()
        return release.promise
      },
    },
  })
  const group = groupOf(device, f.groupID)
  const other = await device.createGroup()
  await active(group)
  await active(other)
  const recovering = group.recover().catch(() => {})
  await entered.promise
  await expect(other.catchUp()).rejects.toMatchObject({ reason: 'GROUP_COMMANDS_PENDING' })
  let forgotten = false
  const forgetting = group.forget().then(() => {
    forgotten = true
  })
  try {
    await vi.waitFor(() => expect(forgotten).toBe(true), { timeout: 5000 })
    expect(await other.catchUp()).toBe('current')
  } finally {
    release.resolve(null)
    await recovering
    await forgetting
  }
})

test('a public rejoin releases a recovery callback wait before its answer', async () => {
  const f = await lapsedTeam()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<null>()
  const device = await f.own.open({
    controllers: {
      renew: async () => {
        entered.resolve()
        return release.promise
      },
    },
  })
  const group = groupOf(device, f.groupID)
  const other = await device.createGroup()
  await active(group)
  await active(other)
  const { request } = await device.prepareJoin({
    controller: { ...f.binding, controllerLog: f.log },
  })
  const recovering = group.recover().catch(() => {})
  await entered.promise
  const manager = f.groups[0]
  if (manager == null) throw new Error('Missing manager')
  f.hub.muted.add(f.own.did)
  let rejoined = false
  let checked: Promise<unknown> | undefined
  try {
    const invite = await manager.invite(request)
    const joining = device.join(invite).then(() => {
      rejoined = true
    })
    checked = joining.catch((error: unknown) => error)
    await vi.waitFor(() => expect(rejoined).toBe(true), { timeout: 5000 })
    expect(await other.catchUp()).toBe('current')
  } finally {
    f.hub.muted.delete(f.own.did)
    release.resolve(null)
    await recovering
    expect(await checked).toBeUndefined()
  }
})

test('a runtime failure releases recovery and a restart ignores the still-open earlier answer', async () => {
  const f = await lapsedTeam()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<RecoveryBindingResult | null>()
  let fail = (_error: Error) => {}
  const createRuntime = runtimeModule.createGroupRuntime
  vi.spyOn(runtimeModule, 'createGroupRuntime').mockImplementation((params) => {
    if (params.groupID === f.groupID) fail = (error) => params.onFailure?.(error)
    return createRuntime(params)
  })
  const replacement = await f.bindingFor({
    member: f.own,
    manager: f.second,
    kind: 'management',
    expires: f.now + 7200,
  })
  const renew = vi.fn(async () => {
    if (renew.mock.calls.length > 1) return replacement
    entered.resolve()
    return release.promise
  })
  const device = await f.own.open({ controllers: { renew } })
  const group = groupOf(device, f.groupID)
  const other = await device.createGroup()
  await active(group, other)
  let ended = false
  const recovery = group.recover().catch((error: unknown) => {
    ended = true
    return error
  })
  await entered.promise
  const error = new Error('runtime failed')
  try {
    fail(error)
    await vi.waitFor(() => expect(ended).toBe(true))
    expect(await recovery).toBe(error)
    expect(device.failedGroups()).toEqual([{ groupID: f.groupID, error }])
    expect(await other.catchUp()).toBe('current')
    await device.retryHubs()
    await active(group)
    expect(await group.recover()).toMatchObject({ advanced: true })
    expect(renew).toHaveBeenCalledTimes(2)
    release.resolve(f.binding)
    await Promise.resolve()
    expect((await group.snapshot()).bindings.get(f.own.did)?.capabilityDigest).toBe(
      replacement.binding.capabilityDigest,
    )
  } finally {
    release.resolve(null)
    await recovery
  }
})

test('removal by another member waits for the recovery callback to answer', async () => {
  const f = await lapsedTeam()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<RecoveryBindingResult | null>()
  const device = await f.own.open({
    controllers: {
      renew: async () => {
        entered.resolve()
        return release.promise
      },
    },
  })
  const group = groupOf(device, f.groupID)
  await active(group)
  let ended = false
  const recovery = group
    .recover()
    .catch((error: unknown) => error)
    .finally(() => {
      ended = true
    })
  await entered.promise
  const manager = f.groups[0]
  if (manager == null) throw new Error('Missing manager')
  try {
    await manager.remove(f.own.did)
    await new Promise<void>((resolve) => setTimeout(resolve, 500))
    expect(ended).toBe(false)
    expect(group.status).toBe('active')
    expect((await f.own.read(f.groupID)).status).toBe('active')
    release.resolve(f.binding)
    await recovery
    await vi.waitFor(() => expect(group.status).toBe('removed'), { timeout: 5000 })
    expect((await f.own.read(f.groupID)).status).toBe('removed')
    expect(group.health().running).toBe(false)
  } finally {
    release.resolve(f.binding)
    await recovery
  }
})

test('device recovery forwards requester and candidate policy with the storage transaction', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const requester = f.members[0]
  const responder = f.members[1]
  if (requester == null || responder == null) throw new Error('Missing members')
  await Promise.all(f.devices.map((device) => device.dispose()))
  const authorizeRequester = vi.fn(async () => true)
  const isSignerAllowed = vi.fn(async () => true)
  const assertCurrent = vi.fn(async (tx: MemoryScope, signers: Array<RecoverySigner>) => {
    expect(requester.base.isTransactionBound(tx)).toBe(true)
    expect(signers).toHaveLength(1)
    expect(signers[0]?.did).toBe(responder.did)
    await (await requester.base.device(tx)).hubs.setServerDID({
      hubURL: 'policy-effect',
      expected: null,
      serverDID: 'installed',
    })
  })
  const openCandidate = vi.fn(async () => ({ isSignerAllowed, assertCurrent }))
  const helping = await responder.open({ controllers: { authorizeRequester } })
  const device = await requester.open({ controllers: { openCandidate } })
  const group = groupOf(device, f.groupID)
  await active(groupOf(helping, f.groupID))
  await active(group)
  expect(await group.recover()).toMatchObject({ advanced: true })
  expect(authorizeRequester).toHaveBeenCalled()
  expect(openCandidate).toHaveBeenCalled()
  expect(isSignerAllowed).toHaveBeenCalled()
  expect(assertCurrent).toHaveBeenCalled()
  expect(
    await (await requester.base.device(requester.base.base)).hubs.getServerDID('policy-effect'),
  ).toBe('installed')
})

test('dispose ends a candidate policy wait and ignores its late authority', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const own = f.members[0]
  const prior = f.devices[0]
  if (own == null || prior == null) throw new Error('Missing requester')
  await prior.dispose()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<CandidateAuthority<MemoryScope>>()
  const device = await own.open({
    controllers: {
      openCandidate: async () => {
        entered.resolve()
        return release.promise
      },
    },
  })
  const group = groupOf(device, f.groupID)
  await active(group)
  const recovery = group.recover().catch(() => {})
  await entered.promise
  await expect(group.catchUp()).rejects.toMatchObject({ reason: 'GROUP_COMMANDS_PENDING' })
  await device.dispose()
  await recovery
  const before = await own.stored(f.groupID)
  const isSignerAllowed = vi.fn(async () => true)
  const assertCurrent = vi.fn(async () => {})
  release.resolve({ isSignerAllowed, assertCurrent })
  await Promise.resolve()
  expect(await own.stored(f.groupID)).toEqual(before)
  expect(isSignerAllowed).not.toHaveBeenCalled()
  expect(assertCurrent).not.toHaveBeenCalled()
})

test('an unknown recovery manager gives no candidate, pauses, and succeeds after log publication', async () => {
  const f = await lapsedTeam()
  const { manager, log } = await f.extendLog()
  const unknown = await f.bindingFor({
    member: f.own,
    manager,
    kind: 'management',
    expires: f.now + 7200,
  })
  const makePeer = rpc.createGroupPeer
  vi.spyOn(rpc, 'createGroupPeer').mockImplementation((params) =>
    makePeer({ ...params, recovery: { ...params.recovery, timeoutMs: 200, deadlineMs: 1500 } }),
  )
  const device = await f.own.open({ controllers: { renew: async () => unknown } })
  const group = groupOf(device, f.groupID)
  await active(group)
  const before = await group.snapshot()
  await expect(group.recover()).resolves.toMatchObject({ advanced: false })
  expect((await group.snapshot()).epoch).toBe(before.epoch)
  expect((await group.snapshot()).bindings.get(f.own.did)).toEqual(before.bindings.get(f.own.did))
  expect(group.health().recovery).toBe('stranded')
  const requests = f.hub.recoveryRequests.length
  await new Promise<void>((resolve) => setTimeout(resolve, 300))
  expect(f.hub.recoveryRequests).toHaveLength(requests)
  await vi.waitFor(() => expect(f.hub.recoveryRequests.length).toBeGreaterThan(requests), {
    timeout: 5000,
  })
  const eligible = f.groups[0]
  if (eligible == null) throw new Error('Missing helper')
  await eligible.publishLog({ log })
  await together(...f.groups.slice(0, 2))
  await vi.waitFor(
    async () => {
      await group.recover()
      expect((await group.snapshot()).bindings.get(f.own.did)?.capabilityDigest).toBe(
        unknown.binding.capabilityDigest,
      )
    },
    { timeout: 10_000 },
  )
  expect(group.health().recovery).toBe('idle')
})

test('a known removed granting manager retains the renewalRequired outcome', async () => {
  const f = await lapsedTeam()
  const helper = f.groups[1]
  if (helper == null) throw new Error('Missing helper')
  await helper.revoke(await f.removeManager(f.first))
  const renew = vi.fn(async () => f.binding)
  const group = groupOf(await f.own.open({ controllers: { renew } }), f.groupID)
  await active(group)
  const before = await group.snapshot()
  await expect(group.recover()).resolves.toMatchObject({ advanced: false })
  expect(renew).toHaveBeenCalled()
  expect(group.health().recovery).toBe('renewalRequired')
  expect((await group.snapshot()).bindings.get(f.own.did)).toEqual(before.bindings.get(f.own.did))
})

test.each(['dispose', 'forget', 'stop'] as const)(
  'an unanswered requester allows catchUp and ends on %s',
  async (end) => {
    const f = await createControllerTeam({ kinds: ['controller', 'management'] })
    const responder = f.members[1]
    const prior = f.devices[1]
    const requester = f.groups[0]
    if (responder == null || prior == null || requester == null) throw new Error('Missing members')
    await prior.dispose()
    let fail = (_error: Error) => {}
    const makeRuntime = runtimeModule.createGroupRuntime
    vi.spyOn(runtimeModule, 'createGroupRuntime').mockImplementation((params) => {
      if (params.groupID === f.groupID) fail = (error) => params.onFailure?.(error)
      return makeRuntime(params)
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<boolean>()
    const helping = await responder.open({
      controllers: {
        authorizeRequester: async () => {
          entered.resolve()
          return release.promise
        },
      },
    })
    const group = groupOf(helping, f.groupID)
    const other = await helping.createGroup()
    await active(group, other)
    const recovering = requester.recover().catch(() => {})
    await entered.promise
    try {
      expect(await other.catchUp()).toBe('current')
      expect(await group.catchUp()).toBe('current')
      if (end === 'dispose') await helping.dispose()
      else if (end === 'forget') await group.forget()
      else {
        fail(new Error('stopped'))
        await vi.waitFor(() => expect(group.health().running).toBe(false))
      }
      const before = await responder.stored(f.groupID).catch(() => null)
      release.resolve(true)
      await Promise.resolve()
      expect(await responder.stored(f.groupID).catch(() => null)).toEqual(before)
    } finally {
      release.resolve(false)
      await f.devices[0]?.dispose()
      await recovering
      await helping.dispose()
    }
  },
)

import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { commitLedgerEntries } from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { defer } from '@sozai/async'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createCallRunner, createGroupCatchUp } from '../src/catch-up.js'
import { createDevice } from '../src/device.js'
import { HubChangingError } from '../src/errors.js'
import {
  active,
  createTeam,
  groupOf,
  nextURL,
  type OpenMemberParams,
  type Team,
  waitFor,
} from './fixtures/team.js'
import { pass, turns, useFakeClock } from './fixtures/turns.js'

const LinkErrors = defineErrors('LK', { LINK_DOWN: 'unavailable' })
const pending = { reason: 'GROUP_COMMANDS_PENDING', category: 'unavailable' }
const entryBy = (f: Team, value: string) =>
  f.manager.sign(f.groupID, { type: 'example', subject: f.manager.did, value })
const commitBy = async (f: Team, value: string) =>
  f.manager.group.commitLedger({ tokens: [await entryBy(f, value)] })
async function skipCommit(f: Team) {
  f.hub.muted.add(f.creator.did)
  f.hub.blind.add(f.creator.did)
  await commitBy(f, 'skipped')
  f.hub.blind.clear()
  f.hub.muted.clear()
}
async function reopen(f: Team, params: OpenMemberParams) {
  await f.creator.device.dispose()
  const device = await f.creator.open(params)
  const group = groupOf(device, f.groupID)
  await active(group)
  return { device, group }
}
const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )

test('a call made during a run shares one new run with every other waiting call', async () => {
  const runs: Array<ReturnType<typeof defer<number>>> = []
  const join = createCallRunner(() => {
    const run = defer<number>()
    runs.push(run)
    return run.promise
  })
  const first = join()
  await turns()
  expect(runs).toHaveLength(1)
  const waiting = [join(), join()]
  await turns()
  expect(runs).toHaveLength(1)
  runs[0]?.resolve(1)
  expect(await first).toBe(1)
  await turns()
  expect(runs).toHaveLength(2)
  const late = join()
  runs[1]?.resolve(2)
  expect(await Promise.all(waiting)).toEqual([2, 2])
  await turns()
  expect(runs).toHaveLength(3)
  runs[2]?.reject(new Error('unreachable'))
  await expect(late).rejects.toThrow('unreachable')
  const again = join()
  await turns()
  runs[3]?.resolve(4)
  expect(await again).toBe(4)
  expect(runs).toHaveLength(4)
})

test('a failed run does not fail the calls that wait for the next one', async () => {
  const runs: Array<ReturnType<typeof defer<number>>> = []
  const join = createCallRunner(() => {
    const run = defer<number>()
    runs.push(run)
    return run.promise
  })
  const first = failureOf(join())
  await turns()
  const second = join()
  runs[0]?.reject(new Error('unreachable'))
  expect(await first).toMatchObject({ message: 'unreachable' })
  await turns()
  runs[1]?.resolve(2)
  expect(await second).toBe(2)
})

test.each([true, false])(
  'a group managed by its creator (%s) reads the commits that were not delivered',
  async (creatorManaged) => {
    const f = await createTeam({ creatorManaged })
    f.hub.muted.add(f.creator.did)
    await commitBy(f, 'one')
    await commitBy(f, 'two')
    const { epoch } = await f.manager.group.snapshot()
    expect((await f.creator.group.snapshot()).epoch).toBeLessThan(epoch)
    expect(await f.creator.group.catchUp()).toBe('current')
    expect((await f.creator.group.snapshot()).epoch).toBe(epoch)
    expect(f.creator.group.health().recovery).toBe('idle')
  },
  60_000,
)

test('a call made during a read covers the commits that the read may have missed', async () => {
  const f = await createTeam({ creatorManaged: false })
  f.hub.muted.add(f.creator.did)
  const topicID = f.hub.commits[0]?.topicID
  const reached = defer<void>()
  const go = defer<void>()
  let fetches = 0
  f.hub.beforeFetch = async (did, topic) => {
    if (did !== f.creator.did || topic !== topicID) return
    if (++fetches === 1) return
    reached.resolve()
    await go.promise
  }
  const first = f.creator.group.catchUp()
  await waitFor(() => expect(fetches).toBeGreaterThan(0))
  await commitBy(f, 'late')
  const { epoch } = await f.manager.group.snapshot()
  const second = f.creator.group.catchUp()
  go.resolve()
  expect(await first).toBe('current')
  expect(await second).toBe('current')
  expect((await f.creator.group.snapshot()).epoch).toBe(epoch)
}, 60_000)

test.each([true, false])(
  'a group managed by its creator (%s) that skipped a commit is behind and recovers',
  async (creatorManaged) => {
    const f = await createTeam({ creatorManaged })
    await skipCommit(f)
    const mayReply = defer<void>()
    f.hub.beforeReply = () => mayReply.promise
    expect(await f.creator.group.catchUp()).toBe('behind')
    await waitFor(() => expect(f.creator.group.health().recovery).toBe('running'))
    expect(await f.creator.group.catchUp()).toBe('behind')
    mayReply.resolve()
    await active(f.creator.group)
    expect(await f.creator.group.catchUp()).toBe('current')
    expect(await f.creator.cursor(f.groupID)).not.toHaveProperty('unproven')
    expect((await f.creator.group.snapshot()).ledger).toHaveLength(
      (await f.manager.group.snapshot()).ledger.length,
    )
  },
  60_000,
)

test('an ordinary group that stays behind repeats its recovery only after the cooldown', async () => {
  useFakeClock()
  const f = await createTeam({ creatorManaged: false })
  await skipCommit(f)
  f.hub.down.add(f.manager.did).add(f.member.did)
  const starts: Array<number> = []
  let recovery = 'idle'
  f.creator.device.events.on('healthChanged', ({ health }) => {
    if (health.recovery === 'running' && recovery !== 'running') starts.push(Date.now())
    recovery = health.recovery
  })
  for (let step = 0; step < 300; step++) {
    const result = f.creator.group.catchUp()
    await pass(1000)
    expect(await result).toBe('behind')
  }
  const gaps = starts.slice(1).map((start, index) => start - (starts[index] ?? 0))
  expect(gaps.length).toBeGreaterThan(7)
  expect(gaps.length).toBeLessThan(12)
  for (const gap of gaps.slice(6)) expect(gap).toBeGreaterThanOrEqual(60_000)
  expect(f.creator.group.health().recovery).not.toBe('idle')
}, 120_000)

test('settling a commit does not end the recovery of an ordinary group that is behind', async () => {
  const f = await createTeam({ creatorManaged: false })
  await skipCommit(f)
  f.hub.down.add(f.manager.did).add(f.member.did)
  expect(await f.creator.group.catchUp()).toBe('behind')
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    throw LinkErrors.create('LINK_DOWN')
  }
  const states: Array<string> = []
  f.creator.device.events.on('healthChanged', ({ health }) => {
    states.push(health.recovery)
  })
  const token = await f.creator.sign(f.groupID, {
    type: 'example',
    subject: f.creator.did,
    value: 'own',
  })
  await expect(f.creator.group.commitLedger({ tokens: [token] })).rejects.toMatchObject({
    category: 'outcomeUnknown',
  })
  const { commitJournal } = await f.creator.ports(f.groupID)
  await waitFor(async () => expect(await commitJournal.get()).toBeNull())
  await failureOf(f.creator.group.commitLedger({ tokens: [token] }))
  expect(states).not.toContain('idle')
  expect(f.creator.group.health().recovery).not.toBe('idle')
}, 60_000)

test('a local group is current', async () => {
  const device = await createDevice({
    identity: await randomDeviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  const group = await device.createGroup()
  expect(await group.catchUp()).toBe('current')
  await device.dispose()
  await expect(group.catchUp()).rejects.toMatchObject({ reason: 'DEVICE_DISPOSED' })
})

test('a hub that refuses the connection is never taken for a current state', async () => {
  const f = await createTeam({ creatorManaged: false })
  f.hub.down.add(f.creator.did)
  await expect(f.creator.group.catchUp()).rejects.toThrow('hub connection refused')
  f.hub.down.clear()
  expect(await f.creator.group.catchUp()).toBe('current')
}, 60_000)

test('a hub that never answers ends the call after thirty seconds', async () => {
  useFakeClock()
  const f = await createTeam({ creatorManaged: false })
  const answer = defer<void>()
  f.hub.beforeFetch = () => answer.promise
  let settled = false
  const first = failureOf(f.creator.group.catchUp()).finally(() => {
    settled = true
  })
  await pass(29_000)
  expect(settled).toBe(false)
  await pass(1000)
  expect(await first).toMatchObject({ name: 'HubUnavailableError', category: 'unavailable' })
  const second = f.creator.group.catchUp()
  answer.resolve()
  await pass(100)
  expect(await second).toBe('current')
}, 60_000)

test.each(['dispose', 'forget'] as const)(
  'a call during %s rejects',
  async (operation) => {
    const f = await createTeam({ creatorManaged: false })
    const answer = defer<void>()
    const reached = defer<void>()
    f.hub.beforeFetch = async (did) => {
      if (did !== f.creator.did) return
      reached.resolve()
      await answer.promise
    }
    const calls = [f.creator.group.catchUp()]
    await reached.promise
    calls.push(f.creator.group.catchUp())
    const failures = calls.map(failureOf)
    const stopped = operation === 'dispose' ? f.creator.device.dispose() : f.creator.group.forget()
    const reasons = (await Promise.all(failures)).map(
      (error) => (error as { reason: string }).reason,
    )
    const expected = operation === 'dispose' ? 'DEVICE_DISPOSED' : 'GROUP_FORGOTTEN'
    const interrupted = operation === 'dispose' ? expected : 'GROUP_FORGET_INTERRUPTED'
    expect(reasons).toEqual([interrupted, expected])
    answer.resolve()
    await stopped
    await expect(f.creator.group.catchUp()).rejects.toMatchObject({ reason: expected })
  },
  60_000,
)

test('a call that finds a move of the hub rejects', async () => {
  const f = await createTeam({ creatorManaged: false })
  f.hub.muted.add(f.manager.did)
  await f.creator.group.setHub({ hub: nextURL })
  await expect(f.manager.group.catchUp()).rejects.toMatchObject({ reason: 'HUB_CHANGING' })
  await waitFor(() => expect(f.manager.group.hubURL).toBe(nextURL))
  await active(f.manager.group)
  expect(await f.manager.group.catchUp()).toBe('current')
}, 60_000)

test('an anchored group and a group that leaves its hub refuse the call without a read', async () => {
  const run = vi.fn(async () => {
    throw new Error('Unexpected read')
  })
  const status = {
    running: true,
    settled: true,
    replayed: true,
    activated: true,
    stopped: false,
    closed: false,
  }
  const call = (params: { anchored: boolean; closing?: Error }) =>
    createGroupCatchUp({
      record: () => ({ groupID: 'group', designatedHubURL: nextURL, anchored: params.anchored }),
      runtime: () => ({ run, refusal: () => undefined, status: () => status }),
      commits: {
        closing: () => params.closing,
        catchUp: async () => {
          throw new Error('Unexpected read')
        },
      },
      isBlocked: () => false,
    })()
  await expect(call({ anchored: true })).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
  const closing = new HubChangingError('group')
  await expect(call({ anchored: false, closing })).rejects.toBe(closing)
  expect(run).not.toHaveBeenCalled()
})

test.each(['admitCommit', 'stateChanged', 'commitLost'] as const)(
  'a call that %s waits for rejects at once',
  async (hook) => {
    const f = await createTeam({ creatorManaged: false })
    const results: Array<unknown> = []
    const call = async () => {
      results.push(await failureOf(groupOf(opened.device, f.groupID).catchUp()))
    }
    const opened = await reopen(f, { hooks: { [hook]: call } })
    if (hook === 'commitLost') {
      f.hub.beforeCommit = async ({ senderDID }) => {
        if (senderDID === f.creator.did) throw LinkErrors.create('LINK_DOWN')
      }
      await expect(opened.group.remove(f.member.did)).rejects.toMatchObject({
        category: 'outcomeUnknown',
      })
      await f.manager.group.remove(f.member.did)
      f.hub.beforeCommit = async () => {}
      await waitFor(async () =>
        expect(await (await f.creator.ports(f.groupID)).commitJournal.get()).toBeNull(),
      )
    }
    const token = await f.creator.sign(f.groupID, {
      type: 'example',
      subject: f.creator.did,
      value: 'own',
    })
    await opened.group.commitLedger({ tokens: [token] })
    expect(results.length).toBeGreaterThan(0)
    for (const result of results) expect(result).toMatchObject(pending)
    expect(await opened.group.catchUp()).toBe('current')
  },
  60_000,
)

test('a call that a commit builder waits for rejects at once', async () => {
  const f = await createTeam({ creatorManaged: false })
  const { group, identity } = f.creator
  const token = await f.creator.sign(f.groupID, {
    type: 'example',
    subject: f.creator.did,
    value: 'own',
  })
  let result: unknown
  await group.commit({
    build: async ({ group: handle }) => {
      result = await failureOf(group.catchUp())
      return {
        kind: 'ledger',
        result: await commitLedgerEntries({ group: handle, identity, tokens: [token] }),
      }
    },
  })
  expect(result).toMatchObject(pending)
  expect(await group.catchUp()).toBe('current')
}, 60_000)

test('a handler and a listener can wait for a call while a commit of this device runs', async () => {
  const f = await createTeam({ creatorManaged: false })
  const handled = defer<string>()
  const heard = defer<string>()
  const reached = defer<void>()
  const noted = defer<void>()
  const go = defer<void>()
  const opened = await reopen(f, {
    onNote: async () => {
      noted.resolve()
      await reached.promise
      handled.resolve(await groupOf(opened.device, f.groupID).catchUp())
    },
  })
  opened.device.events.on('stateChanged', async () => {
    heard.resolve(await opened.group.catchUp())
  })
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (senderDID !== f.creator.did) return
    reached.resolve()
    await go.promise
  }
  const token = await f.creator.sign(f.groupID, {
    type: 'example',
    subject: f.creator.did,
    value: 'own',
  })
  await f.manager.group.protocol('app').dispatch('note', { data: undefined })
  await noted.promise
  const commit = opened.group.commitLedger({ tokens: [token] })
  await reached.promise
  await turns()
  go.resolve()
  await commit
  expect(await handled.promise).toBe('current')
  expect(await heard.promise).toBe('current')
}, 60_000)

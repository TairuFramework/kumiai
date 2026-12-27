import { createRegistryHandleAccess } from '@kumiai/mls-rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { createRecoveryOutcomeWorld } from './fixtures/recovery-outcome.js'

const worlds: Array<Awaited<ReturnType<typeof createRecoveryOutcomeWorld>>> = []
async function setup(options?: Parameters<typeof createRecoveryOutcomeWorld>[0]) {
  const world = await createRecoveryOutcomeWorld(options)
  worlds.push(world)
  return world
}
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close()
})

const failure = new Error('Lost acknowledgement')

test('an applied install without an acknowledgement is accepted', async () => {
  const s = await setup()
  const pending = await s.candidate()
  s.failCommit('applied', failure)
  await expect(pending.onAccepted()).resolves.toBeUndefined()
  expect(s.faultReached()).toBe(true)
  await pending.onAccepted()
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test('a rolled back install rejects with its error and can be retried', async () => {
  const s = await setup()
  const pending = await s.candidate()
  s.failCommit('rolled back', failure)
  await expect(pending.onAccepted()).rejects.toBe(failure)
  expect(s.faultReached()).toBe(true)
  await pending.onAccepted()
  expect(s.replace).toHaveBeenCalledTimes(2)
})

test('an applied direct save that was rejected is accepted', async () => {
  const s = await setup({ direct: true })
  const pending = await s.candidate()
  const stop = s.bobMember.store.intercept('save', (save) => async (input) => {
    await save(input)
    throw failure
  })
  await expect(pending.onAccepted()).resolves.toBeUndefined()
  stop()
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test.each(['applied', 'rolled back'] as const)(
  'an unreadable %s outcome is resolved by the next call',
  async (fault) => {
    const s = await setup()
    const pending = await s.candidate()
    const replace = s.replaceOriginal
    let stop = () => {}
    s.replace.mockImplementationOnce(async (input) => {
      try {
        await replace(input)
      } finally {
        stop = s.unreadable()
      }
    })
    s.failCommit(fault, failure)
    await expect(pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_INSTALL_UNRESOLVED',
      cause: failure,
    })
    expect(s.faultReached()).toBe(true)
    stop()
    await pending.onAccepted()
    expect(s.replace).toHaveBeenCalledTimes(fault === 'applied' ? 1 : 2)
  },
)

test.each(['commit', 'recovery'] as const)(
  'an unreadable outcome is resolved after a later %s',
  async (kind) => {
    const s = await setup()
    const pending = await s.candidate()
    const replace = s.replaceOriginal
    let stop = () => {}
    s.replace.mockImplementationOnce(async (input) => {
      try {
        await replace(input)
      } finally {
        stop = s.unreadable()
      }
    })
    s.failCommit('applied', failure)
    await expect(pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_INSTALL_UNRESOLVED',
    })
    expect(s.faultReached()).toBe(true)
    stop()
    await s.responder.processCommit({ commit: pending.commit, context: {} })
    if (kind === 'commit') {
      await s.requester.bootstrapLedger(await s.responder.getLedger())
      const next = await s.invite()
      await s.process(s.registry, next.commitMessage)
    } else {
      await (await s.candidate()).onAccepted()
    }
    await s.access.readCommitted?.((handle) => handle.epoch)
    const epoch = await s.requester.readEpoch()
    const count = s.replace.mock.calls.length
    await pending.onAccepted()
    expect(s.replace).toHaveBeenCalledTimes(count)
    expect(await s.requester.readEpoch()).toBe(epoch)
  },
)

test.each([
  { owner: 'same port', later: false },
  { owner: 'second access', later: false },
  { owner: 'second registry', later: false },
  { owner: 'same port', later: true },
  { owner: 'second access', later: true },
  { owner: 'second registry', later: true },
])('another recovery keeps an unresolved receipt: %j', async ({ owner, later }) => {
  const s = await setup()
  const a = await s.candidate()
  const prepared = later ? undefined : await s.candidate()
  const replace = s.replaceOriginal
  let stop = () => {}
  s.replace.mockImplementationOnce(async (input) => {
    try {
      await replace(input)
    } finally {
      stop = s.unreadable()
    }
  })
  s.failCommit('applied', failure)
  await expect(a.onAccepted()).rejects.toMatchObject({ reason: 'RECOVERY_INSTALL_UNRESOLVED' })
  expect(s.faultReached()).toBe(true)
  stop()
  if (later) await s.responder.processCommit({ commit: a.commit, context: {} })
  const b = prepared ?? (await s.candidate())
  if (owner === 'same port') await b.onAccepted()
  else {
    const access = createRegistryHandleAccess({
      registry: owner === 'second registry' ? s.otherRegistry() : s.registry,
      groupID: s.groupID,
      scope: s.scopes.base,
      initialEpoch: 1,
    })
    await access.replace({ next: b.group, guard: async () => {} })
  }
  const count = s.replace.mock.calls.length
  await a.onAccepted()
  expect(s.replace).toHaveBeenCalledTimes(count)
  expect(await s.access.readCommitted?.((handle) => handle.recoveryReceipts)).toEqual([
    b.group.joinReceipt,
    a.group.joinReceipt,
  ])
})

test.each([false, true])(
  'a candidate that the group has overtaken is refused for good: direct %s',
  async (direct) => {
    const s = await setup(direct ? { direct: true } : undefined)
    const pending = await s.candidate()
    for (let i = 0; i < 2; i++) await s.process(s.registry, (await s.invite()).commitMessage)
    const error = await pending.onAccepted().catch((error: unknown) => error)
    expect(error).toMatchObject({ reason: 'RECOVERY_CANDIDATE_REFUSED' })
    const count = s.replace.mock.calls.length
    await expect(pending.onAccepted()).rejects.toBe(error)
    expect(s.replace).toHaveBeenCalledTimes(count)
  },
)

test('a deleted group disposes the candidate', async () => {
  const s = await setup()
  const pending = await s.candidate()
  await s.registry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
  await expect(pending.onAccepted()).rejects.toMatchObject({
    reason: 'RECOVERY_CANDIDATE_DISPOSED',
  })
})

test('concurrent callers share the resolution', async () => {
  const s = await setup()
  const pending = await s.candidate()
  s.failCommit('applied', failure)
  const read = vi.spyOn(s.access, 'readCommitted')
  await Promise.all([pending.onAccepted(), pending.onAccepted(), pending.onAccepted()])
  expect(s.faultReached()).toBe(true)
  expect(read).toHaveBeenCalledTimes(1)
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test('a successful install reads nothing back', async () => {
  const s = await setup()
  const pending = await s.candidate()
  const read = vi.spyOn(s.access, 'readCommitted')
  await pending.onAccepted()
  expect(read).not.toHaveBeenCalled()
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test('an access without the marker keeps its behaviour', async () => {
  const s = await setup({ simple: true })
  const pending = await s.candidate()
  s.replace.mockRejectedValueOnce(failure)
  await expect(pending.onAccepted()).rejects.toBe(failure)
  await pending.onAccepted()
  expect(s.replace).toHaveBeenCalledTimes(2)
})

test('another state at the same epoch is no install', async () => {
  const s = await setup()
  const a = await s.candidate()
  const b = await s.candidate()
  await b.onAccepted()
  s.replace.mockRejectedValueOnce(failure)
  await expect(a.onAccepted()).rejects.toBe(failure)
  const receipts = await s.access.readCommitted?.((handle) => handle.recoveryReceipts)
  expect(receipts).toEqual([b.group.joinReceipt])
  await a.onAccepted()
  expect(await s.access.readCommitted?.((handle) => handle.recoveryReceipts)).toEqual([
    a.group.joinReceipt,
    b.group.joinReceipt,
  ])
})

test('a rolled back state in the cache is no install', async () => {
  const s = await setup()
  const a = await s.candidate()
  const writer = s.otherRegistry()
  await s.registry.reload(s.groupID).dropped
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (tx) => {
      await writer.replaceHandle({ groupID: s.groupID, handle: a.group, scope: tx })
      await s.registry.readHandle({ groupID: s.groupID, scope: tx, fn: (handle) => handle.epoch })
      throw failure
    }),
  ).rejects.toBe(failure)
  expect(await s.access.read((handle) => handle.recoveryReceipts)).toEqual([a.group.joinReceipt])
  s.replace.mockRejectedValueOnce(failure)
  await expect(a.onAccepted()).rejects.toBe(failure)
  expect(await s.access.read((handle) => handle.recoveryReceipts)).toEqual([])
  await a.onAccepted()
  expect(s.replace).toHaveBeenCalledTimes(2)
})

test('concurrent callers share resolution of an earlier unreadable outcome', async () => {
  const s = await setup()
  const pending = await s.candidate()
  let stop = () => {}
  s.replace.mockImplementationOnce(async (input) => {
    try {
      await s.replaceOriginal(input)
    } finally {
      stop = s.unreadable()
    }
  })
  s.failCommit('applied', failure)
  await expect(pending.onAccepted()).rejects.toMatchObject({
    reason: 'RECOVERY_INSTALL_UNRESOLVED',
  })
  expect(s.faultReached()).toBe(true)
  stop()
  const read = s.access.readCommitted?.bind(s.access)
  if (read == null) throw new Error('Missing reader')
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const reading = vi.spyOn(s.access, 'readCommitted').mockImplementationOnce(async (fn) => {
    entered.resolve()
    await resume.promise
    return read(fn)
  })
  const accepting = Promise.all([pending.onAccepted(), pending.onAccepted(), pending.onAccepted()])
  await entered.promise
  expect(reading).toHaveBeenCalledTimes(1)
  resume.resolve()
  await accepting
  expect(s.replace).toHaveBeenCalledTimes(1)
})

test('a committed reader without the marker keeps legacy acceptance', async () => {
  const s = await setup({ wrap: (access) => ({ ...access, settlesReplace: undefined }) })
  const pending = await s.candidate()
  const read = vi.spyOn(s.access, 'readCommitted')
  s.failCommit('applied', failure)
  await expect(pending.onAccepted()).rejects.toBe(failure)
  expect(s.faultReached()).toBe(true)
  expect(read).not.toHaveBeenCalled()
  await pending.onAccepted()
  expect(s.replace).toHaveBeenCalledTimes(2)
})

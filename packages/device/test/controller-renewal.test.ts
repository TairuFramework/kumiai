import { HubClientErrors } from '@kumiai/hub-client'
import {
  attestTreeTime,
  commitLedgerEntries,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { PeerErrors, type PendingCommit } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { decodeCommitRecord, encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { DeviceErrors } from '../src/error-registry.js'
import { DeviceDisposedError, GroupForgottenError } from '../src/errors.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { renewalFixture } from './fixtures/renewal.js'
import { active, createTeam, groupOf, together, waitFor } from './fixtures/team.js'

test.each(['controller', 'management', 'membership'] as const)(
  'a renewal to a %s binding',
  async (kind) => {
    const f = await createControllerTeam()
    const member = f.members[0]
    const group = f.groups[0]
    if (member == null || group == null) throw new Error('Missing member')
    const params = await f.bindingFor({ member, kind })
    await group.renewBinding({ ...params, controllerLog: f.log })
    await together(...f.groups)
    for (const group of f.groups) {
      const binding = (await group.snapshot()).bindings.get(member.did)
      expect(binding).toMatchObject({ controller: params.binding.id, head: params.binding.head })
      expect(binding?.capabilityDigest).toBe(params.binding.capabilityDigest)
      expect(binding?.member).toEqual(params.binding.member)
      expect(binding?.iat).toBe(params.binding.iat)
    }
  },
)

test('a delegated grant is refused by default', async () => {
  const f = await createControllerTeam()
  const member = f.members[0]
  const group = f.groups[0]
  if (member == null || group == null) throw new Error('Missing member')
  const epoch = (await group.snapshot()).epoch
  const params = await f.bindingFor({ member, kind: 'delegated' })
  await expect(group.renewBinding(params)).rejects.toThrow()
  expect((await group.snapshot()).epoch).toBe(epoch)
  expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test.each(['creator', 'member'] as const)(
  'renewBinding is refused for a %s in a group without a controller',
  async (role) => {
    const f = await createTeam()
    await expect(
      f[role].group.renewBinding({
        binding: { id: 'controller', head: { sequence: 0, digest: 'head' } },
      }),
    ).rejects.toMatchObject({ reason: 'GROUP_OPERATION_UNSUPPORTED' })
  },
)

test('a renewal with an unknown outcome stays pending until replay installs it', async () => {
  const f = await renewalFixture()
  let built: PendingCommit | undefined
  let publishID = ''
  f.peer.commit = async ({ build }) => {
    built = await buildRequiredCommit(build)
    publishID = await f.put(built)
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  let done = false
  void result.finally(() => {
    done = true
  })
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  await f.commits.drained()
  vi.useFakeTimers()
  await vi.advanceTimersByTimeAsync(30_001)
  expect(done).toBe(false)
  vi.useRealTimers()
  expect((await f.commits.journal.get())?.publishID).toBe(publishID)
  if (built == null) throw new Error('Missing attempt')
  await f.accept(built, publishID)
  await result
  expect(f.lost).not.toHaveBeenCalled()
})

test.each(['lost', 'rebuilding'] as const)(
  'a renewal that loses a race through %s is built again',
  async (outcome) => {
    const f = await renewalFixture()
    let attempts = 0
    f.peer.commit = async ({ build }) => {
      const built = await buildRequiredCommit(build)
      const publishID = await f.put(built)
      if (++attempts === 1) await f.commits.journal.clear({ publishID, outcome })
      else await f.accept(built, publishID)
      return {}
    }
    await f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    expect(f.admit.mock.calls.map(([, notice]) => notice.publishID)).toEqual([
      'attempt-1',
      'attempt-2',
    ])
    expect(f.lost).not.toHaveBeenCalled()
    expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
  },
)

test.each(['lost', 'rebuilding'] as const)(
  'a renewal that cannot be built again after %s rejects without a notice',
  async (outcome) => {
    const f = await renewalFixture()
    const error = new Error('binding no longer valid')
    let attempts = 0
    f.peer.commit = async ({ build }) => {
      const built = await buildRequiredCommit(build)
      const publishID = await f.put(built)
      if (++attempts === 1) {
        await f.commits.journal.clear({ publishID, outcome })
        f.admit.mockRejectedValue(error)
      }
      return {}
    }
    await expect(
      f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
    ).rejects.toMatchObject({ name: 'CommitLostError', cause: error })
    expect(f.lost).not.toHaveBeenCalled()
    expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
  },
)

test('a renewal that was never stored rejects with its hook error even when reads fail', async () => {
  const f = await renewalFixture()
  const error = HubClientErrors.create('HUB_UNREACHABLE')
  f.admit.mockImplementation(async () => {
    vi.spyOn(f.storage, 'device').mockRejectedValue(error)
    throw error
  })
  await expect(
    f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
  ).rejects.toBe(error)
  vi.restoreAllMocks()
  expect(await f.commits.journal.get()).toBeNull()
  expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
  expect(f.registry.registry.groupEpoch(f.group.groupID)).toBe(0)
})

test.each([true, false])(
  'a put without an acknowledgement is decided by what is stored: committed=%s',
  async (committed) => {
    const f = await renewalFixture()
    const error = new Error('lost storage acknowledgement')
    const transaction = f.storage.withTransaction.bind(f.storage)
    const write = vi.spyOn(f.storage, 'withTransaction')
    write.mockImplementation(async (scope, fn) => {
      try {
        if (committed) await transaction(scope, fn)
        else
          await transaction(scope, async (tx) => {
            await fn(tx)
            throw error
          })
        throw error
      } finally {
        write.mockRestore()
      }
    })
    const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    if (!committed) await expect(result).rejects.toBe(error)
    else {
      await waitFor(async () => expect(await f.commits.journal.get()).not.toBeNull())
      const entry = await f.commits.journal.get()
      if (entry == null) throw new Error('Missing entry')
      await f.commits.adoptJournalled(entry.journal)
      await f.commits.journal.clear({ publishID: entry.publishID, outcome: 'installed' })
      await result
    }
  },
)

test('an adoption without an acknowledgement resolves when replay clears the entry', async () => {
  const f = await renewalFixture()
  const adopt = f.registry.adoptJournalled.bind(f.registry)
  vi.spyOn(f.registry, 'adoptJournalled').mockImplementationOnce(async (input) => {
    await adopt(input)
    throw new Error('lost adoption acknowledgement')
  })
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  await waitFor(async () => expect(await f.commits.journal.get()).not.toBeNull())
  await f.commits.drained()
  const entry = await f.commits.journal.get()
  if (entry != null)
    await f.commits.journal.clear({ publishID: entry.publishID, outcome: 'installed' })
  await result
  expect(f.lost).not.toHaveBeenCalled()
})

test.each(['accept', 'compete'] as const)('a refused renewal ends after a late %s', async (end) => {
  const f = await renewalFixture()
  let built: PendingCommit | undefined
  let publishID = ''
  f.peer.commit = async ({ build }) => {
    built = await buildRequiredCommit(build)
    publishID = await f.put(built)
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  let done = false
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  const checked = result.then(
    () => {
      done = true
      return 'installed'
    },
    (error: unknown) => {
      done = true
      return error
    },
  )
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  await f.commits.journal.clear({ publishID, outcome: 'refused' })
  await f.commits.settle(f.peer)
  await f.commits.drained()
  expect(done).toBe(false)
  expect(f.lost).toHaveBeenCalledTimes(1)
  if (built == null) throw new Error('Missing attempt')
  if (end === 'accept') {
    await f.commits.journal.acceptRefused({ publishID, sequenceID: 'late-position' })
    await f.commits.adoptJournalled(built.journal)
    await f.commits.journal.clear({ publishID, outcome: 'installed' })
    expect(await checked).toBe('installed')
  } else {
    const entry = await signLedgerEntry({
      identity: f.member.identity,
      entry: {
        type: 'app',
        groupID: f.group.groupID,
        subject: f.member.identity.id,
        value: 'winner',
      },
    })
    const commit = await commitLedgerEntries({
      group: f.group,
      identity: f.member.identity,
      tokens: [entry],
    })
    await f.registry.replaceRecovery({ groupID: f.group.groupID, handle: commit.newGroup })
    f.commits.changed()
    expect(await checked).toMatchObject({ name: 'CommitLostError' })
  }
  expect(f.admit).toHaveBeenCalledTimes(1)
})

test('a waiting renewal that a recovery drops rejects after its notice', async () => {
  const f = await renewalFixture()
  f.peer.commit = async ({ build }) => {
    await f.put(await buildRequiredCommit(build))
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  const result = expect(
    f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
  ).rejects.toMatchObject({ name: 'CommitLostError' })
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'recovered' })
  await f.commits.settle(f.peer)
  await result
  expect(f.lost).toHaveBeenCalledTimes(1)
})

test('a dropped claim lets a late settlement report the renewal once', async () => {
  const f = await renewalFixture()
  f.peer.commit = async ({ build }) => {
    await f.put(await buildRequiredCommit(build))
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  const stopped = new Error('runtime stopped')
  const result = expect(
    f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
  ).rejects.toBe(stopped)
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'lost' })
  await f.commits.settle(f.peer)
  expect(f.lost).not.toHaveBeenCalled()
  f.signal.abort(stopped)
  await result
  await f.commits.settle()
  await f.commits.settle()
  expect(f.lost).toHaveBeenCalledTimes(1)
})

test('other commands run while a renewal waits', async () => {
  const f = await renewalFixture()
  let renewal: { built: PendingCommit; publishID: string } | undefined
  f.peer.commit = async ({ build }) => {
    if (renewal != null) {
      await f.accept(renewal.built, renewal.publishID)
      renewal = undefined
    }
    const built = await buildRequiredCommit(build)
    const publishID = await f.put(built)
    if (built.kind === 'renew') {
      renewal = { built, publishID }
      throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    }
    await f.accept(built, publishID)
    return {}
  }
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  const token = await signLedgerEntry({
    identity: f.member.identity,
    entry: { type: 'app', groupID: f.group.groupID, subject: f.member.did, value: 'later' },
  })
  await f.commits.commitLedger(f.peer, { tokens: [token] })
  await result
  expect(f.lost).not.toHaveBeenCalled()
})

test.each(['success', 'failure', 'unreachable'] as const)(
  'a second attempt keeps the claim of the first: %s',
  async (end) => {
    const f = await renewalFixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const error = new Error('second put refused')
    let attempts = 0
    f.peer.commit = async ({ build }) => {
      if (attempts === 1 && end === 'unreachable') {
        attempts++
        throw HubClientErrors.create('HUB_UNREACHABLE')
      }
      const built = await buildRequiredCommit(build)
      if (++attempts === 1) {
        const publishID = await f.put(built)
        await f.commits.journal.clear({ publishID, outcome: 'lost' })
      } else {
        entered.resolve()
        await release.promise
        if (end === 'failure') f.admit.mockRejectedValueOnce(error)
        await f.accept(built, await f.put(built))
      }
      return {}
    }
    const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    const checked =
      end === 'failure'
        ? expect(result).rejects.toMatchObject({ name: 'CommitLostError', cause: error })
        : result
    if (end === 'unreachable') {
      await waitFor(() => expect(attempts).toBe(2))
      await f.commits.settle(f.peer)
    }
    await entered.promise
    await f.commits.settle(f.peer)
    expect((await f.member.read(f.group.groupID)).receipts).toHaveLength(1)
    expect(f.lost).not.toHaveBeenCalled()
    release.resolve()
    await checked
    expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
    expect(f.lost).not.toHaveBeenCalled()
  },
)

test('a claimed receipt does not hold up the others', async () => {
  const f = await renewalFixture()
  f.peer.commit = async ({ build }) => {
    await f.put(await buildRequiredCommit(build))
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  const stopped = new Error('stop waiting')
  const result = expect(
    f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
  ).rejects.toBe(stopped)
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'rebuilding' })
  const row = await f.member.read(f.group.groupID)
  const other = {
    publishID: 'other',
    kind: 'remove' as const,
    outcome: 'lost' as const,
    bodies: [],
    journal: encodeCommitRecord({
      kind: 'remove',
      candidate: serializeGroupState(f.group),
      added: ['missing'],
      removed: [],
    }),
  }
  await f.member.write(f.group.groupID, { receipts: [...row.receipts, other] })
  await f.commits.settle(f.peer)
  expect(f.lost).toHaveBeenCalledTimes(1)
  expect(f.lost.mock.calls[0]?.[1].publishID).toBe('other')
  expect((await f.member.read(f.group.groupID)).receipts.map((item) => item.publishID)).toEqual([
    'attempt-1',
  ])
  f.signal.abort(stopped)
  await result
})

test('a replay queued right after a failed attempt still resolves the call', async () => {
  const f = await renewalFixture()
  f.peer.commit = async ({ build }) => {
    const built = await buildRequiredCommit(build)
    const publishID = await f.put(built)
    f.peer.replay = async () => {
      await f.accept(built, publishID)
      return {}
    }
    void f.commits.replay(f.peer)
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  await f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  expect(f.admit).toHaveBeenCalledTimes(1)
})

test('a concurrent installation resolves after an empty read', async () => {
  const f = await renewalFixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const device = f.storage.device.bind(f.storage)
  let hold = false
  let built: PendingCommit | undefined
  f.peer.commit = async ({ build }) => {
    built = await buildRequiredCommit(build)
    await f.put(built)
    hold = true
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  let reads = 0
  vi.spyOn(f.storage, 'device').mockImplementation(async (scope) => {
    const port = await device(scope)
    return {
      ...port,
      groups: {
        ...port.groups,
        get: async (id) => {
          if (hold && scope !== f.storage.base && ++reads === 2) {
            entered.resolve()
            await release.promise
          }
          return port.groups.get(id)
        },
      },
    }
  })
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  await entered.promise
  if (built == null) throw new Error('Missing attempt')
  await f.commits.adoptJournalled(built.journal)
  await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'installed' })
  expect(await f.commits.journal.get()).toBeNull()
  release.resolve()
  await result
  expect(f.admit).toHaveBeenCalledTimes(1)
})

test('a renewal with a signer that only the given log contains', async () => {
  const f = await renewalFixture()
  const { manager, log } = await f.extendLog()
  const params = await f.bindingFor({ member: f.member, manager, kind: 'management' })
  await expect(f.commits.renew({ peer: f.peer, params, signal: f.signal.signal })).rejects.toThrow()
  await f.commits.renew({
    peer: f.peer,
    params: { ...params, controllerLog: log },
    signal: f.signal.signal,
  })
  expect(
    (await f.registry.snapshot(f.group.groupID)).registry.controllers.get(f.controllerID)
      ?.recordedLog?.events,
  ).toEqual(log.events)
})

test.each(['dispose', 'failed', 'removed', 'forgotten', 'rejoin'] as const)(
  'a %s signal ends a waiting renewal and releases its claim',
  async (event) => {
    const f = await renewalFixture()
    f.peer.commit = async ({ build }) => {
      await f.put(await buildRequiredCommit(build))
      throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    }
    const error =
      event === 'dispose'
        ? new DeviceDisposedError()
        : event === 'forgotten'
          ? new GroupForgottenError({ interrupted: true })
          : DeviceErrors.create(
              event === 'removed'
                ? 'GROUP_REMOVED'
                : event === 'rejoin'
                  ? 'GROUP_REJOIN_INTERRUPTED'
                  : 'GROUP_RECORD_MISSING',
            )
    const result = expect(
      f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
    ).rejects.toBe(error)
    await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
    f.signal.abort(error)
    await result
    await f.commits.drained()
    expect((await f.commits.journal.get())?.kind).toBe('renew')
    await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'lost' })
    await f.commits.settle()
    expect(f.lost).toHaveBeenCalledTimes(1)
  },
)

test.each([false, true])(
  'a settlement that ends after its timeout changes no outcome: stopped=%s',
  async (stopped) => {
    const f = await renewalFixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const device = f.storage.device.bind(f.storage)
    let afterLoss = false
    let reads = 0
    let attempts = 0
    vi.spyOn(f.storage, 'device').mockImplementation(async (scope) => {
      const port = await device(scope)
      return {
        ...port,
        groups: {
          ...port.groups,
          get: async (id) => {
            if (afterLoss && scope === f.storage.base && ++reads === 2) {
              entered.resolve()
              await release.promise
            }
            return port.groups.get(id)
          },
        },
      }
    })
    f.peer.commit = async ({ build }) => {
      const built = await buildRequiredCommit(build)
      const publishID = await f.put(built)
      if (++attempts === 1) {
        await f.commits.journal.clear({ publishID, outcome: 'lost' })
        afterLoss = true
      } else await f.accept(built, publishID)
      return {}
    }
    const error = new DeviceDisposedError()
    const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    const checked = stopped ? expect(result).rejects.toBe(error) : result
    await entered.promise
    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(30_001)
    if (stopped) f.signal.abort(error)
    expect(f.lost).not.toHaveBeenCalled()
    release.resolve()
    vi.useRealTimers()
    await checked
    await f.commits.drained()
    if (stopped) {
      await f.commits.settle()
      expect(f.lost).toHaveBeenCalledTimes(1)
    } else expect(f.lost).not.toHaveBeenCalled()
  },
)

test('a lapsed device renews and asks another member to publish an unknown signer first', async () => {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'controller'],
    managers: true,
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
  const group = f.groups[2]
  if (own == null || group == null) throw new Error('Missing member')
  const { manager, log } = await f.extendLog()
  const known = await f.bindingFor({
    member: own,
    manager: f.first,
    kind: 'management',
    expires: now + 7200,
  })
  const params = await f.bindingFor({
    member: own,
    manager,
    kind: 'management',
    expires: now + 7200,
  })
  await expect(group.renewBinding({ ...params, controllerLog: log })).rejects.toMatchObject({
    reason: 'RENEWAL_LOG_REFUSED',
  })
  expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
  await group.renewBinding(known)
  await together(...f.groups)
  const invitee = await f.addMember()
  const inviteeDevice = await invitee.open()
  const binding = await f.bindingFor({ member: invitee, kind: 'controller', expires: now + 7200 })
  const { request } = await inviteeDevice.prepareJoin({ controller: binding })
  const inviter = f.groups[0]
  if (inviter == null) throw new Error('Missing inviter')
  await inviter.invite(request, { controllerLog: log })
  await together(...f.groups)
  await group.renewBinding(params)
  await together(...f.groups)
})

test('a failed rebuild keeps its claim until receipt deletion is durable', async () => {
  const f = await renewalFixture()
  const buildError = new Error('replacement refused')
  const outage = HubClientErrors.create('HUB_UNREACHABLE')
  const transaction = f.storage.withTransaction.bind(f.storage)
  let afterFailure = false
  let cleanups = 0
  let attempts = 0
  vi.spyOn(f.storage, 'withTransaction').mockImplementation(async (scope, fn) => {
    if (afterFailure && ++cleanups === 2) throw outage
    return transaction(scope, fn)
  })
  f.admit.mockImplementation(async () => {
    if (attempts === 2) {
      afterFailure = true
      throw buildError
    }
  })
  f.peer.commit = async ({ build }) => {
    const built = await buildRequiredCommit(build)
    attempts++
    const publishID = await f.put(built)
    await f.commits.journal.clear({ publishID, outcome: 'lost' })
    return {}
  }
  let ended = false
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  const checked = result.then(
    () => {
      ended = true
      return null
    },
    (error: unknown) => {
      ended = true
      return error
    },
  )
  await waitFor(() => expect(cleanups).toBeGreaterThanOrEqual(2))
  expect(ended).toBe(false)
  await f.commits.settle(f.peer)
  expect(await checked).toMatchObject({ name: 'CommitLostError', cause: buildError })
  expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
  expect(f.lost).not.toHaveBeenCalled()
})

test('renewBinding copies its parameters before waiting for a command', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const member = f.members[0]
  const group = f.groups[0]
  if (member == null || group == null) throw new Error('Missing member')
  const params = await f.bindingFor({ member, kind: 'management' })
  const digest = params.binding.capabilityDigest
  const result = group.renewBinding(params)
  params.binding.id = 'changed after the call'
  params.capabilityTokens.length = 0
  await result
  expect((await group.snapshot()).bindings.get(member.did)?.capabilityDigest).toBe(digest)
})

test('a renewal resolves although a later renewal replaced it', async () => {
  const f = await renewalFixture()
  let previous: { built: PendingCommit; publishID: string } | undefined
  f.peer.commit = async ({ build }) => {
    if (previous != null) {
      await f.accept(previous.built, previous.publishID)
      previous = undefined
      const built = await buildRequiredCommit(build)
      await f.accept(built, await f.put(built))
      return {}
    }
    const built = await buildRequiredCommit(build)
    previous = { built, publishID: await f.put(built) }
    throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
  }
  const first = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
  const replacement = await f.bindingFor({ member: f.member, kind: 'membership' })
  await f.commits.renew({ peer: f.peer, params: replacement, signal: f.signal.signal })
  await first
  expect((await f.registry.snapshot(f.group.groupID)).bindings.get(f.member.did)?.member).toEqual(
    replacement.binding.member,
  )
  expect(f.lost).not.toHaveBeenCalled()
})

test.each([false, true])(
  'a renewal that cannot be built again rejects with its build error: waiting=%s',
  async (waiting) => {
    const f = await renewalFixture()
    const error = new Error('the winning state refuses this binding')
    const access = f.registry.access.bind(f.registry)
    vi.spyOn(f.registry, 'access')
      .mockImplementationOnce(access)
      .mockImplementationOnce(() => {
        throw error
      })
    f.peer.commit = async ({ build }) => {
      await f.put(await buildRequiredCommit(build))
      if (!waiting) await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'lost' })
      else throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
      return {}
    }
    const result = expect(
      f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
    ).rejects.toMatchObject({ name: 'CommitLostError', cause: error })
    if (waiting) {
      await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
      await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'lost' })
    }
    await result
    expect(f.admit).toHaveBeenCalledTimes(1)
    expect(f.lost).not.toHaveBeenCalled()
    expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
  },
)

test.each(['recovery', 'restart', 'ledger bootstrap'] as const)(
  'the log entry of a lost renewal is never sent on its own through %s',
  async (path) => {
    const f = await renewalFixture()
    const { manager, log } = await f.extendLog()
    const params = await f.bindingFor({ member: f.member, manager, kind: 'management' })
    let bodies: Array<string> = []
    f.peer.commit = async ({ build }) => {
      const built = await buildRequiredCommit(build)
      bodies = built.bodies
      await f.put(built)
      throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    }
    const error = new DeviceDisposedError()
    const result = expect(
      f.commits.renew({
        peer: f.peer,
        params: { ...params, controllerLog: log },
        signal: f.signal.signal,
      }),
    ).rejects.toBe(error)
    await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
    expect(bodies.length).toBeGreaterThan(0)
    f.signal.abort(error)
    await result
    await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'recovered' })
    const publish = vi.fn(async () => {
      throw new Error('a lost renewal must not be sent again')
    })
    const released: Array<string> = []
    const peer = {
      ...f.peer,
      commit: publish,
      replay: async () => ({ reenact: bodies }),
      recover: async () => ({ advanced: true, reenact: bodies }),
      releaseReenact: async (tokens: Array<string>) => {
        released.push(...tokens)
      },
    }
    const commits =
      path === 'restart'
        ? createDeviceGroupCommits({
            device: {
              identity: f.member.identity,
              runtime: f.runtime,
              storage: f.storage,
              protocols: {},
              handlers: () => ({}),
              hooks: { commitLost: f.lost },
            },
            registry: f.registry,
            groupID: f.group.groupID,
            controlled: true,
          })
        : f.commits
    if (path === 'recovery') await commits.recover(peer, () => true)
    else await commits.replay(peer)
    expect(publish).not.toHaveBeenCalled()
    expect(released).toEqual(bodies)
    expect(f.lost).toHaveBeenCalledTimes(1)
    expect(
      (await f.registry.snapshot(f.group.groupID)).ledger.some(({ token }) =>
        bodies.includes(token),
      ),
    ).toBe(false)
  },
)

test.each(['dispose', 'forget', 'failed forget'] as const)(
  'a public %s ends a waiting renewal and preserves the required stored outcome',
  async (ending) => {
    const f = await createControllerTeam({ kinds: ['controller', 'membership'] })
    const own = f.members[0]
    const prior = f.devices[0]
    if (own == null || prior == null) throw new Error('Missing member')
    await prior.dispose()
    let admissions = 0
    let block = true
    const failure = new Error('forget refused')
    const device = await own.open({
      hooks: {
        admitCommit: async (_tx, notice) => {
          if (notice.kind === 'renew' && ++admissions > 1 && block)
            throw HubClientErrors.create('HUB_UNREACHABLE')
        },
        forgotten: async () => {
          if (ending === 'failed forget') {
            block = false
            f.hub.beforeCommit = async () => {}
            throw failure
          }
        },
      },
    })
    const group = groupOf(device, f.groupID)
    await active(group)
    const params = await f.bindingFor({ member: own, kind: 'management' })
    f.hub.beforeCommit = async () => {
      throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    const result = group.renewBinding(params)
    const checked = expect(result).rejects.toMatchObject({
      name: ending === 'dispose' ? 'DeviceDisposedError' : 'GroupForgottenError',
    })
    await waitFor(() => expect(admissions).toBeGreaterThanOrEqual(2))
    if (ending === 'dispose') await device.dispose()
    else if (ending === 'forget') await group.forget()
    else await expect(group.forget()).rejects.toBe(failure)
    await checked
    expect(own.lost).toEqual([])
    if (ending === 'forget') {
      expect((await own.read(f.groupID)).status).toBe('forgotten')
      expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
    } else {
      f.hub.beforeCommit = async () => {}
      const restored = ending === 'dispose' ? groupOf(await own.open(), f.groupID) : group
      await waitFor(async () =>
        expect((await restored.snapshot()).bindings.get(own.did)?.capabilityDigest).toBe(
          params.binding.capabilityDigest,
        ),
      )
      expect(own.lost).toEqual([])
    }
  },
)

test.each([true, false])(
  'a replacement put without an acknowledgement follows the stored transaction: committed=%s',
  async (committed) => {
    const f = await renewalFixture()
    const error = new Error('replacement put acknowledgement lost')
    let attempts = 0
    f.peer.commit = async ({ build }) => {
      const built = await buildRequiredCommit(build)
      if (++attempts === 1) {
        await f.commits.journal.clear({ publishID: await f.put(built), outcome: 'lost' })
        return {}
      }
      const transaction = f.storage.withTransaction.bind(f.storage)
      const write = vi.spyOn(f.storage, 'withTransaction')
      write.mockImplementationOnce(async (scope, fn) => {
        try {
          if (committed) await transaction(scope, fn)
          else
            await transaction(scope, async (tx) => {
              await fn(tx)
              throw error
            })
          throw error
        } finally {
          write.mockRestore()
        }
      })
      await f.put(built)
      return {}
    }
    const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    if (!committed)
      await expect(result).rejects.toMatchObject({ name: 'CommitLostError', cause: error })
    else {
      await waitFor(async () =>
        expect((await f.commits.journal.get())?.publishID).toBe('attempt-2'),
      )
      const entry = await f.commits.journal.get()
      if (entry == null) throw new Error('Missing replacement')
      await f.commits.adoptJournalled(entry.journal)
      await f.commits.journal.clear({ publishID: entry.publishID, outcome: 'installed' })
      await result
    }
    expect(f.lost).not.toHaveBeenCalled()
    expect((await f.member.read(f.group.groupID)).receipts).toEqual([])
  },
)

test('an unclaimed renewal loss keeps normal settlement scheduling', async () => {
  const f = await renewalFixture()
  await f.commits.journal.put({
    kind: 'renew',
    publishID: 'unclaimed',
    expectedHead: null,
    epoch: 0,
    commit: new Uint8Array([1]),
    tokens: [],
    bodies: [],
    journal: encodeCommitRecord({
      kind: 'renew',
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
      renewal: f.params,
    }),
  })
  await f.commits.journal.clear({ publishID: 'unclaimed', outcome: 'lost' })
  expect(f.reconcile).not.toHaveBeenCalled()
})

test('a dropped claim cannot build another attempt after rebuilding', async () => {
  const f = await renewalFixture()
  const released = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  let builds = 0
  let built: PendingCommit | undefined
  f.peer.commit = async ({ build }) => {
    built = await buildRequiredCommit(build)
    builds++
    const publishID = await f.put(built)
    entered.resolve()
    await released.promise
    await f.commits.journal.clear({ publishID, outcome: 'rebuilding' })
    built = await buildRequiredCommit(build)
    builds++
    await f.put(built)
    return {}
  }
  const stop = new Error('stop waiting')
  const result = expect(
    f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }),
  ).rejects.toBe(stop)
  await entered.promise
  f.signal.abort(stop)
  await result
  released.resolve()
  await f.commits.drained()
  expect(builds).toBe(1)
  expect(await f.commits.journal.get()).toBeNull()
  await f.commits.settle()
  await f.commits.settle()
  expect(f.lost).toHaveBeenCalledTimes(1)
})

test.each([true, false])(
  'a refused renewal whose receipt ended uses the installed binding: matching=%s',
  async (matching) => {
    const f = await renewalFixture()
    let built: PendingCommit | undefined
    f.peer.commit = async ({ build }) => {
      built = await buildRequiredCommit(build)
      await f.put(built)
      throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    }
    const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    const checked = result.then(
      () => 'installed',
      (error: unknown) => error,
    )
    await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
    await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'refused' })
    if (built == null) throw new Error('Missing attempt')
    if (matching) {
      const record = decodeCommitRecord(built.journal)
      await f.registry.replaceRecovery({
        groupID: f.group.groupID,
        handle: await restoreGroupState({
          serialized: record.candidate,
          resolveControllerChain: f.storage.resolveControllerChain?.(f.storage.base),
        }),
      })
    }
    const ports = await f.storage.group(f.storage.base, f.group.groupID)
    await ports.commitJournal.forgetRefused()
    await f.commits.settle()
    f.commits.changed()
    if (matching) expect(await checked).toBe('installed')
    else expect(await checked).toMatchObject({ name: 'CommitLostError' })
    expect(f.lost).toHaveBeenCalledTimes(matching ? 0 : 1)
  },
)

test.each([true, false])(
  'recovery records an exact installation before a queued renewal: matching=%s',
  async (matching) => {
    const f = await renewalFixture()
    const params = await f.bindingFor({ member: f.member, kind: 'membership' })
    const commit = f.peer.commit
    let built: PendingCommit | undefined
    f.peer.commit = async ({ build }) => {
      built = await buildRequiredCommit(build)
      await f.put(built)
      throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    }
    const first = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    const checked = first.then(
      () => 'installed',
      (error: unknown) => error,
    )
    await waitFor(() => expect(f.reconcile).toHaveBeenCalled())
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const peer = {
      ...f.peer,
      commit,
      recover: async () => {
        entered.resolve()
        await release.promise
        if (built == null) throw new Error('Missing attempt')
        await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'refused' })
        if (matching)
          await f.registry.replaceRecovery({
            groupID: f.group.groupID,
            handle: await restoreGroupState({
              serialized: decodeCommitRecord(built.journal).candidate,
              resolveControllerChain: f.storage.resolveControllerChain?.(f.storage.base),
            }),
          })
        const ports = await f.storage.group(f.storage.base, f.group.groupID)
        await ports.commitJournal.forgetRefused()
        return { advanced: true, reenact: [] }
      },
    }
    const recovery = f.commits.recover(peer, () => true)
    await entered.promise
    const second = f.commits.renew({ peer, params, signal: f.signal.signal })
    release.resolve()
    await recovery
    await second
    expect(await checked).toEqual(
      matching ? 'installed' : expect.objectContaining({ name: 'CommitLostError' }),
    )
    expect(f.lost).toHaveBeenCalledTimes(matching ? 0 : 1)
    expect(
      await f.registry.registry.readHandle({
        groupID: f.group.groupID,
        fn: (handle) => handle.bindingOfDID(f.member.identity.id)?.member,
      }),
    ).toEqual(params.binding.member)
  },
)

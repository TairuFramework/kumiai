import { signLedgerEntry } from '@kumiai/mls'
import {
  buildLedgerCommit,
  createGroupMLS,
  type GroupMLSParams,
  type HandleAccess,
  RecoveryAuthorityLostError,
  type RecoveryPolicy,
  type RecoverySigner,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import {
  decodeHandshakeFrame,
  decodeOwedIntent,
  decodeRecoveryRequest,
  encodeOwedIntent,
  type GroupMLS,
  HANDSHAKE_KIND,
  type RecoveryEvent,
} from '@kumiai/rpc'
import { controlRecoveryClock, drainUntil } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import {
  type ActivationHooks,
  activationScenario,
  withholdCommitTraffic,
} from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

type Controls = {
  policy?: RecoveryPolicy<MemoryScope>
  access?: (access: HandleAccess<MemoryScope>) => HandleAccess<MemoryScope>
  mls?: (mls: GroupMLS) => GroupMLS
  delay?: number | (() => number)
  events?: Array<RecoveryEvent>
}
function hooks(
  controls: Controls = {},
): ActivationHooks & { createMLS: (params: GroupMLSParams<MemoryScope>) => GroupMLS } {
  return {
    createMLS: (params) =>
      createGroupMLS({
        ...params,
        access: controls.access?.(params.access) ?? params.access,
        recoveryPolicy: controls.policy,
      }),
    mls: controls.mls,
    params: (params) => ({
      ...params,
      runtime: createRuntime({ now: () => Date.now(), monotonicNow: () => Date.now() }),
      recovery: {
        getDelayMs: () =>
          typeof controls.delay === 'function' ? controls.delay() : (controls.delay ?? 0),
        timeoutMs: 100,
        deadlineMs: 5_000,
      },
      onRecovery: (event) => {
        controls.events?.push(event)
      },
    }),
  }
}
const outdatedHub: NonNullable<ActivationHooks['hub']> = (hub) => {
  const held = withholdCommitTraffic(hub)
  return {
    ...held,
    receive: (params) => {
      const subscription = held.receive(params)
      return {
        ...subscription,
        async *[Symbol.asyncIterator]() {
          for await (const message of subscription) {
            let reply = false
            try {
              reply = decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryReply
            } catch {}
            if (!reply) yield message
          }
        },
      }
    },
  }
}
async function completeDelayedRecovery(params: { done: () => boolean; scheduled: () => number }) {
  let advanced = 0
  while (!params.done()) {
    await drainUntil({
      done: () => params.done() || params.scheduled() > advanced,
      description: 'the current helper to schedule its next reply',
    })
    if (params.done()) break
    advanced = params.scheduled()
    await vi.advanceTimersByTimeAsync(10)
  }
}
async function setup(anchored: boolean, controls: Controls = {}, helper: Controls = {}) {
  const f = await activationScenario({
    variant: 'registry',
    cleanup,
    clock: () => Math.floor(Date.now() / 1000),
    authorize: () => true,
    unanchored: !anchored,
    ackFlushMs: 0,
    creatorHooks: hooks(helper),
  })
  await f.creator.peer.resync()
  const bob = await f.invite({ member: f.creator, permission: 'admin', hooks: hooks(controls) })
  await bob.peer.resync()
  return { ...f, bob }
}
type Member = Awaited<ReturnType<typeof setup>>['bob']
const allow = (
  assertCurrent: (tx: MemoryScope, signers: Array<RecoverySigner>) => Promise<void>,
): RecoveryPolicy<MemoryScope> => ({
  openCandidate: async () => ({ isSignerAllowed: async () => true, assertCurrent }),
})
const token = (member: Member, value: string) =>
  signLedgerEntry({
    identity: member.identity,
    entry: {
      type: 'app.value',
      groupID: 'activation-scenario',
      subject: member.identity.id,
      value,
    },
  })
async function commitTokens(member: Member, tokens: Array<string>) {
  let built: import('@kumiai/mls').CommitLedgerEntriesResult | undefined
  await member.peer.commit({
    build: buildLedgerCommit({
      identity: member.identity,
      access: member.access,
      tokens,
      options: {
        serializeJournal: ({ result }) => {
          built = result
          return encodeJournal(result.newGroup)
        },
      },
    }),
  })
  if (built == null) throw new Error('Missing ledger commit')
  return built
}
async function bootstrap(member: Member, source: Member) {
  const tokens = await source.access.read((group) => group.ledgerTokens)
  await member.access.mutate((group, persist) => group.bootstrapLedger({ tokens, persist }))
}
async function exchange(left: Member, right: Member) {
  const leftBefore = left.plaintexts.length
  const rightBefore = right.plaintexts.length
  await left.peer.protocol('chat').dispatch('chat/posted', { data: { from: 'recovered' } })
  await right.peer.resync()
  await expect.poll(() => right.plaintexts.length).toBe(rightBefore + 1)
  await right.peer.protocol('chat').dispatch('chat/posted', { data: { from: 'helper' } })
  await left.peer.resync()
  await expect.poll(() => left.plaintexts.length).toBe(leftBefore + 1)
}
function publications(s: Awaited<ReturnType<typeof setup>>, member = s.bob) {
  return s.wire.publicationAttempts.filter((request) => {
    if (request.senderDID !== member.identity.id) return false
    try {
      return decodeHandshakeFrame(request.payload).kind === HANDSHAKE_KIND.commit
    } catch {
      return false
    }
  })
}

for (const anchored of [false, true]) {
  test(`an allowed signer confirms and the recovery installs, anchored ${anchored}`, async () => {
    const assertCurrent = vi.fn(async (tx: MemoryScope, signers: Array<RecoverySigner>) => {
      expect(tx.kind).toBe('transaction')
      expect(signers.length).toBeGreaterThan(0)
    })
    const s = await setup(anchored, { policy: allow(assertCurrent) })
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
    expect(assertCurrent).toHaveBeenCalledTimes(1)
    expect(assertCurrent.mock.calls[0]?.[1].map(({ did }) => did)).toContain(s.creator.identity.id)
    await exchange(s.bob, s.creator)
  }, 30_000)

  test(`a member that the app refuses gives no state and another member helps, anchored ${anchored}`, async () => {
    const denied = vi.fn(async () => false)
    const accepted = vi.fn(async () => true)
    const s = await setup(
      anchored,
      { policy: allow(async () => {}) },
      { policy: { authorizeRequester: denied } },
    )
    const carol = await s.invite({
      member: s.creator,
      hooks: hooks({ policy: { authorizeRequester: accepted } }),
    })
    await carol.peer.resync()
    await s.bob.peer.resync()
    const before = s.wire.publicationAttempts.length
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
    const deniedReplies = s.wire.publicationAttempts
      .slice(before)
      .filter(({ senderDID, payload }) => {
        if (senderDID !== s.creator.identity.id) return false
        try {
          const { kind } = decodeHandshakeFrame(payload)
          return kind === HANDSHAKE_KIND.recoveryReply || kind === HANDSHAKE_KIND.ledgerReply
        } catch {
          return false
        }
      })
    expect(deniedReplies).toEqual([])
    expect(denied).toHaveBeenCalled()
    expect(accepted).toHaveBeenCalled()
    await exchange(s.bob, carol)
  }, 30_000)

  test(`a refused candidate is replaced without losing owed entries, anchored ${anchored}`, async () => {
    let lost = false
    let former = ''
    const checked: Array<Array<string>> = []
    const policy: RecoveryPolicy<MemoryScope> = {
      openCandidate: async () => ({
        isSignerAllowed: async ({ did }) => !lost || did !== former,
        assertCurrent: async (_tx, signers) => {
          checked.push(signers.map(({ did }) => did))
          if (!lost) {
            former = signers[0]?.did ?? ''
            lost = true
            throw new RecoveryAuthorityLostError('Authority ended')
          }
        },
      }),
    }
    const s = await setup(anchored, { policy })
    const carol = await s.invite({ member: s.creator, hooks: hooks() })
    await carol.peer.resync()
    await s.bob.peer.resync()
    const owed = await token(s.bob, 'owed before refusal')
    await s.bob.recoveryJournal.putIntent(
      encodeOwedIntent({ owed: [owed], awaitingBootstrap: null }),
    )
    await s.bob.restart({ resync: false })
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', false)
    const first = await s.bob.recoveryJournal.abandoned()
    expect(first).toHaveLength(1)
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
    expect(checked).toHaveLength(2)
    expect(checked[1]).not.toContain(former)
    const intent = await s.bob.recoveryJournal.getIntent()
    expect(intent == null ? [] : decodeOwedIntent(intent).owed).toContain(owed)
    await commitTokens(s.bob, [owed])
    await s.creator.peer.resync()
    expect(
      await s.bob.access.read((group) => group.ledgerTokens.filter((value) => value === owed)),
    ).toHaveLength(1)
    expect(
      await s.creator.access.read((group) => group.ledgerTokens.filter((value) => value === owed)),
    ).toHaveLength(1)
  }, 30_000)

  test(`a temporary refusal retries the same candidate on the next operation, anchored ${anchored}`, async () => {
    const failure = new Error('Authority unavailable')
    const assertCurrent = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined)
    const openCandidate = vi.fn(async () => ({ isSignerAllowed: async () => true, assertCurrent }))
    const s = await setup(anchored, { policy: { openCandidate } })
    await expect(s.bob.peer.recover()).rejects.toBe(failure)
    expect(publications(s)).toHaveLength(1)
    await s.bob.peer.resync()
    expect(openCandidate).toHaveBeenCalledTimes(1)
    expect(assertCurrent).toHaveBeenCalledTimes(2)
    expect(publications(s)).toHaveLength(1)
    expect(await s.bob.recoveryJournal.get()).toBeNull()
    await exchange(s.bob, s.creator)
  }, 30_000)

  test(`a crash between refusal and its mark never republishes that attempt, anchored ${anchored}`, async () => {
    let refuses = true
    const s = await setup(anchored, {
      policy: allow(async () => {
        if (refuses) throw new RecoveryAuthorityLostError('Ended')
      }),
    })
    const mark = vi
      .spyOn(s.bob.recoveryJournal, 'markAbandoned')
      .mockRejectedValueOnce(new Error('Stopped before the mark'))
    await expect(s.bob.peer.recover()).rejects.toThrow('Stopped before the mark')
    const record = await s.bob.recoveryJournal.get()
    expect(record).not.toBeNull()
    const published = publications(s).map(({ payload }) => payload)
    expect(published).toHaveLength(1)
    mark.mockRestore()
    refuses = false
    await s.bob.restart({ resync: false })
    await s.bob.peer.replay()
    expect(
      (await s.bob.recoveryJournal.abandoned()).map(({ identity }) => identity),
    ).toContainEqual(record?.identity)
    expect(publications(s).map(({ payload }) => payload)).toEqual(published)
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
    expect(publications(s)).toHaveLength(2)
  }, 30_000)

  test(`a restart between confirmation and install opens a new authority, anchored ${anchored}`, async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let holds = true
    const assertCurrent = vi.fn(async () => {})
    const openCandidate = vi.fn(async () => ({ isSignerAllowed: async () => true, assertCurrent }))
    const s = await setup(anchored, {
      policy: { openCandidate },
      access: (access) => ({
        ...access,
        replace: async (params) => {
          if (holds) {
            holds = false
            entered.resolve()
            await resume.promise
          }
          return access.replace(params)
        },
      }),
    })
    const recovering = s.bob.peer.recover()
    const ended = recovering.catch(() => {})
    await entered.promise
    expect(openCandidate).toHaveBeenCalledTimes(1)
    expect(assertCurrent).not.toHaveBeenCalled()
    const closing = s.bob.close()
    resume.reject(new Error('Stopped before install'))
    await Promise.all([closing, ended])
    await s.bob.restart({ resync: false })
    await s.bob.peer.replay()
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
    expect(openCandidate).toHaveBeenCalledTimes(2)
    expect(assertCurrent).toHaveBeenCalledTimes(1)
  }, 30_000)

  test(`an app that always refuses is asked in further rounds, anchored ${anchored}`, async () => {
    const assertCurrent = vi.fn(async () => {
      throw new RecoveryAuthorityLostError('Ended')
    })
    const s = await setup(anchored, { policy: allow(assertCurrent) })
    const epoch = await s.bob.access.read((group) => group.epoch)
    const owed = await token(s.bob, 'kept through refusals')
    await s.bob.recoveryJournal.putIntent(
      encodeOwedIntent({ owed: [owed], awaitingBootstrap: null }),
    )
    await s.bob.restart({ resync: false })
    for (let round = 0; round < 3; round++) {
      expect(await s.bob.peer.recover()).toHaveProperty('advanced', false)
      expect(assertCurrent).toHaveBeenCalledTimes(round + 1)
      expect(publications(s)).toHaveLength(round + 1)
      expect(await s.bob.access.read((group) => group.epoch)).toBe(epoch)
      const intent = await s.bob.recoveryJournal.getIntent()
      expect(intent == null ? [] : decodeOwedIntent(intent).owed).toContain(owed)
    }
  }, 30_000)

  for (const withPolicy of [false, true])
    test(`an install without an acknowledgement finishes after the group moves on, anchored ${anchored}, policy ${withPolicy}`, async () => {
      let first = true
      let unreadable = false
      const assertCurrent = vi.fn(async () => {})
      const s = await setup(anchored, {
        policy: withPolicy ? allow(assertCurrent) : undefined,
        access: (access) => ({
          ...access,
          replace: async (params) => {
            await access.replace(params)
            if (first) {
              first = false
              unreadable = true
              throw new Error('Lost acknowledgement')
            }
          },
          readCommitted: (fn) => {
            if (unreadable) throw new Error('Stopped after install')
            if (access.readCommitted == null) throw new Error('Missing reader')
            return access.readCommitted(fn)
          },
        }),
      })
      await expect(s.bob.peer.recover()).rejects.toMatchObject({
        reason: 'RECOVERY_INSTALL_UNRESOLVED',
      })
      expect(publications(s)).toHaveLength(1)
      const old = await s.bob.recoveryJournal.get()
      expect(old).not.toBeNull()
      await s.bob.close()
      await s.creator.peer.resync()
      const priorLedger = await s.creator.access.read((group) => group.ledgerTokens)
      const next = await token(s.creator, 'after the stopped install')
      const built = await commitTokens(s.creator, [next])
      unreadable = false
      await s.bob.restart({ resync: false })
      await s.bob.access.mutate((group, persist) =>
        group.bootstrapLedger({ tokens: priorLedger, persist }),
      )
      await s.bob.installUnpublishedCommit({
        commit: built.commitMessage,
        ledgerEntries: [next],
        carriedTokens: built.carriedTokens,
      })
      await s.bob.peer.replay()
      expect(await s.bob.recoveryJournal.get()).toBeNull()
      expect(await s.bob.recoveryJournal.abandoned()).toEqual([])
      expect(publications(s)).toHaveLength(1)
      expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
      expect(publications(s)).toHaveLength(2)
      if (withPolicy) expect(assertCurrent).toHaveBeenCalledTimes(2)
      await exchange(s.bob, s.creator)
    }, 30_000)

  test(`the recovered member and the group keep the same app topics after a host advance, anchored ${anchored}`, async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let held = false
    const s = await setup(anchored, {
      policy: allow(async () => {}),
      mls: (mls) => ({
        ...mls,
        recoveryInstallState: async (params) => {
          const answer = await mls.recoveryInstallState(params)
          if (!held && answer.kind === 'current') {
            held = true
            entered.resolve()
            await resume.promise
          }
          return answer
        },
      }),
    })
    cleanup.push(async () => {
      resume.resolve()
    })
    const recovering = s.bob.peer.recover()
    void recovering.catch(() => {})
    await entered.promise
    await s.creator.peer.resync()
    await bootstrap(s.bob, s.creator)
    const value = await token(s.creator, 'before anchor capture')
    const built = await commitTokens(s.creator, [value])
    await s.bob.installUnpublishedCommit({
      commit: built.commitMessage,
      ledgerEntries: [value],
      carriedTokens: built.carriedTokens,
    })
    resume.resolve()
    const initial = await recovering
    expect(typeof initial.advanced).toBe('boolean')
    await s.bob.peer.resync()
    const captured = await (await s.bob.stores.reopen()).anchorStore.load()
    if (captured?.pending == null)
      expect(captured?.anchor).toEqual(
        (await (await s.creator.stores.reopen()).anchorStore.load())?.anchor,
      )
    else expect(captured.pending).toMatchObject({ recovery: true })
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', true)
    await exchange(s.bob, s.creator)
  }, 30_000)

  test(`an outdated helper which is always first does not block a usable helper, anchored ${anchored}`, async () => {
    const applied: Array<boolean> = []
    const s = await setup(anchored, {
      mls: (mls) => ({
        ...mls,
        applyRecovery: async (params) => {
          const result = await mls.applyRecovery(params)
          applied.push(result == null)
          return result
        },
      }),
    })
    let scheduled = 0
    const carol = await s.invite({
      member: s.creator,
      hooks: hooks({
        delay: () => {
          scheduled++
          return 10
        },
      }),
    })
    await carol.peer.resync()
    await s.bob.peer.resync()
    const old = await s.creator.snapshot()
    await s.creator.close()
    for (let index = 0; index < 2; index++)
      await commitTokens(s.bob, [await token(s.bob, `advance-${index}`)])
    await carol.peer.resync()
    const outdated = await s.open({
      identity: s.creator.identity,
      snapshot: old,
      stores: s.creator.stores,
      hooks: { ...hooks(), hub: outdatedHub },
    })
    await outdated.peer.resync()
    const before = await outdated.snapshot()
    const initial = publications(s).length
    controlRecoveryClock(0)
    let done = false
    const recovering = s.bob.peer.recover().finally(() => {
      done = true
    })
    void recovering.catch(() => {})
    await drainUntil({
      done: () => applied.length >= 2,
      description: 'the outdated reply in both rounds',
    })
    expect(applied).toEqual([true, true])
    await completeDelayedRecovery({ done: () => done, scheduled: () => scheduled })
    expect(await recovering).toHaveProperty('advanced', true)
    expect(applied).toEqual([true, true, false])
    expect(publications(s).length - initial).toBe(1)
    expect((await outdated.snapshot()).epoch).toBe(before.epoch)
    const requests = s.wire.publicationAttempts.flatMap((message) => {
      if (message.senderDID !== s.bob.identity.id) return []
      try {
        const frame = decodeHandshakeFrame(message.payload)
        return frame.kind === HANDSHAKE_KIND.recoveryRequest
          ? [decodeRecoveryRequest(frame.payload)]
          : []
      } catch {
        return []
      }
    })
    expect(requests).toHaveLength(2)
    const first = requests[0]
    const second = requests[1]
    if (first == null || second == null) throw new Error('Missing recovery requests')
    const group = createGroupMLS({
      access: outdated.access,
      identity: outdated.identity,
      entrySlot: { resolve: async () => [], install: () => {} },
    })
    expect((await group.verifyRecoveryRequest(first.request))?.asksEveryone).toBeUndefined()
    expect((await group.verifyRecoveryRequest(second.request))?.asksEveryone).toBe(true)
  }, 30_000)
}

for (const anchored of [false, true])
  test(`outdated helpers alone publish no recovery and a current member ends the wait, anchored ${anchored}`, async () => {
    const applied: Array<boolean> = []
    const s = await setup(anchored, {
      mls: (mls) => ({
        ...mls,
        applyRecovery: async (params) => {
          const result = await mls.applyRecovery(params)
          applied.push(result == null)
          return result
        },
      }),
    })
    let scheduled = 0
    const carol = await s.invite({
      member: s.creator,
      hooks: hooks({
        delay: () => {
          scheduled++
          return 10
        },
      }),
    })
    await carol.peer.resync()
    await s.bob.peer.resync()
    const old = await s.creator.snapshot()
    await s.creator.close()
    for (let index = 0; index < 2; index++)
      await commitTokens(s.bob, [await token(s.bob, `alone-${index}`)])
    await carol.peer.resync()
    await carol.connection.goOffline()
    const outdated = await s.open({
      identity: s.creator.identity,
      snapshot: old,
      stores: s.creator.stores,
      hooks: { ...hooks(), hub: outdatedHub },
    })
    await outdated.peer.resync()
    const before = await outdated.snapshot()
    const beforeAnchor = await (await outdated.stores.reopen()).anchorStore.load()
    const initial = publications(s).length
    const put = vi.spyOn(s.bob.recoveryJournal, 'put')
    controlRecoveryClock(0)
    let done = false
    for (let round = 0; round < 3; round++) {
      const previous = applied.length
      done = false
      const recovering = s.bob.peer.recover().finally(() => {
        done = true
      })
      void recovering.catch(() => {})
      await drainUntil({
        done: () => applied.length > previous,
        description: `outdated-only recovery ${round}`,
      })
      await vi.advanceTimersByTimeAsync(5_000)
      await drainUntil({
        done: () => done,
        description: 'the recovery deadline with only outdated helpers',
      })
      expect(await recovering).toHaveProperty('advanced', false)
    }
    const refusals = applied.length
    expect(publications(s)).toHaveLength(initial)
    expect(put).not.toHaveBeenCalled()
    expect(await s.bob.recoveryJournal.abandoned()).toEqual([])
    expect((await outdated.snapshot()).epoch).toBe(before.epoch)
    expect(await (await outdated.stores.reopen()).anchorStore.load()).toEqual(beforeAnchor)
    await carol.connection.goOnline()
    await carol.peer.resync()
    done = false
    const current = s.bob.peer.recover().finally(() => {
      done = true
    })
    void current.catch(() => {})
    await drainUntil({
      done: () => applied.length > refusals,
      description: 'the outdated helper ahead of the current member',
    })
    expect(applied[refusals]).toBe(true)
    await completeDelayedRecovery({ done: () => done, scheduled: () => scheduled })
    expect(await current).toHaveProperty('advanced', true)
    expect(publications(s)).toHaveLength(initial + 1)
  }, 30_000)

for (const anchored of [false, true])
  test(`policy refusals keep retrying on the timer and recover starts at once, anchored ${anchored}`, async () => {
    const events: Array<RecoveryEvent> = []
    const assertCurrent = vi.fn(async () => {
      throw new RecoveryAuthorityLostError('Ended')
    })
    const s = await setup(anchored, { policy: allow(assertCurrent), events })
    const epoch = await s.bob.access.read((group) => group.epoch)
    controlRecoveryClock(0)
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', false)
    expect(assertCurrent).toHaveBeenCalledTimes(1)
    for (const [delay, expected] of [
      [1000, 2],
      [2000, 3],
    ] as const) {
      await vi.advanceTimersByTimeAsync(delay)
      await drainUntil({
        done: () => events.filter(({ phase }) => phase === 'failed').length >= expected,
        description: `policy refusal timer round ${expected}`,
      })
      expect(assertCurrent).toHaveBeenCalledTimes(expected)
      expect(publications(s)).toHaveLength(expected)
      expect(await s.bob.access.read((group) => group.epoch)).toBe(epoch)
    }
    expect(await s.bob.peer.recover()).toHaveProperty('advanced', false)
    expect(assertCurrent).toHaveBeenCalledTimes(4)
    expect(publications(s)).toHaveLength(4)
  }, 30_000)

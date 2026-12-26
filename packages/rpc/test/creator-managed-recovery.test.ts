import { controlRecoveryClock, FakeHub } from '@kumiai/rpc-testing'
import { expect, onTestFinished, test, vi } from 'vitest'

import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import { encodeRecoveryReply, encodeRecoveryRequest } from '../src/recovery.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { type MakeMLSPeerOptions, makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const DESKTOP = 'desktop'
const PHONE = 'phone'
const MANAGER = 'manager'
const REMOVER = 'remover'
const members = [DESKTOP, PHONE, MANAGER, REMOVER]
const managers = [`role:${MANAGER}=admin`, `role:${REMOVER}=admin`]
const REMOVAL = `removed:${PHONE}=yes`
const recoverySecret = new Uint8Array(32).fill(0x5d)
const commits = commitTopic(recoverySecret)

type JoinParams = {
  did: string
  replyDelayMs?: number
  misses?: boolean
  options?: MakeMLSPeerOptions
}

type World = {
  hub: FakeHub
  join: (params: JoinParams) => TestPeer
  replies: () => Array<string>
}

type CreateWorldParams = { creatorDID?: string; timeoutMs?: number; deadlineMs?: number }

function createWorld({
  creatorDID = DESKTOP,
  timeoutMs = 400,
  deadlineMs = 3000,
}: CreateWorldParams = {}): World {
  const hub = new FakeHub()
  return {
    hub,
    join: ({ did, replyDelayMs = 0, misses = false, options = {} }) => {
      const crypto = createFakeCrypto({ epoch: 1, localDID: did })
      if (misses) {
        crypto.openEntries = () => {
          throw new Error('the entries cannot be opened')
        }
      }
      const member = makeMLSPeer({
        hub,
        localDID: did,
        recoverySecret,
        options: {
          members,
          crypto,
          creatorDID,
          recovery: { timeoutMs, deadlineMs, getDelayMs: () => replyDelayMs },
          ...options,
        },
      })
      onTestFinished(() => member.peer.dispose())
      return member
    },
    replies: () =>
      hub.published.flatMap(({ senderDID, payload }) =>
        decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.recoveryReply ? [senderDID] : [],
      ),
  }
}

async function appoint(hub: FakeHub, peers: Array<TestPeer>): Promise<void> {
  await Promise.all(peers.map(({ peer }) => peer.resync()))
  await publishCommit({
    hub,
    senderDID: 'appointer',
    recoverySecret,
    epoch: 1,
    entries: managers,
  })
  await vi.waitFor(() => {
    for (const { mls } of peers) expect(mls.epoch()).toBe(2)
  })
}

const removePhone = (hub: FakeHub) =>
  publishCommit({
    hub,
    senderDID: REMOVER,
    recoverySecret,
    epoch: 2,
    entries: [REMOVAL],
    ledgerBefore: managers,
    removes: [PHONE],
  })

const knowsManagers: MakeMLSPeerOptions = { bodies: managers }

type JoinModifiedPhoneParams = { world: World; replyDelayMs?: number }

function joinModifiedPhone({ world, replyDelayMs }: JoinModifiedPhoneParams): TestPeer {
  world.hub.hideFrom(PHONE, '000000000002')
  return world.join({
    did: PHONE,
    replyDelayMs,
    options: { ...knowsManagers, creatorDID: undefined },
  })
}

test('the state of a manager wins over the earlier reply of a removed phone', async () => {
  const world = createWorld()
  const desktop = world.join({ did: DESKTOP, misses: true, options: knowsManagers })
  const phone = joinModifiedPhone({ world })
  const manager = world.join({ did: MANAGER, replyDelayMs: 60 })
  await appoint(world.hub, [desktop, phone, manager])
  await removePhone(world.hub)
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')
  expect(desktop.mls.leaves()).toContain(PHONE)
  await vi.waitFor(() => expect(manager.mls.leaves()).not.toContain(PHONE))

  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  expect(world.replies()).toEqual([PHONE, MANAGER])
  expect(desktop.mls.leaves().sort()).toEqual([DESKTOP, MANAGER, REMOVER])
  expect(desktop.mls.fold().get(`removed:${PHONE}`)).toBe('yes')
  expect(desktop.mls.epoch()).toBe(manager.mls.epoch())
  expect(await desktop.peer.catchUpCommits()).toBe('current')
})

test('a desktop stays stranded while only a removed phone answers', async () => {
  const world = createWorld({ timeoutMs: 60, deadlineMs: 250 })
  const events: Array<RecoveryEvent> = []
  const desktop = world.join({
    did: DESKTOP,
    misses: true,
    options: {
      ...knowsManagers,
      onRecovery: (event) => {
        events.push(event)
      },
    },
  })
  const phone = joinModifiedPhone({ world })
  await appoint(world.hub, [desktop, phone])
  await removePhone(world.hub)

  expect(await desktop.peer.recover()).toMatchObject({ advanced: false })
  expect(world.replies()).toContain(PHONE)
  await vi.waitFor(() =>
    expect(events).toContainEqual(expect.objectContaining({ phase: 'failed', reason: 'deadline' })),
  )
  expect(desktop.mls.epoch()).toBe(2)
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')

  await desktop.peer.dispose()
  const restarted = world.join({ did: DESKTOP, options: { restartOf: desktop } })
  expect(await restarted.peer.catchUpCommits()).toBe('stranded')
})

test('repeated replies of one device are tried only once per request', async () => {
  const world = createWorld()
  const desktop = world.join({ did: DESKTOP, misses: true, options: knowsManagers })
  const phone = joinModifiedPhone({ world })
  const manager = world.join({ did: MANAGER, replyDelayMs: 60 })
  await appoint(world.hub, [desktop, phone, manager])
  await removePhone(world.hub)
  const publish = world.hub.publish.bind(world.hub)
  world.hub.publish = async (params) => {
    const isReply = decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryReply
    if (params.senderDID === PHONE && isReply)
      await publish({ ...params, publishID: `${params.publishID}-again` })
    return await publish(params)
  }
  const applyRecovery = vi.spyOn(desktop.mls, 'applyRecovery')

  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  expect(world.replies()).toEqual([PHONE, PHONE, MANAGER])
  expect(applyRecovery).toHaveBeenCalledTimes(2)
})

test('a manager that skipped the same change does not answer', async () => {
  const world = createWorld({ timeoutMs: 60, deadlineMs: 250 })
  const desktop = world.join({ did: DESKTOP, misses: true, options: knowsManagers })
  const manager = world.join({ did: MANAGER, misses: true, options: knowsManagers })
  await appoint(world.hub, [desktop, manager])
  await removePhone(world.hub)
  expect(await manager.peer.catchUpCommits()).toBe('stranded')

  expect(await desktop.peer.recover()).toMatchObject({ advanced: false })
  expect(world.replies()).toEqual([])
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')
})

test('a manager that may have missed a change does not confirm', async () => {
  const world = createWorld({ timeoutMs: 100, deadlineMs: 500 })
  const desktop = world.join({ did: DESKTOP })
  const remover = world.join({ did: REMOVER })
  await appoint(world.hub, [desktop, remover])
  await publishCommit({ hub: world.hub, senderDID: PHONE, recoverySecret, epoch: 0 })
  await Promise.all([desktop, remover].map(({ peer }) => peer.catchUpCommits()))
  world.hub.trim(commits, '000000000002')

  const crypto = createFakeCrypto({ epoch: 2, localDID: MANAGER })
  const mls = createMemoryGroupMLS({
    creatorDID: DESKTOP,
    restore: { ...remover.mls.snapshot(), localDID: MANAGER },
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const manager = world.join({ did: MANAGER, options: { mls, crypto } })
  expect(await manager.peer.catchUpCommits()).toBe('stranded')
  vi.spyOn(remover.mls, 'sealRecoveryVerdict').mockRejectedValue(new Error('no verdict'))
  expect(await desktop.peer.recover()).toMatchObject({ advanced: false })
  expect(world.replies()).toEqual([REMOVER])
  expect(manager.mls.epoch()).toBe(3)
  expect(desktop.mls.epoch()).toBe(2)
})

test('only a trusted answer proves the state of a desktop that may have missed a change', async () => {
  const world = createWorld({ timeoutMs: 100, deadlineMs: 500 })
  const remover = world.join({ did: REMOVER })
  const phone = joinModifiedPhone({ world })
  await appoint(world.hub, [remover, phone])
  await publishCommit({ hub: world.hub, senderDID: PHONE, recoverySecret, epoch: 0 })
  await Promise.all([remover, phone].map(({ peer }) => peer.resync()))
  world.hub.trim(commits, '000000000002')

  const crypto = createFakeCrypto({ epoch: 2, localDID: DESKTOP })
  const mls = createMemoryGroupMLS({
    creatorDID: DESKTOP,
    restore: { ...remover.mls.snapshot(), localDID: DESKTOP },
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const desktop = world.join({ did: DESKTOP, options: { mls, crypto } })
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')

  const silenced = vi.spyOn(remover.mls, 'sealGroupInfo').mockRejectedValue(new Error('no answer'))
  expect(await desktop.peer.recover()).toMatchObject({ advanced: false })
  expect(world.replies()).toContain(PHONE)
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')

  silenced.mockRestore()
  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  expect(await desktop.peer.catchUpCommits()).toBe('current')
})

test('a member reads the log to its head before it answers', async () => {
  const world = createWorld()
  const desktop = world.join({ did: DESKTOP, misses: true, options: knowsManagers })
  const manager = world.join({ did: MANAGER })
  await appoint(world.hub, [desktop, manager])
  world.hub.hideFrom(MANAGER, '000000000002')
  const { sequenceID } = await removePhone(world.hub)
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')
  world.hub.revealTo(MANAGER, sequenceID)
  expect(manager.mls.leaves()).toContain(PHONE)

  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  expect(world.replies()).toEqual([MANAGER])
  expect(desktop.mls.leaves()).not.toContain(PHONE)
  expect(await desktop.peer.catchUpCommits()).toBe('current')
})

test('a phone that applied its own removal does not answer', async () => {
  const world = createWorld({ timeoutMs: 60, deadlineMs: 250 })
  const desktop = world.join({ did: DESKTOP, misses: true, options: knowsManagers })
  const phone = world.join({ did: PHONE })
  await appoint(world.hub, [desktop, phone])
  await removePhone(world.hub)
  await vi.waitFor(() => expect(phone.mls.leaves()).not.toContain(PHONE))

  expect(await desktop.peer.recover()).toMatchObject({ advanced: false })
  expect(world.replies()).toEqual([])
})

test('a manager leaves the answer to another manager that was faster', async () => {
  controlRecoveryClock()
  const world = createWorld()
  const desktop = world.join({ did: DESKTOP })
  const remover = world.join({ did: REMOVER })
  const manager = world.join({ did: MANAGER, replyDelayMs: 150 })
  await appoint(world.hub, [desktop, remover, manager])

  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  await vi.advanceTimersByTimeAsync(150)
  await manager.peer.resync()
  expect(world.replies()).toEqual([REMOVER])
})

test('a desktop without managers recovers from an ordinary phone', async () => {
  const world = createWorld()
  const desktop = world.join({ did: DESKTOP, misses: true })
  const phone = world.join({ did: PHONE })
  await Promise.all([desktop, phone].map(({ peer }) => peer.resync()))
  await publishCommit({
    hub: world.hub,
    senderDID: MANAGER,
    recoverySecret,
    epoch: 1,
    entries: ['note=1'],
  })
  expect(await desktop.peer.catchUpCommits()).toBe('stranded')

  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  expect(world.replies()).toContain(PHONE)
  expect(desktop.mls.fold().get('note')).toBe('1')
  expect(await desktop.peer.catchUpCommits()).toBe('current')
})

test('a group without the setting recovers from an ordinary member although it has an admin', async () => {
  const world = createWorld()
  const plain: MakeMLSPeerOptions = { ...knowsManagers, creatorDID: undefined }
  const desktop = world.join({ did: DESKTOP, misses: true, options: plain })
  const phone = world.join({ did: PHONE, options: plain })
  await appoint(world.hub, [desktop, phone])

  expect(await desktop.peer.recover()).toMatchObject({ advanced: true })
  expect(world.replies()).toContain(PHONE)
  expect(desktop.mls.epoch()).toBe(3)
})

test.each(['stranded', 'behind'] as const)(
  'asksEveryone checks a trusted manager that is %s before it answers',
  async (condition) => {
    controlRecoveryClock(-1)
    const world = createWorld()
    const desktop = world.join({ did: DESKTOP })
    const manager = world.join({
      did: MANAGER,
      misses: condition === 'stranded',
      options: knowsManagers,
    })
    await appoint(world.hub, [desktop, manager])
    if (condition === 'behind') world.hub.hideFrom(MANAGER, '000000000002')
    const { sequenceID } = await removePhone(world.hub)
    if (condition === 'behind') world.hub.revealTo(MANAGER, sequenceID)
    else expect(await manager.peer.catchUpCommits()).toBe('stranded')
    const sealedAt: Array<number> = []
    const seal = manager.mls.sealGroupInfo.bind(manager.mls)
    vi.spyOn(manager.mls, 'sealGroupInfo').mockImplementation(async (request) => {
      sealedAt.push(manager.mls.epoch())
      return seal(request)
    })
    const requestID = 'ask-all-managers'
    const topicID = rendezvousTopic(recoverySecret)
    await world.hub.publish({
      senderDID: REMOVER,
      topicID,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryReply,
        payload: encodeRecoveryReply({ requestID, groupInfo: new Uint8Array([0]) }),
      }),
    })
    const request = await desktop.mls.createRecoveryRequest({
      purpose: 'rejoin',
      requestID,
      asksEveryone: true,
    })
    await world.hub.publish({
      senderDID: DESKTOP,
      topicID,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryRequest,
        payload: encodeRecoveryRequest({ requestID, request }),
      }),
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(sealedAt).toEqual(condition === 'stranded' ? [] : [3])
    expect(world.replies().filter((did) => did === MANAGER)).toHaveLength(
      condition === 'stranded' ? 0 : 1,
    )
  },
)

test.each([false, true])(
  'a hanging reply callback holds the helper serial lane only with trusted responders: %s',
  async (trusted) => {
    controlRecoveryClock(-1)
    const world = createWorld()
    const desktop = world.join({ did: DESKTOP })
    const manager = world.join({ did: MANAGER, options: trusted ? {} : { creatorDID: undefined } })
    await appoint(world.hub, [desktop, manager])
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const seal = manager.mls.sealGroupInfo.bind(manager.mls)
    vi.spyOn(manager.mls, 'sealGroupInfo').mockImplementation(async (request) => {
      entered.resolve()
      await resume.promise
      return seal(request)
    })
    const requestID = 'hanging-helper'
    const request = await desktop.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
    await world.hub.publish({
      senderDID: DESKTOP,
      topicID: rendezvousTopic(recoverySecret),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryRequest,
        payload: encodeRecoveryRequest({ requestID, request }),
      }),
    })
    await vi.advanceTimersByTimeAsync(1)
    await entered.promise
    let caughtUp = false
    const catchingUp = manager.peer.catchUpCommits().then((result) => {
      caughtUp = true
      return result
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(caughtUp).toBe(!trusted)
    resume.resolve()
    expect(await catchingUp).toBe('current')
  },
)

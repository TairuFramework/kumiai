import type { SignedEvent } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot, deriveRecoverySecret } from '@kumiai/mls-rpc'
import { commitTopic, LogClosedError, protocolTopic, type RecoveryEvent } from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import {
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  createEntryBodies,
  createFoundingGroup,
  encodeJournal,
  joinFromWelcome,
  type Member,
  makeMember,
  mintInvite,
  restoreMemberHandle,
} from './app-lane-e2e.js'
import { fixtureOptions, fixtureRecoveryBinding } from './fixtures/capability-tokens.js'
import { deviceIdentity } from './fixtures/device.js'
import { createGapHub } from './gap-hub.js'

const members: Array<Member> = []
afterEach(async () => {
  await Promise.all(
    members.splice(0).map(async (member) => {
      await member.peer.dispose()
      await member.peer.drained()
    }),
  )
  vi.restoreAllMocks()
})

const lifecycle = (await import('./fixtures/lifecycle.js')) as {
  inception: SignedEvent
  timedBinding(params: {
    identity: MultiKeyIdentity
    iat: number
    exp: number
  }): Promise<ControllerBinding>
}

async function setup(
  options: {
    lifecycle?: boolean
    recoveryBinding?: () => Promise<ControllerBinding | null>
    isLogClosed?: (epoch: bigint) => boolean
    events?: Array<RecoveryEvent>
  } = {},
) {
  const hub = createGapHub()
  const bodies = createEntryBodies()
  const aliceID = await deviceIdentity()
  const bobID = await deviceIdentity()
  const aliceSlot = createLedgerEntrySlot()
  const bobSlot = createLedgerEntrySlot()
  for (const slot of [aliceSlot, bobSlot])
    slot.install(async (ids) =>
      ids.map((id) => {
        const token = bodies.get(id)
        if (token == null) throw new Error('Unknown entry')
        return token
      }),
    )
  const group = options.lifecycle
    ? (
        await createGroup(
          fixtureOptions({
            now: Date.now,
            identity: aliceID,
            groupID: 'delivery-integration',
            controllerLog: { chain: [lifecycle.inception], events: [] },
            controller: await lifecycle.timedBinding({ identity: aliceID, iat: 100, exp: 500 }),
          }),
        )
      ).group
    : await createFoundingGroup({
        creator: aliceID,
        groupID: 'delivery-integration',
        entrySlot: aliceSlot,
      })
  const material = options.lifecycle
    ? {
        invite: (await createInvite({ group, identity: aliceID, recipientDID: bobID.id })).invite,
        bundle: await createKeyPackageBundle(
          fixtureOptions({
            now: Date.now,
            identity: bobID,
            controller: await lifecycle.timedBinding({ identity: bobID, iat: 100, exp: 200 }),
          }),
        ),
      }
    : await mintInvite({ admin: group, adminIdentity: aliceID, invitee: bobID, bodies })
  bodies.publish(material.invite)
  const added = await commitInvite({
    identity: aliceID,
    now: Date.now,
    group,
    keyPackage: material.bundle.publicPackage,
    invite: material.invite,
  })
  const joined = await joinFromWelcome({
    identity: bobID,
    invite: material.invite,
    welcome: added.welcomeMessage,
    bundle: material.bundle,
    entrySlot: bobSlot,
  })
  const received: Array<unknown> = []
  const isLogClosed = options.isLogClosed
  const alice: Member = makeMember({
    isLogClosed: isLogClosed && (() => isLogClosed(alice.handle().epoch)),
    hub,
    identity: aliceID,
    group: added.newGroup,
    entrySlot: aliceSlot,
    handlers: { 'chat/posted': (ctx: { data: unknown }) => received.push(ctx.data) },
  })
  const bob: Member = makeMember({
    isLogClosed: isLogClosed && (() => isLogClosed(bob.handle().epoch)),
    hub,
    identity: bobID,
    group: joined,
    entrySlot: bobSlot,
    recoveryBinding: fixtureRecoveryBinding(options.recoveryBinding),
    onRecovery: (event) => {
      options.events?.push(event)
    },
  })
  members.push(alice, bob)
  await Promise.all([alice.peer.resync(), bob.peer.resync()])
  return { hub, alice, bob, received, bodies }
}

test('real MLS delivers accepted plaintext after a commit overtakes publication', async () => {
  const { hub, alice, bob, received } = await setup()
  const secret = await deriveRecoverySecret(alice.handle())
  const topic = commitTopic(secret)
  const publish = hub.log.publish.bind(hub.log)
  let injected = false
  vi.spyOn(hub.log, 'publish').mockImplementation(async (params) => {
    if (
      params.senderDID === bob.identity.id &&
      params.topicID !== topic &&
      params.retain === 'log' &&
      !injected
    ) {
      injected = true
      await alice.peer.commit({
        build: buildLedgerCommit({
          member: alice,
          identity: alice.identity,
          subject: bob.identity.id,
          value: 'member',
        }),
      })
    }
    return publish(params)
  })
  const plaintext = { text: 'survives the epoch race' }
  await bob.peer.protocol('chat').dispatch('chat/posted', { data: plaintext })
  await vi.waitFor(() => expect(received).toEqual([plaintext]), { timeout: 3000 })
  await vi.waitFor(async () => expect(await bob.appOutbox.list()).toEqual([]), { timeout: 3000 })
  const anchor = alice.anchorStore.stored()
  if (anchor == null) throw new Error('Missing anchor')
  const publications = hub.log.published.filter(
    (m) => m.senderDID === bob.identity.id && m.topicID !== topic,
  )
  expect(publications).toHaveLength(2)
  expect(publications.at(-1)?.topicID).toBe(
    protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' }),
  )
  expect(bob.handle().epoch).toBe(alice.handle().epoch)
})

test.each([
  { expired: false, fresh: false },
  { expired: true, fresh: false },
  { expired: false, fresh: true },
  { expired: true, fresh: true },
])(
  'real lifecycle recovery delivers with expired binding $expired and fresh cursor $fresh',
  async ({ expired, fresh }) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(150_000)
    const events: Array<RecoveryEvent> = []
    let replacement: ControllerBinding | null = null
    const host = vi.fn(async () => replacement)
    const initial = await setup({
      lifecycle: true,
      recoveryBinding: host,
      events,
    })
    const { hub, alice, received } = initial
    let bob = initial.bob
    const topic = commitTopic(await deriveRecoverySecret(alice.handle()))
    const commit = (value: string) =>
      alice.peer.commit({
        build: async () => {
          const token = await signLedgerEntry({
            identity: alice.identity,
            entry: {
              groupID: alice.handle().groupID,
              type: 'note',
              subject: alice.identity.id,
              value,
            },
          })
          const result = await commitLedgerEntries({
            identity: alice.identity,
            group: alice.handle(),
            tokens: [token],
          })
          return {
            commit: result.commitMessage,
            tokens: [],
            bodies: [token],
            kind: 'ledger',
            journal: encodeJournal(result.newGroup),
            hubWitness: null,
            onDiscarded: () => {},
            onAccepted: () => alice.adopt(result.newGroup),
          }
        },
      })
    await commit('floor')
    await vi.waitFor(() => expect(bob.handle().epoch).toBe(alice.handle().epoch))
    hub.log.unsubscribe?.({ subscriberDID: bob.identity.id, topicID: topic })
    await commit('gap')
    hub.log.trim(topic, '999999999999')
    if (fresh) {
      if (expired) now.mockReturnValue(250_000)
      await bob.peer.dispose()
      await bob.peer.drained()
      bob = makeMember({
        hub,
        identity: bob.identity,
        group: bob.handle(),
        entrySlot: bob.entrySlot,
        recoveryBinding: fixtureRecoveryBinding(host),
        onRecovery: (event) => {
          events.push(event)
        },
        restartOf: bob,
      })
      members.push(bob)
      await bob.peer.resync()
      await vi.waitFor(() => expect(events.some((event) => event.phase === 'started')).toBe(true))
    } else {
      hub.log.subscribe({ subscriberDID: bob.identity.id, topicID: topic })
      if (expired) now.mockReturnValue(250_000)
    }
    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'bound recovery' } })
    if (expired) {
      await vi.waitFor(
        () =>
          expect(
            events.some((event) => event.phase === 'failed' && event.reason === 'renewal-required'),
          ).toBe(true),
        { timeout: 2500 },
      )
      expect(received).toEqual([])
      expect(await bob.appOutbox.list()).toHaveLength(1)
      const starts = events.filter((event) => event.phase === 'started').length
      await new Promise((resolve) => setTimeout(resolve, 1100))
      expect(events.filter((event) => event.phase === 'started')).toHaveLength(starts)
      replacement = await lifecycle.timedBinding({ identity: bob.identity, iat: 250, exp: 400 })
      await bob.peer.recover()
    }
    await vi.waitFor(() => expect(received).toEqual([{ text: 'bound recovery' }]), {
      timeout: 3000,
    })
    await vi.waitFor(async () => expect(await bob.appOutbox.list()).toEqual([]))
    expect(bob.handle().epoch).toBe(alice.handle().epoch)
    expect(events.some((event) => event.phase === 'succeeded')).toBe(true)
    if (!expired) expect(host).not.toHaveBeenCalled()
  },
)

test('real MLS holds removed senders and clears their accepted plaintext', async () => {
  const { hub, alice, bob, received } = await setup()
  const secret = await deriveRecoverySecret(alice.handle())
  const topic = commitTopic(secret)
  hub.log.unsubscribe?.({ subscriberDID: bob.identity.id, topicID: topic })
  await alice.peer.commit({ build: buildRemoveCommit(alice, bob.identity.id) })
  hub.log.subscribe({ subscriberDID: bob.identity.id, topicID: topic })
  await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
  await vi.waitFor(async () => expect(await bob.appOutbox.list()).toEqual([]), { timeout: 1500 })
  expect(received).toEqual([])
  expect(
    hub.log.published.filter((m) => m.senderDID === bob.identity.id && m.topicID !== topic),
  ).toEqual([])
})

test('two real members stop at the closing commit and keep the messages before it', async () => {
  let closingEpoch: bigint | null = null
  const isLogClosed = (epoch: bigint) => closingEpoch != null && epoch >= closingEpoch
  const initial = await setup({ isLogClosed })
  const { hub, alice, received } = initial
  const ledgerCommit = (member: Member, value: string) =>
    member.peer.commit({
      build: buildLedgerCommit({
        member,
        identity: alice.identity,
        subject: initial.bob.identity.id,
        value,
      }),
    })
  await initial.bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'from bob' } })
  await vi.waitFor(() => expect(received).toEqual([{ text: 'from bob' }]), { timeout: 3000 })
  await vi.waitFor(async () => expect(await initial.bob.appOutbox.list()).toEqual([]), {
    timeout: 3000,
  })
  await initial.bob.peer.dispose()
  await initial.bob.peer.drained()

  await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'from alice' } })
  await vi.waitFor(async () => expect(await alice.appOutbox.list()).toEqual([]), { timeout: 3000 })
  closingEpoch = alice.handle().epoch + 1n
  await expect(ledgerCommit(alice, 'admin')).resolves.toEqual({})
  expect(alice.handle().epoch).toBe(closingEpoch)
  await expect(ledgerCommit(alice, 'member')).rejects.toBeInstanceOf(LogClosedError)
  await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'held' } })

  const ahead = makeMember({
    hub,
    identity: alice.identity,
    group: await restoreMemberHandle(alice, alice.entrySlot),
    entrySlot: alice.entrySlot,
  })
  members.push(ahead)
  await ledgerCommit(ahead, 'member')
  expect(ahead.handle().epoch).toBe(closingEpoch + 1n)

  const handled: Array<{ data: unknown; senderDID: unknown }> = []
  const bob: Member = makeMember({
    isLogClosed: () => isLogClosed(bob.handle().epoch),
    hub,
    identity: initial.bob.identity,
    group: initial.bob.handle(),
    entrySlot: initial.bob.entrySlot,
    restartOf: initial.bob,
    handlers: {
      'chat/posted': (ctx: { data: unknown; message: { payload: { iss?: string } } }) =>
        handled.push({ data: ctx.data, senderDID: ctx.message.payload.iss }),
    },
  })
  members.push(bob)
  await bob.peer.resync()
  await expect(bob.peer.leaveLog({ read: true })).resolves.toEqual({})
  await expect(alice.peer.leaveLog({ read: true })).resolves.toEqual({})
  expect(bob.handle().epoch).toBe(closingEpoch)
  expect(alice.handle().epoch).toBe(closingEpoch)
  expect(handled).toEqual([{ data: { text: 'from alice' }, senderDID: alice.identity.id }])
  expect(received).toEqual([{ text: 'from bob' }])
  expect(await alice.appOutbox.list()).toHaveLength(1)
  expect(await bob.appOutbox.list()).toEqual([])
})

test('an ordinary closing commit that changes the roster delivers the messages before it', async () => {
  let closingEpoch: bigint | null = null
  const isLogClosed = (epoch: bigint) => closingEpoch != null && epoch >= closingEpoch
  const { hub, alice, bob: before, received, bodies } = await setup({ isLogClosed })
  await before.peer.dispose()
  await before.peer.drained()
  await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'before' } })
  await vi.waitFor(async () => expect(await alice.appOutbox.list()).toEqual([]), { timeout: 3000 })

  const material = await mintInvite({
    admin: alice.handle(),
    adminIdentity: alice.identity,
    invitee: await deviceIdentity(),
    bodies,
  })
  closingEpoch = alice.handle().epoch + 1n
  await alice.peer.commit({
    build: buildInviteCommit({ member: alice, material, deliverWelcome: () => {} }),
  })
  await expect(alice.peer.leaveLog({ read: false })).resolves.toEqual({})

  const handled: Array<unknown> = []
  const bob: Member = makeMember({
    isLogClosed: () => isLogClosed(bob.handle().epoch),
    hub,
    identity: before.identity,
    group: before.handle(),
    entrySlot: before.entrySlot,
    restartOf: before,
    handlers: { 'chat/posted': (ctx: { data: unknown }) => handled.push(ctx.data) },
  })
  members.push(bob)
  await expect(bob.peer.leaveLog({ read: false })).resolves.toEqual({})
  expect(handled).toEqual([{ text: 'before' }])
  expect(received).toEqual([])
  expect(bob.handle().epoch).toBe(closingEpoch)
  expect(alice.handle().epoch).toBe(closingEpoch)
  expect(bob.anchorStore.stored()?.epoch).toBe(Number(closingEpoch))
})

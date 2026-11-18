import { type OwnIdentity, randomIdentity } from '@kokuin/token'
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
import { commitTopic, digestAppliedCommit, protocolTopic, type RecoveryEvent } from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import {
  buildLedgerCommit,
  buildRemoveCommit,
  createEntryBodies,
  createFoundingGroup,
  customOperation,
  encodeJournal,
  joinFromWelcome,
  type Member,
  makeMember,
  mintInvite,
} from './app-lane-e2e.js'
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

const lifecycle = (await import(
  new URL('../../../packages/mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
)) as {
  inception: ControllerBinding['prefix'][number]
  timedBinding(params: {
    identity: OwnIdentity
    iat: number
    exp: number
  }): Promise<ControllerBinding>
}

async function setup(
  options: {
    lifecycle?: boolean
    recoveryBinding?: () => Promise<ControllerBinding | null>
    events?: Array<RecoveryEvent>
  } = {},
) {
  const hub = createGapHub()
  const bodies = createEntryBodies()
  const aliceID = randomIdentity()
  const bobID = randomIdentity()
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
        await createGroup({
          identity: aliceID,
          groupID: 'delivery-integration',
          controllerLog: { chain: [lifecycle.inception], events: [] },
          controller: await lifecycle.timedBinding({ identity: aliceID, iat: 100, exp: 500 }),
        })
      ).group
    : await createFoundingGroup(aliceID, 'delivery-integration', aliceSlot)
  const material = options.lifecycle
    ? {
        invite: (await createInvite({ group, identity: aliceID, recipientDID: bobID.id })).invite,
        bundle: await createKeyPackageBundle({
          identity: bobID,
          controller: await lifecycle.timedBinding({ identity: bobID, iat: 100, exp: 200 }),
        }),
      }
    : await mintInvite({ admin: group, adminIdentity: aliceID, invitee: bobID, bodies })
  bodies.publish(material.invite)
  const added = await commitInvite({
    group,
    keyPackage: material.bundle.publicPackage,
    invite: material.invite,
  })
  const joined = await joinFromWelcome({
    identity: bobID,
    invite: material.invite,
    welcome: added.welcomeMessage,
    bundle: material.bundle,
    ratchetTree: added.newGroup.state.ratchetTree,
    entrySlot: bobSlot,
  })
  const received: Array<unknown> = []
  const alice = makeMember({
    hub,
    identity: aliceID,
    group: added.newGroup,
    entrySlot: aliceSlot,
    handlers: { 'chat/posted': (ctx: { data: unknown }) => received.push(ctx.data) },
  })
  const bob = makeMember({
    hub,
    identity: bobID,
    group: joined,
    entrySlot: bobSlot,
    recoveryBinding: options.recoveryBinding,
    onRecovery: (event) => {
      options.events?.push(event)
    },
  })
  members.push(alice, bob)
  await Promise.all([alice.peer.resync(), bob.peer.resync()])
  return { hub, alice, bob, received }
}

test('real MLS delivers accepted plaintext after a commit overtakes publication', {
  timeout: 180_000,
}, async () => {
  const { hub, alice, bob, received } = await setup()
  const secret = await deriveRecoverySecret(alice.handle())
  const topic = commitTopic(secret)
  const opened: Array<{ bytes: Uint8Array; handleEpoch: number }> = []
  const unwrap = alice.crypto.unwrap.bind(alice.crypto)
  vi.spyOn(alice.crypto, 'unwrap').mockImplementation(async ({ bytes, ...options }) => {
    const handleEpoch = Number(alice.handle().epoch)
    const result = await unwrap({ bytes, ...options })
    opened.push({ bytes, handleEpoch })
    return result
  })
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
      await alice.peer.commit(buildLedgerCommit(alice, alice.identity, bob.identity.id, 'member'))
    }
    return publish(params)
  })
  const plaintext = { text: 'survives the epoch race' }
  await bob.peer.protocol('chat').dispatch('chat/posted', { data: plaintext })
  await vi.waitFor(async () => expect(await bob.appOutbox.list()).toEqual([]), { timeout: 3000 })
  await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 3000 })
  const anchor = alice.anchorStore.stored()
  if (anchor == null) throw new Error('Missing anchor')
  const publications = hub.log.published.filter(
    (m) => m.senderDID === bob.identity.id && m.topicID !== topic,
  )
  expect(publications).toHaveLength(2)
  expect(publications.map((m) => bob.crypto.frameEpoch(m.payload))).toEqual([1, 2])
  expect(publications.map((m) => m.logPosition)).toEqual(['000000000002', '000000000003'])
  expect(publications[0]?.payload).not.toEqual(publications[1]?.payload)
  expect(opened).toEqual(publications.map((m) => ({ bytes: m.payload, handleEpoch: 2 })))
  // Retained originals and their reseals are distinct occurrences of the same plaintext.
  expect(received).toEqual([plaintext, plaintext])
  expect(publications.at(-1)?.topicID).toBe(
    protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' }),
  )
  expect(bob.handle().epoch).toBe(alice.handle().epoch)
  await alice.peer.retryAppDelivery()
  await alice.peer.replay()
  expect(received).toEqual([plaintext, plaintext])
  expect(opened).toEqual(publications.map((m) => ({ bytes: m.payload, handleEpoch: 2 })))
  for (const topicID of new Set(publications.map((m) => m.topicID))) {
    // Handler delivery precedes the durable cursor write.
    await vi.waitFor(
      async () =>
        expect(await alice.appCursorStore.stored(topicID)).toBe(await hub.log.head(topicID)),
      { timeout: 30_000 },
    )
  }
})

test.each([
  { expired: false, fresh: false },
  { expired: true, fresh: false },
  { expired: false, fresh: true },
  { expired: true, fresh: true },
])(
  'real lifecycle recovery delivers with expired binding $expired and fresh cursor $fresh',
  { timeout: 180_000 },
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
      alice.peer.commit(
        customOperation(alice, async (_op, supplied) => {
          const token = await signLedgerEntry({
            identity: alice.identity,
            entry: {
              groupID: alice.handle().groupID,
              type: 'note',
              subject: alice.identity.id,
              value,
            },
          })
          const result = await commitLedgerEntries({ group: supplied, tokens: [token] })
          return {
            commit: result.commitMessage,
            bodies: [token],
            welcome: null,
            epoch: Number(alice.handle().epoch),
            authenticatorBefore: alice.handle().state.keySchedule.epochAuthenticator.slice(),
            incarnation: 1,
            digest: digestAppliedCommit(result.commitMessage),
            journal: encodeJournal(result.newGroup),
          }
        }),
      )
    await commit('floor')
    await vi.waitFor(() => expect(bob.handle().epoch).toBe(alice.handle().epoch), {
      timeout: 30_000,
    })
    hub.log.unsubscribe?.({ subscriberDID: bob.identity.id, topicID: topic })
    await commit('gap')
    hub.log.trim(topic, '999999999999')
    if (fresh) {
      // The durable cursor survives the restart, so the restarted peer sees the trimmed gap at
      // startup and recovers without waiting for a dispatch.
      if (expired) now.mockReturnValue(250_000)
      await bob.peer.dispose()
      await bob.peer.drained()
      bob = makeMember({
        hub,
        identity: bob.identity,
        group: bob.handle(),
        entrySlot: bob.entrySlot,
        recoveryBinding: host,
        onRecovery: (event) => {
          events.push(event)
        },
        restartOf: bob,
      })
      members.push(bob)
      await bob.peer.resync()
      await vi.waitFor(() => expect(events.some((event) => event.phase === 'started')).toBe(true), {
        timeout: 30_000,
      })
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
        { timeout: 30_000 },
      )
      expect(received).toEqual([])
      expect(await bob.appOutbox.list()).toHaveLength(1)
      const starts = events.filter((event) => event.phase === 'started').length
      await bob.peer.retryAppDelivery()
      await bob.peer.replay()
      expect(events.filter((event) => event.phase === 'started')).toHaveLength(starts)
      replacement = await lifecycle.timedBinding({ identity: bob.identity, iat: 250, exp: 400 })
      await bob.peer.recover()
    }
    await vi.waitFor(() => expect(received).toEqual([{ text: 'bound recovery' }]), {
      timeout: 30_000,
    })
    await vi.waitFor(async () => expect(await bob.appOutbox.list()).toEqual([]), {
      timeout: 30_000,
    })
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
  await alice.peer.commit(buildRemoveCommit(alice, bob.identity.id))
  hub.log.subscribe({ subscriberDID: bob.identity.id, topicID: topic })
  await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
  await vi.waitFor(async () => expect(await bob.appOutbox.list()).toEqual([]), { timeout: 1500 })
  expect(received).toEqual([])
  expect(
    hub.log.published.filter((m) => m.senderDID === bob.identity.id && m.topicID !== topic),
  ).toEqual([])
})

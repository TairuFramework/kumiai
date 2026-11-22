import { createHash } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { OwnIdentity } from '@kokuin/token'
import { NotSubscribedError } from '@kumiai/hub-protocol'
import { decodeClientState } from '@kumiai/mls'
import { judgeWelcomeAdmission } from '@kumiai/mls-hub'
import * as mlsRPC from '@kumiai/mls-rpc'
import {
  createMemoryDevicePersistence,
  createMemoryPackageStores,
  createMemoryTransaction,
} from '@kumiai/mls-rpc/testing'
import {
  type ControlStore,
  type Outcome,
  recoveryUnavailableEventID,
  SendNotAdmissibleError,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { expect, onTestFinished, test, vi } from 'vitest'

import { createDeterministicAtRestCodec } from '../../../packages/mls-rpc/test/fixtures/at-rest.js'
import { startHttpHub } from './fixtures/http-hub.js'
import { createHttpMember, type HttpMember } from './fixtures/http-member.js'

vi.mock('@kumiai/mls-rpc', async (importOriginal) => {
  const original = await importOriginal<typeof mlsRPC>()
  return {
    ...original,
    createRegistryPeer: vi.fn(original.createRegistryPeer),
    createControlBuildPort: vi.fn(original.createControlBuildPort),
    createControlAdoptionPort: vi.fn(original.createControlAdoptionPort),
  }
})

const groupID = 'http-smoke'
const atRest = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(13) })

async function waitFor(name: string, check: () => void | Promise<void>, timeout = 20_000) {
  try {
    await vi.waitFor(check, { timeout })
  } catch (cause) {
    throw new Error(`Timed out waiting for ${name}`, { cause })
  }
}

function inspect(member: HttpMember, name: string) {
  return createMemoryDevicePersistence({
    db: createMemoryTransaction({ rows: member.rows() }),
    atRest,
    providerID: name,
    ownerDID: member.identity.id,
  })
}

async function setup(
  params: Parameters<typeof startHttpHub>[0] = {},
  joinerOptions: Pick<Parameters<typeof createHttpMember>[0], 'beforePosted' | 'atRest'> = {},
) {
  const hub = await startHttpHub(params)
  const members: Array<HttpMember> = []
  onTestFinished(async () => {
    await Promise.all(members.map((member) => member.dispose()))
    await hub.dispose()
  })
  async function member(
    name: string,
    identity?: OwnIdentity,
    rows?: ReturnType<HttpMember['rows']>,
    options: Pick<Parameters<typeof createHttpMember>[0], 'beforePosted' | 'atRest'> = {},
  ) {
    const created = await createHttpMember({ hub, name, identity, atRest, rows, ...options })
    members.push(created)
    return created
  }
  const inviter = await member('inviter')
  const joiner = await member('joiner', undefined, undefined, joinerOptions)
  await inviter.createGroup(groupID)
  return { hub, inviter, joiner, member }
}

async function sendHello(inviter: HttpMember, joiner: HttpMember) {
  const epoch = (await inviter.registry.access(groupID)).epoch()
  expect((await joiner.registry.access(groupID)).epoch()).toBe(epoch)
  await joiner.start(groupID)
  await inviter.send(groupID, 'hello', 'hello-1')
  await waitFor('hello delivery and certified publication finalisation', async () => {
    expect(joiner.received(groupID)).toEqual([
      { id: 'hello-1', text: 'hello', epoch, incarnation: 1, senderDID: inviter.identity.id },
    ])
    expect(await inviter.outboxEvents(groupID)).toEqual([
      { kind: 'accepted' },
      { kind: 'published', topicID: expect.any(String) },
    ])
    expect(await inviter.outboxEntries(groupID)).toEqual([])
  })
  const published = (await inviter.outboxEvents(groupID)).find(
    (event) => event.kind === 'published',
  )
  if (published?.topicID == null) throw new Error('Missing sealed publication topic')
  return published.topicID
}

test('invite, join and durable send over HTTP', async () => {
  const { hub, inviter, joiner } = await setup()
  const ordinaryBefore = createMemoryPackageStores({
    device: inspect(joiner, 'joiner'),
    sourceID: 'ordinary',
  }).ordinary
  const packages = await ordinaryBefore.list(joiner.identity.id)
  expect(packages).toHaveLength(1)
  const ref = packages[0]?.ref
  if (ref == null) throw new Error('Missing ordinary package')
  await inviter.invite(groupID, joiner)
  const [admission] = await Promise.allSettled([joiner.acceptWelcomes()])
  const device = inspect(joiner, 'joiner')
  const ordinary = createMemoryPackageStores({ device, sourceID: 'ordinary' }).ordinary
  expect(
    await ordinary.receipt(ref),
    'ordinary Welcome package has a committed burn receipt',
  ).toEqual({ groupID })
  expect((await ordinary.list(joiner.identity.id)).map((record) => record.ref)).not.toContain(ref)
  expect(admission).toEqual({ status: 'fulfilled', value: [{ groupID, incarnation: 1 }] })
  const topicID = await sendHello(inviter, joiner)

  const outbox = inspect(inviter, 'inviter').groups.ports({ groupID, incarnation: 1 }).outbox
  const accepted = (await outbox.events()).find((event) => event.kind === 'accepted')
  if (accepted == null) throw new Error('Missing acceptance event')
  expect(
    await outbox.loadSettlement(accepted.entry.seq),
    'finalisation co-deletes the obligation',
  ).toBeNull()
  const published = (await outbox.events()).find((event) => event.kind === 'published')
  if (published?.kind !== 'published') throw new Error('Missing publication event')
  expect(published.entry.lastAttempt?.topicID, 'publication retains the sealed attempt topic').toBe(
    topicID,
  )
  expect(published.occurrence.topicID).toBe(topicID)
  const connection = hub.connect(inviter.identity)
  await connection.subscribe({ subscriberDID: inviter.identity.id, topicID })
  const fetched = await connection.fetchTopic({ subscriberDID: inviter.identity.id, topicID })
  expect(fetched.messages).toHaveLength(1)
  expect(fetched.messages[0]).toMatchObject({
    topicID,
    senderDID: inviter.identity.id,
    sequenceID: published.occurrence.position,
  })
})

test('certified publication is not republished after restart', async () => {
  const { hub, inviter, joiner, member } = await setup()
  await inviter.invite(groupID, joiner)
  expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
  const topicID = await sendHello(inviter, joiner)
  await inviter.dispose()
  const rows = inviter.rows()
  const restarted = await member('inviter', inviter.identity, rows)
  const peer = await restarted.start(groupID)
  expect(peer.status()).toEqual({ kind: 'running' })
  expect(peer.installedKey()).toEqual({ groupID, incarnation: 1 })
  const active = peer.peer()
  if (active == null) throw new Error('Reconstructed peer unavailable')
  await active.retryAppDelivery()
  expect(await restarted.outboxEntries(groupID)).toEqual([])
  expect(await restarted.outboxEvents(groupID)).toEqual(await inviter.outboxEvents(groupID))
  await restarted.dispose()
  const connection = hub.connect(restarted.identity)
  await connection.subscribe({ subscriberDID: restarted.identity.id, topicID })
  const fetched = await connection.fetchTopic({ subscriberDID: restarted.identity.id, topicID })
  expect(fetched.messages, 'a certified occurrence is not published twice').toHaveLength(1)
  expect(joiner.received(groupID)).toHaveLength(1)
})

test('rate-limited pulls degrade to non-delivery', async () => {
  const fetch = globalThis.fetch.bind(globalThis)
  const limited: Array<string> = []
  const pulls: Array<{ issuer?: string; status: number; at: number }> = []
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const response = await fetch(input, options)
    if (typeof options?.body === 'string') {
      const message: { payload: { prc?: string; iss?: string } } = JSON.parse(options.body)
      if (response.status === 429 && message.payload.prc != null) limited.push(message.payload.prc)
      if (message.payload.prc === 'hub/v1/topic/fetch')
        pulls.push({ issuer: message.payload.iss, status: response.status, at: Date.now() })
    }
    return response
  })
  onTestFinished(() => requests.mockRestore())
  const windowMs = 2000
  const { inviter, joiner } = await setup({ rateLimit: { windowMs, limit: 20 } })
  await inviter.invite(groupID, joiner)
  expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
  const members = await Promise.all(
    [inviter, joiner].map(async (member) => ({ member, owner: await member.start(groupID) })),
  )
  const holds: Array<unknown> = []
  const conditions: Array<unknown> = []
  const failedPeers: Array<unknown> = []
  const failedEvents: Array<unknown> = []
  async function observeHealth() {
    for (const { member, owner } of members) {
      const { hold, condition } = await member.safety.status({ groupID, incarnation: 1 })
      const status = owner.status()
      const failed = (await member.outboxEvents(groupID)).filter((event) => event.kind === 'failed')
      if (hold !== null) holds.push({ memberDID: member.identity.id, hold })
      if (condition !== null) conditions.push({ memberDID: member.identity.id, condition })
      if (status.kind === 'failed') failedPeers.push({ memberDID: member.identity.id, status })
      failedEvents.push(...failed)
    }
    return (
      holds.length === 0 &&
      conditions.length === 0 &&
      failedPeers.length === 0 &&
      failedEvents.length === 0
    )
  }
  const messages = Array.from({ length: 10 }, (_, index) => ({
    id: `rate-limited-${index}`,
    text: `burst message ${index}`,
  }))
  limited.length = 0
  try {
    await Promise.all(messages.map(({ id, text }) => inviter.send(groupID, text, id)))
    await waitFor('a real HTTP 429 on a peer pull', async () => {
      await observeHealth()
      expect(limited).toContain('hub/v1/topic/fetch')
    })
    expect(limited.length, 'the real HTTP transport observed rate limiting').toBeGreaterThan(0)
    await waitFor(
      'all ten durable publications certified after rate limiting',
      async () => {
        if (!(await observeHealth())) return
        expect(await inviter.outboxEntries(groupID)).toEqual([])
        expect(
          (await inviter.outboxEvents(groupID)).filter((event) => event.kind === 'published'),
        ).toHaveLength(10)
      },
      // Rate-limit retries back off independently; the test's timeout sits above this ceiling.
      90_000,
    )
    const receiver = (await joiner.start(groupID)).peer()
    if (receiver == null) throw new Error('Missing rate-limited receiver')
    // Pull recovery also works when a rate-limited push channel needs host reconnection.
    // Members share one per-IP window, so the host's retry can itself be limited; the host
    // retries once the window that rejected the receiver's latest pull has elapsed.
    const receiverPulls = () => pulls.filter((pull) => pull.issuer === joiner.identity.id)
    let attemptStart = receiverPulls().length
    await receiver.retryAppDelivery()
    await waitFor('all ten semantic messages delivered after the rate window', async () => {
      if (!(await observeHealth())) return
      const received = joiner.received(groupID)
      const latest = receiverPulls().slice(attemptStart).at(-1)
      if (
        received.length < messages.length &&
        latest?.status === 429 &&
        Date.now() - latest.at >= windowMs
      ) {
        attemptStart = receiverPulls().length
        await receiver.retryAppDelivery()
      }
      for (const { id, text } of messages) {
        const matching = received.filter((message) => message.id === id)
        expect(matching, `semantic message ${id} is received exactly once`).toHaveLength(1)
        expect(matching[0]).toMatchObject({ id, text })
      }
      expect(received).toHaveLength(10)
    })
  } finally {
    await observeHealth()
    expect(holds, 'HTTP 429s never create a safety hold').toEqual([])
    expect(conditions, 'HTTP 429s never create a safety condition').toEqual([])
    expect(failedPeers, 'HTTP 429s never fail a registry peer').toEqual([])
    expect(failedEvents, 'HTTP 429s never create a failed outbox event').toEqual([])
  }
  // Above the 90 s certification, 20 s rate-window and 20 s delivery ceilings plus setup, so each
  // fails by name.
}, 180_000)

async function joinedSetup() {
  const context = await setup()
  await context.inviter.invite(groupID, context.joiner)
  expect(await context.joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
  return context
}

async function epochs(members: Array<HttpMember>) {
  return Promise.all(members.map(async (member) => (await member.registry.access(groupID)).epoch()))
}

test('directed tunnel survives sequential rotation over HTTP', async () => {
  const { inviter, joiner } = await joinedSetup()
  const owners = await Promise.all([inviter.start(groupID), joiner.start(groupID)])
  expect(owners.map((owner) => owner.status())).toEqual([{ kind: 'running' }, { kind: 'running' }])
  const tunnel = await inviter.tunnel(groupID, joiner)
  onTestFinished(() => tunnel.dispose())
  expect(await tunnel.client.request('echo', { param: 'before rotation' })).toBe('before rotation')
  const epoch = (await inviter.registry.access(groupID)).epoch()
  await inviter.rotate(groupID)
  await waitFor('the tunnel joiner applies the rotated epoch', async () => {
    expect(await epochs([inviter, joiner])).toEqual([epoch + 1, epoch + 1])
  })
  expect(await tunnel.client.request('echo', { param: 'after rotation' })).toBe('after rotation')
  expect(tunnel.closeCounts(), 'sequential rotation never calls either close callback').toEqual([
    0, 0,
  ])
})

test('tunnel is rebuilt across a peer replacement', async () => {
  const { hub: originalHub, inviter, joiner } = await joinedSetup()
  const hub = await startHttpHub()
  onTestFinished(async () => {
    await Promise.all([inviter.dispose(), joiner.dispose()])
    await hub.dispose()
  })
  const [inviterOwner, joinerOwner] = await Promise.all([
    inviter.start(groupID),
    joiner.start(groupID),
  ])
  const oldPeer = joinerOwner.peer()
  if (oldPeer == null) throw new Error('Missing original joiner peer')
  const inviterPeer = inviterOwner.peer()
  if (inviterPeer == null) throw new Error('Missing original inviter peer')
  const subscriptions = [inviterPeer, oldPeer].map((peer) => vi.spyOn(peer.mailbox, 'subscribe'))
  const oldTunnel = await inviter.tunnel(groupID, joiner)
  const oldSessions = subscriptions.map((subscribe, index) => {
    expect(subscribe).toHaveBeenCalledTimes(1)
    const request = subscribe.mock.calls[0]?.[0]
    if (request == null) throw new Error('Missing tunnel subscription')
    const member = index === 0 ? inviter : joiner
    return { request, reader: originalHub.connect(member.identity) }
  })
  for (const { reader, request } of oldSessions) {
    await expect(reader.fetchTopic(request)).resolves.toHaveProperty('messages')
  }
  onTestFinished(() => oldTunnel.dispose())
  expect(await oldTunnel.client.request('echo', { param: 'before replacement' })).toBe(
    'before replacement',
  )
  const source = { groupID, incarnation: 1 }
  const local = await joiner.safety.epochAuthenticator(source)
  if (local == null) throw new Error('Missing joiner epoch authenticator')
  const remote = local.authenticator.slice()
  remote[0] = (remote[0] ?? 0) ^ 1
  await joiner.safety.reportFork(source, {
    kind: 'epoch-authenticator',
    epoch: local.epoch,
    local: local.authenticator,
    remote,
  })
  const commitTopicID = createHash('sha256')
    .update('tunnel-replacement-commits')
    .digest('base64url')
  const targetFor = (member: HttpMember) => ({
    targetID: hub.serverDID,
    commitTopicID,
    hub: hub.connect(member.identity),
  })
  expect(
    await inviter.safety.recover(source, { mode: 'resync', target: targetFor(inviter) }),
  ).toEqual(source)
  let recovery: PromiseSettledResult<mlsRPC.GroupKey> | undefined
  void Promise.allSettled([
    joiner.safety.recover(source, {
      mode: 'resync',
      target: targetFor(joiner),
    }),
  ]).then(([result]) => {
    recovery = result
  })
  await waitFor(
    'manual recovery completes the HTTP peer replacement',
    () => {
      expect(recovery, `recovery status: ${JSON.stringify(joinerOwner.status())}`).toBeDefined()
    },
    30_000,
  )
  expect(recovery).toEqual({ status: 'fulfilled', value: { groupID, incarnation: 2 } })
  const epoch = (await inviter.registry.access(groupID)).epoch()
  await waitFor('the replacement peer installs and the old tunnel closes', async () => {
    expect(joinerOwner.status()).toEqual({ kind: 'running' })
    expect(joinerOwner.installedKey()).toEqual({ groupID, incarnation: 2 })
    expect(joinerOwner.peer()).not.toBeNull()
    expect(joinerOwner.peer()).not.toBe(oldPeer)
    // The dialer only moves hubs with the same source; its removal watcher does not fire.
    // Disposing its old peer still ends the transport's mailbox receive.
    expect(
      oldTunnel.closeCounts(),
      'only the displaced listener fires its removal watcher',
    ).toEqual([0, 1])
    expect(await epochs([inviter, joiner])).toEqual([epoch, epoch])
  })
  await waitFor('the old tunnel sessions release their durable hub subscriptions', async () => {
    for (const { reader, request } of oldSessions) {
      await expect(
        reader.fetchTopic(request),
        'the old tunnel session must release its durable hub subscription',
      ).rejects.toBeInstanceOf(NotSubscribedError)
    }
  })
  expect(joinerOwner.peer()?.mailbox).not.toBe(oldPeer.mailbox)
  const tunnel = await inviter.tunnel(groupID, joiner)
  onTestFinished(() => tunnel.dispose())
  expect(await tunnel.client.request('echo', { param: 'after replacement' })).toBe(
    'after replacement',
  )
  expect(tunnel.closeCounts()).toEqual([0, 0])
  expect(inviterOwner.status()).toEqual({ kind: 'running' })
})

test('hub eviction surfaces receive-ended', async () => {
  const { hub, inviter, joiner } = await joinedSetup()
  const [owner] = await Promise.all([inviter.start(groupID), joiner.start(groupID)])
  expect(owner.status()).toEqual({ kind: 'running' })
  await joiner.sendEphemeral(groupID, 'before eviction', 'pre-eviction')
  await waitFor('the original peer HTTP receive lane is established', () => {
    expect(inviter.received(groupID)).toContainEqual(
      expect.objectContaining({ id: 'pre-eviction', senderDID: joiner.identity.id }),
    )
  })
  const evictor = hub.connect(inviter.identity)
  const topicID = createHash('sha256').update('receive-eviction-probe').digest('base64url')
  await evictor.subscribe({ subscriberDID: inviter.identity.id, topicID })
  const stream = evictor.receive({ subscriberDID: inviter.identity.id, topicID })
  const received: Array<string> = []
  const consuming = (async () => {
    for await (const frame of stream) {
      received.push(frame.sequenceID)
      await stream.ack?.(frame.sequenceID)
    }
  })()
  void consuming.catch(() => {})
  try {
    const published = await hub.connect(joiner.identity).publish({
      senderDID: joiner.identity.id,
      topicID,
      payload: new Uint8Array([1]),
    })
    await waitFor('the evicting HTTP receive stream is established', () => {
      expect(received).toContain(published.sequenceID)
    })
    await waitFor(
      'hub eviction changes the registry peer status and reports one receive-ended notice',
      () => {
        expect(owner.status()).toEqual({ kind: 'receive-ended' })
        expect(inviter.receiveEnded(groupID)).toEqual([{}])
      },
      30_000,
    )
  } finally {
    await stream.return?.()
    await evictor.disconnect()
    await consuming
  }
})

test('rotation advances every member and keeps durable delivery', async () => {
  const { inviter, joiner } = await joinedSetup()
  const [epoch] = await epochs([inviter])
  if (epoch == null) throw new Error('Missing inviter epoch')
  expect(await epochs([joiner])).toEqual([epoch])
  // The receiver stays offline so the pre-rotation frame arrives after the rotation commit.
  await inviter.send(groupID, 'sealed before', 'sealed-before')
  await waitFor('pre-rotation publication certified', async () => {
    expect(await inviter.outboxEntries(groupID)).toEqual([])
    expect(await inviter.outboxEvents(groupID)).toEqual([
      { kind: 'accepted' },
      { kind: 'published', topicID: expect.any(String) },
    ])
  })
  expect(joiner.received(groupID)).toEqual([])
  await inviter.rotate(groupID)
  expect(await epochs([inviter])).toEqual([epoch + 1])
  await joiner.start(groupID)
  await waitFor('every member installed at the rotated epoch', async () => {
    expect(await epochs([inviter, joiner])).toEqual([epoch + 1, epoch + 1])
  })
  await inviter.send(groupID, 'sealed after', 'sealed-after')
  await waitFor('both durable sends delivered at their sealing epochs', async () => {
    const received = joiner.received(groupID)
    expect(received).toHaveLength(2)
    expect(received).toEqual(
      expect.arrayContaining([
        {
          id: 'sealed-before',
          text: 'sealed before',
          epoch,
          incarnation: 1,
          senderDID: inviter.identity.id,
        },
        {
          id: 'sealed-after',
          text: 'sealed after',
          epoch: epoch + 1,
          incarnation: 1,
          senderDID: inviter.identity.id,
        },
      ]),
    )
    expect(await inviter.outboxEntries(groupID)).toEqual([])
  })
  expect(await epochs([inviter, joiner]), 'no further epoch change during delivery').toEqual([
    epoch + 1,
    epoch + 1,
  ])
})

test('host fork report halts sends over HTTP', async () => {
  const opened = defer<void>()
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  const { inviter, joiner, member } = await setup(
    {},
    {
      beforePosted: async ({ id }) => {
        if (id === 'opened-before-halt') {
          opened.resolve()
          await release.promise
        }
      },
    },
  )
  await inviter.invite(groupID, joiner)
  const key = { groupID, incarnation: 1 }
  expect(await joiner.acceptWelcomes()).toEqual([key])
  await joiner.start(groupID)
  await joiner.sendEphemeral(groupID, 'before halt', 'ephemeral-before-halt')
  await waitFor('ephemeral positive control before the host halt', () => {
    expect(inviter.received(groupID)).toContainEqual(
      expect.objectContaining({
        id: 'ephemeral-before-halt',
        senderDID: joiner.identity.id,
      }),
    )
  })
  let handlerOpened = false
  void opened.promise.then(() => {
    handlerOpened = true
  })
  try {
    await inviter.send(groupID, 'already open', 'opened-before-halt')
    await waitFor('opened handler and certified pre-halt publication', async () => {
      expect(handlerOpened).toBe(true)
      expect(await inviter.outboxEntries(groupID)).toEqual([])
      expect(await inviter.outboxEvents(groupID)).toMatchObject([
        { kind: 'accepted' },
        { kind: 'published' },
      ])
    })
    const local = await joiner.safety.epochAuthenticator(key)
    if (local == null) throw new Error('Missing installed HTTP epoch authenticator')
    const remote = local.authenticator.slice()
    remote[0] = (remote[0] ?? 0) ^ 1
    const evidence = {
      kind: 'epoch-authenticator' as const,
      epoch: local.epoch,
      local: local.authenticator,
      remote,
    }
    await joiner.safety.reportFork(key, evidence)
    expect((await joiner.safety.status(key)).hold, 'host report latches the fork halt').toBe(
      'fork-halted',
    )
    const halt = (await inspect(joiner, 'joiner').groups.ports(key).control.load()).forkHalt
    expect(
      halt,
      'the durable halt records app-report provenance and authenticator evidence',
    ).toEqual({
      eventID: expect.any(String),
      detectedAt: expect.any(Number),
      producer: 'app-report',
      evidence,
    })
    const eventsBefore = await joiner.outboxEvents(groupID)
    await expect(
      joiner.send(groupID, 'refused', 'durable-after-halt'),
      'durable send refuses the host fork halt',
    ).rejects.toEqual(new SendNotAdmissibleError('fork-halted'))
    await expect(
      joiner.sendEphemeral(groupID, 'refused', 'ephemeral-after-halt'),
      'ephemeral send refuses the host fork halt',
    ).rejects.toEqual(new SendNotAdmissibleError('fork-halted'))
    expect(await joiner.outboxEntries(groupID), 'refused sends write no outbox entry').toEqual([])
    expect(await joiner.outboxEvents(groupID), 'refused sends write no acceptance event').toEqual(
      eventsBefore,
    )
    expect(joiner.received(groupID), 'the opened handler is still gated').toEqual([])
    release.resolve()
    const outbox = inspect(inviter, 'inviter').groups.ports(key).outbox
    const published = (await outbox.events()).find((event) => event.kind === 'published')
    if (published?.kind !== 'published') throw new Error('Missing pre-halt publication')
    await waitFor('opened handler and durable cursor completion under the fork halt', async () => {
      expect(joiner.received(groupID)).toEqual([
        {
          id: 'opened-before-halt',
          text: 'already open',
          epoch: local.epoch,
          incarnation: 1,
          senderDID: inviter.identity.id,
        },
      ])
      expect(
        await inspect(joiner, 'joiner').groups.ports(key).cursor.load(published.occurrence.topicID),
      ).toBe(published.occurrence.position)
      expect((await joiner.safety.status(key)).hold).toBe('fork-halted')
    })
    await joiner.dispose()
    const restarted = await member('joiner', joiner.identity, joiner.rows())
    expect(
      (await restarted.safety.status(key)).hold,
      'reconstruction retains the host fork halt',
    ).toBe('fork-halted')
    expect((await inspect(restarted, 'joiner').groups.ports(key).control.load()).forkHalt).toEqual(
      halt,
    )
    expect(await restarted.safety.events(key)).toContainEqual({
      ...key,
      id: halt?.eventID,
      kind: 'group:fork',
      halt,
    })
    await expect(
      restarted.start(groupID),
      'a reconstructed halted source refuses peer startup',
    ).rejects.toBeInstanceOf(mlsRPC.GroupStateConflictError)
    expect(await restarted.outboxEntries(groupID)).toEqual([])
    expect(await restarted.outboxEvents(groupID)).toEqual(eventsBefore)
  } finally {
    release.resolve()
  }
}, 120_000)

test('manual resync moves both members to a second HTTP hub', async () => {
  const fetch = globalThis.fetch.bind(globalThis)
  const publications: Array<{ url: string; topicID: string; senderDID: string }> = []
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const response = await fetch(input, options)
    if (response.ok && typeof options?.body === 'string') {
      let message: { payload: { prc?: string; iss: string; prm?: { topicID?: string } } }
      try {
        message = JSON.parse(options.body)
      } catch {
        return response
      }
      if (message.payload.prc === 'hub/v1/publish' && message.payload.prm?.topicID != null)
        publications.push({
          url: String(input),
          topicID: message.payload.prm.topicID,
          senderDID: message.payload.iss,
        })
    }
    return response
  })
  onTestFinished(() => requests.mockRestore())
  await expect(
    globalThis
      .fetch('data:text/plain,fetch-spy-probe', { method: 'POST', body: 'not JSON' })
      .then((response) => response.text()),
    'the publication spy passes through non-JSON request bodies',
  ).resolves.toBe('fetch-spy-probe')
  expect(publications, 'non-JSON request bodies do not match a publication').toEqual([])
  const { hub, inviter, joiner } = await setup()
  const hubB = await startHttpHub()
  onTestFinished(async () => {
    await Promise.all([inviter.dispose(), joiner.dispose()])
    await hubB.dispose()
  })
  await inviter.invite(groupID, joiner)
  const source = { groupID, incarnation: 1 }
  expect(await joiner.acceptWelcomes()).toEqual([source])
  await sendHello(inviter, joiner)
  await joiner.sendEphemeral(groupID, 'before migration', 'pre-migration-ephemeral')
  await waitFor('ephemeral positive control before hub migration', () => {
    expect(inviter.received(groupID)).toContainEqual(
      expect.objectContaining({ id: 'pre-migration-ephemeral' }),
    )
  })
  const inviterOwner = await inviter.start(groupID)
  const joinerOwner = await joiner.start(groupID)
  const local = await joiner.safety.epochAuthenticator(source)
  if (local == null) throw new Error('Missing installed HTTP epoch authenticator')
  const remote = local.authenticator.slice()
  remote[0] = (remote[0] ?? 0) ^ 1
  const evidence = {
    kind: 'epoch-authenticator' as const,
    epoch: local.epoch,
    local: local.authenticator,
    remote,
  }
  await joiner.safety.reportFork(source, evidence)
  const halt = (await inspect(joiner, 'joiner').groups.ports(source).control.load()).forkHalt
  expect(halt).toMatchObject({ producer: 'app-report', evidence })
  expect(
    (await inviter.safety.status(source)).hold,
    'the inviter is free to move current',
  ).toBeNull()
  const commitTopicID = createHash('sha256').update('http-smoke:hub-b:commits').digest('base64url')
  const targetFor = (member: HttpMember) => ({
    targetID: hubB.serverDID,
    commitTopicID,
    hub: hubB.connect(member.identity),
  })
  expect(
    await inviter.safety.recover(source, { mode: 'resync', target: targetFor(inviter) }),
    'an unheld inviter moves current without changing incarnation',
  ).toEqual(source)
  await waitFor('inviter running on the second HTTP hub', () => {
    expect(inviterOwner.status()).toEqual({ kind: 'running' })
    expect(inviterOwner.installedKey()).toEqual(source)
  })
  const destination = { groupID, incarnation: 2 }
  let resyncResult: PromiseSettledResult<mlsRPC.GroupKey> | undefined
  void Promise.allSettled([
    joiner.safety.recover(source, { mode: 'resync', target: targetFor(joiner) }),
  ]).then(([result]) => {
    resyncResult = result
  })
  await waitFor(
    'halted joiner manual resync completion on HTTP hub B',
    () => {
      expect(resyncResult).toBeDefined()
    },
    40_000,
  )
  expect(resyncResult, 'a halted joiner resync installs incarnation 2').toEqual({
    status: 'fulfilled',
    value: destination,
  })
  await waitFor('both migrated HTTP members and completed manual recovery', async () => {
    expect(inviterOwner.status()).toEqual({ kind: 'running' })
    expect(joinerOwner.status()).toEqual({ kind: 'running' })
    expect(joinerOwner.installedKey()).toEqual(destination)
    expect((await inviter.registry.access(groupID)).epoch()).toBe(
      (await joiner.registry.access(groupID)).epoch(),
    )
    expect(await joiner.safety.status(destination)).toMatchObject({ hold: null, condition: null })
    expect((await joiner.safety.status(source)).manualRecovery?.kind).toBe('completed')
  })
  expect((await joiner.safety.status(source)).hold, 'the source halt remains in history').toBe(
    'fork-halted',
  )
  expect(
    (await inspect(joiner, 'joiner').groups.ports(source).control.load()).forkHalt,
    'source evidence survives resync',
  ).toEqual(halt)
  expect(await joiner.safety.events(source)).toContainEqual({
    ...source,
    id: halt?.eventID,
    kind: 'group:fork',
    halt,
  })
  const epoch = (await joiner.registry.access(groupID)).epoch()
  await inviter.send(groupID, 'from inviter on B', 'hub-b-inviter')
  await joiner.send(groupID, 'from joiner on B', 'hub-b-joiner')
  await waitFor('bidirectional applied delivery and certified publications on hub B', async () => {
    expect(joiner.received(groupID)).toContainEqual({
      id: 'hub-b-inviter',
      text: 'from inviter on B',
      epoch,
      incarnation: 2,
      senderDID: inviter.identity.id,
    })
    expect(inviter.received(groupID)).toContainEqual({
      id: 'hub-b-joiner',
      text: 'from joiner on B',
      epoch,
      incarnation: 1,
      senderDID: joiner.identity.id,
    })
    expect(await inviter.outboxEntries(groupID)).toEqual([])
    expect(await joiner.outboxEntries(groupID)).toEqual([])
    expect(
      (await inviter.outboxEvents(groupID)).filter((event) => event.kind === 'published'),
    ).toHaveLength(2)
    expect(
      (await joiner.outboxEvents(groupID)).filter((event) => event.kind === 'published'),
    ).toHaveLength(1)
    expect(
      (await inviter.outboxEvents(groupID)).filter((event) => event.kind === 'failed'),
    ).toEqual([])
    expect((await joiner.outboxEvents(groupID)).filter((event) => event.kind === 'failed')).toEqual(
      [],
    )
  })
  const destinationTopics = new Set([
    commitTopicID,
    ...(await inviter.outboxEvents(groupID))
      .filter((event) => event.kind === 'published')
      .slice(-1)
      .map((event) => event.topicID),
    ...(await joiner.outboxEvents(groupID))
      .filter((event) => event.kind === 'published')
      .map((event) => event.topicID),
  ])
  expect(
    publications.some(
      (entry) => entry.url === `${hubB.url}/hub` && entry.topicID === commitTopicID,
    ),
    'hub B records the destination commit publication',
  ).toBe(true)
  // Drain both owners before the negative observation so their submitted publications have settled.
  await Promise.all([inviter.dispose(), joiner.dispose()])
  expect(
    publications.filter(
      (entry) => entry.url === `${hub.url}/hub` && destinationTopics.has(entry.topicID),
    ),
    'hub A receives no destination publication',
  ).toEqual([])
}, 180_000)

async function readmissionSetup() {
  const { hub, inviter, joiner, member } = await setup()
  const originalBuild = vi.mocked(mlsRPC.createControlBuildPort).getMockImplementation()
  if (originalBuild == null) throw new Error('Missing public control builder')
  let removedLeaf: number | undefined
  const builder = vi.spyOn(mlsRPC, 'createControlBuildPort').mockImplementation((params) => {
    if (!('resolveBuild' in params)) return originalBuild(params)
    return originalBuild({
      ...params,
      resolveBuild: async (operation) => {
        if (operation.kind !== 'remove') return params.resolveBuild(operation)
        if (removedLeaf == null) throw new Error('Missing member removal target')
        return { kind: 'remove', leafIndex: removedLeaf }
      },
    })
  })
  onTestFinished(() => builder.mockRestore())
  await inviter.invite(groupID, joiner)
  expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
  await joiner.dispose()
  const inviterAccess = await inviter.registry.access(groupID)
  removedLeaf = (await inviterAccess.read()).roster.find(
    (entry) => entry.did === joiner.identity.id,
  )?.leafIndex
  const inviterPeer = (await inviter.start(groupID)).peer()
  if (inviterPeer == null) throw new Error('Missing inviter peer')
  await inviterPeer.commit({
    id: crypto.randomUUID(),
    kind: 'remove',
    revokes: true,
    body: new Uint8Array(),
  })
  expect(
    (await inviterAccess.read()).roster.some((entry) => entry.did === joiner.identity.id),
  ).toBe(false)
  const db = createMemoryTransaction({ rows: joiner.rows() })
  const device = createMemoryDevicePersistence({
    db,
    atRest,
    providerID: 'joiner',
    ownerDID: joiner.identity.id,
  })
  await device.groups.ports({ groupID, incarnation: 1 }).control.apply(
    {
      recoveryUnavailable: {
        groupID,
        incarnation: 1,
        id: recoveryUnavailableEventID({ groupID, incarnation: 1 }),
        kind: 'group:recovery-unavailable',
        reason: 'trust-unreadable',
      },
    },
    crypto.randomUUID(),
  )
  const acknowledged = vi.fn()
  const connect = hub.connect.bind(hub)
  const connections = vi.spyOn(hub, 'connect').mockImplementation((identity, options) => {
    const connection = connect(identity, options)
    if (identity.id !== joiner.identity.id) return connection
    return {
      ...connection,
      receive: (input) => {
        const subscription = connection.receive(input)
        return {
          ...subscription,
          ack: async (sequenceID) => {
            if (subscription.ack == null) throw new Error('Missing HTTP acknowledgement')
            await subscription.ack(sequenceID)
            acknowledged(sequenceID)
          },
        }
      },
    }
  })
  onTestFinished(() => connections.mockRestore())
  const restarted = await member('joiner', joiner.identity, db.snapshot())
  connections.mockRestore()
  const key = { groupID, incarnation: 1 }
  const status = await restarted.safety.status(key)
  expect(status.hold).toBe('recovery-unavailable')
  expect(await inspect(restarted, 'joiner').groups.loadTrust(groupID)).not.toBeNull()
  await inviter.invite(groupID, restarted)
  return { inviter, restarted, status, acknowledged }
}

test('recovery-unavailable permits Welcome readmission with retained trust', async () => {
  const { inviter, restarted, acknowledged } = await readmissionSetup()
  expect(await restarted.acceptWelcomes(), 'recovery unavailability is not a fork halt').toEqual([
    { groupID, incarnation: 2 },
  ])
  expect((await restarted.registry.access(groupID)).epoch()).toBe(
    (await inviter.registry.access(groupID)).epoch(),
  )
  expect(acknowledged).toHaveBeenCalledOnce()
})

test('fork-refused Welcome remains unacknowledged for later admissible readmission', async () => {
  const { restarted, status, acknowledged } = await readmissionSetup()
  // This fixture's host policy defers mailbox ACKs while a local fork hold blocks admission.
  const fork = vi
    .spyOn(restarted.safety, 'status')
    .mockResolvedValue({ ...status, hold: 'fork-halted' })
  onTestFinished(() => fork.mockRestore())
  expect(await restarted.acceptWelcomes()).toEqual([])
  expect(acknowledged, 'a non-final Welcome refusal is not acknowledged').not.toHaveBeenCalled()
  fork.mockRestore()
  expect(await restarted.acceptWelcomes(), 'the retained invitation can be admitted later').toEqual(
    [{ groupID, incarnation: 2 }],
  )
  expect(acknowledged).toHaveBeenCalledOnce()
})

test('concurrent starts and sends share one initialization and wait for readiness', async () => {
  const { inviter } = await setup()
  const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
  if (original == null) throw new Error('Missing public registry peer implementation')
  const entered = defer<void>()
  const release = defer<void>()
  let constructions = 0
  const factory = vi.spyOn(mlsRPC, 'createRegistryPeer').mockImplementation(async (params) => {
    constructions++
    if (constructions > 1) throw new Error('Duplicate registry peer initialization')
    return original({
      ...params,
      createPeer: async (key, options) => {
        entered.resolve()
        await release.promise
        return params.createPeer(key, options)
      },
    })
  })
  onTestFinished(() => factory.mockRestore())
  const starts = [inviter.start(groupID), inviter.start(groupID), inviter.start(groupID)]
  const sends = [inviter.send(groupID, 'one', 'one'), inviter.send(groupID, 'two', 'two')]
  const settled = Promise.allSettled([...starts, ...sends])
  try {
    expect(starts[1], 'concurrent callers share the initialization promise').toBe(starts[0])
    await entered.promise
    let ready = false
    void starts[0]?.then(() => {
      ready = true
    })
    await nextTurn()
    expect(ready, 'the initialization promise remains pending before peer readiness').toBe(false)
  } finally {
    release.resolve()
    await settled
  }
  const owners = await Promise.all(starts)
  expect(constructions, 'one RegistryPeer is constructed').toBe(1)
  expect(owners.every((owner) => owner === owners[0])).toBe(true)
  expect(owners[0]?.status()).toEqual({ kind: 'running' })
  expect(owners[0]?.peer()).not.toBeNull()
  await Promise.all(sends)
  await waitFor('both concurrent sends certified and finalised', async () => {
    expect(await inviter.outboxEntries(groupID)).toEqual([])
    const events = await inviter.outboxEvents(groupID)
    expect(events.filter((event) => event.kind === 'accepted')).toHaveLength(2)
    expect(events.filter((event) => event.kind === 'published')).toHaveLength(2)
    expect(events.filter((event) => event.kind === 'failed')).toHaveLength(0)
  })
})

test('coordinator-selected hub and control reach the peer and control adapters', async () => {
  const { hub, inviter } = await setup()
  const targetHub = await startHttpHub()
  onTestFinished(async () => {
    await inviter.dispose()
    await targetHub.dispose()
  })
  const selectedHub = targetHub.connect(inviter.identity)
  const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
  if (original == null) throw new Error('Missing public registry peer implementation')
  let selectedControl: ControlStore | undefined
  let construction: { status: 'fulfilled' } | { status: 'rejected'; reason: unknown } | undefined
  const selectedOutcome: Outcome = {
    id: 'selected-control-outcome',
    opID: 'selected-control-operation',
    at: 1,
    kind: 'rejected',
    reason: 'coordinator-selected control result',
  }
  const factory = vi.spyOn(mlsRPC, 'createRegistryPeer').mockImplementationOnce((params) =>
    original({
      ...params,
      createPeer: async (key, options) => {
        // Keep a distinct port on the same durable owner as the peer's other writers.
        selectedControl = inviter.controlStore(key)
        vi.spyOn(selectedControl, 'load')
        vi.spyOn(selectedControl, 'apply')
        await selectedControl.apply({ putOutcomes: [selectedOutcome] }, crypto.randomUUID())
        try {
          const peer = await params.createPeer(key, {
            ...options,
            hub: selectedHub,
            control: selectedControl,
          })
          construction = { status: 'fulfilled' }
          return peer
        } catch (reason) {
          construction = { status: 'rejected', reason }
          throw reason
        }
      },
    }),
  )
  onTestFinished(() => factory.mockRestore())
  const starting = inviter.start(groupID)
  void starting.catch(() => {})
  await waitFor('selected-control peer construction', () => expect(construction).toBeDefined())
  expect(
    construction,
    construction?.status === 'rejected' ? String(construction.reason) : undefined,
  ).toMatchObject({ status: 'fulfilled' })
  const owner = await starting
  expect(owner.status()).toEqual({ kind: 'running' })
  const active = owner.peer()
  if (active == null || selectedControl == null)
    throw new Error('Missing selected-control peer or store')
  const reads = vi.mocked(selectedControl.load).mock.calls.length
  expect(
    await active.outcomes(),
    'public outcomes come from the coordinator-selected control',
  ).toContainEqual(selectedOutcome)
  expect(
    vi.mocked(selectedControl.load).mock.calls.length,
    'outcomes read through the selected control',
  ).toBeGreaterThan(reads)
  const writes = vi.mocked(selectedControl.apply).mock.calls.length
  await active.ack(selectedOutcome.id)
  expect(
    vi.mocked(selectedControl.apply).mock.calls.length,
    'acknowledgement writes through the selected control',
  ).toBeGreaterThan(writes)
  expect(
    await active.outcomes(),
    'public acknowledgement removes the selected outcome',
  ).not.toContainEqual(selectedOutcome)
  expect(
    (await selectedControl.load()).outcomes,
    'acknowledgement is committed in the selected control',
  ).not.toContainEqual(selectedOutcome)
  const builder = vi.mocked(mlsRPC.createControlBuildPort).mock.calls.at(-1)?.[0]
  const adoption = vi.mocked(mlsRPC.createControlAdoptionPort).mock.calls.at(-1)?.[0]
  expect(builder?.control, 'builder uses the coordinator-selected control').toBe(selectedControl)
  expect(adoption?.control, 'adoption uses the coordinator-selected control').toBe(selectedControl)
  await inviter.send(groupID, 'selected hub', 'selected-hub')
  await waitFor('publication on the coordinator-selected HTTP hub', async () => {
    expect(await inviter.outboxEntries(groupID)).toEqual([])
    expect(await inviter.outboxEvents(groupID)).toMatchObject([
      { kind: 'accepted' },
      { kind: 'published' },
    ])
  })
  const topicID = (await inviter.outboxEvents(groupID)).find(
    (event) => event.kind === 'published',
  )?.topicID
  if (topicID == null) throw new Error('Missing selected publication topic')
  const source = hub.connect(inviter.identity)
  await source.subscribe({ subscriberDID: inviter.identity.id, topicID })
  await selectedHub.subscribe({ subscriberDID: inviter.identity.id, topicID })
  expect(
    (await source.fetchTopic({ subscriberDID: inviter.identity.id, topicID })).messages,
    'the original hub receives no destination publication',
  ).toHaveLength(0)
  expect(
    (await selectedHub.fetchTopic({ subscriberDID: inviter.identity.id, topicID })).messages,
    'the selected hub receives the publication',
  ).toHaveLength(1)
})

test('failed initialization is discarded before a new start', async () => {
  const { inviter } = await setup()
  const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
  if (original == null) throw new Error('Missing public registry peer implementation')
  const failure = new Error('injected readiness failure')
  const factory = vi.spyOn(mlsRPC, 'createRegistryPeer').mockImplementationOnce(async (params) => {
    const owner = await original(params)
    await owner.ready
    return { ...owner, ready: Promise.reject(failure) }
  })
  onTestFinished(() => factory.mockRestore())
  await expect(inviter.start(groupID)).rejects.toBe(failure)
  const retried = await inviter.start(groupID)
  expect(factory, 'a failed initialization is not reused').toHaveBeenCalledTimes(2)
  expect(retried.status()).toEqual({ kind: 'running' })
  expect(retried.peer()).not.toBeNull()
})

test('disposal joins initialization before disposing the registry', async () => {
  const { inviter } = await setup()
  const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
  if (original == null) throw new Error('Missing public registry peer implementation')
  const entered = defer<void>()
  const release = defer<void>()
  const order: Array<string> = []
  const factory = vi.spyOn(mlsRPC, 'createRegistryPeer').mockImplementationOnce(async (params) => {
    const owner = await original(params)
    await owner.ready
    entered.resolve()
    await release.promise
    order.push('initialization')
    return owner
  })
  onTestFinished(() => factory.mockRestore())
  const originalDispose = inviter.registry.dispose.bind(inviter.registry)
  const registryDisposal = vi.spyOn(inviter.registry, 'dispose').mockImplementation(async () => {
    order.push('registry disposal')
    await originalDispose()
  })
  onTestFinished(() => registryDisposal.mockRestore())
  const starting = inviter.start(groupID)
  await entered.promise
  const disposing = inviter.dispose()
  release.resolve()
  await Promise.allSettled([starting, disposing])
  expect(order, 'registry disposal waits for in-flight initialization').toEqual([
    'initialization',
    'registry disposal',
  ])
  await disposing
  await expect(
    inviter.start(groupID),
    'a disposed member cannot start another owner',
  ).rejects.toThrow()
})

for (const constructedDuringShutdown of [false, true]) {
  test(`disposal stops an owner with pending readiness / constructed during shutdown: ${constructedDuringShutdown}`, async () => {
    const { inviter } = await setup()
    const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
    if (original == null) throw new Error('Missing public registry peer implementation')
    const constructed = defer<void>()
    const returnOwner = defer<void>()
    const pendingReady = defer<void>()
    let readinessSettled = false
    let stopOwner: (() => void) | undefined
    let ownerDisposed = false
    const factory = vi
      .spyOn(mlsRPC, 'createRegistryPeer')
      .mockImplementationOnce(async (params) => {
        const owner = await original(params)
        await owner.ready
        stopOwner = () => {
          owner.dispose()
          ownerDisposed = true
          pendingReady.resolve()
        }
        constructed.resolve()
        await returnOwner.promise
        return { ...owner, ready: pendingReady.promise, dispose: stopOwner }
      })
    onTestFinished(() => factory.mockRestore())
    const starting = inviter.start(groupID)
    const readiness = starting.then(() => {
      readinessSettled = true
    })
    await constructed.promise
    if (!constructedDuringShutdown) {
      returnOwner.resolve()
      await nextTurn()
    }
    expect(readinessSettled, 'owner readiness remains pending until its disposal').toBe(false)
    const disposing = inviter.dispose()
    returnOwner.resolve()
    try {
      await vi.waitFor(
        () => {
          expect(
            ownerDisposed,
            'shutdown promptly disposes the owner without waiting for readiness',
          ).toBe(true)
        },
        { timeout: 2_000 },
      )
      await readiness
      await disposing
      expect(readinessSettled, 'owner disposal settles pending readiness').toBe(true)
      await expect(inviter.start(groupID)).rejects.toThrow('disposed')
    } finally {
      // Release a broken shutdown so a failed bounded assertion never hangs test teardown.
      returnOwner.resolve()
      stopOwner?.()
      await Promise.allSettled([starting, readiness, disposing])
    }
  })
}

for (const readinessFails of [true, false]) {
  test(`failed owner drainage still cleans up the HTTP member / readiness fails: ${readinessFails}`, async () => {
    const hub = await startHttpHub()
    let member: HttpMember | undefined
    onTestFinished(async () => {
      // Each expected failure is asserted below; teardown must still release the hub.
      await member?.dispose().catch(() => {})
      await hub.dispose()
    })
    let disconnected = false
    const connect = hub.connect.bind(hub)
    const connections = vi.spyOn(hub, 'connect').mockImplementation((identity, options) => {
      const connection = connect(identity, options)
      return {
        ...connection,
        async disconnect() {
          await connection.disconnect()
          disconnected = true
        },
      }
    })
    onTestFinished(() => connections.mockRestore())
    member = await createHttpMember({ hub, name: 'failed-owner', atRest })
    connections.mockRestore()
    const failedGroupID = 'failed-owner-cleanup'
    await member.createGroup(failedGroupID)
    let registryDisposed = false
    const disposeRegistry = member.registry.dispose.bind(member.registry)
    const registry = vi.spyOn(member.registry, 'dispose').mockImplementation(async () => {
      await disposeRegistry()
      registryDisposed = true
    })
    onTestFinished(() => registry.mockRestore())
    const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
    if (original == null) throw new Error('Missing public registry peer implementation')
    const failure = new Error('terminal owner failure')
    const factory = vi
      .spyOn(mlsRPC, 'createRegistryPeer')
      .mockImplementationOnce(async (params) => {
        const owner = await original(params)
        await owner.ready
        return {
          ...owner,
          ready: readinessFails ? Promise.reject(failure) : owner.ready,
          async drained() {
            await owner.drained()
            throw failure
          },
        }
      })
    onTestFinished(() => factory.mockRestore())
    const [initialized] = await Promise.allSettled([member.start(failedGroupID)])
    if (readinessFails) {
      expect(initialized).toEqual({ status: 'rejected', reason: failure })
      if (initialized?.status === 'rejected') expect(initialized.reason).toBe(failure)
    } else expect(initialized?.status).toBe('fulfilled')
    const [shutdown] = await Promise.allSettled([member.dispose()])
    expect(registryDisposed, 'registry disposal completes despite failed owner drainage').toBe(true)
    expect(disconnected, 'HTTP disconnection completes despite failed owner drainage').toBe(true)
    if (readinessFails) {
      expect(
        shutdown,
        'an already reported failed owner is removed before member shutdown',
      ).toEqual({ status: 'fulfilled', value: undefined })
    } else {
      expect(shutdown, 'shutdown surfaces the original drainage failure after cleanup').toEqual({
        status: 'rejected',
        reason: failure,
      })
      if (shutdown?.status === 'rejected') expect(shutdown.reason).toBe(failure)
    }
  })
}

type PublicationAttempt = { senderDID: string; topicID: string; publishID: string; payload: string }

function observePublications(
  params: { beforePublish?: (attempt: PublicationAttempt) => Promise<void> } = {},
) {
  const fetch = globalThis.fetch.bind(globalThis)
  const attempts: Array<PublicationAttempt> = []
  const failures: Array<{
    procedure: string
    senderDID?: string
    publishID?: string
    error: unknown
  }> = []
  const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    let procedure: string | undefined
    let senderDID: string | undefined
    let attempt: PublicationAttempt | undefined
    if (typeof options?.body === 'string') {
      try {
        const message: {
          payload: {
            prc?: string
            iss: string
            prm?: { topicID: string; publishID?: string; payload: string }
          }
        } = JSON.parse(options.body)
        const { prc, iss, prm } = message.payload
        procedure = prc
        senderDID = iss
        if (prc === 'hub/v1/publish' && typeof prm?.publishID === 'string') {
          attempt = {
            senderDID: iss,
            topicID: prm.topicID,
            publishID: prm.publishID,
            payload: prm.payload,
          }
          attempts.push(attempt)
        }
      } catch {
        // Unrelated non-JSON fetch bodies pass through unchanged.
      }
    }
    if (attempt != null) await params.beforePublish?.(attempt)
    let response: Response
    try {
      response = await fetch(input, options)
    } catch (error) {
      if (procedure != null)
        failures.push({ procedure, senderDID, publishID: attempt?.publishID, error })
      throw error
    }
    return response
  })
  onTestFinished(() => requests.mockRestore())
  return { attempts, failures }
}

async function ownLeaf(member: HttpMember, name: string, key: mlsRPC.GroupKey) {
  const row = await inspect(member, name).groups.loadState(key)
  if (row == null || row.deleted || row.state == null) throw new Error('Missing sealed MLS state')
  const state = decodeClientState(row.state)
  if (state == null) throw new Error('Invalid sealed MLS state')
  const node = state.ratchetTree[state.privatePath.leafIndex * 2]
  if (node == null || !('leaf' in node)) throw new Error('Missing own leaf')
  return node.leaf
}

test('lost local state resyncs from retained trust over HTTP after explicit unknown-extent give-up', async () => {
  const { inviter, joiner, member } = await joinedSetup()
  const source = { groupID, incarnation: 1 }
  const trust = await inspect(joiner, 'joiner').groups.loadTrust(groupID)
  if (trust == null) throw new Error('Missing retained recovery trust')
  const oldLeaf = await ownLeaf(joiner, 'joiner', source)
  await joiner.dispose()
  joiner.loseState(groupID)
  expect(
    await inspect(joiner, 'joiner').groups.loadState(source),
    'the host lost its sealed state',
  ).toBeNull()
  expect(
    await inspect(joiner, 'joiner').groups.loadTrust(groupID),
    'state loss keeps recovery trust',
  ).toEqual(trust)
  const restarted = await member('joiner', joiner.identity, joiner.rows())
  expect(
    await inspect(restarted, 'joiner').groups.loadTrust(groupID),
    'reconstructed host keeps recovery trust for automatic resync',
  ).toEqual(trust)
  const original = vi.mocked(mlsRPC.createRegistryPeer).getMockImplementation()
  if (original == null) throw new Error('Missing public registry peer implementation')
  let construction: { status: 'fulfilled' } | { status: 'rejected'; reason: unknown } | undefined
  const factory = vi.spyOn(mlsRPC, 'createRegistryPeer').mockImplementationOnce((params) =>
    original({
      ...params,
      createPeer: async (key, options) => {
        try {
          const peer = await params.createPeer(key, options)
          construction = { status: 'fulfilled' }
          return peer
        } catch (reason) {
          construction = { status: 'rejected', reason }
          throw reason
        }
      },
    }),
  )
  onTestFinished(() => factory.mockRestore())
  const starting = Promise.allSettled([restarted.start(groupID)])
  await waitFor('recovery-only peer construction', () => expect(construction).toBeDefined())
  expect(
    construction,
    construction?.status === 'rejected' ? String(construction.reason) : undefined,
  ).toMatchObject({ status: 'fulfilled' })
  const [startup] = await starting
  const owner = startup?.status === 'fulfilled' ? startup.value : null
  if (owner != null) {
    await waitFor('unreadable HTTP source drainage', () =>
      expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' }),
    )
    expect(owner.installedKey()).toEqual(source)
    await expect(owner.skipAppDrain()).rejects.toMatchObject({ name: 'AppDrainUnknownExtentError' })
    await owner.skipAppDrain({ unknownExtent: true })
    expect(await owner.listAppDrainNotices()).toContainEqual(
      expect.objectContaining({
        exemption: expect.objectContaining({
          cause: 'skip',
          scope: { kind: 'source', key: source },
        }),
      }),
    )
  }
  await waitFor(
    'HTTP resync after explicit give-up to a fresh incarnation at the inviter epoch',
    async () => {
      // Startup refusal is already settled. Assert it after the recovery poll.
      if (owner == null) return
      expect(owner.status()).toEqual({ kind: 'running' })
      expect(owner.installedKey()).toEqual({ groupID, incarnation: 2 })
      expect(await epochs([restarted])).toEqual(await epochs([inviter]))
      expect(
        (await inspect(restarted, 'joiner').groups.ports(source).control.load()).rejoin,
      ).toBeNull()
    },
    30_000,
  )
  expect(startup, 'retained trust permits HTTP recovery startup').toMatchObject({
    status: 'fulfilled',
  })
  if (owner == null) throw new Error('Missing reconstructed registry peer')
  expect(owner.status(), 'explicit give-up permits HTTP resync').toEqual({
    kind: 'running',
  })
  expect(owner.installedKey(), 'HTTP resync installs the next incarnation').toEqual({
    groupID,
    incarnation: 2,
  })
  const destination = owner.installedKey()
  expect(
    await ownLeaf(restarted, 'joiner', destination),
    'automatic resync installs a fresh leaf',
  ).not.toEqual(oldLeaf)
  const roster = (await (await restarted.registry.access(groupID)).read()).roster
  expect(roster.filter(({ did }) => did === joiner.identity.id)).toHaveLength(1)
  const recoveredTrust = await inspect(restarted, 'joiner').groups.loadTrust(groupID)
  expect(
    recoveredTrust?.spentEpochAuthenticators,
    'the old Welcome authenticator remains spent',
  ).toContainEqual(trust.installed.authenticator)
  expect(
    // Host admission matches acceptWelcomes: the spent set refuses replay even without a held group.
    judgeWelcomeAdmission({
      held: null,
      spentEpochAuthenticators: recoveredTrust?.spentEpochAuthenticators ?? [],
      welcome: { epoch: trust.installed.epoch, epochAuthenticator: trust.installed.authenticator },
    }),
    'the old Welcome refuses even without a held group',
  ).toBe('refused')
  await inviter.send(groupID, 'after automatic resync', 'resynced-inbound')
  await restarted.send(groupID, 'from fresh leaf', 'resynced-outbound')
  await waitFor('bidirectional delivery after automatic HTTP resync', async () => {
    expect(restarted.received(groupID)).toContainEqual(
      expect.objectContaining({ id: 'resynced-inbound', incarnation: 2 }),
    )
    expect(inviter.received(groupID)).toContainEqual(
      expect.objectContaining({ id: 'resynced-outbound' }),
    )
    expect(await inviter.outboxEntries(groupID)).toEqual([])
    expect(await restarted.outboxEntries(groupID)).toEqual([])
  })
}, 90_000)

test('hub outage retries identical bytes in process', async () => {
  let gateFor: string | undefined
  let gated = false
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  const { attempts, failures } = observePublications({
    beforePublish: async ({ senderDID }) => {
      if (senderDID !== gateFor || gated) return
      gated = true
      await release.promise
    },
  })
  const handled: Array<string> = []
  const { hub, inviter, joiner } = await setup(
    {},
    {
      beforePosted: async ({ id }) => {
        handled.push(id)
      },
    },
  )
  await inviter.invite(groupID, joiner)
  expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
  const topicID = await sendHello(inviter, joiner)
  const observer = hub.connect(inviter.identity)
  await observer.subscribe({ subscriberDID: inviter.identity.id, topicID })
  const baseline = await observer.fetchTopic({ subscriberDID: inviter.identity.id, topicID })
  attempts.length = 0
  gateFor = inviter.identity.id
  await inviter.send(groupID, 'during outage', 'outage-1')
  await waitFor(
    'the inviter publication gated after preflight and sealing',
    () => {
      expect(gated).toBe(true)
      expect(attempts.filter(({ senderDID }) => senderDID === inviter.identity.id)).toHaveLength(1)
    },
    10_000,
  )
  const first = attempts.find(({ senderDID }) => senderDID === inviter.identity.id)
  if (first == null) throw new Error('Missing outage publication attempt')
  await hub.stop()
  release.resolve()
  const holds: Array<unknown> = []
  const conditions: Array<unknown> = []
  const failedEvents: Array<unknown> = []
  async function observeHealth() {
    for (const member of [inviter, joiner]) {
      const status = await member.safety.status({ groupID, incarnation: 1 })
      if (status.hold !== null) holds.push({ memberDID: member.identity.id, hold: status.hold })
      if (status.condition !== null) {
        conditions.push({ memberDID: member.identity.id, condition: status.condition })
      }
      failedEvents.push(
        ...(await member.outboxEvents(groupID)).filter(({ kind }) => kind === 'failed'),
      )
    }
  }
  await waitFor(
    'the inviter publish failing offline and two offline preflight failures',
    async () => {
      await observeHealth()
      expect(failures).toContainEqual(
        expect.objectContaining({
          procedure: 'hub/v1/publish',
          senderDID: inviter.identity.id,
          publishID: first.publishID,
        }),
      )
      expect(
        failures.filter(
          ({ procedure, senderDID }) =>
            procedure === 'hub/v1/topic/fetch' && senderDID === inviter.identity.id,
        ).length,
      ).toBeGreaterThanOrEqual(2)
      expect(await inviter.outboxEntries(groupID)).toEqual([{ seq: 1, status: 'accepted' }])
    },
  )
  const failedPublish = failures.find(
    ({ procedure, senderDID, publishID }) =>
      procedure === 'hub/v1/publish' &&
      senderDID === inviter.identity.id &&
      publishID === first.publishID,
  )
  expect(
    failedPublish?.error,
    'the gated publish fails at the stopped hub connection',
  ).toMatchObject({
    cause: { code: 'ECONNREFUSED' },
  })
  expect(await inviter.outboxEntries(groupID), 'outage retains accepted work').toEqual([
    { seq: 1, status: 'accepted' },
  ])
  expect(holds, 'an HTTP outage never creates a hold across offline retries').toEqual([])
  expect(conditions, 'an HTTP outage never creates a condition across offline retries').toEqual([])
  expect(failedEvents, 'an HTTP outage never fails an entry across offline retries').toEqual([])
  expect(
    handled.filter((id) => id === 'outage-1'),
    'the failed request was never delivered',
  ).toEqual([])
  await hub.restart()
  await waitFor(
    'the original HTTP attempt certified after restart',
    async () => {
      expect(await inviter.outboxEntries(groupID)).toEqual([])
      expect(
        (await inviter.outboxEvents(groupID)).filter(({ kind }) => kind === 'published'),
      ).toHaveLength(2)
    },
    20_000,
  )
  const receiver = (await joiner.start(groupID)).peer()
  if (receiver == null) throw new Error('Missing outage receiver')
  await receiver.retryAppDelivery()
  await waitFor(
    'the outage message delivered once after host pull recovery',
    () => {
      expect(joiner.received(groupID).filter(({ id }) => id === 'outage-1')).toHaveLength(1)
    },
    10_000,
  )
  expect(
    handled.filter((id) => id === 'outage-1'),
    'one handler invocation after the outage',
  ).toEqual(['outage-1'])
  const retries = attempts.filter(({ senderDID }) => senderDID === inviter.identity.id)
  expect(retries.length, 'the same process retried its publication').toBeGreaterThan(1)
  expect(retries, 'in-process retries keep the original sealed bytes and publishID').toEqual(
    retries.map(() => first),
  )
  const stored = (
    await observer.fetchTopic({ subscriberDID: inviter.identity.id, topicID })
  ).messages.filter(
    ({ sequenceID }) => !baseline.messages.some((message) => message.sequenceID === sequenceID),
  )
  expect(stored, 'the hub stores one outage occurrence').toHaveLength(1)
  expect(stored[0]?.payload, 'the stored occurrence has the first attempted ciphertext').toEqual(
    new Uint8Array(Buffer.from(first.payload, 'base64')),
  )
  const repeated = await observer.publish({
    senderDID: inviter.identity.id,
    topicID,
    payload: new Uint8Array(Buffer.from(first.payload, 'base64')),
    publishID: first.publishID,
    retain: 'log',
  })
  expect(repeated.sequenceID, 'the hub retained the first attempted publishID').toBe(
    stored[0]?.sequenceID,
  )
  for (const member of [inviter, joiner]) {
    expect(await member.safety.status({ groupID, incarnation: 1 })).toMatchObject({
      hold: null,
      condition: null,
    })
    expect((await member.outboxEvents(groupID)).filter(({ kind }) => kind === 'failed')).toEqual([])
  }
}, 120_000)

test('restart reseals an unproven send and the receiver keeps one message', async () => {
  const { attempts } = observePublications()
  const handled: Array<string> = []
  const { hub, inviter, joiner, member } = await setup(
    {},
    {
      beforePosted: async ({ id }) => {
        handled.push(id)
      },
    },
  )
  const groupID = 'm'
  await inviter.createGroup(groupID)
  await inviter.invite(groupID, joiner)
  expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
  await joiner.start(groupID)
  attempts.length = 0
  inviter.dropPublishResponses()
  await inviter.send(groupID, 'x', 'id-1')
  await waitFor('the unproven HTTP send stored and handled once', async () => {
    expect(handled).toEqual(['id-1'])
    expect(await inviter.outboxEntries(groupID)).toEqual([{ seq: 0, status: 'accepted' }])
    expect(await inviter.outboxEvents(groupID)).toEqual([{ kind: 'accepted' }])
  })
  const before = inspect(inviter, 'inviter').groups.ports({ groupID, incarnation: 1 }).outbox
  const entry = (await before.list()).find(({ seq }) => seq === 0)
  if (entry?.lastAttempt == null) throw new Error('Missing accepted app publication attempt')
  const attempt = entry.lastAttempt
  // Keep checkpoint traffic in attempts; identify this app entry by its durable attempt.
  const first = attempts.find(
    ({ senderDID, publishID, topicID }) =>
      senderDID === inviter.identity.id &&
      publishID === attempt.publishID &&
      topicID === attempt.topicID,
  )
  if (first == null) throw new Error('Missing unproven publication attempt')
  const observer = hub.connect(joiner.identity)
  await observer.subscribe({ subscriberDID: joiner.identity.id, topicID: first.topicID })
  const storedBefore = await observer.fetchTopic({
    subscriberDID: joiner.identity.id,
    topicID: first.topicID,
  })
  expect(
    storedBefore.messages,
    'lost responses still leave one real HTTP hub occurrence',
  ).toHaveLength(1)
  expect(await before.loadSettlement(0), 'no response proof is certified').toBeNull()
  await inviter.dispose()
  const restarted = await member('inviter', inviter.identity, inviter.rows())
  await restarted.start(groupID)
  await waitFor('the resealed HTTP send handled twice and certified', async () => {
    expect(handled).toEqual(['id-1', 'id-1'])
    expect(await restarted.outboxEntries(groupID)).toEqual([])
    expect(await restarted.outboxEvents(groupID)).toEqual([
      { kind: 'accepted' },
      { kind: 'published', topicID: first.topicID },
    ])
  })
  const after = inspect(restarted, 'inviter').groups.ports({ groupID, incarnation: 1 }).outbox
  const published = (await after.events()).find(
    (event) => event.kind === 'published' && event.entry.seq === entry.seq,
  )
  const resealedAttempt = published?.entry.lastAttempt
  if (resealedAttempt == null) throw new Error('Missing resealed app publication attempt')
  expect(resealedAttempt.topicID, 'restart retains the app topic').toBe(attempt.topicID)
  expect(resealedAttempt.publishID, 'restart replaces the original app attempt').not.toBe(
    attempt.publishID,
  )
  const resealed = attempts.find(
    ({ senderDID, publishID, topicID }) =>
      senderDID === inviter.identity.id &&
      topicID === attempt.topicID &&
      publishID === resealedAttempt.publishID,
  )
  expect(resealed?.publishID, 'restart uses a new publishID').toEqual(expect.any(String))
  expect(resealed?.payload, 'restart reseals rather than retrying old ciphertext').not.toBe(
    first.payload,
  )
  const storedAfter = await observer.fetchTopic({
    subscriberDID: joiner.identity.id,
    topicID: first.topicID,
  })
  expect(storedAfter.messages, 'two distinct publishIDs produce two hub occurrences').toHaveLength(
    2,
  )
  expect(
    joiner.received(groupID),
    'the host deduplicates both handler calls by semantic ID',
  ).toEqual([
    {
      id: 'id-1',
      text: 'x',
      epoch: (await restarted.registry.access(groupID)).epoch(),
      incarnation: 1,
      senderDID: inviter.identity.id,
    },
  ])
}, 90_000)

test('full reconstruction resumes from committed rows', async () => {
  const { hub, inviter, joiner, member } = await joinedSetup()
  const topicID = await sendHello(inviter, joiner)
  const key = { groupID, incarnation: 1 }
  await joiner.send(groupID, 'reverse cursor control', 'reverse-cursor')
  await waitFor('both HTTP members committed their application cursors', async () => {
    const published = (await inspect(joiner, 'joiner').groups.ports(key).outbox.events()).find(
      (event) => event.kind === 'published',
    )
    if (published?.kind !== 'published') throw new Error('Missing reverse publication')
    for (const [member, name] of [
      [inviter, 'inviter'],
      [joiner, 'joiner'],
    ] as const) {
      const cursor = await inspect(member, name).groups.ports(key).cursor.load(topicID)
      expect(cursor).not.toBeNull()
      if (member === inviter) expect(cursor).toBe(published.occurrence.position)
      expect(await member.outboxEntries(groupID)).toEqual([])
    }
    expect(inviter.received(groupID)).toContainEqual(
      expect.objectContaining({ id: 'reverse-cursor' }),
    )
  })
  await hub.stop()
  await inviter.send(groupID, 'accepted before disposal', 'reconstruction-pending')
  expect(await inviter.outboxEntries(groupID), 'offline send is accepted before disposal').toEqual([
    { seq: 1, status: 'accepted' },
  ])
  expect(joiner.received(groupID).some(({ id }) => id === 'reconstruction-pending')).toBe(false)
  const safetyBefore = await Promise.all([inviter.safety.status(key), joiner.safety.status(key)])
  await Promise.all([inviter.dispose(), joiner.dispose()])
  const saved = await Promise.all(
    (
      [
        [inviter, 'inviter'],
        [joiner, 'joiner'],
      ] as const
    ).map(async ([member, name], index) => {
      const device = inspect(member, name)
      const state = await device.groups.loadState(key)
      if (state == null || state.deleted) throw new Error('Missing committed state')
      return {
        member,
        name,
        rows: member.rows(),
        epoch: state.epoch,
        outbox: await device.groups.ports(key).outbox.list(),
        cursor: await device.groups.ports(key).cursor.load(topicID),
        safety: safetyBefore[index],
      }
    }),
  )
  expect(saved[0]?.outbox, 'reconstruction starts with accepted undelivered outbox work').toEqual([
    expect.objectContaining({ seq: 1, status: 'accepted' }),
  ])
  await hub.restart()
  const reconstructed: Array<HttpMember> = []
  for (const savedMember of saved.toReversed()) {
    const restarted = await member(savedMember.name, savedMember.member.identity, savedMember.rows)
    reconstructed.push(restarted)
    expect(
      await inspect(restarted, savedMember.name).groups.ports(key).cursor.load(topicID),
      'reconstruction restores the cursor before network delivery',
    ).toBe(savedMember.cursor)
    const device = inspect(restarted, savedMember.name)
    expect(
      await device.groups.ports(key).outbox.list(),
      'reconstruction keeps committed outbox entries',
    ).toEqual(savedMember.outbox)
    // Start the receiver first so resumed sends cannot mask its saved cursor.
    const owner = await restarted.start(groupID)
    expect(owner.installedKey(), 'reconstruction keeps the committed incarnation').toEqual(key)
    expect(
      (await restarted.registry.access(groupID)).epoch(),
      'reconstruction keeps the committed epoch',
    ).toBe(savedMember.epoch)
    expect(
      await device.groups.ports(key).cursor.load(topicID),
      'reconstruction keeps the committed cursor',
    ).toBe(savedMember.cursor)
    expect(
      await restarted.safety.status(key),
      'reconstruction keeps committed safety status',
    ).toEqual(savedMember.safety)
  }
  const [receiver, sender] = reconstructed
  if (sender == null || receiver == null) throw new Error('Missing reconstructed members')
  await waitFor('the committed outbox send delivered after full HTTP reconstruction', async () => {
    expect(receiver.received(groupID)).toEqual([
      expect.objectContaining({ id: 'reconstruction-pending', text: 'accepted before disposal' }),
    ])
    expect(await sender.outboxEntries(groupID)).toEqual([])
    expect(
      (await sender.outboxEvents(groupID)).filter(({ kind }) => kind === 'published'),
    ).toHaveLength(2)
  })
  await sender.send(groupID, 'after full reconstruction', 'reconstructed-1')
  await waitFor('the next send delivered after full HTTP reconstruction', async () => {
    expect(receiver.received(groupID)).toEqual([
      expect.objectContaining({ id: 'reconstruction-pending', text: 'accepted before disposal' }),
      expect.objectContaining({ id: 'reconstructed-1', text: 'after full reconstruction' }),
    ])
    expect(await sender.outboxEntries(groupID)).toEqual([])
    const published = (await inspect(sender, 'inviter').groups.ports(key).outbox.events()).findLast(
      (event) => event.kind === 'published',
    )
    if (published?.kind !== 'published') throw new Error('Missing reconstructed publication')
    expect(await inspect(receiver, 'joiner').groups.ports(key).cursor.load(topicID)).toBe(
      published.occurrence.position,
    )
  })
}, 110_000)

test('HTTP disposal joins a held handler after its completion coverage is withdrawn', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  const { inviter, joiner } = await setup(
    {},
    {
      beforePosted: async () => {
        entered.resolve()
        await release.promise
      },
    },
  )
  try {
    await inviter.invite(groupID, joiner)
    expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
    await joiner.start(groupID)
    await inviter.send(groupID, 'held during disposal', 'dispose-held')
    await entered.promise
    const closing = joiner.dispose()
    release.resolve()
    await closing
    expect(joiner.received(groupID)).toEqual([
      expect.objectContaining({ id: 'dispose-held', text: 'held during disposal' }),
    ])
    expect(joiner.rows().pending?.size ?? 0).toBe(0)
  } finally {
    release.resolve()
  }
})

test('HTTP disposal during completion apply rolls back and reopens without duplicate delivery', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(13) })
  const seal = codec.seal.bind(codec)
  let armed = false
  let held = false
  codec.seal = async (bytes, aad) => {
    const sealed = await seal(bytes, aad)
    const address: Array<unknown> = JSON.parse(new TextDecoder().decode(aad))
    if (armed && !held && address[3] === 'cursor') {
      held = true
      entered.resolve()
      await release.promise
    }
    return sealed
  }
  const { inviter, joiner, member } = await setup(
    {},
    {
      atRest: codec,
      beforePosted: async () => {
        armed = true
      },
    },
  )
  try {
    await inviter.invite(groupID, joiner)
    expect(await joiner.acceptWelcomes()).toEqual([{ groupID, incarnation: 1 }])
    await joiner.start(groupID)
    await inviter.send(groupID, 'mid-apply disposal', 'dispose-mid-apply')
    await entered.promise
    const closing = joiner.dispose().then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    release.resolve()
    expect(await closing, 'member disposal must join a withdrawn apply without rejecting').toEqual({
      ok: true,
    })
    expect(joiner.rows().pending?.size ?? 0).toBe(0)
    const reopened = await member('joiner', joiner.identity, joiner.rows())
    await reopened.start(groupID)
    const published = (
      await inspect(inviter, 'inviter').groups.ports({ groupID, incarnation: 1 }).outbox.events()
    ).find((event) => event.kind === 'published')
    if (published?.kind !== 'published') throw new Error('Missing mid-apply publication')
    await waitFor('done-marker reconstruction commits the cursor after disposal', async () => {
      expect(
        await inspect(reopened, 'joiner')
          .groups.ports({ groupID, incarnation: 1 })
          .cursor.load(published.occurrence.topicID),
      ).toBe(published.occurrence.position)
    })
    expect([...joiner.received(groupID), ...reopened.received(groupID)]).toEqual([
      expect.objectContaining({ id: 'dispose-mid-apply', text: 'mid-apply disposal' }),
    ])
  } finally {
    release.resolve()
  }
})

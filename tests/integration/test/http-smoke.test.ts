import type { OwnIdentity } from '@kokuin/token'
import {
  createMemoryDevicePersistence,
  createMemoryPackageStores,
  createMemoryTransaction,
} from '@kumiai/mls-rpc/testing'
import { expect, onTestFinished, test, vi } from 'vitest'

import { createDeterministicAtRestCodec } from '../../../packages/mls-rpc/test/fixtures/at-rest.js'
import { startHttpHub } from './fixtures/http-hub.js'
import { createHttpMember, type HttpMember } from './fixtures/http-member.js'

const groupID = 'http-smoke'
const atRest = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(13) })

async function waitFor(name: string, check: () => void | Promise<void>) {
  try {
    await vi.waitFor(check, { timeout: 20_000 })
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

async function setup() {
  const hub = await startHttpHub()
  const members: Array<HttpMember> = []
  onTestFinished(async () => {
    await Promise.all(members.map((member) => member.dispose()))
    await hub.dispose()
  })
  async function member(
    name: string,
    identity?: OwnIdentity,
    rows?: ReturnType<HttpMember['rows']>,
  ) {
    const created = await createHttpMember({ hub, name, identity, atRest, rows })
    members.push(created)
    return created
  }
  const inviter = await member('inviter')
  const joiner = await member('joiner')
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

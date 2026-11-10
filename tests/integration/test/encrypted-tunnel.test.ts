import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf, ProtocolDefinition } from '@enkaku/protocol'
import { type RequestHandler, serve } from '@enkaku/server'
import { createBufferedPeerHubView } from '@kumiai/hub-client'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { createEncryptedHubTunnelTransport, type MailboxHub } from '@kumiai/hub-tunnel'
import { createBufferedEpochInspection } from '@kumiai/mls-rpc'
import { expect, onTestFinished, test, vi } from 'vitest'

// Fixture capabilities live in the source module graph's WeakMaps.
import * as memory from '../../../packages/mls-rpc/src/memory-transaction.js'
import { MLSEncryptor } from '../../../packages/mls-rpc/src/mls-encryptor.js'
import {
  blockRegistryMaintenance,
  drainRegistryMaintenance,
} from '../../../packages/mls-rpc/src/testing.js'
import { createRegistryLeaseFixture } from '../../../packages/mls-rpc/test/fixtures/registry-lease.js'
import { fixtureTopic } from './fixture-topic.js'
import { createWireHub } from './log-hub-over-wire.js'

const protocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
} as const satisfies ProtocolDefinition

type Protocol = typeof protocol
type ClientMessage = AnyClientMessageOf<Protocol>
type ServerMessage = AnyServerMessageOf<Protocol>

async function waitFor(name: string, check: () => void | Promise<void>) {
  try {
    await vi.waitFor(check, { timeout: 10_000 })
  } catch (cause) {
    throw new Error(`Timed out waiting for ${name}`, { cause })
  }
}

async function setup(mode: 'real-mls' | 'double') {
  const transactionCounts: Array<number> = []
  const createTransaction = memory.createMemoryTransaction
  const transactions = vi.spyOn(memory, 'createMemoryTransaction').mockImplementation((params) => {
    const database = createTransaction(params)
    const index = transactionCounts.length
    transactionCounts.push(0)
    const transact = database.transact.bind(database)
    database.transact = (...args) => {
      transactionCounts[index] = (transactionCounts[index] ?? 0) + 1
      return transact(...args)
    }
    return database
  })
  onTestFinished(() => transactions.mockRestore())
  const fixture = await createRegistryLeaseFixture(mode, 'welcome')
  const hub = createWireHub()
  onTestFinished(async () => {
    await hub.dispose()
    await fixture.close()
  })
  const access = fixture.access()
  const peer = await fixture.peerAccess()
  await fixture.drainMaintenance()
  await drainRegistryMaintenance(peer)
  const localMaintenance = fixture.blockMaintenance()
  const peerMaintenance = blockRegistryMaintenance(peer)
  onTestFinished(() => {
    localMaintenance.release()
    peerMaintenance.release()
  })
  const localIdentity = fixture.fixture().identity
  const peerIdentity = fixture.group?.sender.identity
  if (peerIdentity === undefined) throw new Error('Missing tunnel peer')
  const groupID = fixture.key.groupID
  const sessionID = crypto.randomUUID()
  const localTopic = fixtureTopic('encrypted-replies')
  const peerTopic = fixtureTopic('encrypted-requests')
  const delivered: Array<StoredMessage> = []

  function observe(connection: MailboxHub): MailboxHub {
    return {
      ...connection,
      receive: (params) => {
        const subscription = connection.receive(params)
        return {
          ...subscription,
          async *[Symbol.asyncIterator]() {
            for await (const frame of subscription) {
              delivered.push(frame)
              yield frame
            }
          },
        }
      },
    }
  }

  const localHub = observe(hub.connect(localIdentity))
  const peerHub = observe(hub.connect(peerIdentity))
  const receive = vi.spyOn(access, 'receive')
  const peerReceive = vi.spyOn(peer, 'receive')
  const localView = createBufferedPeerHubView({
    hub: localHub,
    peerDID: peerIdentity.id,
    groupID,
    epochs: createBufferedEpochInspection(access.runtime),
  })
  const localEncryptor = new MLSEncryptor({
    access,
    sourceWire: await fixture.fixture().registry.sourceWire(fixture.key),
    peerDID: peerIdentity.id,
    role: 'dialer',
  })
  const localTransport = createEncryptedHubTunnelTransport<ServerMessage, ClientMessage>({
    hub: localEncryptor.trackPublish(localView),
    encryptor: localEncryptor,
    groupID,
    sessionID,
    localDID: localIdentity.id,
    sendTopicID: peerTopic,
    receiveTopicID: localTopic,
  })
  const close = vi.fn(() => localTransport.dispose())
  const unwatchLocal = localEncryptor.watchPeerRemoval(close)

  const peerView = createBufferedPeerHubView({
    hub: peerHub,
    peerDID: localIdentity.id,
    groupID,
    epochs: createBufferedEpochInspection(peer.runtime),
  })
  const peerEncryptor = new MLSEncryptor({
    access: peer,
    sourceWire: await fixture.peerSourceWire(),
    peerDID: localIdentity.id,
    role: 'listener',
  })
  const peerTransport = createEncryptedHubTunnelTransport<ClientMessage, ServerMessage>({
    hub: peerEncryptor.trackPublish(peerView),
    encryptor: peerEncryptor,
    groupID,
    sessionID,
    localDID: peerIdentity.id,
    sendTopicID: localTopic,
    receiveTopicID: peerTopic,
  })
  const peerClose = vi.fn(() => peerTransport.dispose())
  const unwatchPeer = peerEncryptor.watchPeerRemoval(peerClose)
  const handle = vi.fn<RequestHandler<Protocol, 'echo'>>(async ({ param }) => param)
  const server = serve<Protocol>({
    transport: peerTransport,
    requireAuth: false,
    handlers: { echo: handle },
  })
  const client = new Client<Protocol>({ transport: localTransport })
  onTestFinished(async () => {
    unwatchLocal()
    unwatchPeer()
    await localTransport.dispose()
    await peerTransport.dispose()
    localView.dispose()
    peerView.dispose()
    localEncryptor.clear()
    peerEncryptor.clear()
    await client.dispose()
    await server.dispose()
  })
  // Complete both mailbox subscriptions before the first request can publish.
  await Promise.all([
    localView.subscribe({ subscriberDID: localIdentity.id, topicID: localTopic }),
    peerView.subscribe({ subscriberDID: peerIdentity.id, topicID: peerTopic }),
  ])
  return {
    fixture,
    transactionCounts: () => [...transactionCounts],
    access,
    peer,
    client,
    close,
    peerClose,
    handle,
    receive,
    peerReceive,
    peerEncryptor,
    peerDID: peerIdentity.id,
    delivered,
    receiveInputs: () =>
      [...receive.mock.calls, ...peerReceive.mock.calls].reduce(
        (total, [inputs]) => total + inputs.length,
        0,
      ),
  }
}

for (const mode of ['real-mls', 'double'] as const) {
  test(`request and reply cross the encrypted tunnel / ${mode}`, async () => {
    const tunnel = await setup(mode)
    expect(await tunnel.client.request('echo', { param: 'hello' })).toBe('hello')
    expect(tunnel.delivered).toHaveLength(2)
    expect(tunnel.receiveInputs(), 'each delivered frame is opened exactly once').toBe(2)
    expect(tunnel.receiveInputs()).toBe(tunnel.delivered.length)
  })

  test(`sequential rotation keeps the tunnel / ${mode}`, async () => {
    const tunnel = await setup(mode)
    expect(await tunnel.client.request('echo', { param: 'before' })).toBe('before')
    const epoch = tunnel.access.epoch()
    await tunnel.fixture.advanceEpoch()
    expect(tunnel.access.epoch()).toBe(epoch + 1)
    expect(tunnel.peer.epoch()).toBe(epoch + 1)
    expect(await tunnel.client.request('echo', { param: 'after' })).toBe('after')
    expect(tunnel.close).not.toHaveBeenCalled()
    expect(tunnel.peerClose).not.toHaveBeenCalled()
  })

  test(`peer removal closes the tunnel once / ${mode}`, async () => {
    const tunnel = await setup(mode)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    tunnel.handle.mockImplementationOnce(async ({ param }) => {
      entered.resolve()
      await release.promise
      return param
    })
    const outstanding = tunnel.client.request('echo', { param: 'pending' })
    void outstanding.catch(() => {})
    try {
      await entered.promise
      await tunnel.fixture.removePeer()
      expect(tunnel.access.runtime.snapshot()?.members.has(tunnel.peerDID)).toBe(false)
      expect(
        tunnel.close,
        'committed removal closes the tunnel exactly once',
      ).toHaveBeenCalledOnce()
      await expect(outstanding).rejects.toThrow()
      await tunnel.fixture.setUnavailable()
      expect(tunnel.close).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
    }
  })

  test(`incarnation switch closes the tunnel once / ${mode}`, async () => {
    const tunnel = await setup(mode)
    expect(await tunnel.client.request('echo', { param: 'before switch' })).toBe('before switch')
    const incarnation = tunnel.fixture.key.incarnation
    await tunnel.fixture.switchIncarnation()
    expect(tunnel.fixture.key.incarnation).toBe(incarnation + 1)
    expect(tunnel.close).toHaveBeenCalledOnce()
    await expect(tunnel.client.request('echo', { param: 'after switch' })).rejects.toThrow()
    expect(tunnel.close).toHaveBeenCalledOnce()
  })

  test(`ephemeral tunnel traffic opens no provider transaction / ${mode}`, async () => {
    const tunnel = await setup(mode)
    await tunnel.fixture.drainMaintenance()
    await drainRegistryMaintenance(tunnel.peer)
    const transactions = tunnel.fixture.providerTransactions()
    const providerTransactions = tunnel.transactionCounts()
    expect(providerTransactions, 'both registry providers are observed').toHaveLength(2)
    expect(providerTransactions.every((count) => count > 0)).toBe(true)
    expect(await tunnel.client.request('echo', { param: 'ephemeral' })).toBe('ephemeral')
    await tunnel.fixture.drainMaintenance()
    await drainRegistryMaintenance(tunnel.peer)
    expect(tunnel.fixture.providerTransactions() - transactions).toBe(0)
    expect(tunnel.transactionCounts(), 'neither provider opens a transaction').toEqual(
      providerTransactions,
    )
    expect(tunnel.receiveInputs()).toBe(2)
  })
}

test('real MLS future frame wakes on commit and opens once', async () => {
  const tunnel = await setup('real-mls')
  const group = tunnel.fixture.group
  if (group === null) throw new Error('Missing real MLS group')
  const epoch = tunnel.access.epoch()
  // The fixture seals the actual Enkaku reply at E+1 while withholding its commit.
  vi.spyOn(tunnel.peerEncryptor, 'encrypt').mockImplementationOnce((plaintext) =>
    group.sealAhead(plaintext),
  )
  const reply = tunnel.client.request('echo', { param: 'future reply' })
  void reply.catch(() => {})
  await waitFor('future reply on the hub wire', () => {
    expect(tunnel.delivered).toHaveLength(2)
  })
  expect(tunnel.access.epoch()).toBe(epoch)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(
    tunnel.receive,
    'future frame never reaches receive before its commit',
  ).not.toHaveBeenCalled()
  await tunnel.fixture.advanceEpoch()
  expect(tunnel.access.epoch()).toBe(epoch + 1)
  expect(await reply).toBe('future reply')
  expect(
    tunnel.receive,
    'the epoch notification releases exactly one receive',
  ).toHaveBeenCalledOnce()
  expect(tunnel.receive.mock.calls[0]?.[0]).toHaveLength(1)
  expect(await tunnel.receive.mock.results[0]?.value).toMatchObject([{ kind: 'opened' }])
  const frame = tunnel.receive.mock.calls[0]?.[0][0]?.ciphertext
  if (frame === undefined) throw new Error('Missing opened future frame')
  expect(tunnel.fixture.opens(frame)).toBe(1)
  expect(tunnel.close).not.toHaveBeenCalled()
})

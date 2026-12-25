import { HubErrors } from '@kumiai/hub-protocol'
import { RollbackSuspectedError } from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { activationScenario } from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function confirmedPeer() {
  const { wire, creator } = await activationScenario({ variant: 'ordinary', cleanup })
  await creator.peer.resync()
  const send = () =>
    creator.peer.protocol('chat').dispatch('chat/changed', { data: { sent: true } })
  await send()
  const appTopicID = wire.publicationAttempts.at(-1)?.topicID
  if (appTopicID == null) throw new Error('Missing application topic')
  return {
    wire,
    creator,
    send,
    appTopicID,
    rollbacks: () => creator.notices.filter(({ kind }) => kind === 'rollbackSuspected'),
    binds: () => wire.requests.filter((procedure) => procedure === 'hub/v1/chain/bind'),
  }
}

test('a send on a confirmed topic makes one request', async () => {
  const f = await confirmedPeer()
  f.wire.requests.length = 0
  await f.send()
  expect(f.wire.requests).toEqual(['hub/v1/publish'])
})

test('a lost binding is reported when the hub refuses a send', async () => {
  const f = await confirmedPeer()
  const binds = f.binds().length
  f.wire.loseBinding(f.appTopicID)
  await expect(f.send()).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(f.rollbacks()).toHaveLength(1)
  expect(f.binds()).toHaveLength(binds)
})

test('a refused send on a bound topic keeps its own error', async () => {
  const f = await confirmedPeer()
  f.wire.refuseNextPublication(f.appTopicID)
  await expect(f.send()).rejects.toSatisfy((error) =>
    HubErrors.isDirect(error, 'INVALID_STATEMENT'),
  )
  expect(f.rollbacks()).toEqual([])
})

test('a lost binding is reported after the hub refuses a read', async () => {
  const f = await confirmedPeer()
  const binds = f.binds().length
  f.wire.loseBinding(f.appTopicID)
  await vi.waitFor(async () => {
    await f.creator.peer.retryAppDelivery()
    expect(f.rollbacks()).not.toHaveLength(0)
  }, 20_000)
  expect(f.binds()).toHaveLength(binds)
})

test('a lost binding is reported after the hub refuses a stored send', async () => {
  const f = await confirmedPeer()
  const binds = f.binds().length
  f.wire.loseBinding(f.appTopicID)
  await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { sent: true } })
  await vi.waitFor(() => expect(f.rollbacks()).not.toHaveLength(0), 20_000)
  expect(f.binds()).toHaveLength(binds)
})

test('a lost binding is reported after a reconnect', async () => {
  const f = await confirmedPeer()
  const binds = f.binds().length
  f.wire.loseBinding(f.appTopicID)
  await f.creator.connection.goOffline()
  await f.creator.connection.goOnline()
  await vi.waitFor(() => expect(f.rollbacks()).not.toHaveLength(0), 20_000)
  await expect(f.creator.peer.resync()).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(f.binds()).toHaveLength(binds)
})

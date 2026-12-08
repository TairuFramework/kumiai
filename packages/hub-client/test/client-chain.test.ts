import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { PublishParams } from '@kumiai/hub-protocol'
import {
  ChainExistsError,
  ControllerStaleError,
  EpochKeyMismatchError,
  HUB_ERROR_CODES,
  type HubProtocol,
  InvalidStatementError,
  NodeUnknownError,
  ProofRequiredError,
  StaleEpochError,
  SupersededError,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { fromUTF, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { asHubError } from '../src/hub-errors.js'
import { createHubLike } from '../src/hub-like.js'

const chainErrors = [
  [HUB_ERROR_CODES.chainExists, ChainExistsError],
  [HUB_ERROR_CODES.topicInUse, TopicInUseError],
  [HUB_ERROR_CODES.staleEpoch, StaleEpochError],
  [HUB_ERROR_CODES.superseded, SupersededError],
  [HUB_ERROR_CODES.nodeUnknown, NodeUnknownError],
  [HUB_ERROR_CODES.controllerStale, ControllerStaleError],
  [HUB_ERROR_CODES.epochKeyMismatch, EpochKeyMismatchError],
  [HUB_ERROR_CODES.proofRequired, ProofRequiredError],
  [HUB_ERROR_CODES.invalidStatement, InvalidStatementError],
] as const

test.each(chainErrors)('converts %s to its domain error', (code, ErrorClass) => {
  const error = asHubError(new RequestError({ code, message: 'chain request refused' }))
  expect(error).toBeInstanceOf(ErrorClass)
  expect(error).toHaveProperty('message', 'chain request refused')
})

test.each(chainErrors)('%s leaves the hub-like adapter usable', async (_code, ErrorClass) => {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const serverIdentity = randomIdentity()
  const identity = randomIdentity()
  const base = createMemoryStore()
  const publish = base.publish
  let refused = true
  const store = {
    ...base,
    publish: async (params: PublishParams) => {
      if (refused) throw new ErrorClass('chain request refused')
      return await publish(params)
    },
  }
  const hub = createHub({
    identity: serverIdentity,
    store,
    transport: transports.server,
    purge: false,
  })
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    createClient: () =>
      new Client<HubProtocol>({
        identity,
        serverID: serverIdentity.id,
        transport: transports.client,
      }),
  })
  const topicID = toB64U(crypto.getRandomValues(new Uint8Array(32)))
  const params = { senderDID: identity.id, topicID, payload: fromUTF('member message') }
  try {
    await expect(adapter.publish(params)).rejects.toBeInstanceOf(ErrorClass)
    refused = false
    await expect(adapter.publish(params)).resolves.toEqual({ sequenceID: expect.any(String) })
    await adapter.subscribe({ subscriberDID: identity.id, topicID })
    expect((await adapter.fetchTopic?.({ subscriberDID: identity.id, topicID }))?.gap).toBe(false)
  } finally {
    await adapter.dispose()
    await hub.server.dispose()
    await transports.dispose()
  }
})

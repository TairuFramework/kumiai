import { inspect } from 'node:util'
import type { ProtocolDefinition } from '@enkaku/protocol'
import type { ProcedureHandlers } from '@enkaku/server'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const ledger = {
  'ledger/head': {
    type: 'request',
    param: { type: 'object' },
    result: {
      type: 'object',
      properties: { sequence: { type: 'integer' }, digest: { type: 'string' } },
      required: ['sequence', 'digest'],
      additionalProperties: false,
    },
  },
  'ledger/closed': { type: 'request', param: { type: 'object' }, result: { type: 'null' } },
  'ledger/touch': { type: 'request', param: { type: 'object' } },
  'ledger/follow': {
    type: 'stream',
    param: { type: 'object' },
    receive: { type: 'integer' },
    result: { type: 'object' },
  },
} as const satisfies ProtocolDefinition

type Protocols = { ledger: typeof ledger }
type Handlers = Partial<ProcedureHandlers<typeof ledger>>

const head = { sequence: 12, digest: 'k2jmZ0' }
const secret = 'text-of-the-reply'

function wrongHandler(value: unknown) {
  return (() => value) as unknown as () => typeof head
}

const wrongHead = wrongHandler({ sequence: secret, digest: 'k2jmZ0' })

function group() {
  const hub = new FakeHub()
  return async (localDID: string, handlers: Handlers = {}, suppress?: { jitterMs: number }) => {
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto: createFakeCrypto({ epoch: 1, localDID }),
      localDID,
      protocols: { ledger },
      handlers: { ledger: handlers as ProcedureHandlers<typeof ledger> },
      suppress,
    })
    onTestFinished(() => peer.dispose())
    const surface = peer.protocol('ledger')
    await surface.to(localDID)
    return surface
  }
}

describe('replies of the group', () => {
  test('a request succeeds when one device answers wrongly and another correctly', async () => {
    const join = group()
    const wrong = vi.fn(wrongHead)
    const alice = await join('alice')
    await join('bob', { 'ledger/head': wrong })
    await join('carol', { 'ledger/head': () => head }, { jitterMs: 20 })
    await expect(alice.request('ledger/head', { param: {} })).resolves.toEqual(head)
    expect(wrong).toHaveBeenCalledOnce()
  })

  test('a request with only wrong answers times out as without an answer', async () => {
    const join = group()
    const wrong = vi.fn(wrongHead)
    const alice = await join('alice')
    await join('bob', { 'ledger/head': wrong })
    const failure = await alice
      .request('ledger/head', { param: {}, timeoutMs: 100, errorThreshold: 1 })
      .catch((error: unknown) => error)
    expect(wrong).toHaveBeenCalledOnce()
    expect(String(failure)).toContain('timed out after 100ms')
  })

  test('a wrong answer does not count towards a quorum', async () => {
    const join = group()
    const alice = await join('alice')
    await join('bob', { 'ledger/head': wrongHead })
    await join('carol', { 'ledger/head': () => head })
    const onReply = vi.fn()
    const options = { param: {}, quorum: 1, onReply }
    const replies = await alice.gather('ledger/head', options)
    expect(replies).toEqual([{ senderDID: 'carol', value: head }])
    expect(onReply).toHaveBeenCalledExactlyOnceWith(replies[0])
  })

  test('a declared null needs a returned null, and no result schema accepts any reply', async () => {
    const join = group()
    const alice = await join('alice')
    await join('bob', {
      'ledger/closed': wrongHandler(undefined) as unknown as () => null,
      'ledger/touch': () => undefined,
    })
    await join('carol', { 'ledger/closed': () => null, 'ledger/touch': () => undefined })
    await expect(alice.gather('ledger/closed', { param: {}, quorum: 1 })).resolves.toEqual([
      { senderDID: 'carol', value: null },
    ])
    await expect(alice.gather('ledger/touch', { param: {}, quorum: 2 })).resolves.toHaveLength(2)
  })
})

describe('replies of one device', () => {
  test('a wrong result fails its own call without text of the reply', async () => {
    const join = group()
    const alice = await join('alice')
    const answers = [{ sequence: secret, digest: 'k2jmZ0' }, head]
    await join('bob', { 'ledger/head': () => answers.shift() as typeof head })
    const client = await alice.to('bob')
    const failure = await client
      .request('ledger/head', { param: {} })
      .catch((error: unknown) => error)
    expect(failure).toMatchObject({
      code: 'EK09',
      data: { reason: 'INVALID_REPLY', procedure: 'ledger/head' },
    })
    expect(inspect(failure, { depth: 10 })).not.toContain(secret)
    await expect(client.request('ledger/head', { param: {} })).resolves.toEqual(head)
  })

  test('a wrong stream value ends the call and stops the handler', async () => {
    const join = group()
    const alice = await join('alice')
    const stopped = Promise.withResolvers<void>()
    await join('bob', {
      'ledger/follow': async ({ signal, writable }) => {
        signal.addEventListener('abort', () => stopped.resolve())
        const writer = (writable as WritableStream<unknown>).getWriter()
        await writer.write(1)
        await writer.write(secret)
        await stopped.promise
        return {}
      },
    })
    const client = await alice.to('bob')
    const call = client.createStream('ledger/follow', { param: {} })
    const failure = expect(call).rejects.toMatchObject({ data: { reason: 'INVALID_REPLY' } })
    const reader = call.readable.getReader()
    await expect(reader.read()).resolves.toEqual({ done: false, value: 1 })
    await expect(reader.read()).rejects.toMatchObject({ data: { reason: 'INVALID_REPLY' } })
    await failure
    await stopped.promise
  })
})

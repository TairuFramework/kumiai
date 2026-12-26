import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { createMemoryBus } from '../src/bus.js'
import { BroadcastClient } from '../src/client.js'
import { createBroadcastResponder, suppressible } from '../src/responder.js'
import { createBroadcastTransport } from '../src/transport.js'

const TOPIC = 'members'
const PROCEDURE = 'group/ledger-head'
const REQUEST_ID = 'request-1'
const head = { sequence: 12, digest: 'k2jmZ0' }
const wrongHead = { sequence: 'twelve', digest: 'k2jmZ0' }

function isHead(value: unknown): value is typeof head {
  if (typeof value !== 'object' || value == null) return false
  return 'sequence' in value && typeof value.sequence === 'number'
}

type ReplyParams = { from: string; prc?: string; ok?: unknown; err?: unknown }

function setup() {
  const bus = createMemoryBus()
  const debug = vi.fn()
  const client = new BroadcastClient({
    logger: { debug },
    transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    runtime: createRuntime({ getRandomID: () => REQUEST_ID }),
  })
  const members = createBroadcastTransport({ topicID: TOPIC, bus })
  const sent = defer<void>()
  bus.subscribe({ topicID: TOPIC, onMessage: () => sent.resolve() })
  onTestFinished(async () => {
    await client.dispose()
    await members.dispose()
  })
  async function reply({ from, prc = PROCEDURE, ...data }: ReplyParams): Promise<void> {
    await sent.promise
    await members.write({
      payload: { typ: 'ctrl', prc, data: { kind: 'res', rid: REQUEST_ID, ...data } },
      senderDID: from,
    })
  }
  return { bus, client, debug, reply }
}

describe('a request with acceptReply', () => {
  test('resolves with the first accepted reply', async () => {
    const { client, reply } = setup()
    const result = client.request({ prc: PROCEDURE, acceptReply: isHead })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:carol', ok: head })
    await expect(result).resolves.toEqual(head)
  })

  test('writes one debug line with the procedure for a refused reply', async () => {
    const { client, debug, reply } = setup()
    const result = client.request({ prc: PROCEDURE, acceptReply: isHead })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:carol', ok: head })
    await result
    expect(debug.mock.calls).toEqual([['Broadcast reply refused', { procedure: PROCEDURE }]])
  })

  test('accepts a later correct reply of the same member', async () => {
    const { client, reply } = setup()
    const result = client.request({ prc: PROCEDURE, acceptReply: isHead })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:bob', ok: head })
    await expect(result).resolves.toEqual(head)
  })

  test('times out when every reply is refused, as without any reply', async () => {
    const { client, reply } = setup()
    const options = { prc: PROCEDURE, acceptReply: isHead, errorThreshold: 1, timeoutMs: 50 }
    const failure = client.request(options).catch((error: unknown) => error)
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:carol' })
    const unanswered = await client.request(options).catch((error: unknown) => error)
    expect(unanswered).toBeInstanceOf(Error)
    expect(await failure).toEqual(unanswered)
  })

  test('a check that throws refuses the reply and keeps the client reading', async () => {
    const { client, reply } = setup()
    const acceptReply = vi.fn(isHead).mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded')
    })
    const result = client.request({ prc: PROCEDURE, acceptReply })
    await reply({ from: 'did:key:bob', ok: head })
    await reply({ from: 'did:key:carol', ok: head })
    await expect(result).resolves.toEqual(head)
    expect(acceptReply).toHaveBeenCalledTimes(2)
  })
})

describe('a gather with acceptReply', () => {
  test('writes one debug line with the procedure for a refused reply', async () => {
    const { client, debug, reply } = setup()
    const result = client.gather({ prc: PROCEDURE, acceptReply: isHead, quorum: 1 })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:carol', ok: head })
    await expect(result).resolves.toHaveLength(1)
    expect(debug.mock.calls).toEqual([['Broadcast reply refused', { procedure: PROCEDURE }]])
  })

  test('refused replies do not count towards the quorum and are not passed on', async () => {
    const { client, reply } = setup()
    const onReply = vi.fn()
    const gathered = client.gather({ prc: PROCEDURE, acceptReply: isHead, quorum: 2, onReply })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:carol', ok: head })
    await reply({ from: 'did:key:dave', ok: head })
    const accepted = [
      { senderDID: 'did:key:carol', value: head },
      { senderDID: 'did:key:dave', value: head },
    ]
    await expect(gathered).resolves.toEqual(accepted)
    expect(onReply.mock.calls).toEqual(accepted.map((entry) => [entry]))
  })

  test('counts a member that answers wrongly first and correctly later', async () => {
    const { client, reply } = setup()
    const gathered = client.gather({ prc: PROCEDURE, acceptReply: isHead, quorum: 1 })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await reply({ from: 'did:key:bob', ok: head })
    await expect(gathered).resolves.toEqual([{ senderDID: 'did:key:bob', value: head }])
  })

  test('returns no reply when every reply is refused', async () => {
    const { client, reply } = setup()
    const gathered = client.gather({ prc: PROCEDURE, acceptReply: isHead, timeoutMs: 50 })
    await reply({ from: 'did:key:bob', ok: wrongHead })
    await expect(gathered).resolves.toEqual([])
  })
})

test('an error reply whose error is no text is ignored', async () => {
  const { client, reply } = setup()
  const result = client.request({ prc: PROCEDURE, errorThreshold: 1 })
  await reply({ from: 'did:key:bob', err: { code: 1 } })
  await reply({ from: 'did:key:carol', ok: head })
  await expect(result).resolves.toEqual(head)
})

describe('a suppressible handler with acceptReply', () => {
  async function askNextToWrongReply(prc: string) {
    const { bus, client, reply } = setup()
    const waited = defer<void>()
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'did:key:carol',
      requestHandlers: {
        [PROCEDURE]: suppressible({ handler: () => head, acceptReply: isHead }),
      },
      sleep: () => waited.promise,
    })
    onTestFinished(() => responder.dispose())
    const seen = defer<void>()
    const observer = createBroadcastTransport({ topicID: TOPIC, bus })
    onTestFinished(() => observer.dispose())
    void (async () => {
      for await (const { payload } of observer) {
        if ((payload.data as { kind?: string }).kind === 'res') seen.resolve()
      }
    })()
    const result = client.request({ prc: PROCEDURE, acceptReply: isHead, timeoutMs: 200 })
    await reply({ from: 'did:key:bob', prc, ok: wrongHead })
    await seen.promise
    waited.resolve()
    return result
  }

  test('still answers after a reply of another member that it refuses', async () => {
    await expect(askNextToWrongReply(PROCEDURE)).resolves.toEqual(head)
  })

  test('still answers after a reply that names another procedure', async () => {
    await expect(askNextToWrongReply('group/other')).resolves.toEqual(head)
  })
})

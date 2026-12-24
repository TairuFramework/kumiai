import { RequestError, RequestTimeoutError } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import { decodeFrame, encodeFrame } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import {
  createDirectedClient,
  createUnroutedTagResponder,
  DEFAULT_DIRECTED_REQUEST_TIMEOUT_MS,
  type InboundPath,
  type OpenedInbound,
} from '../src/directed.js'
import { decodeDirectedPayload } from '../src/directed-tag.js'
import type { HubMux } from '../src/hub-mux.js'
import { createGroupPeer } from '../src/peer.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

const alpha = {
  ping: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies ProtocolDefinition

const beta = {
  ping: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies ProtocolDefinition

type CallerProtocols = { alpha: typeof alpha; beta: typeof beta }
type RecipientProtocols = { alpha: typeof alpha }

function makeCaller(hub: FakeHub, localDID: string) {
  return createGroupPeer<CallerProtocols>({
    logSource: 'loopback:test',
    hub,
    crypto: createFakeCrypto({ epoch: 1, localDID }),
    localDID,
    protocols: { alpha, beta },
    handlers: { alpha: {}, beta: {} } as never,
  })
}

function makeRecipientAlphaOnly(hub: FakeHub, localDID: string) {
  return createGroupPeer<RecipientProtocols>({
    logSource: 'loopback:test',
    hub,
    crypto: createFakeCrypto({ epoch: 1, localDID }),
    localDID,
    protocols: { alpha },
    handlers: {
      alpha: {
        ping: () => ({ from: 'alpha' }),
      },
    } as never,
  })
}

describe('unrouted directed tag is NACKed, not silently dropped', () => {
  test('a unary request to a protocol the recipient does not serve rejects, well under the default timeout', async () => {
    const hub = new FakeHub()
    const a = makeCaller(hub, 'a')
    const b = makeRecipientAlphaOnly(hub, 'b')
    await flush()

    const betaClient = await a.protocol('beta').to('b')
    const started = Date.now()
    let rejected: unknown
    try {
      await betaClient.request('ping', { param: {} })
      throw new Error('expected the beta request to reject')
    } catch (error) {
      rejected = error
    }
    const elapsed = Date.now() - started

    expect(elapsed).toBeLessThan(2_000)
    expect(DEFAULT_DIRECTED_REQUEST_TIMEOUT_MS).toBe(30_000)
    expect(rejected).toBeInstanceOf(RequestError)
    expect((rejected as RequestError).name).not.toBe('RequestTimeoutError')
    expect(EnkakuErrors.isDirect(rejected, 'INVALID_MESSAGE')).toBe(true)

    await a.dispose()
    await b.dispose()
  })

  test('a served protocol on the same recipient still works — the responder only NACKs unrouted tags', async () => {
    const hub = new FakeHub()
    const a = makeCaller(hub, 'a')
    const b = makeRecipientAlphaOnly(hub, 'b')
    await flush()

    const alphaClient = await a.protocol('alpha').to('b')
    const result = await alphaClient.request('ping', { param: {} })
    expect(result).toEqual({ from: 'alpha' })

    await a.dispose()
    await b.dispose()
  })
})

type OpenedFrameParams = {
  protocol: string
  senderDID: string
  typ: string
  rid: string
}

function openedFrame({ protocol, senderDID, typ, rid }: OpenedFrameParams): OpenedInbound {
  const payload = encodeFrame({
    v: 1,
    sessionID: 'session-1',
    seq: 0,
    kind: 'message',
    body: { header: {}, payload: { typ, rid } },
  })
  return { sequenceID: '', senderDID, topicID: 'inbox', protocol, payload }
}

describe('the responder answers only what it should', () => {
  test('no ping-pong: a reply-typed frame tagged for an unregistered protocol publishes nothing', async () => {
    const publish = vi.fn(async () => ({ sequenceID: '1' }))
    const mux = { mailbox: { publish } } as unknown as HubMux
    let deliver: ((m: OpenedInbound) => void) | undefined
    const inbound: InboundPath = (onOpened) => {
      deliver = onOpened
      return () => {}
    }
    const responder = createUnroutedTagResponder({
      mux,
      localDID: 'me',
      inbound,
      isRegistered: (name) => name === 'alpha',
      sealReply: async (did, tagged) => ({ topicID: `inbox:${did}`, payload: tagged }),
    })

    for (const typ of ['error', 'result', 'receive']) {
      deliver?.(openedFrame({ protocol: 'beta', senderDID: 'caller', typ, rid: 'rid-1' }))
    }
    deliver?.(openedFrame({ protocol: 'alpha', senderDID: 'caller', typ: 'request', rid: 'rid-2' }))
    await flush()
    expect(publish).not.toHaveBeenCalled()

    deliver?.(openedFrame({ protocol: 'beta', senderDID: 'caller', typ: 'request', rid: 'rid-3' }))
    await flush()
    expect(publish).toHaveBeenCalledTimes(1)

    responder.dispose()
  })

  test('serialised NACKs publish in enqueue order even when the seal reorders, so neither is stale-dropped', async () => {
    const publishedSeqs: Array<number> = []
    const publish = vi.fn(async ({ payload }: { payload: Uint8Array }) => {
      publishedSeqs.push(decodeFrame(decodeDirectedPayload(payload).frame).seq)
      return { sequenceID: String(publishedSeqs.length) }
    })
    const mux = { mailbox: { publish } } as unknown as HubMux
    let deliver: ((m: OpenedInbound) => void) | undefined
    const inbound: InboundPath = (onOpened) => {
      deliver = onOpened
      return () => {}
    }

    let firstSeen = false
    let releaseFirst: (() => void) | undefined
    const sealReply = async (did: string, tagged: Uint8Array) => {
      if (!firstSeen) {
        firstSeen = true
        await new Promise<void>((r) => {
          releaseFirst = r
        })
      }
      return { topicID: `inbox:${did}`, payload: tagged }
    }

    const responder = createUnroutedTagResponder({
      mux,
      localDID: 'me',
      inbound,
      isRegistered: (name) => name === 'alpha',
      sealReply,
    })

    deliver?.(openedFrame({ protocol: 'beta', senderDID: 'caller', typ: 'request', rid: 'rid-0' }))
    deliver?.(openedFrame({ protocol: 'beta', senderDID: 'caller', typ: 'request', rid: 'rid-1' }))
    await flush()
    expect(publishedSeqs).toEqual([])

    releaseFirst?.()
    await flush()
    expect(publishedSeqs).toEqual([0, 1])

    responder.dispose()
  })
})

describe('the default request timeout is the unary backstop', () => {
  test('a unary request the recipient never answers rejects on the caller-supplied timeout', async () => {
    const hub = new FakeHub()
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'a' })
    const inbound: InboundPath = () => () => {}
    const { client, dispose } = createDirectedClient<typeof alpha>({
      mux: { mailbox: hub } as unknown as HubMux,
      localDID: 'a',
      memberDID: 'gone',
      sendTopicID: 'send',
      receiveTopicID: 'recv',
      inbound,
      wrap: crypto.wrap,
      protocol: 'alpha',
      requestTimeoutMs: 150,
    })

    const started = Date.now()
    let rejected: unknown
    try {
      await client.request('ping', { param: {} })
      throw new Error('expected the request to reject')
    } catch (error) {
      rejected = error
    }
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(2_000)
    expect(rejected).toBeInstanceOf(RequestTimeoutError)
    expect((rejected as RequestTimeoutError).name).toBe('RequestTimeoutError')

    await dispose()
  })
})

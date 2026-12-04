import type { GatheredReply } from '@kumiai/broadcast'
import { expectTypeOf, test } from 'vitest'

import type { createGroupPeer, InternalSurface, ProtocolSurface } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'

test('protocol surface types (checked by tsc, not run)', () => {})

const chat = defineGroupProtocol({
  'chat/posted': {
    type: 'event',
    data: { type: 'object', properties: { text: { type: 'string' }, n: { type: 'number' } } },
  },
  'chat/ask': { type: 'request', param: { type: 'object' }, result: { type: 'string' } },
  'chat/lookup': {
    type: 'request',
    param: { type: 'object', properties: { n: { type: 'number' } } },
    result: { type: 'string' },
  },
  'chat/ping': { type: 'event' },
  'chat/noop': { type: 'request' },
})
type Protocols = { chat: typeof chat }

// @ts-expect-error ProtocolSurface takes exactly one type argument; its defs maps are not caller-forgeable
type _Forged = ProtocolSurface<typeof chat, never, never>

// Never called at runtime; present only for `tsc` to check. Every `@ts-expect-error` fires only if
async function _protocolSurfaceTypes(peer: ReturnType<typeof createGroupPeer<Protocols>>) {
  const chat = peer.protocol('chat')

  await chat.dispatch('chat/posted', { data: { text: 'hi' } })
  // @ts-expect-error unknown procedure name
  await chat.dispatch('chat/nope', { data: {} })
  // @ts-expect-error dispatch rejects a request procedure
  await chat.dispatch('chat/ask', { data: {} })
  // @ts-expect-error wrong data field type
  await chat.dispatch('chat/posted', { data: { n: 'not a number' } })

  const answer = await chat.request('chat/ask', { param: {} })
  expectTypeOf(answer).toEqualTypeOf<string>()
  await chat.request('chat/ask', { param: {}, timeoutMs: 10 })
  // @ts-expect-error request rejects an event procedure
  await chat.request('chat/posted', { param: {} })
  // @ts-expect-error wrong param field type
  await chat.request('chat/lookup', { param: { n: 'x' } })

  const replies = await chat.gather('chat/ask', { param: {} })
  expectTypeOf(replies).toEqualTypeOf<Array<GatheredReply<string>>>()
  await chat.gather('chat/ask', {
    param: {},
    onReply(reply) {
      const text: string = reply.value
      void text
    },
    signal: new AbortController().signal,
  })

  await chat.dispatch('chat/ping')
  // @ts-expect-error no-data event rejects a data payload
  await chat.dispatch('chat/ping', { data: { x: 1 } })

  await chat.request('chat/noop')
  await chat.request('chat/noop', { timeoutMs: 5 })
  // @ts-expect-error no-param request rejects a param
  await chat.request('chat/noop', { param: {} })
  const nores = await chat.request('chat/noop')
  expectTypeOf(nores).toEqualTypeOf<void>()
}

type ConfigOf<F, Name extends string> = F extends (prc: Name, ...args: infer A) => unknown
  ? A[0]
  : never
type ReturnOfMethod<F> = F extends (...args: Array<never>) => infer R ? R : never

function _internalConformsToPublic(internal: InternalSurface) {
  type Public = ProtocolSurface<typeof chat>

  const dispatchConfig: ConfigOf<typeof internal.dispatch, 'chat/posted'> = {} as ConfigOf<
    Public['dispatch'],
    'chat/posted'
  >
  void dispatchConfig
  const requestConfig: ConfigOf<typeof internal.request, 'chat/ask'> = {} as ConfigOf<
    Public['request'],
    'chat/ask'
  >
  void requestConfig
  const gatherConfig: ConfigOf<typeof internal.gather, 'chat/ask'> = {} as ConfigOf<
    Public['gather'],
    'chat/ask'
  >
  void gatherConfig

  const toReturn: ReturnOfMethod<typeof internal.to> = {} as ReturnOfMethod<Public['to']>
  void toReturn
}

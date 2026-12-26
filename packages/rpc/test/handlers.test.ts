import { EventEmitter } from '@sozai/event'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { adaptBusHandlers } from '../src/handlers.js'

const protocol = {
  compute: {
    type: 'request',
    param: { type: 'integer' },
    result: { type: 'integer' },
  },
  notify: {
    type: 'event',
    data: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
} as const

const protocolWithStreamChannel = {
  ...protocol,
  streamProc: {
    type: 'stream',
    param: { type: 'object' },
    receive: { type: 'object' },
    result: { type: 'object' },
  },
  channelProc: {
    type: 'channel',
    param: { type: 'object' },
    send: { type: 'object' },
    receive: { type: 'object' },
    result: { type: 'object' },
  },
} as const

describe('adaptBusHandlers', () => {
  test('rejects a request whose param fails schema validation', async () => {
    const { requestHandlers } = adaptBusHandlers({
      protocol: protocol as never,
      handlers: {
        compute: ({ param }: { param: number }) => param + 1,
      },
    })
    const { compute } = requestHandlers
    if (compute === undefined) throw new Error('compute handler missing')
    const failure = await Promise.resolve(compute({ prm: 'not-a-number', context: {} })).catch(
      (error: unknown) => error,
    )
    expect(failure).toEqual(new Error('Invalid input'))
    expect(failure).not.toHaveProperty('cause')
    expect(failure).not.toHaveProperty('value')
  })

  test('accepts a request whose param passes validation', async () => {
    const { requestHandlers } = adaptBusHandlers({
      protocol: protocol as never,
      handlers: {
        compute: ({ param }: { param: number }) => param + 1,
      },
    })
    const { compute } = requestHandlers
    if (compute === undefined) throw new Error('compute handler missing')
    await expect(Promise.resolve(compute({ prm: 41, context: {} }))).resolves.toBe(42)
  })

  test('drops an event whose data fails validation and never calls the handler', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => diagnostic.mockRestore())
    const handler = vi.fn()
    const { events } = adaptBusHandlers({
      protocol: protocol as never,
      handlers: { notify: handler },
    })
    await events.emit('notify', { data: { id: 123 }, senderDID: 'did:x' })
    expect(handler).not.toHaveBeenCalled()
    expect(diagnostic.mock.calls).toEqual([
      [expect.stringMatching(/Dropped invalid event "notify"$/)],
    ])
  })

  test('delivers a valid event to the handler with the authenticated sender', async () => {
    const seen: Array<unknown> = []
    const { events } = adaptBusHandlers({
      protocol: protocol as never,
      handlers: {
        notify: (ctx: { data?: unknown; message: { payload: { iss?: string } } }) => {
          seen.push({ data: ctx.data, iss: ctx.message.payload.iss })
        },
      },
    })
    await events.emit('notify', { data: { id: 'abc' }, senderDID: 'did:sender' })
    expect(seen).toEqual([{ data: { id: 'abc' }, iss: 'did:sender' }])
  })

  test('forwards the responder-supplied signal into the request handler', async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const { requestHandlers } = adaptBusHandlers({
      protocol: protocol as never,
      handlers: {
        compute: ({ signal }: { signal?: AbortSignal }) => {
          seen = signal
          return 0
        },
      },
    })
    const { compute } = requestHandlers
    if (compute === undefined) throw new Error('compute handler missing')
    await Promise.resolve(compute({ prm: 1, context: { signal: controller.signal } }))
    expect(seen).toBe(controller.signal)
  })

  test('refuses a value whose schema cannot be compiled, with a report of its procedure', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => diagnostic.mockRestore())
    const handler = vi.fn()
    const { requestHandlers } = adaptBusHandlers({
      protocol: {
        compute: {
          type: 'request',
          param: { type: 'object', properties: { id: { $ref: '#/definitions/missing' } } },
        },
      },
      handlers: { compute: handler },
    })
    await expect(async () => requestHandlers.compute?.({ prm: {}, context: {} })).rejects.toThrow(
      'Invalid input',
    )
    expect(handler).not.toHaveBeenCalled()
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Could not check the param of the request "compute"'),
    )
  })

  test('events is an EventEmitter', () => {
    const { events } = adaptBusHandlers({ protocol: protocol as never, handlers: {} })
    expect(events).toBeInstanceOf(EventEmitter)
  })

  test('omits stream and channel procedures from requestHandlers and eventHandlers', () => {
    const { requestHandlers } = adaptBusHandlers({
      protocol: protocolWithStreamChannel as never,
      handlers: {
        streamProc: () => {},
        channelProc: () => {},
      },
    })
    expect(Object.keys(requestHandlers)).not.toContain('streamProc')
    expect(Object.keys(requestHandlers)).not.toContain('channelProc')
  })

  test('tags request handlers suppressible when a suppress config is given', () => {
    const { requestHandlers } = adaptBusHandlers({
      protocol: protocol as never,
      handlers: { compute: ({ param }: { param: number }) => param },
      suppress: { jitterMs: 50 },
    })
    expect((requestHandlers.compute as { suppress?: unknown }).suppress).toBeDefined()
  })
})

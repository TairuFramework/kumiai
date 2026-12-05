import { describe, expect, test } from 'vitest'

import { defineGroupProtocol, type GroupProtocolDefinition, retentionOf } from '../src/protocol.js'

const protocol = defineGroupProtocol({
  'room/typing': {
    type: 'event',
    data: { type: 'object' },
  },
  'room/said': {
    type: 'event',
    retain: 'ephemeral',
    data: { type: 'object' },
  },
  'room/posted': {
    type: 'event',
    retain: 'log',
    data: { type: 'object' },
  },
  'room/roster': {
    type: 'request',
    param: { type: 'object' },
    result: { type: 'object' },
  },
  'room/asked': {
    type: 'request',
    retain: 'ephemeral',
    param: { type: 'object' },
    result: { type: 'object' },
  },
})

describe('defineGroupProtocol', () => {
  // sat under a `@ts-expect-error` meant for `retain`, which swallowed it whole.
  test('accepts a request procedure that declares no retention', () => {
    expect(retentionOf({ protocol, procedureName: 'room/roster' })).toBe('ephemeral')
  })

  test('accepts an event with and without retention, and reports each', () => {
    expect(retentionOf({ protocol, procedureName: 'room/posted' })).toBe('log')
    expect(retentionOf({ protocol, procedureName: 'room/typing' })).toBe('ephemeral')
  })

  test('reads an explicit ephemeral the same as an omitted one, on both kinds', () => {
    expect(retentionOf({ protocol, procedureName: 'room/said' })).toBe(
      retentionOf({ protocol, procedureName: 'room/typing' }),
    )
    expect(retentionOf({ protocol, procedureName: 'room/asked' })).toBe(
      retentionOf({ protocol, procedureName: 'room/roster' }),
    )
    expect(retentionOf({ protocol, procedureName: 'room/said' })).toBe('ephemeral')
    expect(retentionOf({ protocol, procedureName: 'room/asked' })).toBe('ephemeral')
  })

  test('accepts an explicit ephemeral on correlated traffic without throwing', () => {
    expect(() =>
      defineGroupProtocol({
        'room/ask': {
          type: 'request',
          retain: 'ephemeral',
          param: { type: 'object' },
          result: { type: 'object' },
        },
      }),
    ).not.toThrow()
  })

  test('returns the definition unchanged', () => {
    const definition = {
      'room/typing': { type: 'event', data: { type: 'object' } },
    } as const
    expect(defineGroupProtocol(definition)).toBe(definition)
  })

  test('refuses retention on a request, at the type level and at runtime', () => {
    expect(() =>
      defineGroupProtocol({
        // @ts-expect-error only 'event' procedures may declare retain
        'room/ask': {
          type: 'request',
          retain: 'log',
          param: { type: 'object' },
          result: { type: 'object' },
        },
      }),
    ).toThrow(/retain/)
  })

  test('refuses retention on a stream', () => {
    expect(() =>
      defineGroupProtocol({
        // @ts-expect-error only 'event' procedures may declare retain
        'room/feed': {
          type: 'stream',
          retain: 'log',
          param: { type: 'object' },
          receive: { type: 'object' },
          result: { type: 'object' },
        },
      }),
    ).toThrow(/retain/)
  })

  test('refuses retention on a channel', () => {
    expect(() =>
      defineGroupProtocol({
        // @ts-expect-error only 'event' procedures may declare retain
        'room/duplex': {
          type: 'channel',
          retain: 'log',
          param: { type: 'object' },
          send: { type: 'object' },
          receive: { type: 'object' },
          result: { type: 'object' },
        },
      }),
    ).toThrow(/retain/)
  })
})

describe('retentionOf', () => {
  test('treats an unknown procedure as ephemeral', () => {
    expect(retentionOf({ protocol, procedureName: 'room/absent' })).toBe('ephemeral')
  })

  test('ignores retention smuggled onto a non-event', () => {
    const smuggled = {
      'room/ask': { type: 'request', retain: 'log', param: {}, result: {} },
    } as unknown as GroupProtocolDefinition
    expect(retentionOf({ protocol: smuggled, procedureName: 'room/ask' })).toBe('ephemeral')
  })
})

import { toB64 } from '@sozai/codec'
import { createValidator } from '@sozai/schema'
import { describe, expect, test } from 'vitest'

import { hubProtocol } from '../src/protocol.js'

const ID = 'VMK3zMFHBEh7oHZ0jlkbCTN4OmuS-VPMqrE3kqEU8Jc'
const GENESIS_KEY = 'iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w='
const GENESIS =
  'AOJrdW1pYWkvaHViLXN0YXRlbWVudC92MQEBVMK3zMFHBEh7oHZ0jlkbCTN4OmuS+VPMqrE3kqEU8JcAAAAAAAAAAIE5dw6ofRdfVqNUZsNMfszLjYqRtO43ol32D1uPybOU7UkoxijRwsbq6QM4kFmVYSlZJzpcY/k2NsFGFKyHN9EBgTl3Dqh9F19Wo1Rmw0x+zMuNipG07jeiXfYPW4/Js5SBOXcOqH0XX1ajVGbDTH7My42KkbTuN6Jd9g9bj8mzlO1JKMYo0cLG6ukDOJBZlWEpWSc6XGP5NjbBRhSshzfRdxjdv5TjQ4h1eQkTl8lrDEQv9UOD1lfEUlhyMj/Q5HiIkBW/obgBdjryz3wN24/aKfFzKfYLa79BKtRzp643CA=='
const PROOF =
  'AIFrdW1pYWkvaHViLXN0YXRlbWVudC92MQMBAAtkaWQ6a2V5Omh1YgARZGlkOmtleTpwdWJsaXNoZXJUwrfMwUcESHugdnSOWRsJM3g6a5L5U8yqsTeSoRTwlwpYn4rWr5mhABGntCP3hi6t5Avp3RWoj5Blax9wfCT9AAAAAGtJ0gB5oOyOZ+i+RKGcITx93u+T5AMq1WGL/CATgBLjKc1p8JmOXhyTQqjfctueD72zumobnldb//q6wpn+BbImnjkB'
const CONTROL =
  'AIFrdW1pYWkvaHViLXN0YXRlbWVudC92MQYBVMK3zMFHBEh7oHZ0jlkbCTN4OmuS+VPMqrE3kqEU8JcKWJ+K1q+ZoQARp7Qj94YureQL6d0VqI+QZWsfcHwk/dBtaWuMOhz3+dGjsj+DKKtvDYFhngiYAhecHjFJTusKAAAAAAAAAAHyO2Ov6uNVfvG3QK0c7tnr4yd/cLbnCmrGpgPxIotBCvCy66OZ1TGqV2yF8X/SfDgbiBGPtd+R8vyiOTLWM44A'
const MAX_STATEMENT = toB64(new Uint8Array(3072))
const OVERSIZED_STATEMENT = toB64(new Uint8Array(3073))
const statement = { type: 'string', contentEncoding: 'base64', maxLength: 4096 }
const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' }
const cases = [
  {
    name: 'register',
    param: { genesisKey: GENESIS_KEY, genesis: GENESIS },
    result: { chainID: ID },
    invalidParams: [
      { genesisKey: false, genesis: GENESIS },
      { genesisKey: GENESIS_KEY, genesis: OVERSIZED_STATEMENT },
    ],
    invalidResults: [{ chainID: 1 }, { chainID: ID.slice(1) }],
    paramSchema: {
      properties: { genesisKey: statement, genesis: statement },
      required: ['genesisKey', 'genesis'],
    },
    resultSchema: { properties: { chainID: id }, required: ['chainID'] },
  },
  {
    name: 'bind',
    param: { chainID: ID, tags: [ID] },
    result: { topicIDs: [ID] },
    invalidParams: [
      { chainID: ID, tags: [ID.slice(1)] },
      { chainID: ID, tags: [] },
      { chainID: ID, tags: Array.from({ length: 65 }, () => ID) },
      { chainID: ID, tags: [false] },
    ],
    invalidResults: [{ topicIDs: ID }, { topicIDs: [false] }, { topicIDs: [ID.slice(1)] }],
    paramSchema: {
      properties: { chainID: id, tags: { type: 'array', items: id, minItems: 1, maxItems: 64 } },
      required: ['chainID', 'tags'],
    },
    resultSchema: {
      properties: { topicIDs: { type: 'array', items: id } },
      required: ['topicIDs'],
    },
  },
  {
    name: 'prove',
    param: { proof: PROOF },
    result: { node: null, live: true, adoptedChild: null },
    invalidParams: [{ proof: false }, { proof: OVERSIZED_STATEMENT }],
    invalidResults: [
      { node: null, live: 'true', adoptedChild: null },
      { node: false, live: true, adoptedChild: null },
      { node: null, live: true, adoptedChild: 1 },
    ],
    paramSchema: { properties: { proof: statement }, required: ['proof'] },
    resultSchema: {
      properties: {
        node: { type: ['string', 'null'] },
        live: { type: 'boolean' },
        adoptedChild: { type: ['string', 'null'] },
      },
      required: ['node', 'live', 'adoptedChild'],
    },
  },
  {
    name: 'info',
    param: { chainID: ID },
    result: {
      genesis: GENESIS,
      controllerKey: null,
      controllerSeq: 0,
      controllerIndex: 0,
      handovers: [],
    },
    invalidParams: [{ chainID: false }, { chainID: ID.slice(1) }],
    invalidResults: [
      {
        genesis: GENESIS,
        controllerKey: null,
        controllerIndex: 0,
        controllerSeq: '0',
        handovers: [],
      },
      {
        genesis: GENESIS,
        controllerKey: null,
        controllerIndex: 0,
        controllerSeq: 0.5,
        handovers: [],
      },
      { genesis: false, controllerKey: null, controllerIndex: 0, controllerSeq: 0, handovers: [] },
      {
        genesis: GENESIS,
        controllerKey: false,
        controllerIndex: 0,
        controllerSeq: 0,
        handovers: [],
      },
      {
        genesis: GENESIS,
        controllerKey: null,
        controllerIndex: 0,
        controllerSeq: 0,
        handovers: [false],
      },
    ],
    paramSchema: {
      properties: { chainID: id, nodes: { type: 'array', items: id, maxItems: 2 } },
      required: ['chainID'],
    },
    resultSchema: {
      properties: {
        genesis: statement,
        controllerKey: { type: ['string', 'null'], contentEncoding: 'base64', maxLength: 4096 },
        controllerSeq: { type: 'integer' },
        controllerIndex: { type: 'integer', minimum: 0 },
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              nodeID: id,
              state: { type: ['string', 'null'], enum: ['live', 'superseded', 'dead', null] },
              adoptedChild: { type: ['string', 'null'] },
              head: { type: ['string', 'null'] },
            },
            required: ['nodeID', 'state', 'adoptedChild', 'head'],
            additionalProperties: false,
          },
        },
        handovers: { type: 'array', items: { type: 'string', contentEncoding: 'base64' } },
      },
      required: ['genesis', 'controllerKey', 'controllerSeq', 'controllerIndex', 'handovers'],
    },
  },
  {
    name: 'control',
    param: { statement: CONTROL },
    result: { adopted: true },
    invalidParams: [
      { statement: false },
      { statement: 'A'.repeat(4097) },
      { statement: OVERSIZED_STATEMENT },
    ],
    invalidResults: [{ adopted: false }, { adopted: 'true' }],
    paramSchema: { properties: { statement }, required: ['statement'] },
    resultSchema: {
      properties: { adopted: { type: 'boolean', const: true } },
      required: ['adopted'],
    },
  },
] as const

describe('chain procedure schemas', () => {
  test.each(cases)(
    '$name accepts its params and result and rejects unknown properties',
    (sample) => {
      const procedure = hubProtocol[`hub/v1/chain/${sample.name}`]
      expect(procedure).toEqual({
        type: 'request',
        param: { type: 'object', ...sample.paramSchema, additionalProperties: false },
        result: { type: 'object', ...sample.resultSchema, additionalProperties: false },
      })
      for (const [schema, value] of [
        [procedure.param, sample.param],
        [procedure.result, sample.result],
      ] as const) {
        const validate = createValidator(schema)

        expect(validate(value).issues).toBeUndefined()
        expect(validate({ ...value, unknown: true }).issues).toBeDefined()
      }
    },
  )

  test.each(cases)('$name rejects invalid param and result values', (sample) => {
    const procedure = hubProtocol[`hub/v1/chain/${sample.name}`]
    const validateParams = createValidator(procedure.param)
    const validateResult = createValidator(procedure.result)

    for (const value of sample.invalidParams) {
      expect(validateParams(value).issues).toBeDefined()
    }

    for (const value of sample.invalidResults) {
      expect(validateResult(value).issues).toBeDefined()
    }
  })

  test('bind accepts the tag count boundaries', () => {
    const validate = createValidator(hubProtocol['hub/v1/chain/bind'].param)

    expect(validate({ chainID: ID, tags: [ID] }).issues).toBeUndefined()
    expect(
      validate({ chainID: ID, tags: Array.from({ length: 64 }, () => ID) }).issues,
    ).toBeUndefined()
  })

  test.each([
    { procedure: 'hub/v1/publish', field: 'rotation', param: { topicID: ID, payload: GENESIS } },
    { procedure: 'hub/v1/publish', field: 'handover', param: { topicID: ID, payload: GENESIS } },
    { procedure: 'hub/v1/publish', field: 'delegation', param: { topicID: ID, payload: GENESIS } },
    { procedure: 'hub/v1/publish', field: 'proof', param: { topicID: ID, payload: GENESIS } },
    { procedure: 'hub/v1/subscribe', field: 'proof', param: { topicID: ID } },
    { procedure: 'hub/v1/topic/fetch', field: 'proof', param: { topicID: ID } },
  ] as const)(
    '$procedure validates optional $field values and length bounds',
    ({ procedure, field, param }) => {
      const validate = createValidator(hubProtocol[procedure].param)

      expect(validate(param).issues).toBeUndefined()
      expect(validate({ ...param, [field]: PROOF }).issues).toBeUndefined()
      expect(validate({ ...param, [field]: MAX_STATEMENT }).issues).toBeUndefined()
      expect(validate({ ...param, [field]: 'A'.repeat(4097) }).issues).toBeDefined()
      expect(validate({ ...param, [field]: OVERSIZED_STATEMENT }).issues).toBeDefined()
      expect(validate({ ...param, [field]: false }).issues).toBeDefined()
    },
  )

  test('publish carries bounded signed statements and each read accepts a proof', () => {
    const properties = hubProtocol['hub/v1/publish'].param.properties
    for (const field of ['rotation', 'handover', 'delegation', 'proof'] as const)
      expect(properties[field]).toEqual(statement)
    for (const procedure of ['hub/v1/subscribe', 'hub/v1/topic/fetch'] as const) {
      expect(hubProtocol[procedure].param.properties.proof).toEqual(statement)
      expect(hubProtocol[procedure].param.additionalProperties).toBe(false)
    }
  })
})

describe('chain transport fields', () => {
  test.each([
    hubProtocol['hub/v1/topic/fetch'].result.properties.messages.items,
    hubProtocol['hub/v1/receive'].receive,
  ])('message transitions require rotation and omit absent statements', (schema) => {
    const validate = createValidator(schema)
    const message = { sequenceID: '1', senderDID: 'did:key:sender', topicID: ID, payload: GENESIS }
    for (const transition of [
      { rotation: GENESIS },
      { rotation: GENESIS, handover: GENESIS, delegation: GENESIS },
    ]) {
      expect(validate({ ...message, transition }).issues).toBeUndefined()
    }
    for (const transition of [
      { rotation: GENESIS, handover: null },
      { rotation: GENESIS, delegation: null },
      { handover: GENESIS },
      { rotation: GENESIS, unknown: true },
    ]) {
      expect(validate({ ...message, transition }).issues).toBeDefined()
    }
  })

  test('chain/info limits requested nodes to two', () => {
    const validate = createValidator(hubProtocol['hub/v1/chain/info'].param)
    expect(validate({ chainID: ID, nodes: [ID, ID] }).issues).toBeUndefined()
    expect(validate({ chainID: ID, nodes: [ID, ID, ID] }).issues).toBeDefined()
    expect(validate({ chainID: ID, nodes: ['invalid'] }).issues).toBeDefined()
  })

  test('chain/info requires a nonnegative integer controller index', () => {
    const validate = createValidator(hubProtocol['hub/v1/chain/info'].result)
    const result = { genesis: GENESIS, controllerKey: null, controllerSeq: 0, handovers: [] }
    expect(validate(result).issues).toBeDefined()
    expect(validate({ ...result, controllerIndex: 0 }).issues).toBeUndefined()
    for (const controllerIndex of [-1, 0.5]) {
      expect(validate({ ...result, controllerIndex }).issues).toBeDefined()
    }
  })

  test('chain/info describes known and unknown node states', () => {
    const validate = createValidator(hubProtocol['hub/v1/chain/info'].result)
    const result = {
      genesis: GENESIS,
      controllerKey: null,
      controllerSeq: 0,
      controllerIndex: 0,
      handovers: [],
    }
    expect(
      validate({
        ...result,
        nodes: [{ nodeID: ID, state: 'live', adoptedChild: null, head: '42' }],
      }).issues,
    ).toBeUndefined()
    for (const state of ['live', 'superseded', 'dead', null]) {
      expect(
        validate({ ...result, nodes: [{ nodeID: ID, state, adoptedChild: null, head: null }] })
          .issues,
      ).toBeUndefined()
    }
    for (const node of [
      { nodeID: ID, state: 'unknown', adoptedChild: null, head: null },
      { nodeID: ID, state: 'live', adoptedChild: null },
      { nodeID: ID, state: 'live', adoptedChild: null, head: 1 },
      { nodeID: ID, state: 'live' },
      { nodeID: ID, state: null, adoptedChild: null, unknown: true },
    ]) {
      expect(validate({ ...result, nodes: [node] }).issues).toBeDefined()
    }
  })
})

test('node envelopes validate without changing unbound shapes', () => {
  const frame = { sequenceID: '1', senderDID: 'did:key:sender', topicID: ID, payload: GENESIS }
  for (const [schema, value] of [
    [hubProtocol['hub/v1/publish'].param, { topicID: ID, payload: GENESIS }],
    [hubProtocol['hub/v1/topic/fetch'].param, { topicID: ID }],
    [hubProtocol['hub/v1/topic/fetch'].result.properties.messages.items, frame],
    [hubProtocol['hub/v1/receive'].receive, frame],
  ] as const) {
    const validate = createValidator(schema)
    expect(validate(value).issues).toBeUndefined()
    expect(validate({ ...value, node: ID }).issues).toBeUndefined()
    for (const node of ['', ID.slice(1), `${ID}A`, '+'.repeat(43), null, 1]) {
      expect(validate({ ...value, node }).issues).toBeDefined()
    }
  }
})

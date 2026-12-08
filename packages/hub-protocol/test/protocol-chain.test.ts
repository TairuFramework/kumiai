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
const statement = { type: 'string', contentEncoding: 'base64', maxLength: 4096 }
const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' }
const cases = [
  {
    name: 'register',
    param: { genesisKey: GENESIS_KEY, genesis: GENESIS },
    result: { chainID: ID },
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
    result: { genesis: GENESIS, controllerKey: null, controllerSeq: 0, handovers: [] },
    paramSchema: { properties: { chainID: id }, required: ['chainID'] },
    resultSchema: {
      properties: {
        genesis: statement,
        controllerKey: { type: ['string', 'null'], contentEncoding: 'base64', maxLength: 4096 },
        controllerSeq: { type: 'integer' },
        handovers: { type: 'array', items: { type: 'string', contentEncoding: 'base64' } },
      },
      required: ['genesis', 'controllerKey', 'controllerSeq', 'handovers'],
    },
  },
  {
    name: 'control',
    param: { statement: CONTROL },
    result: { adopted: true },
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
        expect(Object.keys(value).sort()).toEqual(Object.keys(schema.properties).sort())
        expect(
          Object.keys({ ...value, unknown: true }).every((field) => field in schema.properties),
        ).toBe(false)
      }
    },
  )

  test('bind accepts a 43-character tag and rejects a 42-character tag', () => {
    const schema = hubProtocol['hub/v1/chain/bind'].param.properties.tags
    expect(new RegExp(schema.items.pattern).test(ID)).toBe(true)
    expect(new RegExp(schema.items.pattern).test(ID.slice(1))).toBe(false)
    expect(schema.minItems).toBe(1)
    expect(schema.maxItems).toBe(64)
  })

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

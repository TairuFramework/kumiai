import type { ProtocolDefinition } from '@enkaku/protocol'

export const MAX_TOPIC_PAGE_SIZE = 500
export const MAX_PAYLOAD_LENGTH = 1_048_576
export const MAX_KEY_PACKAGE_LENGTH = 16_384
export const MAX_KEY_PACKAGES_PER_UPLOAD = 50

const topicIDSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' } as const

const sequenceIDSchema = { type: 'string', pattern: '^[0-9]+$', maxLength: 64 } as const

const statementSchema = { type: 'string', contentEncoding: 'base64', maxLength: 4096 } as const

const transitionSchema = {
  type: 'object',
  properties: {
    rotation: statementSchema,
    handover: statementSchema,
    delegation: statementSchema,
  },
  required: ['rotation'],
  additionalProperties: false,
} as const

export const hubProtocol = {
  'hub/v1/info': {
    type: 'request',
    param: { type: 'object', properties: {}, additionalProperties: false },
    result: {
      type: 'object',
      properties: { storeID: { type: 'string', minLength: 1 } },
      required: ['storeID'],
      additionalProperties: false,
    },
  },
  'hub/v1/chain/register': {
    type: 'request',
    param: {
      type: 'object',
      properties: { genesisKey: statementSchema, genesis: statementSchema },
      required: ['genesisKey', 'genesis'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: { chainID: topicIDSchema },
      required: ['chainID'],
      additionalProperties: false,
    },
  },
  'hub/v1/chain/bind': {
    type: 'request',
    param: {
      type: 'object',
      properties: {
        chainID: topicIDSchema,
        tags: { type: 'array', items: topicIDSchema, minItems: 1, maxItems: 64 },
      },
      required: ['chainID', 'tags'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: { topicIDs: { type: 'array', items: topicIDSchema } },
      required: ['topicIDs'],
      additionalProperties: false,
    },
  },
  'hub/v1/chain/prove': {
    type: 'request',
    param: {
      type: 'object',
      properties: { proof: statementSchema },
      required: ['proof'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        node: { type: ['string', 'null'] },
        live: { type: 'boolean' },
        adoptedChild: { type: ['string', 'null'] },
      },
      required: ['node', 'live', 'adoptedChild'],
      additionalProperties: false,
    },
  },
  'hub/v1/chain/info': {
    type: 'request',
    param: {
      type: 'object',
      properties: {
        chainID: topicIDSchema,
        nodes: { type: 'array', items: topicIDSchema, maxItems: 2 },
      },
      required: ['chainID'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        genesis: statementSchema,
        controllerKey: { type: ['string', 'null'], contentEncoding: 'base64', maxLength: 4096 },
        controllerSeq: { type: 'integer' },
        controllerIndex: { type: 'integer', minimum: 0 },
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              nodeID: topicIDSchema,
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
      additionalProperties: false,
    },
  },
  'hub/v1/chain/control': {
    type: 'request',
    param: {
      type: 'object',
      properties: { statement: statementSchema },
      required: ['statement'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: { adopted: { type: 'boolean', const: true } },
      required: ['adopted'],
      additionalProperties: false,
    },
  },
  'hub/v1/publish': {
    type: 'request',
    description: 'Publish an opaque message to a topic; fans out to current subscribers',
    param: {
      type: 'object',
      properties: {
        topicID: topicIDSchema,
        node: topicIDSchema,
        payload: { type: 'string', contentEncoding: 'base64', maxLength: MAX_PAYLOAD_LENGTH },
        retain: { type: 'string', enum: ['log', 'mailbox'] },
        expectedHead: { type: ['string', 'null'], maxLength: 64 },
        publishID: { type: 'string', minLength: 1, maxLength: 128 },
        rotation: statementSchema,
        handover: statementSchema,
        delegation: statementSchema,
        proof: statementSchema,
      },
      required: ['topicID', 'payload'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        sequenceID: { type: 'string' },
      },
      required: ['sequenceID'],
      additionalProperties: false,
    },
  },
  'hub/v1/subscribe': {
    type: 'request',
    description: 'Subscribe to a topic, creating a durable inbox for the caller',
    param: {
      type: 'object',
      properties: {
        requireBound: topicIDSchema,
        topicID: topicIDSchema,
        retention: { type: 'integer', minimum: 0 },
        proof: statementSchema,
      },
      required: ['topicID'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        subscribed: { type: 'boolean' },
        generation: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
      },
      required: ['subscribed', 'generation'],
      additionalProperties: false,
    },
  },
  'hub/v1/unsubscribe': {
    type: 'request',
    description: "Unsubscribe from a topic, dropping the caller's inbox for it",
    param: {
      type: 'object',
      properties: {
        topicID: topicIDSchema,
        expectedGeneration: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' },
      },
      required: ['topicID'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        unsubscribed: { type: 'boolean' },
      },
      required: ['unsubscribed'],
      additionalProperties: false,
    },
  },
  'hub/v1/topic/fetch': {
    type: 'request',
    description:
      "Pull a topic's log. Gated on subscription: the caller is the authenticated DID, never a wire field, so a member cannot read a topic's log by naming someone else",
    param: {
      type: 'object',
      properties: {
        requireBound: topicIDSchema,
        topicID: topicIDSchema,
        node: topicIDSchema,
        after: sequenceIDSchema,
        limit: { type: 'integer', minimum: 1, maximum: MAX_TOPIC_PAGE_SIZE },
        proof: statementSchema,
        liveHead: { type: 'boolean', const: true },
      },
      required: ['topicID'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          maxItems: MAX_TOPIC_PAGE_SIZE,
          items: {
            type: 'object',
            properties: {
              sequenceID: { type: 'string' },
              senderDID: { type: 'string' },
              topicID: topicIDSchema,
              node: topicIDSchema,
              payload: { type: 'string', contentEncoding: 'base64' },
              transition: transitionSchema,
            },
            required: ['sequenceID', 'senderDID', 'topicID', 'payload'],
            additionalProperties: false,
          },
        },
        head: { type: ['string', 'null'] },
        oldest: { type: ['string', 'null'] },
        gap: { type: 'boolean' },
      },
      required: ['messages', 'head', 'oldest', 'gap'],
      additionalProperties: false,
    },
  },
  'hub/v1/receive': {
    type: 'channel',
    description:
      'Bidirectional mailbox channel — hub pushes messages across all subscribed topics, device pushes acks',
    param: {
      type: 'object',
      properties: {
        after: sequenceIDSchema,
      },
      additionalProperties: false,
    },
    send: {
      type: 'object',
      properties: {
        ack: {
          type: 'array',
          items: sequenceIDSchema,
          maxItems: 1000,
        },
      },
      required: ['ack'],
      additionalProperties: false,
    },
    receive: {
      type: 'object',
      properties: {
        sequenceID: { type: 'string' },
        senderDID: { type: 'string' },
        topicID: topicIDSchema,
        node: topicIDSchema,
        payload: { type: 'string', contentEncoding: 'base64' },
        transition: transitionSchema,
        logPosition: { type: 'string', maxLength: 64 },
      },
      required: ['sequenceID', 'senderDID', 'topicID', 'payload'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  'hub/v1/keypackage/upload': {
    type: 'request',
    description: 'Upload key packages for later retrieval',
    param: {
      type: 'object',
      properties: {
        keyPackages: {
          type: 'array',
          items: { type: 'string', maxLength: MAX_KEY_PACKAGE_LENGTH },
          minItems: 1,
          maxItems: MAX_KEY_PACKAGES_PER_UPLOAD,
        },
        lastResort: { type: 'boolean' },
        notAfter: { type: 'integer', minimum: 0 },
      },
      required: ['keyPackages'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        stored: { type: 'integer' },
      },
      required: ['stored'],
      additionalProperties: false,
    },
  },
  'hub/v1/keypackage/fetch': {
    type: 'request',
    description: 'Fetch and consume key packages for a DID',
    param: {
      type: 'object',
      properties: {
        did: { type: 'string', minLength: 1, maxLength: 256 },
        count: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['did'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        keyPackages: { type: 'array', items: { type: 'string' }, maxItems: 10 },
      },
      required: ['keyPackages'],
      additionalProperties: false,
    },
  },
  'hub/v1/keypackage/status': {
    type: 'request',
    description: "The caller's own key-package inventory",
    param: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        count: { type: 'integer' },
        lastResort: { type: ['string', 'null'] },
      },
      required: ['count', 'lastResort'],
      additionalProperties: false,
    },
  },
  'hub/v1/wake/register': {
    type: 'request',
    description: "Register the caller's push endpoint, replacing any previous one",
    param: {
      type: 'object',
      properties: {
        kind: { type: 'string', minLength: 1, maxLength: 32 },
        endpoint: { type: 'string', minLength: 1, maxLength: 2048 },
        publicKey: { type: 'string', minLength: 1, maxLength: 128 },
        authSecret: { type: 'string', minLength: 1, maxLength: 64 },
        expiresAt: { type: 'integer', minimum: 0 },
      },
      required: ['kind', 'endpoint', 'publicKey', 'authSecret'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        registered: { type: 'boolean' },
      },
      required: ['registered'],
      additionalProperties: false,
    },
  },
  'hub/v1/wake/unregister': {
    type: 'request',
    description: "Remove the caller's push endpoint",
    param: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: {
        unregistered: { type: 'boolean' },
      },
      required: ['unregistered'],
      additionalProperties: false,
    },
  },
} as const satisfies ProtocolDefinition

export type HubProtocol = typeof hubProtocol

const verifiableHubProcedures = new Set(
  Object.entries(hubProtocol)
    .filter(([, definition]) => definition.type === 'request')
    .map(([procedure]) => procedure),
)

export function isVerifiableHubProcedure(procedure: string): boolean {
  return verifiableHubProcedures.has(procedure)
}

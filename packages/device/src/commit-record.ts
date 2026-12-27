import type { ControllerBinding, LeafBinding, SerializedGroupState } from '@kumiai/mls'
import type { CommitKind } from '@kumiai/rpc'
import { fromB64U, fromUTF, toB64U, toUTF } from '@sozai/codec'
import { parse } from '@sozai/json'
import { asType, createValidator, type Schema } from '@sozai/schema'

import type {
  DeviceControllerChains,
  DeviceRemovalRequest,
  DeviceResetRequest,
} from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { KnownRoles } from './role-changes.js'

export type DeviceRenewal = { binding: ControllerBinding; capabilityTokens: Array<string> }

export type DeviceCommitRecord = {
  bodies?: Array<string>
  replay?: boolean
  lifecycle?: boolean
  operation?: 'leave'
  removal?: DeviceRemovalRequest
  reset?: DeviceResetRequest
  renewal?: DeviceRenewal & { replaces?: string }
  controllerChains?: DeviceControllerChains
  kind: CommitKind
  candidate: SerializedGroupState
  appData?: Uint8Array
  invite?: Uint8Array
  added: Array<string>
  removed: Array<string>
  knownRoles?: KnownRoles
  droppedTokens?: Array<string>
}

export function encodeCommitRecord(record: DeviceCommitRecord): Uint8Array {
  return fromUTF(
    JSON.stringify({
      ...record,
      version: 1,
      candidate: { ...record.candidate, mlsState: toB64U(record.candidate.mlsState) },
      appData: record.appData == null ? undefined : toB64U(record.appData),
      invite: record.invite == null ? undefined : toB64U(record.invite),
    }),
  )
}

const stringsSchema = { type: 'array', items: { type: 'string' } } as const satisfies Schema

const commitRecordSchema = {
  type: 'object',
  properties: {
    version: { const: 1 },
    bodies: stringsSchema,
    replay: { type: 'boolean' },
    lifecycle: { type: 'boolean' },
    operation: { const: 'leave' },
    removal: {
      type: 'object',
      properties: {
        deny: stringsSchema,
        remove: {
          type: 'array',
          items: {
            type: 'object',
            properties: { did: { type: 'string' }, add: { type: 'string' } },
            required: ['did', 'add'],
          },
        },
        alsoRemove: stringsSchema,
      },
      required: ['deny', 'remove', 'alsoRemove'],
    },
    reset: {
      type: 'object',
      properties: {
        generation: { type: 'integer', minimum: 0 },
        head: {
          type: 'object',
          properties: { sequence: { type: 'integer', minimum: 0 }, digest: { type: 'string' } },
          required: ['sequence', 'digest'],
        },
      },
      required: ['generation', 'head'],
    },
    kind: { enum: ['ledger', 'invite', 'remove', 'renew'] },
    renewal: {
      type: 'object',
      properties: {
        binding: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            head: {
              type: 'object',
              properties: {
                sequence: { type: 'integer', minimum: 0 },
                digest: { type: 'string' },
              },
              required: ['sequence', 'digest'],
            },
            capabilityDigest: { type: 'string' },
            holderGrantDigest: { type: 'string' },
            member: {
              type: 'object',
              properties: { add: { type: 'string' }, g: { type: 'integer', minimum: 0 } },
              required: ['add', 'g'],
            },
            iat: { type: 'integer', minimum: 0 },
          },
          required: ['id', 'head'],
        },
        capabilityTokens: stringsSchema,
        replaces: { type: 'string' },
      },
      required: ['binding', 'capabilityTokens'],
    },
    added: stringsSchema,
    removed: stringsSchema,
    knownRoles: { type: 'object', additionalProperties: stringsSchema },
    droppedTokens: stringsSchema,
    candidate: {
      type: 'object',
      properties: {
        mlsState: { type: 'string' },
        epoch: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        credential: { type: 'string' },
        ledgerEntries: { type: 'string' },
        capabilityTokens: { type: 'string' },
        capabilityTokenHistory: { type: 'string' },
      },
      required: [
        'mlsState',
        'epoch',
        'credential',
        'ledgerEntries',
        'capabilityTokens',
        'capabilityTokenHistory',
      ],
    },
    controllerChains: {
      type: 'array',
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            sigs: stringsSchema,
            event: {
              type: 'object',
              properties: {
                v: { const: 1 },
                t: { enum: ['icp', 'rot'] },
                g: { type: 'number' },
                s: { type: 'number' },
                crit: { type: 'boolean' },
                i: { type: 'string' },
                p: { type: 'string' },
              },
              required: ['v', 't', 'g', 's', 'crit'],
            },
            recoveryKey: { type: 'string' },
          },
          required: ['sigs', 'event'],
        },
      },
    },
    appData: { type: 'string' },
    invite: { type: 'string' },
  },
  required: ['version', 'kind', 'added', 'removed', 'candidate'],
  oneOf: [
    { properties: { kind: { const: 'renew' }, droppedTokens: false }, required: ['renewal'] },
    { properties: { kind: { enum: ['ledger', 'invite', 'remove'] }, renewal: false } },
  ],
} as const satisfies Schema

type StoredCommitRecord = Omit<DeviceCommitRecord, 'candidate' | 'appData' | 'invite'> & {
  candidate: Omit<SerializedGroupState, 'mlsState'> & { mlsState: string }
  appData?: string
  invite?: string
}

const validateCommitRecord = createValidator<typeof commitRecordSchema, StoredCommitRecord>(
  commitRecordSchema,
)

export function decodeCommitRecord(blob: Uint8Array): DeviceCommitRecord {
  try {
    const value = asType(validateCommitRecord, parse(toUTF(blob)))
    if (
      value.operation != null &&
      (value.kind !== 'ledger' || value.lifecycle !== true || value.replay !== false)
    )
      throw DeviceErrors.create('COMMIT_RECORD_UNREADABLE', {
        message: 'Invalid leave operation marker',
      })
    const candidate = value.candidate
    return {
      kind: value.kind,
      ...(value.operation === undefined ? {} : { operation: value.operation }),
      ...(value.bodies === undefined ? {} : { bodies: value.bodies }),
      ...(value.removal === undefined ? {} : { removal: value.removal }),
      ...(value.reset === undefined ? {} : { reset: value.reset }),
      ...(value.replay === undefined ? {} : { replay: value.replay }),
      ...(value.lifecycle === undefined ? {} : { lifecycle: value.lifecycle }),
      ...(value.renewal === undefined ? {} : { renewal: value.renewal }),
      ...(value.controllerChains === undefined ? {} : { controllerChains: value.controllerChains }),
      added: value.added,
      removed: value.removed,
      ...(value.knownRoles === undefined ? {} : { knownRoles: value.knownRoles }),
      ...(value.droppedTokens === undefined ? {} : { droppedTokens: value.droppedTokens }),
      candidate: {
        mlsState: fromB64U(candidate.mlsState),
        epoch: candidate.epoch,
        credential: candidate.credential,
        ledgerEntries: candidate.ledgerEntries,
        capabilityTokens: candidate.capabilityTokens,
        capabilityTokenHistory: candidate.capabilityTokenHistory,
      },
      ...(value.appData === undefined ? {} : { appData: fromB64U(value.appData) }),
      ...(value.invite === undefined ? {} : { invite: fromB64U(value.invite) }),
    }
  } catch (cause) {
    throw DeviceErrors.create('COMMIT_RECORD_UNREADABLE', {
      message: 'Unreadable device commit record; group is blocked and record retained',
      cause,
    })
  }
}

export function isSameBinding(leaf: LeafBinding | undefined, binding: ControllerBinding): boolean {
  return (
    leaf != null &&
    leaf.controller === binding.id &&
    leaf.head?.sequence === binding.head.sequence &&
    leaf.head?.digest === binding.head.digest &&
    leaf.capabilityDigest === binding.capabilityDigest &&
    leaf.holderGrantDigest === binding.holderGrantDigest &&
    leaf.member?.add === binding.member?.add &&
    leaf.member?.g === binding.member?.g &&
    leaf.iat === binding.iat
  )
}

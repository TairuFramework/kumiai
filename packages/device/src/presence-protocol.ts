import { defineGroupProtocol } from '@kumiai/rpc'
import { asType, createValidator } from '@sozai/schema'

import { DeviceErrors } from './error-registry.js'
import type { PresenceProfile } from './records.js'

export const PRESENCE_PROTOCOL = 'device/presence/v1'
export const presenceProtocol = defineGroupProtocol({
  'presence/announce': { type: 'event', retain: 'log', data: { type: 'object' } },
  'presence/query': {
    type: 'request',
    param: { type: 'object' },
    result: { type: 'object' },
  },
})
export type PresenceEnvelope = { profile: PresenceProfile; clock: string }

const validateProfile = createValidator({
  type: 'object',
  required: ['label', 'availability', 'capabilities'],
  properties: {
    label: { type: 'string' },
    availability: { enum: ['always-on', 'interactive', 'mobile'] },
    capabilities: {
      type: 'array',
      maxItems: 32,
      items: {
        type: 'object',
        required: ['protocol', 'version', 'transports'],
        properties: {
          protocol: { type: 'string' },
          version: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          transports: {
            anyOf: [{ type: 'null' }, { type: 'array', maxItems: 8, items: { type: 'string' } }],
          },
        },
      },
    },
  },
} as const)

function bounded(value: string, limit: number): string {
  if (value.length < 1 || value.length > limit)
    throw DeviceErrors.create('PRESENCE_INVALID', { message: 'Invalid presence string length' })
  return value
}

export function assertPresenceProfile(value: unknown): PresenceProfile {
  const parsed = asType(validateProfile, value)
  return {
    label: bounded(parsed.label, 128),
    availability: parsed.availability,
    capabilities: parsed.capabilities.map((capability) => ({
      protocol: bounded(capability.protocol, 128),
      version: capability.version,
      transports: capability.transports?.map((transport) => bounded(transport, 64)) ?? null,
    })),
  }
}

export function parsePresence(value: unknown): PresenceEnvelope | null {
  try {
    if (
      value == null ||
      typeof value !== 'object' ||
      !('clock' in value) ||
      !('profile' in value) ||
      typeof value.clock !== 'string'
    )
      return null
    return { profile: assertPresenceProfile(value.profile), clock: value.clock }
  } catch {
    return null
  }
}

const validateQuery = createValidator({
  anyOf: [{ type: 'null' }, { type: 'array', maxItems: 32, items: { type: 'string' } }],
} as const)

export function presenceProtocols(value: unknown): Array<string> | null {
  const parsed = asType(validateQuery, value)
  return parsed == null ? null : [...new Set(parsed.map((name) => bounded(name, 128)))]
}

import { ed25519 } from '@noble/curves/ed25519.js'
import { fromB64U, toB64U } from '@sozai/codec'

import { MAX_LEAF_LIFETIME, MAX_TRUSTED_GRANT_LIFETIME } from './capability.js'
import { defaultLeafCapabilities } from './engine/extensions.js'
import type { GroupHandle } from './group.js'
import { HUB_CONTROLLER_EXTENSION_TYPE } from './hub-controller.js'
import type { GroupExtension, LeafCapabilities } from './types.js'

export const GROUP_ANCHOR_EXTENSION_TYPE = 0xf100

export const LEDGER_HEAD_EXTENSION_TYPE = 0xf101

export const RESERVED_EXTENSION_TYPE = 0xf102

export const CAPABILITY_TOKENS_EXTENSION_TYPE = 0xf103

const CURRENT_VERSION = 1

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type GroupAnchor = {
  creatorDID: string
  version: number
  controller?: string
  leafLifetime?: number
  trustedGrantLifetime?: number
  hubGenesis?: string
  hubInitialController?: string
  app?: unknown
}

export type HubAnchorKeys = {
  genesisKey: Uint8Array
  initialControllerKey: Uint8Array | null
}

export function isHubAnchorKey(bytes: Uint8Array): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return false

  try {
    return (
      ed25519.utils.isValidPublicKey(bytes, false) &&
      !ed25519.Point.fromBytes(bytes, false).isSmallOrder()
    )
  } catch {
    return false
  }
}

function isHubPublicKey(value: unknown): boolean {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false

  try {
    return isHubAnchorKey(fromB64U(value))
  } catch {
    return false
  }
}

export function readHubAnchorKeys(anchor: GroupAnchor): HubAnchorKeys | null {
  if (anchor.hubGenesis === undefined) return null

  return {
    genesisKey: fromB64U(anchor.hubGenesis),
    initialControllerKey:
      anchor.hubInitialController === undefined ? null : fromB64U(anchor.hubInitialController),
  }
}

export function encodeGroupAnchor(anchor: GroupAnchor): Uint8Array {
  return encoder.encode(JSON.stringify(anchor))
}

export function decodeGroupAnchor(bytes: Uint8Array): GroupAnchor | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(bytes))
  } catch {
    return null
  }
  if (parsed == null || typeof parsed !== 'object') {
    return null
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.creatorDID !== 'string' || typeof record.version !== 'number') {
    return null
  }
  if (
    'controller' in record &&
    (typeof record.controller !== 'string' || !record.controller.startsWith('did:kokuin:'))
  ) {
    return null
  }
  for (const [field, maximum] of [
    ['leafLifetime', MAX_LEAF_LIFETIME],
    ['trustedGrantLifetime', MAX_TRUSTED_GRANT_LIFETIME],
  ] as const) {
    if (field in record) {
      const value = record[field]
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) {
        return null
      }
    }
  }
  for (const field of ['hubGenesis', 'hubInitialController'] as const) {
    if (field in record && !isHubPublicKey(record[field])) return null
  }
  if ('hubInitialController' in record && !('hubGenesis' in record)) return null

  const anchor: GroupAnchor = { creatorDID: record.creatorDID, version: record.version }
  if (typeof record.controller === 'string') anchor.controller = record.controller
  if (typeof record.leafLifetime === 'number') anchor.leafLifetime = record.leafLifetime
  if (typeof record.trustedGrantLifetime === 'number')
    anchor.trustedGrantLifetime = record.trustedGrantLifetime
  if (typeof record.hubGenesis === 'string') anchor.hubGenesis = record.hubGenesis
  if (typeof record.hubInitialController === 'string')
    anchor.hubInitialController = record.hubInitialController
  if (record.version <= CURRENT_VERSION && 'app' in record && record.app !== undefined) {
    anchor.app = record.app
  }
  return anchor
}

export function buildGroupAnchorExtension(anchor: GroupAnchor): GroupExtension {
  return {
    type: GROUP_ANCHOR_EXTENSION_TYPE,
    data: encodeGroupAnchor(anchor),
  }
}

export type BuildCurrentGroupAnchorExtensionParams = {
  creatorDID: string
  hub?: HubAnchorKeys
  app?: unknown
}

export function buildCurrentGroupAnchorExtension({
  creatorDID,
  hub,
  app,
}: BuildCurrentGroupAnchorExtensionParams): GroupExtension {
  return buildGroupAnchorExtension({
    creatorDID,
    version: CURRENT_VERSION,
    ...(hub == null
      ? {}
      : {
          hubGenesis: toB64U(hub.genesisKey),
          ...(hub.initialControllerKey === null
            ? {}
            : { hubInitialController: toB64U(hub.initialControllerKey) }),
        }),
    app,
  })
}

export function controlCapabilities(): LeafCapabilities {
  const base = defaultLeafCapabilities()
  const extensions = new Set<number>(base.extensions)
  extensions.add(GROUP_ANCHOR_EXTENSION_TYPE)
  extensions.add(LEDGER_HEAD_EXTENSION_TYPE)
  extensions.add(RESERVED_EXTENSION_TYPE)
  extensions.add(CAPABILITY_TOKENS_EXTENSION_TYPE)
  extensions.add(HUB_CONTROLLER_EXTENSION_TYPE)
  return { ...base, extensions: [...extensions] }
}

function findAnchorExtension(handle: Pick<GroupHandle, 'extensions'>): GroupExtension | undefined {
  return handle.extensions().find((ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE)
}

export function readGroupAnchorExtension(handle: GroupHandle): GroupExtension | null {
  return findAnchorExtension(handle) ?? null
}

export function readGroupAnchor(handle: Pick<GroupHandle, 'extensions'>): GroupAnchor | null {
  const extension = findAnchorExtension(handle)
  if (extension == null) {
    return null
  }
  const data = extension.data
  const anchor = data instanceof Uint8Array ? decodeGroupAnchor(data) : null
  if (anchor == null) {
    throw new Error('group anchor extension present but could not be decoded')
  }
  return anchor
}

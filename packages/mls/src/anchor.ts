import { MAX_LEAF_LIFETIME, MAX_TRUSTED_GRANT_LIFETIME } from './capability.js'
import { defaultLeafCapabilities } from './engine/extensions.js'
import type { GroupHandle } from './group.js'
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
  app?: unknown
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
  const anchor: GroupAnchor = { creatorDID: record.creatorDID, version: record.version }
  if (typeof record.controller === 'string') anchor.controller = record.controller
  if (typeof record.leafLifetime === 'number') anchor.leafLifetime = record.leafLifetime
  if (typeof record.trustedGrantLifetime === 'number')
    anchor.trustedGrantLifetime = record.trustedGrantLifetime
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
  app?: unknown
}

export function buildCurrentGroupAnchorExtension({
  creatorDID,
  app,
}: BuildCurrentGroupAnchorExtensionParams): GroupExtension {
  return buildGroupAnchorExtension({ creatorDID, version: CURRENT_VERSION, app })
}

export function controlCapabilities(): LeafCapabilities {
  const base = defaultLeafCapabilities()
  const extensions = new Set<number>(base.extensions)
  extensions.add(GROUP_ANCHOR_EXTENSION_TYPE)
  extensions.add(LEDGER_HEAD_EXTENSION_TYPE)
  extensions.add(RESERVED_EXTENSION_TYPE)
  extensions.add(CAPABILITY_TOKENS_EXTENSION_TYPE)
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

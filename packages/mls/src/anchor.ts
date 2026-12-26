import { isControllerDID } from '@kokuin/token'
import { assertHubPublicKey } from '@kumiai/hub-chain'
import { fromB64U, toB64U } from '@sozai/codec'
import { createRuntime, type Runtime } from '@sozai/runtime'

import { MAX_LEAF_LIFETIME, MAX_TRUSTED_GRANT_LIFETIME } from './capability.js'
import { defaultLeafCapabilities } from './engine/extensions.js'
import type { GroupHandle } from './group.js'
import type { GroupExtension, LeafCapabilities } from './types.js'

export const GROUP_ANCHOR_EXTENSION_TYPE = 0xf100

export const LEDGER_HEAD_EXTENSION_TYPE = 0xf101

export const RESERVED_EXTENSION_TYPE = 0xf102

export const CAPABILITY_TOKENS_EXTENSION_TYPE = 0xf103

export const HUB_CONTROLLER_EXTENSION_TYPE = 0xf104

const CURRENT_VERSION = 1
const SALT_BYTES = 32
const CANONICAL_SALT = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/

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
  salt?: string
  creatorManaged?: true
  directGrantsOnly?: true
  app?: unknown
}

export type BindingLimits = {
  leafLifetime: number | undefined
  trustedGrantLifetime: number | undefined
  directGrantsOnly: boolean
}

export function bindingLimitsOf(anchor: GroupAnchor | null | undefined): BindingLimits {
  const isControlled = anchor?.controller != null
  return {
    leafLifetime: isControlled ? (anchor.leafLifetime ?? 86_400) : undefined,
    trustedGrantLifetime: isControlled ? (anchor.trustedGrantLifetime ?? 2_592_000) : undefined,
    directGrantsOnly: anchor?.directGrantsOnly === true,
  }
}

export type HubAnchorKeys = {
  genesisKey: Uint8Array
  initialControllerKey: Uint8Array | null
}

export function isHubAnchorKey(bytes: Uint8Array): boolean {
  try {
    assertHubPublicKey(bytes)
    return true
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

export function createAnchorSalt(runtime: Runtime = createRuntime()): string {
  return toB64U(runtime.getRandomValues(new Uint8Array(SALT_BYTES)))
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
    (typeof record.controller !== 'string' || !isControllerDID(record.controller))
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
  if ('salt' in record && (typeof record.salt !== 'string' || !CANONICAL_SALT.test(record.salt))) {
    return null
  }
  if ('creatorManaged' in record && (record.creatorManaged !== true || 'controller' in record)) {
    return null
  }
  if (
    'directGrantsOnly' in record &&
    (record.directGrantsOnly !== true || !('controller' in record))
  ) {
    return null
  }

  const anchor: GroupAnchor = { creatorDID: record.creatorDID, version: record.version }
  if (typeof record.controller === 'string') anchor.controller = record.controller
  if (typeof record.leafLifetime === 'number') anchor.leafLifetime = record.leafLifetime
  if (typeof record.trustedGrantLifetime === 'number')
    anchor.trustedGrantLifetime = record.trustedGrantLifetime
  if (typeof record.hubGenesis === 'string') anchor.hubGenesis = record.hubGenesis
  if (typeof record.hubInitialController === 'string')
    anchor.hubInitialController = record.hubInitialController
  if (typeof record.salt === 'string') anchor.salt = record.salt
  if (record.creatorManaged === true) anchor.creatorManaged = true
  if (record.directGrantsOnly === true) anchor.directGrantsOnly = true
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
  creatorManaged?: boolean
  app?: unknown
  runtime?: Runtime
}

export function buildCurrentGroupAnchorExtension({
  creatorDID,
  hub,
  creatorManaged,
  app,
  runtime,
}: BuildCurrentGroupAnchorExtensionParams): GroupExtension {
  return buildGroupAnchorExtension({
    creatorDID,
    version: CURRENT_VERSION,
    ...(hub == null
      ? { salt: createAnchorSalt(runtime) }
      : {
          hubGenesis: toB64U(hub.genesisKey),
          ...(hub.initialControllerKey === null
            ? {}
            : { hubInitialController: toB64U(hub.initialControllerKey) }),
        }),
    ...(creatorManaged === true ? { creatorManaged } : {}),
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

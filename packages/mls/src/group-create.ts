import { normalizeDID } from '@kokuin/token'
import { toB64U } from '@sozai/codec'
import { canonicalizeJSON, type JSONValue } from '@sozai/json'
import type { Now, Runtime } from '@sozai/runtime'

import {
  buildCurrentGroupAnchorExtension,
  buildGroupAnchorExtension,
  createAnchorSalt,
  decodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  type GroupAnchor,
  type HubAnchorKeys,
  isHubAnchorKey,
  LEDGER_HEAD_EXTENSION_TYPE,
} from './anchor.js'
import { assertAnchorApp } from './anchor-app.js'
import { tokenSetOf } from './capability-tokens.js'
import type { MemberCredential } from './credential.js'
import { createControllerHeadCache } from './embedded-resolver.js'
import { prepareEngineCreator } from './engine/create.js'
import { MLSErrors } from './error-registry.js'
import { LeafBindingError } from './errors.js'
import { resolveMLSContext } from './group-context.js'
import { assertBindingAuthorTime } from './group-credential.js'
import { createGroupHandle, type GroupHandle } from './group-handle.js'
import { buildLedgerHeadExtension, extendHead, genesisHead } from './head.js'
import type { MLSIdentity } from './identity.js'
import { isRecord } from './is-record.js'
import { ledgerEntryDigest, signLedgerEntry } from './ledger.js'
import { DEVICE_ENTRY_TYPE, registryForLog } from './registry.js'
import type { GroupOptions, YieldOptions } from './types.js'

export type CreateGroupResult = {
  group: GroupHandle
  credential: MemberCredential
}

export type CreateGroupParams = {
  identity: MLSIdentity
  groupID: string
  now: Now
  hub?: HubAnchorKeys
  anchorApp?: JSONValue
  runtime?: Runtime
} & GroupOptions &
  YieldOptions

export async function createGroup({
  identity,
  groupID,
  now,
  hub,
  runtime,
  anchorApp,
  ...options
}: CreateGroupParams): Promise<CreateGroupResult> {
  if (anchorApp !== undefined) {
    assertAnchorApp(anchorApp)
    anchorApp = structuredClone(anchorApp)
  }
  const controllerHeadCache = createControllerHeadCache()
  const operationOptions = { ...options, controllerHeadCache }
  let hubFields: Pick<GroupAnchor, 'hubGenesis' | 'hubInitialController'> = {}
  if (hub !== undefined) {
    if (
      !isHubAnchorKey(hub.genesisKey) ||
      (hub.initialControllerKey !== null && !isHubAnchorKey(hub.initialControllerKey))
    ) {
      throw new TypeError('createGroup: invalid hub key')
    }
    hubFields = {
      hubGenesis: toB64U(hub.genesisKey),
      ...(hub.initialControllerKey === null
        ? {}
        : { hubInitialController: toB64U(hub.initialControllerKey) }),
    }
  }

  assertBindingAuthorTime({
    tokens: { held: new Map(), carried: tokenSetOf(options.capabilityTokens ?? []) },
    controller: options?.controller,
    nowSeconds: Math.floor(now() / 1000),
  })

  if (options.directGrantsOnly === true && options.controller == null)
    throw new Error('createGroup: directGrantsOnly requires a controller')

  const extensions = [...(options?.extensions ?? [])]
  let suppliedAnchorExtension = extensions.find((ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE)
  if (suppliedAnchorExtension != null) {
    let suppliedAnchorData = suppliedAnchorExtension.data
    const suppliedAnchor =
      suppliedAnchorData instanceof Uint8Array ? decodeGroupAnchor(suppliedAnchorData) : null
    if (suppliedAnchor != null && anchorApp !== undefined) {
      const original: unknown = JSON.parse(new TextDecoder().decode(suppliedAnchorData))
      if (isRecord(original) && original.app !== undefined) {
        if (canonicalizeJSON(original.app as JSONValue) !== canonicalizeJSON(anchorApp))
          throw MLSErrors.create('ANCHOR_APP_MISMATCH', {
            message: 'Anchor application data conflicts with the supplied anchor',
          })
      } else {
        const replacement = buildGroupAnchorExtension({ ...suppliedAnchor, app: anchorApp })
        extensions[extensions.indexOf(suppliedAnchorExtension)] = replacement
        suppliedAnchorExtension = replacement
        suppliedAnchorData = replacement.data
      }
    }
    if (
      hub !== undefined &&
      (suppliedAnchor == null ||
        suppliedAnchor.hubGenesis !== hubFields.hubGenesis ||
        suppliedAnchor.hubInitialController !== hubFields.hubInitialController)
    ) {
      throw new Error('createGroup: the hub keys must match the supplied anchor')
    }
    if (
      suppliedAnchor != null &&
      normalizeDID(suppliedAnchor.creatorDID) !== normalizeDID(identity.id)
    ) {
      throw new Error(
        `createGroup: the anchor's creatorDID (${suppliedAnchor.creatorDID}) must be the creating identity (${identity.id})`,
      )
    }
    if (
      suppliedAnchor != null &&
      suppliedAnchorData instanceof Uint8Array &&
      options?.controller != null
    ) {
      const leafLifetime = options.leafLifetime ?? 86_400
      const trustedGrantLifetime = options.trustedGrantLifetime ?? 2_592_000
      if (
        suppliedAnchor.controller !== undefined &&
        suppliedAnchor.controller !== options.controller.id
      ) {
        throw new LeafBindingError('controller-mismatch')
      }
      if (
        (suppliedAnchor.leafLifetime !== undefined &&
          suppliedAnchor.leafLifetime !== leafLifetime) ||
        (suppliedAnchor.trustedGrantLifetime !== undefined &&
          suppliedAnchor.trustedGrantLifetime !== trustedGrantLifetime)
      ) {
        throw new Error('Lifecycle lifetime options must match the supplied anchor')
      }
      if (options.directGrantsOnly === true && suppliedAnchor.directGrantsOnly !== true)
        throw new Error('createGroup: the supplied anchor does not state directGrantsOnly')
      const original: unknown = JSON.parse(new TextDecoder().decode(suppliedAnchorData))
      extensions[extensions.indexOf(suppliedAnchorExtension)] = buildGroupAnchorExtension({
        ...suppliedAnchor,
        app: isRecord(original) ? original.app : undefined,
        controller: options.controller.id,
        leafLifetime,
        trustedGrantLifetime,
      })
    }
  }
  if (suppliedAnchorExtension == null) {
    extensions.push(
      options?.controller == null
        ? buildCurrentGroupAnchorExtension({
            creatorDID: identity.id,
            hub,
            runtime,
            app: anchorApp,
          })
        : buildGroupAnchorExtension({
            creatorDID: identity.id,
            version: 1,
            ...(anchorApp === undefined ? {} : { app: anchorApp }),
            controller: options.controller.id,
            leafLifetime: options.leafLifetime ?? 86_400,
            trustedGrantLifetime: options.trustedGrantLifetime ?? 2_592_000,
            ...(options.directGrantsOnly === true ? { directGrantsOnly: true } : {}),
            ...(hub === undefined ? { salt: createAnchorSalt(runtime) } : hubFields),
          }),
    )
  }
  const anchorExtension = extensions.find((ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE)
  const anchorData = anchorExtension?.data
  const anchor: GroupAnchor | null =
    anchorData instanceof Uint8Array ? decodeGroupAnchor(anchorData) : null
  if (anchor == null) throw new Error('group anchor extension present but could not be decoded')
  if (anchor.controller != null) {
    if (options?.controller == null) throw new LeafBindingError('floating-refused')
    if (normalizeDID(anchor.controller) !== normalizeDID(options.controller.id)) {
      throw new LeafBindingError('controller-mismatch')
    }
  } else if (options?.controller != null) {
    throw new LeafBindingError('controller-mismatch')
  }
  if (anchor.controller != null && options?.controllerLog == null)
    throw new LeafBindingError('member-unavailable')
  const registry =
    anchor.controller == null || options?.controllerLog == null
      ? undefined
      : await registryForLog({
          controllerHeadCache,
          controller: anchor.controller,
          log: options.controllerLog,
          resolveControllerChain: options.resolveControllerChain,
          crypto: options.crypto,
          yield: options.yield,
        })
  const tokens: Array<string> = []
  if (anchor.controller != null && options?.controllerLog != null) {
    const proof = registry?.controllers.get(normalizeDID(anchor.controller))?.recordedLog
    if (proof == null) throw new LeafBindingError('member-unavailable')
    tokens.push(
      await signLedgerEntry({
        yield: options.yield,
        identity,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID,
          subject: anchor.controller,
          value: {
            op: 'seed',
            proof,
          },
        },
      }),
    )
  }
  const context = await resolveMLSContext(options, anchor)
  const createEngineGroup = await prepareEngineCreator({
    identity,
    options: operationOptions,
    anchor,
    registry,
  })
  const head = buildLedgerHeadExtension(
    extendHead({ head: genesisHead(groupID), entryIDs: tokens.map(ledgerEntryDigest) }),
  )
  const headIndex = extensions.findIndex((ext) => ext.type === LEDGER_HEAD_EXTENSION_TYPE)
  if (tokens.length > 0 && headIndex >= 0) extensions[headIndex] = head
  else if (headIndex < 0) extensions.push(head)
  const { state } = await createEngineGroup({
    groupID,
    context,
    extensions,
  })

  const credential: MemberCredential = {
    id: identity.id,
    groupID,
  }
  const group = await createGroupHandle({
    controllerHeadCache,
    resolveControllerChain: options?.resolveControllerChain,
    crypto: options?.crypto,
    yield: options.yield,
    state,
    recoveryReceipts: [],
    capabilityTokens: tokenSetOf(options.capabilityTokens ?? []),
    resolveCarriedTokens: options.resolveCarriedTokens,
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    onLedgerEntries: options?.onLedgerEntries,
  })

  await group.applyLedgerEntries(tokens, operationOptions)
  return { group, credential }
}

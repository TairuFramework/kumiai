import { pruneLog } from '@kokuin/controller'
import { normalizeDID, type OwnIdentity } from '@kokuin/token'
import type { Now } from '@sozai/runtime'
import { type ClientState, generateKeyPackageWithKey, createGroup as mlsCreateGroup } from 'ts-mls'

import {
  buildCurrentGroupAnchorExtension,
  buildGroupAnchorExtension,
  decodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  type GroupAnchor,
  LEDGER_HEAD_EXTENSION_TYPE,
} from './anchor.js'
import type { MemberCredential } from './credential.js'
import { verifyLeafCredential } from './engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from './engine/credential.js'
import { toEngineCapabilities, toEngineExtensions } from './engine/extensions.js'
import { LeafBindingError } from './errors.js'
import { buildLeafCapabilities, resolveMlsContext, withJudging } from './group-context.js'
import { assertBindingAuthorTime, defaultKeyPackageLifetime } from './group-credential.js'
import { GroupHandle } from './group-handle.js'
import { buildLedgerHeadExtension, extendHead, genesisHead } from './head.js'
import { ledgerEntryDigest, signLedgerEntry } from './ledger.js'
import { DEVICE_ENTRY_TYPE, registryForLog } from './registry.js'
import type { GroupOptions, YieldOptions } from './types.js'

export type CreateGroupResult = {
  group: GroupHandle
  credential: MemberCredential
}

export type CreateGroupParams = {
  identity: OwnIdentity
  groupID: string
  /** Clock for the author-time check of the creator's binding, read once. */
  now: Now
} & GroupOptions &
  YieldOptions

/** Create a new MLS group. The identity becomes the sole member and admin. */
export async function createGroup({
  identity,
  groupID,
  now,
  ...options
}: CreateGroupParams): Promise<CreateGroupResult> {
  assertBindingAuthorTime({
    controller: options?.controller,
    nowSeconds: Math.floor(now() / 1000),
  })

  // A binding enriches a supplied anchor before genesis; standard anchor bytes stay untouched.
  // Existing lifecycle fields must agree with the authored policy before the tree is validated.
  const extensions = [...(options?.extensions ?? [])]
  const suppliedAnchorExtension = extensions.find((ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE)
  if (suppliedAnchorExtension != null) {
    const suppliedAnchorData = suppliedAnchorExtension.data
    const suppliedAnchor =
      suppliedAnchorData instanceof Uint8Array ? decodeGroupAnchor(suppliedAnchorData) : null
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
      // Reading normally withholds future-version app payloads; authoring must preserve them.
      const original = JSON.parse(new TextDecoder().decode(suppliedAnchorData)) as GroupAnchor
      extensions[extensions.indexOf(suppliedAnchorExtension)] = buildGroupAnchorExtension({
        ...suppliedAnchor,
        app: original.app,
        controller: options.controller.id,
        leafLifetime,
        trustedGrantLifetime,
      })
    }
  }
  if (suppliedAnchorExtension == null) {
    extensions.push(
      options?.controller == null
        ? buildCurrentGroupAnchorExtension({ creatorDID: identity.id })
        : buildGroupAnchorExtension({
            creatorDID: identity.id,
            version: 1,
            controller: options.controller.id,
            leafLifetime: options.leafLifetime ?? 86_400,
            trustedGrantLifetime: options.trustedGrantLifetime ?? 2_592_000,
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
          controller: anchor.controller,
          log: options.controllerLog,
          crypto: options.crypto,
          yield: options.yield,
        })
  const tokens: Array<string> = []
  if (anchor.controller != null && options?.controllerLog != null) {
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
            proof: await pruneLog({
              crypto: options.crypto,
              did: anchor.controller,
              input: options.controllerLog,
            }),
          },
        },
      }),
    )
  }
  const context = await resolveMlsContext(options, anchor)
  const mlsCredential = makeMLSCredential({ identity, controller: options?.controller })
  if (options?.controller != null) {
    await verifyLeafCredential(mlsCredential, identity.publicKey, {
      crypto: options.crypto,
      yield: options.yield,
      judging: () => ({ registry, stage: 'full', mode: 'admit', yield: options.yield }),
      leafLifetime: () => anchor.leafLifetime ?? 86_400,
      trustedGrantLifetime: () => anchor.trustedGrantLifetime ?? 2_592_000,
    })
  }
  const head = buildLedgerHeadExtension(
    extendHead({ head: genesisHead(groupID), entryIDs: tokens.map(ledgerEntryDigest) }),
  )
  const headIndex = extensions.findIndex((ext) => ext.type === LEDGER_HEAD_EXTENSION_TYPE)
  if (tokens.length > 0 && headIndex >= 0) extensions[headIndex] = head
  else if (headIndex < 0) extensions.push(head)
  const state = await withJudging(
    context,
    { registry, stage: 'full', mode: 'admit', yield: options.yield },
    async (judgedContext) => {
      const keyPackage = await generateKeyPackageWithKey({
        lifetime: defaultKeyPackageLifetime(),
        credential: mlsCredential,
        signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey },
        cipherSuite: judgedContext.cipherSuite,
        capabilities: toEngineCapabilities(
          buildLeafCapabilities(extensions, options?.capabilities),
        ),
      })
      return mlsCreateGroup({
        context: judgedContext,
        groupId: new TextEncoder().encode(groupID),
        keyPackage: keyPackage.publicPackage,
        privateKeyPackage: keyPackage.privatePackage,
        extensions: toEngineExtensions(extensions),
      })
    },
  )

  const credential: MemberCredential = {
    id: identity.id,
    groupID,
  }
  const group = await GroupHandle.create({
    crypto: options?.crypto,
    yield: options.yield,
    state,
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    onLedgerEntries: options?.onLedgerEntries,
  })

  await group.applyLedgerEntries(tokens, options)
  return { group, credential }
}

export type RestoreGroupParams = YieldOptions & {
  state: ClientState
  credential: MemberCredential
  /** Signed ledger tokens the host persisted, replayed to rebuild the roster. */
  ledgerEntries?: Array<string>
  options?: GroupOptions
}

export async function restoreGroup(params: RestoreGroupParams): Promise<GroupHandle> {
  // Construction reseeds control authority from the anchor in the restored state;
  // an anchorless state throws (the same fail-closed guard).
  const group = await GroupHandle.create({
    crypto: params.options?.crypto,
    yield: params.yield,
    state: params.state,
    credential: params.credential,
    context: await resolveMlsContext(params.options),
    commitPolicy: params.options?.commitPolicy,
    resolveLedgerEntries: params.options?.resolveLedgerEntries,
    onLedgerEntries: params.options?.onLedgerEntries,
  })
  await group.applyLedgerEntries(params.ledgerEntries ?? [], params)
  return group
}
